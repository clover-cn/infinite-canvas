import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, rm, stat } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { createParser } from "eventsource-parser";
import { cloudCipherBlockBytes, cloudCipherBytes, cloudCipherHeaderBytes, cloudCipherTagBytes, type CloudPhase } from "@infinite-canvas/shared/cloud-sync";
import {
    lanMediaReferences, lanSingletonKeys, lanSyncCollections, lanSyncCollectionSchema, mergeLanValue, portableLanValue, sameLanRecord,
    type LanSyncCollection, type LanSyncMedia, type LanSyncRow,
} from "@infinite-canvas/shared/lan-sync";
import { lanStorageCollection, type FsStorage } from "../storage/fs-storage.js";
import { logger } from "../utils/logger.js";

export type CloudRemoteStatus = { workspace: string; epoch: number; expiresAt: string; expired: boolean; device: string; devices: { id: string; created_at: string }[] };
export type CloudLimits = { workspaceBytes: number; assetBytes: number; devices: number; linkSeconds: number };
export type CloudClientStatus = {
    phase: CloudPhase;
    address?: string;
    serviceUrl: string;
    error?: string;
    saved: boolean;
    cloud?: CloudRemoteStatus;
};

type CloudConnection = { address: string; workspace: string; token: string; id: string; epoch: number; code: string };
type Entry = Pick<LanSyncRow, "collection" | "key" | "value">;
type Manifest = { slot: string; revision: string }[];
type CloudEvent =
    | { type: "ready"; status: CloudRemoteStatus }
    | { type: "record" | "asset"; slot: string; sourceDevice?: string; expiresAt?: string }
    | { type: "status" }
    | { type: "revoked" }
    | { type: "stale"; epoch: number }
    | { type: "disabled" };

const syncClientId = "cloud-sync-client";
const connectionKey = "cloud-sync-connection";
const pairingKey = "cloud-sync-pairing";
const baselinePrefix = "cloud-sync-base-";
const hexPattern = /^[a-f0-9]{64}$/;
const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
const reconnectDelayMs = 3000;
const fallbackPollMs = 30_000;

class CloudSyncError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
    }
}

export function normalizeCloudServiceUrl(raw: string) {
    const trimmed = raw.trim();
    if (!trimmed) return "";
    let url: URL;
    try { url = new URL(trimmed); }
    catch { throw new Error("请输入有效的云服务地址。"); }
    const isLoopback = loopbackHosts.has(url.hostname);
    if ((url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback)) || url.username || url.password || url.search || url.hash) {
        throw new Error("云服务地址必须为 HTTPS（本机联调支持 http://127.0.0.1 或 http://localhost）。");
    }
    return url.href.replace(/\/+$/, "");
}

function waitDelay(signal: AbortSignal, delayMs: number) {
    return new Promise<void>((resolve) => {
        const timer = setTimeout(stop, delayMs);
        function stop() {
            clearTimeout(timer);
            signal.removeEventListener("abort", stop);
            resolve();
        }
        signal.addEventListener("abort", stop, { once: true });
        if (signal.aborted) stop();
    });
}

function isLanSyncCollection(name: string): name is LanSyncCollection {
    return (lanSyncCollections as readonly string[]).includes(name);
}

function deriveKeys(connection: CloudConnection) {
    const raw = Buffer.from(connection.code, "hex");
    const salt = Buffer.from(`${connection.workspace}:${connection.epoch}`, "utf8");
    return {
        recordKey: Buffer.from(hkdfSync("sha256", raw, salt, Buffer.from("infinite-canvas:records:v1", "utf8"), 32)),
        slotKey: Buffer.from(hkdfSync("sha256", raw, salt, Buffer.from("infinite-canvas:slots:v1", "utf8"), 32)),
        mediaKey: Buffer.from(hkdfSync("sha256", raw, salt, Buffer.from("infinite-canvas:assets:v1", "utf8"), 32)),
    };
}

/** 按 Tink AES-GCM-HKDF Streaming 格式分块加解密磁盘文件，与 Web、Android、鸿蒙完全兼容。 */
async function cryptDiskFile(sourcePath: string, targetPath: string, plaintextBytes: number, mediaKey: Buffer, context: string, encrypt: boolean, signal: AbortSignal) {
    const expected = cloudCipherBytes(plaintextBytes);
    const sourceInfo = await stat(sourcePath);
    if (sourceInfo.size !== (encrypt ? plaintextBytes : expected)) throw new Error("云素材大小不符。");
    const input = await open(sourcePath, "r");
    const output = await open(targetPath, "w", 0o600);
    try {
        let header: Buffer;
        if (encrypt) {
            header = randomBytes(cloudCipherHeaderBytes);
            header[0] = cloudCipherHeaderBytes;
            await output.write(header, 0, header.length, 0);
        } else {
            header = Buffer.alloc(cloudCipherHeaderBytes);
            const { bytesRead } = await input.read(header, 0, cloudCipherHeaderBytes, 0);
            if (bytesRead !== cloudCipherHeaderBytes || header[0] !== cloudCipherHeaderBytes) throw new Error("云素材加密格式无效。");
        }
        const key = Buffer.from(hkdfSync("sha256", mediaKey, header.subarray(1, 33), Buffer.from(context, "utf8"), 32));
        const nonce = Buffer.alloc(12);
        header.subarray(33).copy(nonce, 0);
        let readOffset = encrypt ? 0 : cloudCipherHeaderBytes;
        let writeOffset = encrypt ? cloudCipherHeaderBytes : 0;
        let left = plaintextBytes;
        for (let index = 0; ; index++) {
            signal.throwIfAborted();
            const chunkPlain = Math.min(left, cloudCipherBlockBytes - cloudCipherTagBytes - (index === 0 ? cloudCipherHeaderBytes : 0));
            const readSize = chunkPlain + (encrypt ? 0 : cloudCipherTagBytes);
            const chunk = Buffer.alloc(readSize);
            let filled = 0;
            while (filled < readSize) {
                const { bytesRead } = await input.read(chunk, filled, readSize - filled, readOffset + filled);
                if (bytesRead <= 0) break;
                filled += bytesRead;
            }
            if (filled !== readSize) throw new Error("云素材读取不完整。");
            readOffset += readSize;
            left -= chunkPlain;
            nonce.writeUInt32BE(index, 7);
            nonce[11] = left === 0 ? 1 : 0;
            let result: Buffer;
            if (encrypt) {
                const cipher = createCipheriv("aes-256-gcm", key, nonce);
                const encrypted = Buffer.concat([cipher.update(chunk), cipher.final()]);
                result = Buffer.concat([encrypted, cipher.getAuthTag()]);
            } else {
                const decipher = createDecipheriv("aes-256-gcm", key, nonce);
                decipher.setAuthTag(chunk.subarray(chunk.length - cloudCipherTagBytes));
                result = Buffer.concat([decipher.update(chunk.subarray(0, chunk.length - cloudCipherTagBytes)), decipher.final()]);
            }
            if (result.length) {
                await output.write(result, 0, result.length, writeOffset);
                writeOffset += result.length;
            }
            if (left === 0) break;
        }
    } finally {
        await input.close();
        await output.close();
    }
}

function uploadEncryptedFile(targetUrl: string, filePath: string, expectedSize: number, signal: AbortSignal) {
    const parsed = new URL(targetUrl);
    const transport = parsed.protocol === "https:" ? https : http;
    return new Promise<void>((resolve, reject) => {
        if (signal.aborted) return reject(signal.reason ?? new Error("Aborted"));
        let settled = false;
        const done = (fn: () => void) => {
            if (settled) return;
            settled = true;
            fn();
        };
        const req = transport.request(parsed, {
            method: "PUT",
            headers: { "If-None-Match": "*", "Content-Length": String(expectedSize) },
            signal,
        }, (res) => {
            res.resume();
            const code = res.statusCode ?? 0;
            if ((code >= 200 && code < 300) || code === 412) done(() => resolve());
            else done(() => reject(new CloudSyncError(code, "云素材上传失败。")));
        });
        req.on("error", (error) => done(() => reject(error)));
        void pipeline(createReadStream(filePath), req).catch((error) => {
            req.destroy(error instanceof Error ? error : new Error(String(error)));
            done(() => reject(error));
        });
    });
}

async function downloadEncryptedFile(targetUrl: string, filePath: string, plaintextBytes: number, signal: AbortSignal) {
    const response = await fetch(targetUrl, { signal, redirect: "error" });
    if (!response.ok || !response.body) throw new CloudSyncError(response.status, "云素材下载失败。");
    const limit = cloudCipherBytes(plaintextBytes);
    const output = createWriteStream(filePath, { mode: 0o600 });
    const reader = response.body.getReader();
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > limit) throw new Error("云素材大小不符。");
            if (!output.write(value)) {
                await new Promise<void>((resolve, reject) => {
                    output.once("drain", resolve);
                    output.once("error", reject);
                });
            }
        }
        await new Promise<void>((resolve, reject) => output.end((error?: Error | null) => error ? reject(error) : resolve()));
    } catch (error) {
        output.destroy();
        await reader.cancel().catch(() => {});
        throw error;
    } finally {
        reader.releaseLock();
    }
}

async function callCloud<T>(address: string, route: string, method: "GET" | "POST" | "PUT", input: unknown, signal?: AbortSignal, connection?: CloudConnection): Promise<T> {
    const headers: Record<string, string> = {};
    if (connection) {
        headers.Authorization = `Bearer ${connection.token}`;
        headers["X-Canvas-Epoch"] = String(connection.epoch);
    }
    const body = input === undefined ? undefined : JSON.stringify(input);
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(`${address}/v1/sync${route}`, { method, headers, body, signal, redirect: "error" });
    if (!response.ok) {
        const detail = await response.json().catch(() => null) as { error?: string } | null;
        throw new CloudSyncError(response.status, detail?.error || (response.status === 404 ? "云服务未开启协同。" : `云端协同请求失败（${response.status}）。`));
    }
    return response.json() as Promise<T>;
}

/** 本地服务内置的云端协同客户端，基于磁盘存储执行端到端加密双向同步与 SSE 实时监听。 */
export class CloudSyncClient {
    private serviceUrl = "";
    private current?: CloudConnection;
    private savedPairing?: CloudConnection;
    private phase: CloudPhase = "idle";
    private error?: string;
    private cloudStatus?: CloudRemoteStatus;
    private controller?: AbortController;
    private syncing = false;
    private pending = false;
    private syncQueue = Promise.resolve();
    private reconnect?: () => void;
    private readonly listeners = new Set<() => void>();
    private readonly unwatch: () => void;

    constructor(private readonly storage: FsStorage, configuredUrl = "") {
        if (configuredUrl) {
            try { this.serviceUrl = normalizeCloudServiceUrl(configuredUrl); } catch { /* 忽略无效云服务地址配置 */ }
        }
        this.unwatch = storage.subscribe((event) => {
            if (event.clientId === syncClientId || !this.current) return;
            const collection = event.collection === "privateChannels" && event.key === "channels" ? "channels" : event.collection;
            if (!isLanSyncCollection(collection)) return;
            const singleton = lanSingletonKeys[collection];
            if (singleton && event.key !== singleton) return;
            this.scheduleSync();
        });
    }

    active() { return Boolean(this.current); }

    recoveryCode() { return this.current?.code ?? ""; }

    status(): CloudClientStatus {
        const savedMatches = Boolean(this.savedPairing && this.serviceUrl && this.savedPairing.address === this.serviceUrl);
        return {
            phase: this.phase,
            address: this.current?.address,
            serviceUrl: this.serviceUrl,
            error: this.error,
            saved: savedMatches,
            cloud: this.cloudStatus,
        };
    }

    subscribe(listener: () => void) {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }

    private publish(phase: CloudPhase, error?: string) {
        this.phase = phase;
        this.error = error;
        for (const listener of this.listeners) listener();
    }

    private validConnection(candidate: CloudConnection | null | undefined): candidate is CloudConnection {
        if (!candidate) return false;
        try {
            return Boolean(
                normalizeCloudServiceUrl(candidate.address) &&
                candidate.workspace &&
                candidate.id &&
                hexPattern.test(candidate.token) &&
                hexPattern.test(candidate.code) &&
                Number.isSafeInteger(candidate.epoch) &&
                candidate.epoch >= 1,
            );
        } catch {
            return false;
        }
    }

    async restore(autoConnect: boolean) {
        if (!this.serviceUrl) {
            this.publish("idle");
            return;
        }
        const saved = (await this.storage.read<CloudConnection | null>("privateConfig", pairingKey))?.value;
        if (this.validConnection(saved) && saved.address === this.serviceUrl) this.savedPairing = saved;
        const active = (await this.storage.read<CloudConnection | null>("privateConfig", connectionKey))?.value;
        if (autoConnect && this.validConnection(active) && active.address === this.serviceUrl) {
            this.savedPairing ??= active;
            this.connect(active);
        } else {
            this.publish("idle");
        }
    }

    async availability(signal?: AbortSignal): Promise<{ enabled: boolean; limits?: CloudLimits; serviceUrl: string }> {
        if (!this.serviceUrl) return { enabled: false, serviceUrl: "" };
        const result = await callCloud<{ enabled: boolean; limits?: CloudLimits }>(this.serviceUrl, "/availability", "GET", undefined, signal);
        return { ...result, serviceUrl: this.serviceUrl };
    }

    async open(create: boolean, inputCode = "") {
        if (!this.serviceUrl) throw new Error("此版本未配置云服务地址。");
        const code = create ? randomBytes(32).toString("hex") : inputCode.trim().toLowerCase();
        if (!hexPattern.test(code)) throw new Error("请输入完整的工作区恢复码。");
        const recovery = createHash("sha256").update(`infinite-canvas:recovery:v1:${code}`).digest("hex");
        const result = await callCloud<Pick<CloudConnection, "workspace" | "token" | "id" | "epoch">>(
            this.serviceUrl, create ? "/workspaces" : "/devices", "POST", { recovery },
        );
        const connection: CloudConnection = { ...result, address: this.serviceUrl, code };
        await this.useConnection(connection);
        return { code, status: this.status() };
    }

    async reconnectSaved() {
        const saved = this.savedPairing ?? (await this.storage.read<CloudConnection | null>("privateConfig", pairingKey))?.value;
        if (!this.validConnection(saved) || saved.address !== this.serviceUrl) throw new Error("此设备没有已保存的云端配对。");
        await this.useConnection(saved);
        return this.status();
    }

    async restoreExpired() {
        const connection = this.current;
        if (!connection || this.phase !== "expired") throw new Error("当前没有需要恢复的云端工作区。");
        const { epoch } = await callCloud<CloudRemoteStatus>(connection.address, "/restore", "POST", undefined, undefined, connection);
        if (this.current !== connection) throw new Error("同步方式已切换。");
        const restored: CloudConnection = { ...connection, epoch };
        await this.useConnection(restored);
        return this.status();
    }

    async revokeDevice(id: string) {
        const connection = this.current;
        if (!connection) return this.status();
        await callCloud(connection.address, `/devices/${encodeURIComponent(id)}/revoke`, "POST", undefined, undefined, connection);
        if (this.current !== connection) return this.status();
        if (id === connection.id) {
            this.savedPairing = undefined;
            await this.storage.save("privateConfig", pairingKey, null, syncClientId);
            return this.disconnect();
        }
        if (this.cloudStatus) {
            this.cloudStatus = { ...this.cloudStatus, devices: this.cloudStatus.devices.filter((device) => device.id !== id) };
            this.publish(this.phase, this.error);
        }
        return this.status();
    }

    private async useConnection(connection: CloudConnection) {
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
        this.cloudStatus = undefined;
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

    private suspend(phase: "unauthorized" | "expired" | "stale", error: string) {
        this.controller?.abort();
        if (phase !== "expired") {
            this.savedPairing = undefined;
            void this.storage.save("privateConfig", pairingKey, null, syncClientId).catch(() => {});
        }
        this.publish(phase, error);
    }

    private connect(connection: CloudConnection) {
        this.controller?.abort();
        this.current = connection;
        this.cloudStatus = undefined;
        this.controller = new AbortController();
        const { signal } = this.controller;
        this.publish("connecting");
        void this.watch(connection, signal);
    }

    private async watch(connection: CloudConnection, signal: AbortSignal) {
        let known = "";
        let consecutiveFailures = 0;
        let streamController: AbortController | undefined;
        const retry = () => {
            known = "";
            streamController?.abort();
        };
        this.reconnect = retry;

        const applyRemote = (remote: CloudRemoteStatus, triggerSync: boolean) => {
            const previous = JSON.stringify(this.cloudStatus);
            this.cloudStatus = remote;
            if (remote.epoch !== connection.epoch) {
                this.suspend("stale", "云端工作区已恢复到新代际。旧设备队列已暂停，请确认本机数据后重新配对。");
                return false;
            }
            if (remote.expired) {
                this.suspend("expired", "云副本已经过期。可从仍保有数据的设备手动恢复。");
                return false;
            }
            if (previous !== JSON.stringify(remote)) this.publish(this.phase, this.error);
            if (triggerSync || known !== remote.expiresAt) {
                known = remote.expiresAt;
                this.scheduleSync();
            }
            return true;
        };

        try {
            while (!signal.aborted) {
                const stream = new AbortController();
                streamController = stream;
                const requestSignal = AbortSignal.any([signal, stream.signal]);
                let nextDelay = reconnectDelayMs;
                try {
                    const response = await fetch(`${connection.address}/v1/sync/events`, {
                        method: "GET",
                        headers: {
                            Authorization: `Bearer ${connection.token}`,
                            "X-Canvas-Epoch": String(connection.epoch),
                        },
                        signal: requestSignal,
                        redirect: "error",
                    });
                    if (!response.ok) {
                        const detail = await response.json().catch(() => null) as { error?: string } | null;
                        const message = detail?.error || (response.status === 503 ? "云端协同已暂停，修改已保存到本机。" : `云端协同连接失败（${response.status}）。`);
                        if (response.status === 401) {
                            this.suspend("unauthorized", message);
                            return;
                        }
                        if (response.status === 503) {
                            this.publish("offline", message);
                            nextDelay = fallbackPollMs;
                        } else {
                            consecutiveFailures++;
                            this.publish("offline", message);
                            nextDelay = consecutiveFailures > 1 ? fallbackPollMs : reconnectDelayMs;
                        }
                    } else if (!response.body) {
                        const remote = await callCloud<CloudRemoteStatus>(connection.address, "/status", "GET", undefined, signal, connection);
                        if (!applyRemote(remote, false)) return;
                        nextDelay = fallbackPollMs;
                    } else {
                        consecutiveFailures = 0;
                        const reader = response.body.getReader();
                        let stopped = false;
                        let disabled = false;
                        const parser = createParser({
                            onEvent: ({ data }) => {
                                let event: CloudEvent;
                                try { event = JSON.parse(data) as CloudEvent; }
                                catch { return; }
                                if (event.type === "ready") {
                                    if (!applyRemote(event.status, true)) {
                                        stopped = true;
                                        stream.abort();
                                    }
                                    return;
                                }
                                if (event.type === "record" || event.type === "asset") {
                                    if (event.expiresAt && this.cloudStatus) {
                                        this.cloudStatus = { ...this.cloudStatus, expiresAt: event.expiresAt };
                                        known = event.expiresAt;
                                    }
                                    if (event.sourceDevice !== connection.id) this.scheduleSync();
                                    return;
                                }
                                if (event.type === "status") {
                                    void callCloud<CloudRemoteStatus>(connection.address, "/status", "GET", undefined, requestSignal, connection).then((remote) => {
                                        if (!requestSignal.aborted && !applyRemote(remote, false)) {
                                            stopped = true;
                                            stream.abort();
                                        }
                                    }).catch(() => {});
                                    return;
                                }
                                if (event.type === "revoked") {
                                    stopped = true;
                                    this.suspend("unauthorized", "此设备的配对已失效。");
                                    stream.abort();
                                    return;
                                }
                                if (event.type === "stale") {
                                    stopped = true;
                                    this.suspend("stale", "云端工作区已恢复到新代际。旧设备队列已暂停，请确认本机数据后重新配对。");
                                    stream.abort();
                                    return;
                                }
                                if (event.type === "disabled") {
                                    disabled = true;
                                    this.publish("offline", "云端协同已暂停，修改已保存到本机。");
                                    stream.abort();
                                }
                            },
                        });
                        const decoder = new TextDecoder();
                        try {
                            for (;;) {
                                const { done, value } = await reader.read();
                                if (done) break;
                                parser.feed(decoder.decode(value, { stream: true }));
                            }
                        } finally {
                            stream.abort();
                            reader.releaseLock();
                        }
                        if (stopped || signal.aborted) return;
                        if (disabled) {
                            nextDelay = fallbackPollMs;
                        } else {
                            this.publish("offline");
                            nextDelay = reconnectDelayMs;
                        }
                    }
                } catch (error) {
                    stream.abort();
                    if (signal.aborted) return;
                    consecutiveFailures++;
                    if (consecutiveFailures > 1) {
                        try {
                            const remote = await callCloud<CloudRemoteStatus>(connection.address, "/status", "GET", undefined, signal, connection);
                            if (!applyRemote(remote, false)) return;
                        } catch (pollError) {
                            if (signal.aborted) return;
                            if (pollError instanceof CloudSyncError && pollError.status === 401) {
                                this.suspend("unauthorized", pollError.message);
                                return;
                            }
                            this.publish("offline", pollError instanceof Error ? pollError.message : undefined);
                        }
                        nextDelay = fallbackPollMs;
                    } else {
                        this.publish("offline", error instanceof Error ? error.message : undefined);
                        nextDelay = reconnectDelayMs;
                    }
                } finally {
                    if (streamController === stream) streamController = undefined;
                }
                await waitDelay(signal, nextDelay);
            }
        } finally {
            if (this.reconnect === retry) this.reconnect = undefined;
        }
    }

    private scheduleSync() {
        this.pending = true;
        if (this.syncing || !this.current || !this.controller || this.controller.signal.aborted) return;
        if (this.phase === "expired" || this.phase === "stale" || this.phase === "unauthorized") return;
        const connection = this.current;
        const { signal } = this.controller;
        this.syncing = true;
        const run = async () => {
            while (this.pending && !signal.aborted) {
                this.pending = false;
                await this.enqueue(() => this.reconcile(connection, signal));
                if (!signal.aborted) this.publish("online");
            }
        };
        void run().catch((error) => {
            if (signal.aborted) return;
            this.pending = false;
            const reason = error instanceof Error ? error.message : "";
            logger.warn("本地服务云端协同同步失败", { address: connection.address, error: reason });
            if (error instanceof CloudSyncError && error.status === 410) {
                this.suspend("expired", reason);
            } else if (error instanceof CloudSyncError && error.status === 401) {
                this.suspend("unauthorized", reason);
            } else if (error instanceof CloudSyncError && (error.status === 507 || error.status === 413 || error.status === 503)) {
                this.publish("offline", reason);
            } else {
                this.publish("offline", reason || "有记录暂未同步，修改已保存在此设备。");
            }
        }).finally(() => {
            this.syncing = false;
            if (this.pending && !signal.aborted) this.scheduleSync();
        });
    }

    private enqueue(fn: () => Promise<void>) {
        const run = this.syncQueue.then(fn);
        this.syncQueue = run.catch(() => {});
        return run;
    }

    private async localEntries() {
        const entries = new Map<string, Entry>();
        const add = (collection: LanSyncCollection, key: string, value: unknown) => {
            const entry = { collection, key, value: portableLanValue(collection, key, value) };
            entries.set(JSON.stringify([collection, key]), entry);
        };
        for (const collection of lanSyncCollections) {
            const name = lanStorageCollection(collection);
            const singleton = lanSingletonKeys[collection];
            if (singleton) {
                const row = await this.storage.read(name, singleton);
                if (row && row.value !== null) add(collection, singleton, row.value);
            } else {
                for (const row of await this.storage.list(name)) {
                    if (row.value !== null) add(collection, row.key, row.value);
                }
            }
        }
        return entries;
    }

    private async transferAsset(connection: CloudConnection, keys: ReturnType<typeof deriveKeys>, target: LanSyncMedia, direction: "push" | "pull", signal: AbortSignal) {
        const context = createHmac("sha256", keys.slotKey).update(JSON.stringify(["asset", target.collection, target.key])).digest("hex");
        const route = `/assets/${context}`;
        const existing = await this.storage.openAsset(target.collection, target.key);
        if (direction === "pull") {
            if (existing) {
                await existing.handle.close();
                return;
            }
            const remote = await callCloud<{ url: string; bytes: number; mime: string }>(connection.address, route, "GET", undefined, signal, connection);
            const tempDir = path.join(this.storage.directory, "private", "cloud-transfer");
            await mkdir(tempDir, { recursive: true, mode: 0o700 });
            const encryptedTemp = path.join(tempDir, `${randomUUID()}.enc`);
            const plainTemp = path.join(tempDir, `${randomUUID()}.bin`);
            try {
                await downloadEncryptedFile(remote.url, encryptedTemp, remote.bytes, signal);
                await cryptDiskFile(encryptedTemp, plainTemp, remote.bytes, keys.mediaKey, context, false, signal);
                await this.storage.saveLanAsset(target.collection, target.key, createReadStream(plainTemp), remote.mime || "application/octet-stream", syncClientId);
            } finally {
                await rm(encryptedTemp, { force: true }).catch(() => {});
                await rm(plainTemp, { force: true }).catch(() => {});
            }
            return;
        }
        if (!existing) {
            await callCloud(connection.address, route, "GET", undefined, signal, connection);
            return;
        }
        const tempDir = path.join(this.storage.directory, "private", "cloud-transfer");
        await mkdir(tempDir, { recursive: true, mode: 0o700 });
        const sourceTemp = path.join(tempDir, `${randomUUID()}.src`);
        const encryptedTemp = path.join(tempDir, `${randomUUID()}.enc`);
        try {
            const { size } = await existing.handle.stat();
            const mime = (existing.mime || "application/octet-stream").split(";")[0].trim().toLowerCase();
            const encryptedSize = cloudCipherBytes(size);
            const lease = await callCloud<{ ready?: boolean; id: string; url: string }>(
                connection.address, route, "POST", { bytes: encryptedSize, plaintextBytes: size, mime }, signal, connection,
            );
            if (lease.ready) return;
            await pipeline(existing.handle.createReadStream({ autoClose: false }), createWriteStream(sourceTemp, { mode: 0o600 }));
            await cryptDiskFile(sourceTemp, encryptedTemp, size, keys.mediaKey, context, true, signal);
            await uploadEncryptedFile(lease.url, encryptedTemp, encryptedSize, signal);
            await callCloud(connection.address, `/uploads/${lease.id}/commit`, "POST", undefined, signal, connection);
        } finally {
            await existing.handle.close();
            await rm(sourceTemp, { force: true }).catch(() => {});
            await rm(encryptedTemp, { force: true }).catch(() => {});
        }
    }

    private async reconcile(connection: CloudConnection, signal: AbortSignal) {
        signal.throwIfAborted();
        if (this.phase === "connecting") this.publish("syncing");
        const keys = deriveKeys(connection);
        const slotFor = (collection: LanSyncCollection, key: string) =>
            createHmac("sha256", keys.slotKey).update(JSON.stringify(["record", collection, key])).digest("hex");

        const getRecord = async (slot: string): Promise<LanSyncRow> => {
            const result = await callCloud<{ revision: string; cipher: string }>(connection.address, `/records/${slot}`, "GET", undefined, signal, connection);
            const raw = Buffer.from(result.cipher, "base64url");
            const iv = raw.subarray(0, 12);
            const tag = raw.subarray(raw.length - 16);
            const body = raw.subarray(12, raw.length - 16);
            const decipher = createDecipheriv("aes-256-gcm", keys.recordKey, iv);
            decipher.setAAD(Buffer.from(slot, "utf8"));
            decipher.setAuthTag(tag);
            const plain = Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
            const value = JSON.parse(plain) as Entry;
            if (!lanSyncCollectionSchema.safeParse(value.collection).success || typeof value.key !== "string" || slotFor(value.collection, value.key) !== slot) {
                throw new Error("云端记录完整性验证失败。");
            }
            return { ...value, revision: result.revision };
        };

        const putRecord = async (slot: string, entry: Entry, revision: string | null): Promise<LanSyncRow> => {
            const iv = randomBytes(12);
            const cipher = createCipheriv("aes-256-gcm", keys.recordKey, iv);
            cipher.setAAD(Buffer.from(slot, "utf8"));
            const encrypted = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(entry), "utf8")), cipher.final()]);
            const payload = Buffer.concat([iv, encrypted, cipher.getAuthTag()]).toString("base64url");
            const next = await callCloud<{ revision: string }>(connection.address, `/records/${slot}`, "PUT", { revision, cipher: payload }, signal, connection);
            return { ...entry, revision: next.revision };
        };

        const baseStorageKey = `${baselinePrefix}${connection.workspace}-${connection.epoch}`;
        const [local, manifest, savedBaselines] = await Promise.all([
            this.localEntries(),
            callCloud<Manifest>(connection.address, "/records", "GET", undefined, signal, connection),
            this.storage.read<Record<string, LanSyncRow>>("privateConfig", baseStorageKey).then((row) => row?.value ?? {}),
        ]);
        const baselines: Record<string, LanSyncRow> = { ...savedBaselines };
        let baselineDirty = false;
        const indexed = new Map(manifest.map((row) => [row.slot, row.revision]));
        const entries = new Map<string, Entry>();
        for (const entry of local.values()) entries.set(slotFor(entry.collection, entry.key), entry);
        for (const [slot, baseline] of Object.entries(baselines)) {
            if (!entries.has(slot)) entries.set(slot, { collection: baseline.collection, key: baseline.key, value: null });
        }
        for (const slot of indexed.keys()) {
            if (entries.has(slot)) continue;
            const remote = await getRecord(slot);
            entries.set(slot, { collection: remote.collection, key: remote.key, value: null });
        }

        const transferred = new Set<string>();
        const syncFiles = async (collection: LanSyncCollection, value: unknown, direction: "push" | "pull") => {
            for (const target of lanMediaReferences(collection, value)) {
                const id = JSON.stringify([direction, target.collection, target.key]);
                if (transferred.has(id)) continue;
                await this.transferAsset(connection, keys, target, direction, signal);
                transferred.add(id);
            }
        };

        try {
            for (const collection of lanSyncCollections) {
                for (const [slot, entry] of entries) {
                    if (entry.collection !== collection) continue;
                    signal.throwIfAborted();
                    const baseline = baselines[slot];
                    const revision = indexed.get(slot);
                    if (revision === baseline?.revision && sameLanRecord(collection, entry.value, baseline?.value ?? null)) continue;
                    const remote = revision ? (revision === baseline?.revision ? baseline : await getRecord(slot)) : undefined;
                    const merged = mergeLanValue(collection, baseline?.value ?? null, entry.value, remote?.value ?? null);
                    let received = remote;
                    if (!sameLanRecord(collection, merged, remote?.value ?? null)) {
                        await syncFiles(collection, merged, "push");
                        received = await putRecord(slot, { ...entry, value: merged }, remote?.revision ?? null);
                    }
                    if (!received) continue;
                    await syncFiles(collection, received.value, "pull");
                    signal.throwIfAborted();
                    const { needsPush } = await this.storage.applyLanSyncRecord(collection, entry.key, entry.value, received.value, syncClientId);
                    baselines[slot] = received;
                    baselineDirty = true;
                    if (needsPush) this.pending = true;
                }
            }
        } finally {
            if (baselineDirty) {
                await this.storage.save("privateConfig", baseStorageKey, baselines, syncClientId).catch((error) => {
                    logger.warn("保存云端协同同步基线失败", { error });
                });
            }
        }
    }
}
