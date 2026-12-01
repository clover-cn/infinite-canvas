import localforage from "localforage";
import { createParser } from "eventsource-parser";
import type { StorageAdapter, StorageCollection } from "@infinite-canvas/shared/storage";
import { assetLibraryKey } from "@infinite-canvas/shared/sync-records";
import { lanMediaReferences, lanSingletonKeys, lanSyncCollections, mergeLanValue, portableLanValue, retainLanLocalFields, sameLanRecord,
    type LanSyncCollection, type LanSyncMedia, type LanSyncRow } from "@infinite-canvas/shared/lan-sync";
import type { ModelChannel } from "@infinite-canvas/shared/channels";
import { callScriptDirectoryKey } from "@infinite-canvas/shared/models";
import { appDatabase } from "@workbench/utils/indexed-db";
import type { ChannelAdapter } from "../channels/runtime";
import { network, type NativeTransfer } from "../network/runtime";
import { importNativeMedia, nativeMediaInfo } from "./mobile-media";
import { isNativeWorkbench } from "../workbench-device";
import { nanoid } from "nanoid";
import { receiveWorkspaceRun, receiveWorkspaceRuns, setLanRunTransport, type WorkspaceRun } from "../lan-workspace";

type Connection = { address: string; fingerprint: string; workspace: string; token: string; id: string };
type Status = { address?: string; phase: "idle" | "connecting" | "online" | "offline" | "unauthorized"; error?: string };
type ManifestRow = Pick<LanSyncRow, "collection" | "key" | "revision">;
type Entry = Pick<LanSyncRow, "collection" | "key" | "value">;
const directory = localforage.createInstance({ name: appDatabase + "-lan", storeName: "sync", driver: localforage.INDEXEDDB });
const basePath = "/api/lan/sync";
const tabId = nanoid();
const observers = new Set<() => void>();
let status: Status = { phase: "idle" };
let current: Connection | undefined;
let controller: AbortController | undefined;
let useStorage: StorageAdapter | undefined;
let change: () => void = () => {};
let reconnect: (() => void) | undefined;
let syncConversation: ((connection: Connection, signal: AbortSignal, id: string) => Promise<void>) | undefined;

export function getLanSyncStatus() { return status; }
export function subscribeLanSyncStatus(listener: () => void) {
    observers.add(listener);
    return () => { observers.delete(listener); };
}

function publish(phase: Status["phase"], error?: string) {
    status = { address: current?.address, phase, error };
    observers.forEach((listener) => listener());
}

function request(target: Pick<Connection, "address" | "fingerprint"> & { token?: string }, path: string, init: RequestInit = {}, transfer?: NativeTransfer) {
    const headers = new Headers(init.headers);
    if (target.token) headers.set("Authorization", "Bearer " + target.token);
    const url = target.address + basePath + path;
    if (isNativeWorkbench() && network.request) return network.request(url, { ...init, headers }, "lan-sync", { ...transfer, lanFingerprint: target.fingerprint });
    return fetch(url, { ...init, headers, credentials: "omit", redirect: "error" });
}

function check(response: Response) {
    if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new Error(response.status === 401 ? "LAN_UNAUTHORIZED" : `LAN_HTTP_${response.status}`);
    }
    return response;
}

function lanAddress(address: string) {
    let url: URL;
    try { url = new URL(address.trim()); }
    catch { throw new Error("请输入主机的局域网 HTTPS 地址。"); }
    if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
        !/^(\d{1,3}\.){3}\d{1,3}$/.test(url.hostname) ||
        !/^(10\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.)/.test(url.hostname)) throw new Error("请输入主机的局域网 HTTPS 地址。");
    return url.origin;
}

export async function pairLanSync(address: string, code: string, fingerprint = "") {
    const target = { address: lanAddress(address), fingerprint: fingerprint.replace(/:/g, "").trim().toLowerCase() };
    if (isNativeWorkbench() && !/^[0-9a-f]{64}$/.test(target.fingerprint)) throw new Error("证书指纹格式无效。");
    let response: Response;
    try {
        response = await request(target, "/pair", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ code: code.trim(), name: isNativeWorkbench() ? "移动工作台" : "Web 工作台" }),
        });
    } catch (error) {
        switch (isNativeWorkbench() && error instanceof TypeError ? error.cause : undefined) {
            case "lan-connection": throw new Error("无法连接局域网主机，请检查 Wi-Fi、共享地址和主机端口。");
            case "lan-certificate-time": throw new Error("主机证书尚未生效或已过期，请检查 Android 设备与主机的日期和时间。");
            case "lan-certificate-fingerprint": throw new Error("主机证书指纹不匹配，请重新扫描主机上的配对二维码或核对指纹。");
        }
        throw new Error(isNativeWorkbench() ? "无法验证主机，请检查共享地址、证书指纹和网络。" : "无法连接主机，请确认浏览器已信任该 HTTPS 地址并允许访问局域网。");
    }
    if (!response.ok) throw new Error("配对失败，请核对配对码。");
    const paired = await response.json() as Pick<Connection, "token" | "id" | "workspace">;
    if (isNativeWorkbench() && paired.workspace !== target.fingerprint) throw new Error("主机证书与配对信息不一致。");
    await useLanSyncConnection({ ...target, ...paired });
}

export async function useLanSyncConnection(connection: Connection) {
    if (!/^[0-9a-f]{64}$/.test(connection.token) || !connection.workspace || !connection.id) {
        throw new Error("配对回执无效，请重新配对。");
    }
    const target = { ...connection, address: lanAddress(connection.address) };
    await directory.setItem("connection", target);
    connect(target);
}

export async function disconnectLanSync() {
    await directory.removeItem("connection");
    controller?.abort();
    setLanRunTransport();
    current = undefined;
    publish("idle");
}

export async function resumeLanSync() {
    const saved = await directory.getItem<Connection>("connection");
    if (saved) connect({ ...saved, address: lanAddress(saved.address) });
}

function connect(connection: Connection) {
    controller?.abort();
    setLanRunTransport();
    current = connection;
    controller = new AbortController();
    const { signal } = controller;
    publish("connecting");
    void watch(connection, signal);
}

function waitForReconnect(signal: AbortSignal) {
    return new Promise<void>((resolve) => {
        const retry = setTimeout(stop, 3000);
        function stop() {
            clearTimeout(retry);
            signal.removeEventListener("abort", stop);
            resolve();
        }
        signal.addEventListener("abort", stop, { once: true });
        if (signal.aborted) stop();
    });
}

async function watch(connection: Connection, signal: AbortSignal) {
    for (; !signal.aborted; await waitForReconnect(signal)) {
        const stream = new AbortController();
        const retry = () => stream.abort();
        reconnect = retry;
        const requestSignal = AbortSignal.any([signal, stream.signal]);
        let streaming = false;
        try {
            const response = await request(connection, "/events", { signal: requestSignal, headers: { "x-canvas-client-id": tabId } });
            if (response.status === 501) {
                await response.body?.cancel().catch(() => {});
                const snapshot = check(await request(connection, "/runs", { signal: requestSignal }));
                receiveWorkspaceRuns(await snapshot.json() as WorkspaceRun[]);
                change();
                continue;
            }
            check(response);
            if (!response.body) throw new Error("LAN_EVENT_STREAM_UNAVAILABLE");
            const reader = response.body.getReader();
            const parser = createParser({ onEvent: ({ data }) => {
                const event = JSON.parse(data) as { type: "ready"; runs: WorkspaceRun[] } | { type: "run"; run: WorkspaceRun } | { type: "record" };
                if (event.type === "ready") receiveWorkspaceRuns(event.runs);
                else if (event.type === "run") receiveWorkspaceRun(event.run);
                else change();
            } });
            streaming = true;
            setLanRunTransport(async (path, body) => {
                const id = "id" in body && typeof body.id === "string" ? body.id : undefined;
                const syncThread = () => id && syncConversation?.(connection, requestSignal, id).catch(() => { change(); });
                if (path === "/turn/finish") await syncThread();
                const response = await request(connection, path, { method: "POST", signal: requestSignal,
                    headers: { "content-type": "application/json", "x-canvas-client-id": tabId }, body: JSON.stringify(body) });
                if (path === "/turn" && response.ok) await syncThread();
                return response;
            });
            change();
            const decoder = new TextDecoder();
            try {
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    parser.feed(decoder.decode(value, { stream: true }));
                }
            } finally { stream.abort(); reader.releaseLock(); }
            if (!signal.aborted) publish("offline");
        } catch (error) {
            stream.abort();
            if (signal.aborted) return;
            if (error instanceof Error && error.message === "LAN_UNAUTHORIZED") { publish("unauthorized"); return; }
            publish("offline");
        } finally {
            if (reconnect === retry) {
                reconnect = undefined;
                if (!signal.aborted && streaming) setLanRunTransport();
            }
        }
    }
}

function recordPath({ collection, key }: Pick<Entry, "collection" | "key">) {
    return "/records/" + collection + "/" + encodeURIComponent(key);
}

function entryId({ collection, key }: Pick<Entry, "collection" | "key">) { return JSON.stringify([collection, key]); }

async function transferMedia(base: StorageAdapter, connection: Connection, entry: Entry, direction: "push" | "pull", signal: AbortSignal, seen: Set<string>) {
    for (const target of lanMediaReferences(entry.collection, entry.value)) {
        const id = JSON.stringify([direction, target.collection, target.key]);
        if (seen.has(id)) continue;
        const route = "/media/" + target.collection + "/" + encodeURIComponent(target.key);
        const destination = base[target.collection];
        if (direction === "push") {
            const present = await request(connection, route, { method: "HEAD", signal });
            await present.body?.cancel().catch(() => {});
            if (present.status === 404) await uploadMedia(destination, connection, target, route, signal);
            else check(present);
        } else {
            const native = isNativeWorkbench();
            if (native && await nativeMediaInfo(target.collection, target.key, signal) || await destination.getItem(target.key) !== null) {
                seen.add(id);
                continue;
            }
            const response = await request(connection, route, { signal }, native ? { destination: target } : undefined);
            if (response.status === 404) { await response.body?.cancel().catch(() => {}); continue; }
            check(response);
            if (!native) await destination.setItem(target.key, await response.blob());
            else if (response.headers.get("x-canvas-native-stored") !== "1") {
                await destination.setItem(target.key, await response.blob());
            } else await response.body?.cancel();
        }
        seen.add(id);
    }
}

async function uploadMedia(storage: StorageCollection, connection: Connection, target: LanSyncMedia, route: string, signal: AbortSignal) {
    const headers = new Headers({ "x-canvas-client-id": connection.id });
    const native = isNativeWorkbench();
    let info = native ? await nativeMediaInfo(target.collection, target.key, signal) : null;
    const blob = info ? null : await storage.getItem<Blob>(target.key);
    if (!info && !blob) return;
    if (native && !info && blob) {
        await importNativeMedia(target.collection, target.key, blob, signal);
        info = await nativeMediaInfo(target.collection, target.key, signal);
        if (!info) throw new Error("LAN_MEDIA_UNAVAILABLE");
    }
    headers.set("content-type", info?.mimeType || blob?.type || "application/octet-stream");
    check(await request(connection, route, { method: "PUT", headers, signal, body: native ? undefined : blob },
        native ? { parts: [{ file: target }] } : undefined));
}

export function withLanSync(base: StorageAdapter, baseChannels: ChannelAdapter) {
    if (useStorage) throw new Error("LAN_SYNC_ALREADY_INITIALIZED");
    let writes = Promise.resolve<unknown>(undefined);
    let syncQueue = Promise.resolve();
    let syncing = false;
    let pending = false;
    const incoming = new Map<LanSyncCollection, Set<(key: string | null) => void>>();
    const channelListeners = new Set<() => void>();
    incoming.set("channels", channelListeners);
    let channelSnapshot: ModelChannel[] | null = null;

    function queue<T>(fn: () => Promise<T>): Promise<T> {
        const result = writes.then(fn);
        writes = result.catch(() => {});
        return result;
    }

    function notify(collection: LanSyncCollection, key: string) {
        const storageKey = collection === "library" ? assetLibraryKey : collection === "scripts" ? callScriptDirectoryKey : key;
        incoming.get(collection)?.forEach((listener) => listener(storageKey));
    }

    async function read(collection: LanSyncCollection, key: string) {
        if (collection === "channels") return baseChannels.load();
        if (collection !== "library" && collection !== "scripts") return base[collection].getItem(key);
        const json = await base.state.getItem<string>(collection === "scripts" ? callScriptDirectoryKey : assetLibraryKey);
        return json === null ? null : JSON.parse(json);
    }

    async function write(entry: Entry, raw: unknown) {
        const { collection, key } = entry;
        if (collection === "channels") await baseChannels.save((raw ?? []) as ModelChannel[]);
        else if (collection === "library" || collection === "scripts") {
            const storageKey = collection === "scripts" ? callScriptDirectoryKey : assetLibraryKey;
            if (raw === null) await base.state.removeItem(storageKey);
            else await base.state.setItem(storageKey, JSON.stringify(raw));
        } else if (raw === null) await base[collection].removeItem(key);
        else await base[collection].setItem(key, raw);
        notify(entry.collection, entry.key);
    }

    async function localEntries() {
        const entries = new Map<string, Entry>();
        function add(collection: LanSyncCollection, key: string, value: unknown) {
            const entry = { collection, key, value: portableLanValue(collection, key, value) };
            entries.set(entryId(entry), entry);
        }
        for (const collection of lanSyncCollections) {
            if (collection === "library" || collection === "scripts" || collection === "channels") {
                const key = lanSingletonKeys[collection]!;
                const value = await read(collection, key);
                if (value !== null) add(collection, key, value);
            } else await base[collection].iterate<unknown, void>((value, key) => { add(collection, key, value); });
        }
        return entries;
    }

    async function reconcile(connection: Connection, signal: AbortSignal, only?: Pick<Entry, "collection" | "key">) {
        const prefix = "base:" + connection.workspace + ":";
        const [local, remote, bases] = await Promise.all([
            queue(async () => {
                if (!only) return localEntries();
                const value = portableLanValue(only.collection, only.key, await read(only.collection, only.key));
                return new Map([[entryId(only), { ...only, value }]]);
            }),
            (async (): Promise<ManifestRow[]> => {
                if (!only) return check(await request(connection, "/records", { signal })).json();
                const response = await request(connection, recordPath(only), { signal });
                if (response.status === 404) { await response.body?.cancel().catch(() => {}); return []; }
                return [await check(response).json()];
            })(),
            only ? [] : directory.keys().then((keys) => keys.filter((key) => key.startsWith(prefix))),
        ]);
        const byId = new Map(remote.map((row) => [entryId(row), row]));
        const ids = new Set([...local.keys(), ...byId.keys(), ...bases.map((key) => key.slice(prefix.length))]);
        const media = new Set<string>();
        for (const collection of lanSyncCollections) {
            for (const id of ids) {
                signal.throwIfAborted();
                const [domain, key] = JSON.parse(id) as [LanSyncCollection, string];
                if (domain !== collection) continue;
                const entry = local.get(id) ?? { collection, key, value: null };
                const baseline = await directory.getItem<LanSyncRow>(prefix + id);
                const host = byId.get(id);
                const changed = !sameLanRecord(collection, baseline?.value ?? null, entry.value);
                if (!changed && (baseline?.revision ?? "") === (host?.revision ?? "")) continue;
                let received: LanSyncRow;
                if (changed) {
                    await transferMedia(base, connection, entry, "push", signal, media);
                    const response = await request(connection, recordPath(entry), { method: "PUT", signal,
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify({ base: baseline?.value ?? null, value: entry.value, clientId: connection.id }),
                    });
                    received = await check(response).json();
                } else if (host) {
                    const response = await request(connection, recordPath(entry), { signal });
                    received = await check(response).json();
                } else received = { ...entry, value: null, revision: "" };
                await transferMedia(base, connection, received, "pull", signal, media);
                await queue(async () => {
                    signal.throwIfAborted();
                    const raw = await read(collection, key), modified = portableLanValue(collection, key, raw);
                    const merged = mergeLanValue(collection, entry.value, modified, received.value);
                    if (!sameLanRecord(collection, modified, merged)) await write(received, retainLanLocalFields(collection, merged, raw));
                    await directory.setItem(prefix + id, received);
                    if (!sameLanRecord(collection, merged, received.value)) pending = true;
                });
            }
        }
    }

    function synchronize(connection: Connection, signal: AbortSignal, only?: Pick<Entry, "collection" | "key">) {
        const run = syncQueue.then(() => {
            signal.throwIfAborted();
            const apply = () => reconcile(connection, signal, only);
            return navigator.locks ? navigator.locks.request("infinite-canvas-lan-sync", { signal }, apply) : apply();
        });
        syncQueue = run.catch(() => {});
        return run;
    }

    syncConversation = (connection, signal, key) => synchronize(connection, signal, { collection: "agentRecords", key });

    change = () => {
        pending = true;
        if (syncing || !current || !controller || controller.signal.aborted) return;
        const connection = current, { signal } = controller;
        syncing = true;
        const run = async () => {
            while (pending && !signal.aborted) {
                pending = false;
                await synchronize(connection, signal);
                if (!signal.aborted) publish("online");
            }
        };
        void run().catch((error) => {
            if (!signal.aborted) {
                pending = false;
                const reason = error instanceof Error ? error.message : "";
                if (!/^LAN_HTTP_4/.test(reason)) reconnect?.();
                publish(reason === "LAN_UNAUTHORIZED" ? "unauthorized" : "offline",
                    /^LAN_HTTP_[45]/.test(reason) ? "有记录暂未同步，修改已保存在此设备。" : undefined);
            }
        }).finally(() => {
            syncing = false;
            if (pending) change();
        });
    };

    function localWrite<T>(fn: () => Promise<T>) {
        return queue(fn).then((value) => { if (current) change(); return value; });
    }

    function wrapped(storage: StorageCollection, ...collections: LanSyncCollection[]): StorageCollection {
        const callbacks = new Set<(key: string | null) => void>();
        for (const collection of collections) incoming.set(collection, callbacks);
        return {
            getItem: storage.getItem.bind(storage), iterate: storage.iterate.bind(storage),
            setItem: (key, value) => localWrite(() => storage.setItem(key, value)),
            removeItem: (key) => localWrite(() => storage.removeItem(key)),
            clear: () => localWrite(() => storage.clear()),
            subscribe(listener) { callbacks.add(listener); return () => { callbacks.delete(listener); }; },
        };
    }

    const state = wrapped(base.state, "library", "scripts");
    let scriptSnapshot: string | null = null;
    const portableScripts = (json: string | null) => portableLanValue("scripts", "state", json === null ? null : JSON.parse(json));
    useStorage = {
        ...base,
        projects: { ...base.projects, ...wrapped(base.projects, "projects") },
        state: {
            ...state,
            async getItem<T>(key: string) {
                if (key !== callScriptDirectoryKey) return state.getItem<T>(key);
                return queue(async () => {
                    const saved = await state.getItem<string>(key);
                    scriptSnapshot = saved;
                    return saved as T | null;
                });
            },
            setItem<T>(key: string, value: T) {
                if (key !== callScriptDirectoryKey || typeof value !== "string") return state.setItem(key, value);
                const expected = scriptSnapshot;
                return localWrite(async () => {
                    const current = await base.state.getItem<string>(key);
                    const merged = mergeLanValue("scripts", portableScripts(expected), portableScripts(value), portableScripts(current));
                    const json = JSON.stringify(retainLanLocalFields("scripts", merged, JSON.parse(value)));
                    scriptSnapshot = await base.state.setItem(key, json);
                    return json as T;
                });
            },
        },
        chats: { ...base.chats, ...wrapped(base.chats, "chats"),
            compareSync: (expected, next) => localWrite(() => base.chats.compareSync(expected, next)),
            deleteThread: (id, projectId, updatedAt) => localWrite(() => base.chats.deleteThread(id, projectId, updatedAt)),
        },
        agentRecords: wrapped(base.agentRecords, "agentRecords"),
        imageRecords: wrapped(base.imageRecords, "imageRecords"),
        videoRecords: wrapped(base.videoRecords, "videoRecords"),
        audioRecords: wrapped(base.audioRecords, "audioRecords"),
        editAssetLibrary: (edits) => localWrite(() => base.editAssetLibrary(edits)),
        installArchive: (install, preferences) => localWrite(() => base.installArchive(install, preferences)),
    };
    const channels: ChannelAdapter = {
        ...baseChannels,
        load: () => queue(async () => channelSnapshot = await baseChannels.load()),
        save(value) {
            const expected = channelSnapshot;
            return localWrite(async () => {
                const current = await baseChannels.load();
                const merged = mergeLanValue("channels", expected, value, current) as ModelChannel[];
                return channelSnapshot = await baseChannels.save(merged);
            });
        },
        subscribe(listener) { channelListeners.add(listener); return () => { channelListeners.delete(listener); }; },
    };
    return { storage: useStorage, channels };
}
