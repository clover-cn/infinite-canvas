import { createHash, randomUUID, X509Certificate } from "node:crypto";
import https from "node:https";
import type { IncomingMessage } from "node:http";
import { hostname } from "node:os";
import type { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import tls from "node:tls";
import { createParser } from "eventsource-parser";
import {
    lanMediaReferences, lanSingletonKeys, lanSyncCollections, portableLanValue, sameLanRecord,
    lanMissingMediaMessage, lanRecordTarget, type LanBaseline, type LanRecordTarget, type LanSyncCollection, type LanSyncRow,
} from "@infinite-canvas/shared/lan-sync";
import { lanStorageCollection, type FsStorage } from "../storage/fs-storage.js";
import { logger } from "../utils/logger.js";

export type LanClientPhase = "idle" | "connecting" | "online" | "offline" | "unauthorized";
export type LanClientStatus = { phase: LanClientPhase; address?: string; error?: string; saved: boolean };

type LanConnection = { address: string; fingerprint: string; workspace: string; token: string; id: string };
type ManifestRow = Pick<LanSyncRow, "collection" | "key" | "revision">;
type Entry = Pick<LanSyncRow, "collection" | "key" | "value">;

const syncClientId = "lan-sync-client";
const connectionKey = "lan-client-connection";
const pairingKey = "lan-client-pairing";
const baselinePrefix = "lan-client-base-";
const basePath = "/api/lan/sync";
const reconnectDelayMs = 3000;

class LanRequestError extends Error {
    constructor(readonly code: "connection" | "certificate-time" | "certificate-fingerprint", message: string) {
        super(message);
    }
}

function normalizeLanAddress(address: string) {
    let url: URL;
    try { url = new URL(address.trim()); }
    catch { throw new Error("请输入主机的局域网 HTTPS 地址。"); }
    if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
        !/^(\d{1,3}\.){3}\d{1,3}$/.test(url.hostname) ||
        !/^(10\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.)/.test(url.hostname)) {
        throw new Error("请输入主机的局域网 HTTPS 地址。");
    }
    return url.origin;
}

function normalizeFingerprint(fingerprint: string) {
    const cleaned = fingerprint.replace(/:/g, "").trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(cleaned)) throw new Error("证书指纹格式无效。");
    return cleaned;
}

function verifyPeerCertificate(socket: tls.TLSSocket, host: string, expectedFingerprint: string) {
    const peer = socket.getPeerCertificate(false);
    if (!peer?.raw?.length) throw new LanRequestError("certificate-fingerprint", "主机证书缺失。");
    const certificate = new X509Certificate(peer.raw);
    const actual = createHash("sha256").update(certificate.raw).digest("hex");
    if (actual !== expectedFingerprint || !certificate.checkIP(host)) {
        throw new LanRequestError("certificate-fingerprint", "主机证书指纹不匹配，请重新核对主机上的配对信息。");
    }
    const now = Date.now();
    if (now < Date.parse(certificate.validFrom) || now > Date.parse(certificate.validTo)) {
        throw new LanRequestError("certificate-time", "主机证书尚未生效或已过期，请检查本机与主机的日期和时间。");
    }
}

/** 向远端局域网主机发起带证书指纹校验的 HTTPS 请求，校验通过前不发送请求头或数据。 */
function lanRequest(
    target: Pick<LanConnection, "address" | "fingerprint"> & { token?: string },
    route: string,
    options: { method?: string; headers?: Record<string, string>; body?: string | Readable; signal?: AbortSignal } = {},
) {
    const url = new URL(target.address + basePath + route);
    const headers: Record<string, string> = { ...options.headers };
    if (target.token) headers.Authorization = "Bearer " + target.token;
    if (typeof options.body === "string") headers["content-length"] = String(Buffer.byteLength(options.body));

    return new Promise<IncomingMessage>((resolve, reject) => {
        if (options.signal?.aborted) return reject(options.signal.reason ?? new Error("Aborted"));
        let settled = false;
        const done = (fn: () => void) => {
            if (settled) return;
            settled = true;
            fn();
        };
        const req = https.request({
            protocol: "https:",
            hostname: url.hostname,
            port: Number(url.port) || 443,
            path: url.pathname + url.search,
            method: options.method ?? "GET",
            headers,
            // 不指定 agent，让 Node 使用下方校验证书指纹的连接；false 会另建默认 Agent。
            signal: options.signal,
            createConnection: (_opts, oncreate) => {
                const socket = tls.connect({ host: url.hostname, port: Number(url.port) || 443, rejectUnauthorized: false });
                const onAbort = () => fail(options.signal?.reason instanceof Error ? options.signal.reason : new Error("Aborted"));
                const cleanup = () => {
                    socket.off("error", fail);
                    socket.off("secureConnect", onSecure);
                    options.signal?.removeEventListener("abort", onAbort);
                };
                const fail = (error: Error) => {
                    cleanup();
                    socket.destroy();
                    oncreate(error, undefined as unknown as tls.TLSSocket);
                };
                const onSecure = () => {
                    cleanup();
                    try {
                        verifyPeerCertificate(socket, url.hostname, target.fingerprint);
                        oncreate(null, socket);
                    } catch (error) {
                        socket.destroy();
                        oncreate(error instanceof Error ? error : new Error(String(error)), undefined as unknown as tls.TLSSocket);
                    }
                };
                socket.once("error", fail);
                socket.once("secureConnect", onSecure);
                options.signal?.addEventListener("abort", onAbort, { once: true });
                return undefined as unknown as tls.TLSSocket;
            },
        }, (res) => done(() => resolve(res)));

        req.on("error", (error) => done(() => reject(error)));
        if (typeof options.body === "string") {
            req.end(options.body);
        } else if (options.body) {
            void pipeline(options.body, req).catch((error) => {
                req.destroy(error instanceof Error ? error : new Error(String(error)));
                done(() => reject(error));
            });
        } else {
            req.end();
        }
    });
}

function checkResponse(res: IncomingMessage) {
    const code = res.statusCode ?? 0;
    if (code < 200 || code >= 300) {
        res.resume();
        throw new Error(code === 401 ? "LAN_UNAUTHORIZED" : `LAN_HTTP_${code}`);
    }
    return res;
}

async function readJson<T>(res: IncomingMessage) {
    return JSON.parse(await text(res)) as T;
}

function recordPath({ collection, key }: Pick<Entry, "collection" | "key">) {
    return "/records/" + collection + "/" + encodeURIComponent(key);
}

function entryId({ collection, key }: Pick<Entry, "collection" | "key">) {
    return JSON.stringify([collection, key]);
}

function waitForReconnect(signal: AbortSignal) {
    return new Promise<void>((resolve) => {
        const timer = setTimeout(stop, reconnectDelayMs);
        function stop() {
            clearTimeout(timer);
            signal.removeEventListener("abort", stop);
            resolve();
        }
        signal.addEventListener("abort", stop, { once: true });
        if (signal.aborted) stop();
    });
}

function deviceDisplayName() {
    const label = process.env.INFINITE_CANVAS_DESKTOP_HOST === "1" ? "桌面工作台" : "本地工作台";
    const host = hostname().trim();
    return host ? `${label} (${host})`.slice(0, 80) : label;
}

function isLanSyncCollection(name: string): name is LanSyncCollection {
    return (lanSyncCollections as readonly string[]).includes(name);
}

/** 本地服务内置的局域网同步客户端，负责与远端主机建立配对并双向合并磁盘工作区数据。 */
export class LanSyncClient {
    private readonly instanceId = randomUUID().replace(/-/g, "");
    private current?: LanConnection;
    private savedPairing?: LanConnection;
    private phase: LanClientPhase = "idle";
    private error?: string;
    private controller?: AbortController;
    private syncing = false;
    private pending = false;
    private pendingTarget?: LanRecordTarget;
    private syncQueue = Promise.resolve();
    private reconnect?: () => void;
    private readonly listeners = new Set<() => void>();
    private readonly unwatch: () => void;

    constructor(private readonly storage: FsStorage) {
        // 监听本地磁盘数据写入，排除自身同步写入后触发向主机推送。
        this.unwatch = storage.subscribe((event) => {
            if (event.clientId === syncClientId || !this.current) return;
            const collection = event.collection === "privateChannels" && event.key === "channels" ? "channels" : event.collection;
            if ((collection === "images" || collection === "media") && this.error === lanMissingMediaMessage) this.scheduleSync();
            if (!isLanSyncCollection(collection)) return;
            const singleton = lanSingletonKeys[collection];
            if (singleton && event.key !== singleton) return;
            this.scheduleSync(lanRecordTarget(collection, event.key));
        });
    }

    active() { return Boolean(this.current); }
    isSyncing() { return this.syncing || this.phase === "connecting"; }

    status(): LanClientStatus {
        return {
            phase: this.phase,
            address: this.current?.address,
            error: this.error,
            saved: Boolean(this.savedPairing),
        };
    }

    subscribe(listener: () => void) {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }

    private publish(phase: LanClientPhase, error?: string) {
        this.phase = phase;
        this.error = error;
        for (const listener of this.listeners) listener();
    }

    /** 启动时读取已保存的配对记录；仅当上层允许恢复（主机未开启共享）时自动重连。 */
    async restore(autoConnect: boolean) {
        const saved = (await this.storage.read<LanConnection | null>("privateConfig", pairingKey))?.value ?? undefined;
        if (saved && this.validConnection(saved)) this.savedPairing = saved;
        const active = (await this.storage.read<LanConnection | null>("privateConfig", connectionKey))?.value ?? undefined;
        if (autoConnect && active && this.validConnection(active)) {
            this.savedPairing ??= active;
            this.connect(active);
        } else {
            this.publish("idle");
        }
    }

    private validConnection(candidate: LanConnection) {
        try {
            return Boolean(
                normalizeLanAddress(candidate.address) &&
                normalizeFingerprint(candidate.fingerprint) &&
                /^[0-9a-f]{64}$/.test(candidate.token) &&
                candidate.workspace &&
                candidate.id,
            );
        } catch {
            return false;
        }
    }

    async pair(address: string, code: string, fingerprint: string) {
        const target = { address: normalizeLanAddress(address), fingerprint: normalizeFingerprint(fingerprint) };
        let res: IncomingMessage;
        try {
            res = await lanRequest(target, "/pair", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ code: code.trim(), name: deviceDisplayName() }),
            });
        } catch (error) {
            if (error instanceof LanRequestError) throw new Error(error.message);
            throw new Error("无法连接局域网主机，请检查网络、共享地址和主机端口。");
        }
        if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
            res.resume();
            throw new Error("配对失败，请核对配对码。");
        }
        const paired = await readJson<Pick<LanConnection, "id" | "token" | "workspace">>(res);
        if (!/^[0-9a-f]{64}$/.test(paired.token) || !paired.workspace || !paired.id) {
            throw new Error("配对回执无效，请重新配对。");
        }
        if (paired.workspace !== target.fingerprint) throw new Error("主机证书与配对信息不一致。");
        const connection: LanConnection = { ...target, ...paired };
        await this.useConnection(connection);
        return this.status();
    }

    async reconnectSaved() {
        const saved = this.savedPairing ?? (await this.storage.read<LanConnection | null>("privateConfig", pairingKey))?.value ?? undefined;
        if (!saved || !this.validConnection(saved)) throw new Error("此设备没有已保存的配对。");
        await this.useConnection(saved);
        return this.status();
    }

    private async useConnection(connection: LanConnection) {
        this.savedPairing = connection;
        await this.storage.save("privateConfig", pairingKey, connection, syncClientId);
        await this.storage.save("privateConfig", connectionKey, connection, syncClientId);
        this.connect(connection);
    }

    async disconnect() {
        this.controller?.abort();
        this.controller = undefined;
        this.reconnect = undefined;
        this.current = undefined;
        this.pending = false;
        await this.storage.save("privateConfig", connectionKey, null, syncClientId);
        await this.syncQueue;
        this.publish("idle");
        return this.status();
    }

    async close() {
        this.unwatch();
        this.controller?.abort();
        this.controller = undefined;
        this.reconnect = undefined;
        this.pending = false;
        await this.syncQueue;
    }

    private connect(connection: LanConnection) {
        this.controller?.abort();
        this.current = connection;
        this.controller = new AbortController();
        const { signal } = this.controller;
        this.publish("connecting");
        void this.watch(connection, signal);
    }

    private async watch(connection: LanConnection, signal: AbortSignal) {
        for (; !signal.aborted; await waitForReconnect(signal)) {
            const stream = new AbortController();
            const retry = () => stream.abort();
            this.reconnect = retry;
            const requestSignal = AbortSignal.any([signal, stream.signal]);
            try {
                const res = checkResponse(await lanRequest(connection, "/events", {
                    signal: requestSignal,
                    headers: { "x-canvas-client-id": this.instanceId },
                }));
                const parser = createParser({
                    onEvent: ({ data }) => {
                        try {
                            const event = JSON.parse(data) as { type: string; clientId?: string; collection?: string; key?: string };
                            if (event.type === "record" && event.clientId === connection.id) return;
                            if (event.type === "record") this.scheduleSync(lanRecordTarget(event.collection, event.key));
                            if (event.type === "asset" && this.error === lanMissingMediaMessage) this.scheduleSync();
                        } catch { /* 忽略格式异常的事件 */ }
                    },
                });
                this.scheduleSync();
                await new Promise<void>((resolve, reject) => {
                    const decoder = new TextDecoder();
                    res.on("data", (chunk: Buffer) => parser.feed(decoder.decode(chunk, { stream: true })));
                    res.once("end", () => resolve());
                    res.once("error", (error) => reject(error));
                });
                if (!signal.aborted) this.publish("offline");
            } catch (error) {
                stream.abort();
                if (signal.aborted) return;
                if (error instanceof Error && error.message === "LAN_UNAUTHORIZED") {
                    this.publish("unauthorized");
                    return;
                }
                const message = error instanceof LanRequestError ? error.message : undefined;
                this.publish("offline", message);
            } finally {
                stream.abort();
                if (this.reconnect === retry) this.reconnect = undefined;
            }
        }
    }

    private scheduleSync(target?: LanRecordTarget) {
        // 同一键的连续保存合并处理，多键或重连时保留全量对账。
        this.pendingTarget = !this.pending || (target && this.pendingTarget && entryId(target) === entryId(this.pendingTarget)) ? target : undefined;
        this.pending = true;
        if (this.syncing || !this.current || !this.controller || this.controller.signal.aborted) return;
        const connection = this.current;
        const { signal } = this.controller;
        this.syncing = true;
        const run = async () => {
            while (this.pending && !signal.aborted) {
                const only = this.phase === "online" ? this.pendingTarget : undefined;
                this.pendingTarget = undefined;
                this.pending = false;
                let warning: string | undefined;
                await this.enqueue(async () => { warning = await this.reconcile(connection, signal, only); });
                if (!signal.aborted) this.publish(warning ? "offline" : "online", warning);
            }
        };
        void run().catch((error) => {
            if (signal.aborted) return;
            this.pending = false;
            const reason = error instanceof Error ? error.message : "";
            logger.warn("局域网客户端同步失败", { address: connection.address, error: reason });
            if (!/^LAN_HTTP_4/.test(reason)) this.reconnect?.();
            if (reason === "LAN_UNAUTHORIZED") {
                this.publish("unauthorized");
            } else {
                const message = error instanceof LanRequestError
                    ? error.message
                    : /^LAN_HTTP_[45]/.test(reason) ? "有记录暂未同步，修改已保存在此设备。" : undefined;
                this.publish("offline", message);
            }
        }).finally(() => {
            this.syncing = false;
            if (this.pending) this.scheduleSync();
        });
    }

    private enqueue(fn: () => Promise<void>) {
        const run = this.syncQueue.then(fn);
        this.syncQueue = run.catch(() => {});
        return run;
    }

    private async localEntries(only?: LanRecordTarget) {
        const entries = new Map<string, Entry>();
        const add = (collection: LanSyncCollection, key: string, value: unknown) => {
            const entry = { collection, key, value: portableLanValue(collection, key, value) };
            entries.set(entryId(entry), entry);
        };
        if (only) {
            const row = await this.storage.read(lanStorageCollection(only.collection), only.key);
            if (row && (row.value !== null || row.deletedAt)) add(only.collection, only.key, row.value);
            return entries;
        }
        for (const collection of lanSyncCollections) {
            const name = lanStorageCollection(collection);
            const singleton = lanSingletonKeys[collection];
            if (singleton) {
                const row = await this.storage.read(name, singleton);
                if (row && (row.value !== null || row.deletedAt)) add(collection, singleton, row.value);
            } else {
                for (const row of await this.storage.list(name)) {
                    if (row.value !== null || row.deletedAt) add(collection, row.key, row.value);
                }
            }
        }
        return entries;
    }

    private async transferMedia(connection: LanConnection, entry: Entry, direction: "push" | "pull", signal: AbortSignal, seen: Set<string>) {
        let complete = true;
        for (const target of lanMediaReferences(entry.collection, entry.value)) {
            const id = JSON.stringify([direction, target.collection, target.key]);
            if (seen.has(id)) continue;
            const route = "/media/" + target.collection + "/" + encodeURIComponent(target.key);
            if (direction === "push") {
                const head = await lanRequest(connection, route, { method: "HEAD", signal });
                head.resume();
                if (head.statusCode === 404) {
                    const asset = await this.storage.openAsset(target.collection, target.key);
                    if (asset) {
                        try {
                            const { size } = await asset.handle.stat();
                            const put = checkResponse(await lanRequest(connection, route, {
                                method: "PUT",
                                signal,
                                headers: {
                                    "x-canvas-client-id": connection.id,
                                    "content-type": asset.mime,
                                    "content-length": String(size),
                                },
                                body: asset.handle.createReadStream({ autoClose: false }),
                            }));
                            put.resume();
                        } finally {
                            await asset.handle.close();
                        }
                    } else {
                        complete = false;
                        continue;
                    }
                } else {
                    checkResponse(head);
                }
            } else {
                const existing = await this.storage.openAsset(target.collection, target.key);
                if (existing) {
                    await existing.handle.close();
                    seen.add(id);
                    continue;
                }
                const res = await lanRequest(connection, route, { signal });
                if (res.statusCode === 404) {
                    res.resume();
                    complete = false;
                    continue;
                }
                checkResponse(res);
                const mime = typeof res.headers["content-type"] === "string" ? res.headers["content-type"].split(";")[0].trim() : "application/octet-stream";
                await this.storage.saveLanAsset(target.collection, target.key, res, mime || "application/octet-stream", syncClientId);
            }
            seen.add(id);
        }
        return complete;
    }

    private async reconcile(connection: LanConnection, signal: AbortSignal, only?: LanRecordTarget) {
        const baseStorageKey = baselinePrefix + connection.workspace;
        const readRemote = async (): Promise<ManifestRow[]> => {
            const response = await lanRequest(connection, only ? recordPath(only) : "/records", { signal });
            if (!only) return readJson<ManifestRow[]>(checkResponse(response));
            if (response.statusCode === 404) { response.resume(); return []; }
            return [await readJson<LanSyncRow>(checkResponse(response))];
        };
        const [local, remote, savedBaselines] = await Promise.all([
            this.localEntries(only),
            readRemote(),
            this.storage.read<Record<string, LanBaseline>>("privateConfig", baseStorageKey).then((row) => row?.value ?? {}),
        ]);
        const baselines: Record<string, LanBaseline> = { ...savedBaselines };
        let incomplete = false;
        let missingRecord = false;
        // 暂缓缺失画布的关联聊天，避免把文件丢失当作画布删除，同时继续同步其他画布。
        const missingProjects = new Set<string>();
        const missingParent = (value: unknown) => value !== null && typeof value === "object" && "projectId" in value &&
            typeof value.projectId === "string" && missingProjects.has(value.projectId);
        let baselineDirty = false;
        const byId = new Map(remote.map((row) => [entryId(row), row]));
        const ids = only ? [entryId(only)] : new Set([...local.keys(), ...byId.keys(), ...Object.keys(baselines)]);
        const media = new Set<string>();
        try {
            for (const collection of lanSyncCollections) {
                for (const id of ids) {
                    signal.throwIfAborted();
                    const [domain, key] = JSON.parse(id) as [LanSyncCollection, string];
                    if (domain !== collection) continue;
                    const entry = local.get(id) ?? { collection, key, value: null };
                    const baseline = baselines[id];
                    const host = byId.get(id);
                    // 正常删除会留下墓碑；已同步的文件缺失不能当成删除，也不能推进基线。
                    if (baseline?.value != null && (!local.has(id) || !host)) {
                        missingRecord = true;
                        if (collection === "projects") missingProjects.add(key);
                        continue;
                    }
                    if (collection === "chats" && (missingParent(entry.value) || missingParent(baseline?.value))) continue;
                    const changed = !sameLanRecord(collection, baseline?.value ?? null, entry.value);
                    if (!changed && !baseline?.missingMedia && (baseline?.revision ?? "") === (host?.revision ?? "")) continue;
                    let uploaded = true;
                    let received: LanSyncRow;
                    if (changed) {
                        const pushValue = collection === "channels" && entry.value === null ? [] : entry.value;
                        uploaded = await this.transferMedia(connection, { ...entry, value: pushValue }, "push", signal, media);
                        const res = checkResponse(await lanRequest(connection, recordPath(entry), {
                            method: "PUT",
                            signal,
                            headers: { "content-type": "application/json" },
                            body: JSON.stringify({ base: baseline?.value ?? null, value: pushValue, clientId: connection.id }),
                        }));
                        received = await readJson<LanSyncRow>(res);
                    } else if (host && "value" in host) {
                        received = host;
                    } else if (host) {
                        const res = checkResponse(await lanRequest(connection, recordPath(entry), { signal }));
                        received = await readJson<LanSyncRow>(res);
                    } else {
                        received = { ...entry, value: null, revision: "" };
                    }
                    if (collection === "chats" && missingParent(received.value)) continue;
                    if (baseline?.missingMedia && !changed) uploaded = await this.transferMedia(connection, received, "push", signal, media);
                    const downloaded = await this.transferMedia(connection, received, "pull", signal, media);
                    const complete = downloaded && (uploaded || !sameLanRecord(collection, entry.value, received.value));
                    if (!complete) incomplete = true;
                    signal.throwIfAborted();
                    const { needsPush } = await this.storage.applyLanSyncRecord(collection, key, entry.value, received.value, syncClientId);
                    baselines[id] = complete ? received : { ...received, missingMedia: true };
                    baselineDirty = true;
                    if (needsPush) this.scheduleSync();
                }
            }
            if (incomplete) return lanMissingMediaMessage;
            if (missingRecord) return "部分同步记录文件缺失，已保留现有副本。请检查工作区后重新连接。";
        } finally {
            if (baselineDirty) await this.storage.save("privateConfig", baseStorageKey, baselines, syncClientId);
        }
    }
}
