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
import { cloudServerAddress, setCloudUsageSyncEnabled } from "../cloud-runtime";
import { CloudSyncError, createCloudClient, pairCloud, type CloudConnection, type CloudStatus } from "../cloud-collaboration";

type LanConnection = { kind?: "lan"; address: string; fingerprint: string; workspace: string; token: string; id: string };
type Connection = LanConnection | CloudConnection;
export type LocalLanState = {
    sharing: boolean;
    hostAddress?: string;
    client: { phase: "idle" | "connecting" | "online" | "offline" | "unauthorized"; address?: string; error?: string; saved: boolean };
};
type Status = {
    kind?: "lan" | "cloud";
    address?: string;
    phase: "idle" | "connecting" | "online" | "offline" | "unauthorized" | "expired" | "stale";
    error?: string;
    cloud?: CloudStatus;
    hostSharing?: boolean;
    hostAddress?: string;
    savedLan?: boolean;
};
type ManifestRow = Pick<LanSyncRow, "collection" | "key" | "revision">;
type Entry = Pick<LanSyncRow, "collection" | "key" | "value">;
const directory = localforage.createInstance({ name: appDatabase + "-lan", storeName: "sync", driver: localforage.INDEXEDDB });
const basePath = "/api/lan/sync";
const tabId = nanoid();
const observers = new Set<() => void>();
let status: Status = { phase: "idle" };
let localMode = false;
let current: Connection | undefined;
let controller: AbortController | undefined;
let useStorage: StorageAdapter | undefined;
let change: () => void = () => {};
let reconnect: (() => void) | undefined;
let syncConversation: ((connection: LanConnection, signal: AbortSignal, id: string) => Promise<void>) | undefined;
let cloudSession: Promise<Awaited<ReturnType<typeof createCloudClient>>> | undefined;
let cloudStatus: CloudStatus | undefined;

export function getLanSyncStatus() { return status; }
export function subscribeLanSyncStatus(listener: () => void) {
    observers.add(listener);
    return () => { observers.delete(listener); };
}

/** 启用本地服务代理模式，由本机服务端执行局域网客户端同步并与主机共享互斥。 */
export function enableLocalLanSync() {
    localMode = true;
}

/** 接收本地服务通过 WebSocket 或 HTTP 返回的最新局域网共享与客户端同步状态。 */
export function receiveLocalLanState(state: LocalLanState) {
    localMode = true;
    const active = state.client.phase !== "idle" || Boolean(state.client.address);
    const next: Status = {
        kind: active ? "lan" : undefined,
        address: state.client.address,
        phase: state.client.phase,
        error: state.client.error,
        hostSharing: state.sharing,
        hostAddress: state.hostAddress,
        savedLan: state.client.saved,
    };
    if (
        status.kind === next.kind &&
        status.address === next.address &&
        status.phase === next.phase &&
        status.error === next.error &&
        status.hostSharing === next.hostSharing &&
        status.hostAddress === next.hostAddress &&
        status.savedLan === next.savedLan
    ) return;
    status = next;
    observers.forEach((listener) => listener());
}

async function requestLocalLan(path: string, init?: RequestInit) {
    const response = await fetch("/api/lan/client" + path, init);
    const data = await response.json().catch(() => null) as (LocalLanState & { message?: string }) | null;
    if (!response.ok) throw new Error(data?.message || "操作失败，请重试。");
    if (data) receiveLocalLanState(data);
    return data as LocalLanState;
}

export function refreshLocalLanState() {
    return requestLocalLan("", { cache: "no-store" });
}

function publish(phase: Status["phase"], error?: string) {
    status = { kind: current ? current.kind ?? "lan" : undefined, address: current?.address, phase, error, cloud: cloudStatus };
    observers.forEach((listener) => listener());
}

function request(target: Pick<LanConnection, "address" | "fingerprint"> & { token?: string }, path: string, init: RequestInit = {}, transfer?: NativeTransfer) {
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
    if (localMode) {
        await requestLocalLan("/pair", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ address, code, fingerprint }),
        });
        return;
    }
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

export async function useLanSyncConnection(connection: LanConnection) {
    if (!/^[0-9a-f]{64}$/.test(connection.token) || !connection.workspace || !connection.id) {
        throw new Error("配对回执无效，请重新配对。");
    }
    const target = { ...connection, address: lanAddress(connection.address) };
    await directory.setItem("lan-pairing", target);
    await directory.setItem("connection", target);
    connect(target);
}

export async function disconnectLanSync() {
    if (localMode) {
        await requestLocalLan("", { method: "DELETE" });
        return;
    }
    await directory.removeItem("connection");
    controller?.abort();
    setLanRunTransport();
    current = undefined;
    cloudStatus = undefined;
    cloudSession = undefined;
    setCloudUsageSyncEnabled(false);
    publish("idle");
}

export async function resumeLanSync() {
    const saved = await directory.getItem<Connection>("connection");
    if (saved && saved.kind !== "cloud") {
        const target = { ...saved, address: lanAddress(saved.address) };
        await directory.setItem("lan-pairing", target);
        connect(target);
    }
}

export async function resumeCloudSync() {
    const saved = await directory.getItem<Connection>("connection");
    if (saved?.kind === "cloud" && saved.address === cloudServerAddress()) connect(saved);
}

export async function openCloudSync(create: boolean, code?: string) {
    const connection = await pairCloud(create, code);
    await directory.setItem("cloud-pairing", connection);
    await directory.setItem("connection", connection);
    connect(connection);
    return connection.code;
}

export async function restoreCloudSync() {
    const connection = current;
    if (connection?.kind !== "cloud" || !cloudSession || status.phase !== "expired") throw new Error("当前没有需要恢复的云端工作区。");
    const { epoch } = await (await cloudSession).restore();
    if (current !== connection) throw new Error("同步方式已切换。");
    const restored = { ...connection, epoch };
    await directory.setItem("cloud-pairing", restored);
    await directory.setItem("connection", restored);
    connect(restored);
}

export async function revokeCloudDevice(id: string) {
    const connection = current;
    if (connection?.kind !== "cloud" || !cloudSession) return;
    await (await cloudSession).revoke(id);
    if (current !== connection) return;
    if (id === connection.id) {
        await directory.removeItem("cloud-pairing");
        await disconnectLanSync();
    }
    else if (cloudStatus) {
        cloudStatus = { ...cloudStatus, devices: cloudStatus.devices.filter((device) => device.id !== id) };
        publish(status.phase, status.error);
    }
}

export function currentCloudRecoveryCode() {
    return current?.kind === "cloud" ? current.code : "";
}

export async function canSwitchSync(kind: "lan" | "cloud") {
    if (localMode) {
        if (kind !== "lan") return false;
        const state = await refreshLocalLanState();
        return state.client.saved;
    }
    const saved = await directory.getItem<Connection>(`${kind}-pairing`);
    return !!saved && (saved.kind !== "cloud" || saved.address === cloudServerAddress());
}

export async function switchSync(kind: "lan" | "cloud") {
    if (localMode) {
        if (kind !== "lan") throw new Error("此设备没有已保存的配对。");
        await requestLocalLan("/reconnect", { method: "POST" });
        return;
    }
    const saved = await directory.getItem<Connection>(`${kind}-pairing`);
    if (!saved || saved.kind === "cloud" && saved.address !== cloudServerAddress()) throw new Error("此设备没有已保存的配对。");
    await directory.setItem("connection", saved);
    connect(saved);
}

function suspendCloud(phase: "unauthorized" | "expired" | "stale", error: string) {
    controller?.abort();
    setCloudUsageSyncEnabled(false);
    publish(phase, error);
}

function connect(connection: Connection) {
    controller?.abort();
    setLanRunTransport();
    current = connection;
    cloudStatus = undefined;
    cloudSession = connection.kind === "cloud" ? createCloudClient(connection) : undefined;
    setCloudUsageSyncEnabled(connection.kind === "cloud");
    controller = new AbortController();
    const { signal } = controller;
    publish("connecting");
    if (connection.kind === "cloud") void watchCloud(connection, cloudSession!, signal);
    else void watch(connection, signal);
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

async function watch(connection: LanConnection, signal: AbortSignal) {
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

async function watchCloud(connection: CloudConnection, client: NonNullable<typeof cloudSession>, signal: AbortSignal) {
    let known = "";
    const retry = () => { known = ""; };
    reconnect = retry;
    try {
        const api = await client;
        for (; !signal.aborted; await waitForReconnect(signal)) {
            try {
                const remote = await api.status(signal);
                if (signal.aborted) return;
                const previous = JSON.stringify(cloudStatus);
                cloudStatus = remote;
                if (remote.epoch !== connection.epoch) {
                    suspendCloud("stale", "云端工作区已恢复到新代际。旧设备队列已暂停，请确认本机数据后重新配对。");
                    return;
                }
                if (remote.expired) {
                    suspendCloud("expired", "云副本已经过期。可从仍保有数据的设备手动恢复。");
                    return;
                }
                if (previous !== JSON.stringify(remote)) publish(status.phase, status.error);
                if (known !== remote.expiresAt) {
                    known = remote.expiresAt;
                    change();
                }
            } catch (error) {
                if (signal.aborted) return;
                if (error instanceof CloudSyncError && error.status === 401) {
                    suspendCloud("unauthorized", error.message);
                    return;
                }
                known = "";
                publish("offline", error instanceof Error ? error.message : undefined);
            }
        }
    } catch {
        if (!signal.aborted) suspendCloud("unauthorized", "无法读取此工作区的本地密钥，请重新配对。");
    } finally {
        if (reconnect === retry) reconnect = undefined;
    }
}

function recordPath({ collection, key }: Pick<Entry, "collection" | "key">) {
    return "/records/" + collection + "/" + encodeURIComponent(key);
}

function entryId({ collection, key }: Pick<Entry, "collection" | "key">) { return JSON.stringify([collection, key]); }

async function transferMedia(base: StorageAdapter, connection: LanConnection, entry: Entry, direction: "push" | "pull", signal: AbortSignal, seen: Set<string>) {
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

async function uploadMedia(storage: StorageCollection, connection: LanConnection, target: LanSyncMedia, route: string, signal: AbortSignal) {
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

    async function reconcile(connection: LanConnection, signal: AbortSignal, only?: Pick<Entry, "collection" | "key">) {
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

    async function reconcileCloud(connection: CloudConnection, client: NonNullable<typeof cloudSession>, signal: AbortSignal) {
        const api = await client;
        const prefix = `cloud:${connection.workspace}:${connection.epoch}:`;
        const [local, manifest, keys] = await Promise.all([queue(localEntries), api.manifest(signal), directory.keys()]);
        const indexed = new Map(manifest.map((row) => [row.slot, row.revision]));
        const baselines = new Map<string, LanSyncRow>();
        const entries = new Map<string, Entry>();
        for (const key of keys) {
            if (!key.startsWith(prefix)) continue;
            const baseline = await directory.getItem<LanSyncRow>(key);
            if (baseline) baselines.set(key.slice(prefix.length), baseline);
        }
        for (const entry of local.values()) entries.set(await api.recordSlot(entry.collection, entry.key), entry);
        for (const [slot, baseline] of baselines) if (!entries.has(slot)) entries.set(slot, { collection: baseline.collection, key: baseline.key, value: null });
        for (const slot of indexed.keys()) {
            if (entries.has(slot)) continue;
            const remote = await api.getRecord(slot, signal);
            entries.set(slot, { ...remote, value: null });
        }
        const transferred = new Set<string>();
        for (const collection of lanSyncCollections) {
            for (const [slot, entry] of entries) {
                if (entry.collection !== collection) continue;
                signal.throwIfAborted();
                const baseline = baselines.get(slot);
                const revision = indexed.get(slot);
                if (revision === baseline?.revision && sameLanRecord(collection, entry.value, baseline?.value ?? null)) continue;
                const remote = revision ? revision === baseline?.revision ? baseline : await api.getRecord(slot, signal) : undefined;
                const merged = mergeLanValue(collection, baseline?.value ?? null, entry.value, remote?.value ?? null);
                let received = remote;
                if (!sameLanRecord(collection, merged, remote?.value ?? null)) {
                    await files(merged, "push");
                    received = await api.putRecord(slot, { ...entry, value: merged }, remote?.revision ?? null, signal);
                }
                if (!received) continue;
                await files(received.value, "pull");
                const result = received;
                await queue(async () => {
                    signal.throwIfAborted();
                    const raw = await read(collection, entry.key);
                    const modified = portableLanValue(collection, entry.key, raw);
                    const value = mergeLanValue(collection, entry.value, modified, result.value);
                    if (!sameLanRecord(collection, modified, value)) await write(result, retainLanLocalFields(collection, value, raw));
                    await directory.setItem(prefix + slot, result);
                    if (!sameLanRecord(collection, value, result.value)) pending = true;
                });

                async function files(value: unknown, direction: "push" | "pull") {
                    for (const target of lanMediaReferences(collection, value)) {
                        const key = JSON.stringify([direction, target.collection, target.key]);
                        if (transferred.has(key)) continue;
                        await api.asset(base[target.collection], target, direction, signal);
                        transferred.add(key);
                    }
                }
            }
        }
    }

    function synchronize(connection: Connection, signal: AbortSignal, only?: Pick<Entry, "collection" | "key">) {
        const run = syncQueue.then(() => {
            signal.throwIfAborted();
            const session = cloudSession;
            const apply = () => connection.kind === "cloud" ? reconcileCloud(connection, session!, signal) : reconcile(connection, signal, only);
            return navigator.locks ? navigator.locks.request("infinite-canvas-lan-sync", { signal }, apply) : apply();
        });
        syncQueue = run.catch(() => {});
        return run;
    }

    syncConversation = (connection, signal, key) => synchronize(connection, signal, { collection: "agentRecords", key });

    change = () => {
        pending = true;
        if (syncing || !current || !controller || controller.signal.aborted) return;
        if (current.kind === "cloud" && (status.phase === "expired" || status.phase === "stale" || status.phase === "unauthorized")) return;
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
                if (connection.kind === "cloud") {
                    if (error instanceof CloudSyncError && error.status === 410) {
                        suspendCloud("expired", reason);
                    } else {
                        reconnect?.();
                        publish("offline", reason || "有记录暂未同步，修改已保存在此设备。");
                    }
                    return;
                }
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
