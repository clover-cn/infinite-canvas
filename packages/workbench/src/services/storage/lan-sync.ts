import localforage from "localforage";
import type { TrialQuery, TrialReferralRedeemResult } from "@infinite-canvas/shared/trial";
import { createParser } from "eventsource-parser";
import type { CanvasDocument } from "@infinite-canvas/shared/canvas/schema/canvas";
import type { StorageAdapter, StorageCollection } from "@infinite-canvas/shared/storage";
import { StorageError } from "@infinite-canvas/shared/storage-data";
import { observeAssetDownload, peerFailure, type AssetDownload, type PeerRoute } from "@infinite-canvas/shared/peer";
import {
    cloudSharedSyncCollections,
    cloudResetGeneration,
    cloudResetMessage,
    type CloudAccountInfo,
    type CloudAvailability,
    type CloudEmailCodePurpose,
    type CloudPhase,
    type CloudSyncStage,
    type CloudWorkspaceKind,
    type CloudWorkspaceStatus,
    type CloudWorkspaceSummary,
} from "@infinite-canvas/shared/cloud-sync";
import { assetLibraryKey } from "@infinite-canvas/shared/sync-records";
import { applyCloudRecord, mergeCloudRecord, sameCloudRecord, type CloudSyncRow } from "@infinite-canvas/shared/cloud-records";
import {
    appPreferencesKey,
    lanMissingMediaMessage,
    lanRecordTarget,
    type LanBaseline,
    type LanRecordTarget,
    lanMediaReferences,
    lanSingletonKeys,
    lanSyncCollections,
    mergeLanValue,
    portableLanValue,
    retainLanLocalFields,
    sameLanRecord,
    type LanSyncCollection,
    type LanSyncMedia,
    type LanSyncRow,
} from "@infinite-canvas/shared/lan-sync";
import type { ModelChannel } from "@infinite-canvas/shared/channels";
import { callScriptDirectoryKey } from "@infinite-canvas/shared/models";
import { appDatabase, namedStorageTransaction, readIDBRequest } from "@workbench/utils/indexed-db";
import type { ChannelAdapter } from "../channels/runtime";
import { network, type NativeTransfer } from "../network/runtime";
import { importNativeMedia, nativeMediaBlock, nativeMediaInfo } from "./mobile-media";
import { canUseCanvas, isNativeWorkbench } from "../workbench-device";
import { nanoid } from "nanoid";
import { receiveWorkspaceRun, receiveWorkspaceRuns, setLanRunTransport, type WorkspaceRun } from "../lan-workspace";
import { cloudServerAddress, setCloudUsageSyncEnabled } from "../cloud-runtime";
import {
    callCloudAuth,
    ensureFreshBrowserSession,
    cancelCloudInviteDirect,
    clearCloudWorkspaceDirect,
    CloudSyncError,
    cloudResponseError,
    cloudFallbackPollMs,
    withCloudSessionLock,
    createCloudInviteDirect,
    createCloudWorkspaceClient,
    createCloudWorkspaceDirect,
    deleteCloudWorkspaceDirect,
    getCloudWorkspaceDetailDirect,
    leaveCloudWorkspaceDirect,
    listCloudWorkspacesDirect,
    loginCloudAccountDirect,
    loginWithHuaweiDirect,
    logoutCloudAccountDirect,
    redeemCloudInviteDirect,
    registerCloudAccountDirect,
    resetCloudPasswordDirect,
    revokeCloudMemberDirect,
    sendBindEmailCodeDirect,
    sendEmailCodeDirect,
    verifyBindEmailCodeDirect,
    type CloudAccountSession,
    type CloudAuthBridge,
} from "../cloud-collaboration";

type LanConnection = { kind?: "lan"; address: string; fingerprint: string; workspace: string; token: string; id: string };
type CloudWorkspaceConnection = { kind: "cloud"; address: string; accountId: string; workspaceId: string; resetGeneration?: number };
type Connection = LanConnection | CloudWorkspaceConnection;

export type LocalCloudState = {
    phase: CloudPhase;
    syncStage?: CloudSyncStage;
    assetDownload?: AssetDownload;
    availableRoute?: PeerRoute;
    address?: string;
    serviceUrl: string;
    error?: string;
    account?: CloudAccountInfo | null;
    workspaces: CloudWorkspaceSummary[];
    activeWorkspaceId?: string;
    activeWorkspace?: CloudWorkspaceStatus;
    hasLegacyPairing: boolean;
    sharedProjects: Record<string, string[]>;
};

export type LocalHostSystem = {
    osName?: string;
    osVersion?: string;
    osArch?: string;
    nodeVersion?: string;
    electronVersion?: string;
};

export type LocalLanState = {
    sharing: boolean;
    hostAddress?: string;
    platform?: "cli" | "desktop";
    hostSystem?: LocalHostSystem;
    cloudReleaseChannel?: string;
    client: { phase: "idle" | "connecting" | "online" | "offline" | "unauthorized"; address?: string; error?: string; saved: boolean };
    cloud?: LocalCloudState;
};

type Status = {
    kind?: "lan" | "cloud";
    address?: string;
    phase: CloudPhase;
    cloudSyncStage?: CloudSyncStage;
    assetDownload?: AssetDownload;
    availableRoute?: PeerRoute;
    error?: string;
    hostSharing?: boolean;
    hostAddress?: string;
    savedLan?: boolean;
    localPlatform?: "cli" | "desktop";
    localHostSystem?: LocalHostSystem;
    cloudReleaseChannel?: string;
    cloudServiceUrl?: string;
    cloudAccount?: CloudAccountInfo | null;
    cloudWorkspaces?: CloudWorkspaceSummary[];
    cloudActiveWorkspaceId?: string;
    cloudWorkspace?: CloudWorkspaceStatus;
    cloudHasLegacyPairing?: boolean;
    cloudSharedProjects?: Record<string, string[]>;
};

type ManifestRow = Pick<LanSyncRow, "collection" | "key" | "revision">;
type Entry = Pick<LanSyncRow, "collection" | "key" | "value">;

const directory = localforage.createInstance({ name: appDatabase + "-lan", storeName: "sync", driver: localforage.INDEXEDDB });
const basePath = "/api/lan/sync";
const tabId = nanoid();
const observers = new Set<() => void>();

const cloudAccountStorageKey = "cloud-account-v2";
const cloudActiveWorkspaceStorageKey = "cloud-active-workspace-v2";
const cloudSharedProjectsStorageKey = "cloud-shared-projects-v2";

let status: Status = { phase: "idle" };
let localMode = false;
let current: Connection | undefined;
let connectionIntent = 0;
let controller: AbortController | undefined;
let useStorage: StorageAdapter | undefined;
let change: (target?: LanRecordTarget) => void = () => {};
let syncQueue = Promise.resolve();
let activeCloudSync: AbortSignal | undefined;
let reconnect: (() => void) | undefined;
let syncConversation: ((connection: LanConnection, signal: AbortSignal, id: string) => Promise<void>) | undefined;
let copyLocalProjectImpl: ((projectId: string, workspaceId: string) => Promise<string>) | undefined;

// 纯 Web / 移动端的云端账号与工作区状态。
let cloudAccountSession: CloudAccountSession | undefined;
let cloudWorkspaces: CloudWorkspaceSummary[] = [];
let cloudWorkspaceDetail: CloudWorkspaceStatus | undefined;
let cloudWorkspaceClient: Promise<Awaited<ReturnType<typeof createCloudWorkspaceClient>>> | undefined;
let cloudHasLegacyPairing = false;
let cloudSharedProjects: Record<string, string[]> = {};

const authBridge: CloudAuthBridge = {
    getSession: () => cloudAccountSession,
    readSession: () => directory.getItem<CloudAccountSession>(cloudAccountStorageKey),
    onDataBackoff(error) {
        if (current?.kind === "cloud" && !controller?.signal.aborted) publish("offline", error.message || "云服务限流，稍后自动继续。");
    },
    adoptSession: (session) => { cloudAccountSession = session; },
    updateSession: async (next) => {
        cloudAccountSession = next;
        await directory.setItem(cloudAccountStorageKey, next);
    },
};

export function captureAddress() {
    return localMode ? status.cloudServiceUrl : cloudServerAddress();
}

/** 本地服务及移动设备按范围回传原件，避免每个分片重新加载整段视频。 */
export async function captureMediaSlice(collection: "images" | "media", key: string, offset: number, length: number, signal: AbortSignal) {
    if (isNativeWorkbench()) {
        const meta = await nativeMediaInfo(collection, key, signal);
        if (!meta || offset >= meta.bytes) return;
        const block = await nativeMediaBlock(collection, key, offset, Math.min(meta.bytes - offset, length), meta.bytes, signal);
        if (block) return { block, size: meta.bytes, mime: meta.mimeType };
    } else if (localMode) {
        const response = await fetch("/api/assets/" + collection + "/" + encodeURIComponent(key), {
            signal, cache: "no-store", headers: { Range: "bytes=" + offset + "-" + (offset + length - 1) },
        });
        const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("Content-Range") ?? "");
        if (response.status === 206 && range && Number(range[1]) === offset && Number(range[2]) < offset + length) {
            const block = new Uint8Array(await response.arrayBuffer());
            if (block.length === Number(range[2]) - offset + 1) {
                return { block, size: Number(range[3]), mime: response.headers.get("Content-Type") ?? "application/octet-stream" };
            }
        }
        await response.body?.cancel().catch(() => {});
    }
}

async function localCapture(room: string, path: string, account: string, data?: object, signal?: AbortSignal) {
    const response = await fetch(`/api/lan/admin/cloud-capture/${room}/${path}`, {
        method: data ? "POST" : "GET", signal,
        headers: { "x-capture-account": account, "content-type": "application/json" },
        body: data ? JSON.stringify(data) : undefined,
    });
    if (!response.ok) throw await cloudResponseError(response);
    return response;
}

/** 采集复用账号登录状态，无需连接同步空间。 */
export async function captureCall<T>(room: string, path: string, data?: object, signal?: AbortSignal): Promise<T> {
    const session = authBridge.getSession();
    const account = status.cloudAccount?.id;
    for (;;) {
        signal?.throwIfAborted();
        try {
            if (localMode) {
                if (!account || account !== status.cloudAccount?.id) throw new Error("采集账号已变更，请重新开启接收。");
                const response = await localCapture(room, path, account, data, signal);
                return await response.json();
            }
            if (!session || authBridge.getSession()?.loginId !== session.loginId) throw new Error("请重新登录云账号。");
            return await callCloudAuth<T>(authBridge, "/capture/" + room + "/" + path, data ? "POST" : "GET", data, signal);
        } catch (error) {
            // 大图分片仍计入原有会话额度，按服务端指示等待，不重复上传已完成的分片。
            if (!(error instanceof CloudSyncError) || error.status !== 429 || error.retryAfterMs === undefined || !signal) throw error;
            await waitForReconnect(signal, error.retryAfterMs);
        }
    }
}

export async function captureEvents(room: string, signal: AbortSignal) {
    if (localMode) {
        const response = await localCapture(room, "events", status.cloudAccount?.id ?? "", undefined, signal);
        if (!response.body) throw new Error("云服务未提供采集事件流。");
        return response.body;
    }
    const session = await ensureFreshBrowserSession(authBridge, signal);
    const url = session.address + "/v1/sync/capture/" + room + "/events";
    const init = {
        signal, credentials: "omit" as const, redirect: "error" as const,
        headers: { Authorization: "Bearer " + session.accessToken },
    };
    // 移动端包内工作台须经原生网络桥接访问云端，避免 canvas-preview.invalid 触发 CORS 拦截。
    const response = isNativeWorkbench() && network.request
        ? await network.request(url, init, "cloud-sync")
        : await fetch(url, init);
    if (!response.ok) {
        const fallback = response.status === 404
            ? "云服务尚未更新，请启用支持手机采集的版本。"
            : response.status === 501
                ? "当前系统版本暂不支持云端实时接收，请更新系统或改用局域网投送。"
                : undefined;
        throw await cloudResponseError(response, fallback);
    }
    if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) throw new Error("云服务未提供采集事件流。");
    return response.body;
}

function scopeKey(accountId: string, workspaceId: string) {
    return `${accountId}:${workspaceId}`;
}

function allSharedProjectIds() {
    const ids = new Set<string>();
    for (const list of Object.values(cloudSharedProjects)) {
        for (const id of list) ids.add(id);
    }
    return ids;
}

async function registerSharedProjects(accountId: string, workspaceId: string, projectIds: string[]) {
    // 先持久化归属，再把共享画布写到通用项目库，避免另一个页签把它当个人画布上传。
    await directory.ready();
    const { next, dirty } = await namedStorageTransaction(appDatabase + "-lan", ["sync"], "readwrite", async (tx) => {
        const store = tx.objectStore("sync");
        const previous = (await readIDBRequest(store.get(cloudSharedProjectsStorageKey))) as Record<string, string[]> | undefined;
        const key = scopeKey(accountId, workspaceId);
        const list = previous?.[key] ?? [];
        const combined = new Set([...list, ...projectIds]);
        const dirty = combined.size !== list.length;
        const next = { ...previous, [key]: [...combined] };
        if (dirty) store.put(next, cloudSharedProjectsStorageKey);
        return { next, dirty };
    });
    cloudSharedProjects = next;
    return dirty;
}

export function getLanSyncStatus() { return status; }

export async function trialFetch(account: string, path: string, init: RequestInit, send?: (url: string, init: RequestInit, binary?: boolean) => Promise<Response>, binary?: boolean) {
    if (localMode || !path.startsWith("/v1/trial/") || account !== status.cloudAccount?.id) throw new Error("请重新登录云账号。");
    const session = await ensureFreshBrowserSession(authBridge, init.signal ?? undefined);
    if (session.account.id !== account || status.cloudAccount?.id !== account) throw new Error("云账号已切换。");
    const headers = new Headers(init.headers);
    headers.set("Authorization", "Bearer " + session.accessToken);
    const url = session.address + path;
    const options = { ...init, headers, credentials: "omit" as const, redirect: "error" as const };
    if (send) return send(url, options, binary);
    return isNativeWorkbench() && network.request ? network.request(url, options, "model") : fetch(url, options);
}

export async function trialInfo<T>(account: string, action: TrialQuery, requestId?: string): Promise<T> {
    const path = action + (requestId ? "?request=" + encodeURIComponent(requestId) : "");
    const response = localMode
        ? await fetch("/api/lan/admin/trial/" + path, { headers: { "x-trial-account": account }, cache: "no-store" })
        : await trialFetch(account, "/v1/trial/" + path, {});
    if (!response.ok || account !== status.cloudAccount?.id) throw new Error("无法读取官方体验信息");
    return response.json();
}

/** 兑现好友邀请码（兼容纯 Web/移动直连与本地服务代理两种运行模式）。 */
export async function redeemTrialReferral(account: string, code: string): Promise<TrialReferralRedeemResult> {
    const body = JSON.stringify({ code });
    const response = localMode
        ? await fetch("/api/lan/admin/trial/referral/redeem", {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-trial-account": account },
            body,
            cache: "no-store",
        })
        : await trialFetch(account, "/v1/trial/referral/redeem", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body,
        });
    const payload = await response.json().catch(() => null) as (TrialReferralRedeemResult & { error?: string }) | null;
    if (!response.ok) {
        throw new Error(typeof payload?.error === "string" && payload.error ? payload.error : "兑现邀请码失败，请稍后重试。");
    }
    if (!payload || account !== status.cloudAccount?.id) {
        throw new Error("云账号状态已变化，请重新打开查看。");
    }
    return payload;
}
export function subscribeLanSyncStatus(listener: () => void) {
    observers.add(listener);
    return () => { observers.delete(listener); };
}

export function isWorkspaceSyncInProgress(state: Status) {
    return Boolean(state.kind) && (state.phase === "connecting" || state.phase === "syncing");
}

/** 启用本地服务代理模式，由本机服务端执行局域网客户端同步并与主机共享互斥。 */
export function enableLocalLanSync() {
    localMode = true;
}

/** 接收本地服务通过 WebSocket 或 HTTP 返回的最新局域网共享、局域网同步与云端同步状态。 */
export function receiveLocalLanState(state: LocalLanState) {
    localMode = true;
    const cloudActive = Boolean(state.cloud && (state.cloud.phase !== "idle" || Boolean(state.cloud.activeWorkspaceId)));
    const lanActive = state.client.phase !== "idle" || Boolean(state.client.address);
    const next: Status = {
        kind: cloudActive ? "cloud" : lanActive ? "lan" : undefined,
        address: cloudActive ? state.cloud!.address : lanActive ? state.client.address : undefined,
        phase: cloudActive ? state.cloud!.phase : lanActive ? state.client.phase : "idle",
        cloudSyncStage: cloudActive ? state.cloud!.syncStage : undefined,
        assetDownload: cloudActive ? state.cloud!.assetDownload : undefined,
        availableRoute: cloudActive ? state.cloud!.availableRoute : undefined,
        error: cloudActive ? state.cloud!.error : lanActive ? state.client.error : undefined,
        hostSharing: state.sharing,
        hostAddress: state.hostAddress,
        savedLan: state.client.saved,
        localPlatform: state.platform ?? "cli",
        localHostSystem: state.hostSystem,
        cloudReleaseChannel: state.cloudReleaseChannel || "stable",
        cloudServiceUrl: state.cloud?.serviceUrl ?? "",
        cloudAccount: state.cloud?.account ?? null,
        cloudWorkspaces: state.cloud?.workspaces ?? [],
        cloudActiveWorkspaceId: state.cloud?.activeWorkspaceId,
        cloudWorkspace: state.cloud?.activeWorkspace,
        cloudHasLegacyPairing: Boolean(state.cloud?.hasLegacyPairing),
        cloudSharedProjects: state.cloud?.sharedProjects ?? {},
    };
    setCloudUsageSyncEnabled(cloudActive);
    if (JSON.stringify(status) === JSON.stringify(next)) return;
    status = next;
    observers.forEach((listener) => listener());
}

async function requestLocalApi<T>(url: string, init?: RequestInit): Promise<T> {
    const response = await fetch(url, init);
    const data = await response.json().catch(() => null) as (T & { message?: string; code?: string; retryAfterMs?: number }) | null;
    if (!response.ok) {
        if (data?.code || data?.retryAfterMs !== undefined) {
            throw new CloudSyncError(response.status, data.message || "操作失败，请重试。", data.code, data.retryAfterMs);
        }
        throw new Error(data?.message || "操作失败，请重试。");
    }
    return data as T;
}

async function requestLocalLan(path: string, init?: RequestInit) {
    const data = await requestLocalApi<LocalLanState>("/api/lan/client" + path, init);
    if (data) receiveLocalLanState(data);
    return data;
}

async function requestLocalCloud(path: string, init?: RequestInit) {
    const data = await requestLocalApi<LocalLanState>("/api/lan/cloud" + path, init);
    if (data) receiveLocalLanState(data);
    return data;
}

export function refreshLocalLanState() {
    return requestLocalLan("", { cache: "no-store" });
}

export function readLocalCloudAvailability(signal?: AbortSignal) {
    return requestLocalApi<CloudAvailability & { serviceUrl: string }>("/api/lan/cloud/availability", { cache: "no-store", signal });
}

function publish(phase: Status["phase"], error?: string, syncStage?: CloudSyncStage) {
    status = {
        kind: current ? current.kind ?? "lan" : undefined,
        address: current?.address,
        phase,
        error,
        cloudSyncStage: phase === "syncing" ? syncStage ?? status.cloudSyncStage : undefined,
        assetDownload: current?.kind === "cloud" && (phase === "syncing" || phase === "online") ? status.assetDownload : undefined,
        cloudAccount: cloudAccountSession?.account ?? null,
        cloudWorkspaces,
        cloudActiveWorkspaceId: current?.kind === "cloud" ? current.workspaceId : undefined,
        cloudWorkspace: current?.kind === "cloud" ? cloudWorkspaceDetail : undefined,
        cloudHasLegacyPairing,
        cloudSharedProjects,
    };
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
    const paired = await response.json() as Pick<LanConnection, "token" | "id" | "workspace">;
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
    await directory.removeItem(cloudActiveWorkspaceStorageKey);
    connect(target);
}

export async function disconnectLanSync() {
    connectionIntent++;
    controller?.abort();
    if (localMode) {
        if (status.kind === "cloud") await requestLocalCloud("", { method: "DELETE" });
        else await requestLocalLan("", { method: "DELETE" });
        return;
    }
    await directory.removeItem("connection");
    await directory.removeItem(cloudActiveWorkspaceStorageKey);
    controller?.abort();
    controller = undefined;
    setLanRunTransport();
    current = undefined;
    cloudWorkspaceDetail = undefined;
    cloudWorkspaceClient = undefined;
    setCloudUsageSyncEnabled(false);
    publish("idle");
}

export async function resumeLanSync() {
    const saved = await directory.getItem<LanConnection | { kind?: string }>("connection");
    if (saved && saved.kind !== "cloud" && "fingerprint" in saved) {
        const target = { ...saved, address: lanAddress(saved.address) };
        await directory.setItem("lan-pairing", target);
        connect(target);
    }
}

export async function resumeCloudSync() {
    const intent = connectionIntent;
    const address = cloudServerAddress();
    if (!address) return;
    const [legacyPair, legacyConn, savedShared, savedAccount, savedActive] = await Promise.all([
        directory.getItem<Record<string, unknown>>("cloud-pairing"),
        directory.getItem<Record<string, unknown>>("connection"),
        directory.getItem<Record<string, string[]>>(cloudSharedProjectsStorageKey),
        directory.getItem<CloudAccountSession>(cloudAccountStorageKey),
        directory.getItem<CloudWorkspaceConnection>(cloudActiveWorkspaceStorageKey),
    ]);
    if (connectionIntent !== intent) return;
    cloudHasLegacyPairing = Boolean(legacyPair?.code || (legacyConn?.kind === "cloud" && legacyConn.code));
    if (savedShared && typeof savedShared === "object") cloudSharedProjects = savedShared;
    if (savedAccount && savedAccount.address === address) {
        cloudAccountSession = savedAccount;
        if (
            savedActive &&
            savedActive.kind === "cloud" &&
            savedActive.address === address &&
            savedActive.accountId === savedAccount.account.id &&
            !current
        ) {
            // 先恢复已确认的连接，让首次详情请求也进入可取消的重试循环。
            const connection = { ...savedActive, resetGeneration: cloudResetGeneration(savedActive.resetGeneration) };
            connect(connection);
            // 工作区列表不阻塞离线启动；连接重建时再刷新。
            void listCloudWorkspacesDirect(authBridge, controller?.signal).then((list) => {
                if (current === connection && !controller?.signal.aborted) {
                    cloudWorkspaces = list;
                    publish(status.phase, status.error);
                }
            }).catch(() => {});
            return;
        }
        try { cloudWorkspaces = await listCloudWorkspacesDirect(authBridge); }
        catch (error) {
            if (error instanceof CloudSyncError && error.status === 401) {
                publish("unauthorized", "登录会话已过期，请重新登录。");
                return;
            }
        }
    }
    publish(status.phase, status.error);
}

async function applyBrowserAccountSession(session: CloudAccountSession) {
    if (current?.kind === "cloud") await disconnectLanSync();
    await withCloudSessionLock(async () => {
        cloudAccountSession = { ...session, loginId: crypto.randomUUID() };
        await directory.setItem(cloudAccountStorageKey, cloudAccountSession);
    });
    try {
        cloudWorkspaces = await listCloudWorkspacesDirect(authBridge);
    } catch (error) {
        // 云端协同关闭（503）时不阻断账号登录与注册，工作区列表保持为空。
        if (error instanceof CloudSyncError && error.status === 503) cloudWorkspaces = [];
        else throw error;
    }
    cloudWorkspaceDetail = undefined;
    cloudWorkspaceClient = undefined;
    publish(current ? status.phase : "idle");
}

async function autoConnectPersonalWorkspace() {
    const personal = cloudWorkspaces.find((item) => item.kind === "personal");
    if (personal && !cloudHasLegacyPairing && current?.kind !== "lan") {
        await connectCloudWorkspace(personal.id).catch((error) => {
            if (!(error instanceof CloudSyncError && error.code === "WORKSPACE_RESET")) throw error;
        });
    }
}

export async function sendCloudEmailCode(email: string, purpose: CloudEmailCodePurpose, inviteCode?: string) {
    if (localMode) {
        return requestLocalApi<{ expiresInSeconds: number; cooldownSeconds: number }>("/api/lan/cloud/email/send", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ email, purpose, ...(inviteCode?.trim() ? { inviteCode: inviteCode.trim() } : {}) }),
        });
    }
    return sendEmailCodeDirect(email, purpose, inviteCode);
}

export async function registerCloudAccount(email: string, code: string, password: string, inviteCode?: string) {
    if (localMode) {
        await requestLocalCloud("/register", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ email, code, password, ...(inviteCode?.trim() ? { inviteCode: inviteCode.trim() } : {}) }),
        });
        return;
    }
    const session = await registerCloudAccountDirect(email, code, password, inviteCode);
    await applyBrowserAccountSession(session);
}

export async function loginCloudAccount(email: string, password: string) {
    if (localMode) {
        await requestLocalCloud("/login", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ email, password }),
        });
        return;
    }
    const session = await loginCloudAccountDirect(email, password);
    await applyBrowserAccountSession(session);
    await autoConnectPersonalWorkspace();
}

export async function resetCloudPassword(email: string, code: string, newPassword: string) {
    if (localMode) {
        await requestLocalCloud("/password/reset", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ email, code, newPassword }),
        });
        return;
    }
    const session = await resetCloudPasswordDirect(email, code, newPassword);
    await applyBrowserAccountSession(session);
    await autoConnectPersonalWorkspace();
}

export async function loginCloudWithHuawei(authorizationCode: string, inviteCode?: string) {
    if (localMode) {
        throw new Error("当前端不支持华为账号登录，请使用邮箱密码登录。");
    }
    const session = await loginWithHuaweiDirect(authorizationCode, inviteCode);
    await applyBrowserAccountSession(session);
    await autoConnectPersonalWorkspace();
}

export async function sendCloudBindEmailCode(email: string) {
    if (localMode) {
        return requestLocalApi<{ expiresInSeconds: number; cooldownSeconds: number }>("/api/lan/cloud/email/bind/send", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ email }),
        });
    }
    return sendBindEmailCodeDirect(authBridge, email);
}

export async function verifyCloudBindEmailCode(email: string, code: string, password: string) {
    if (localMode) {
        await requestLocalCloud("/email/bind/verify", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ email, code, password }),
        });
        return;
    }
    const { account } = await verifyBindEmailCodeDirect(authBridge, email, code, password);
    if (cloudAccountSession) {
        await authBridge.updateSession({ ...cloudAccountSession, account });
        publish(status.phase);
    }
}

export async function logoutCloudAccount() {
    if (localMode) {
        await requestLocalCloud("/logout", { method: "POST" });
        return;
    }
    const active = cloudAccountSession;
    if (current?.kind === "cloud") await disconnectLanSync();
    await withCloudSessionLock(async () => {
        const saved = await directory.getItem<CloudAccountSession>(cloudAccountStorageKey);
        cloudAccountSession = undefined;
        if (active && saved?.loginId === active.loginId && saved?.account.id === active.account.id) {
            await directory.removeItem(cloudAccountStorageKey);
            await logoutCloudAccountDirect(saved);
        }
    });
    cloudWorkspaces = [];
    cloudWorkspaceDetail = undefined;
    cloudWorkspaceClient = undefined;
    await directory.removeItem(cloudActiveWorkspaceStorageKey);
    publish(current ? status.phase : "idle");
}

export async function refreshCloudWorkspaces() {
    if (localMode) {
        await requestLocalCloud("/refresh", { method: "POST" });
        return;
    }
    if (!cloudAccountSession) return;
    cloudWorkspaces = await listCloudWorkspacesDirect(authBridge);
    if (current?.kind === "cloud") {
        try {
            const connection = current;
            const detail = await getCloudWorkspaceDetailDirect(authBridge, connection.workspaceId);
            if (current !== connection || controller?.signal.aborted) return;
            if (!canUseCanvas() && detail.kind === "shared") {
                await disconnectLanSync();
                return;
            }
            if (!acceptsDetail(connection, detail)) return;
            if (!cloudWorkspaceClient || cloudWorkspaceDetail?.epoch !== detail.epoch) {
                cloudWorkspaceClient = createCloudWorkspaceClient(authBridge, detail, cloudResetGeneration(connection.resetGeneration));
                reconnect?.();
            }
            cloudWorkspaceDetail = detail;
        } catch (error) {
            if (error instanceof CloudSyncError && error.status === 403) {
                await suspendCloudRevoked("您已被移出该协作工作区，本机已下载的副本仍保留。");
                return;
            }
        }
    }
    publish(status.phase, status.error);
}

export async function dismissLegacyCloudPairing() {
    if (localMode) {
        await requestLocalCloud("/legacy/dismiss", { method: "POST" });
        return;
    }
    cloudHasLegacyPairing = false;
    await directory.removeItem("cloud-pairing");
    const conn = await directory.getItem<Record<string, unknown>>("connection");
    if (conn?.kind === "cloud" && conn.code) await directory.removeItem("connection");
    publish(status.phase, status.error);
}

export async function createCloudWorkspace(kind: CloudWorkspaceKind, name?: string) {
    if (localMode) {
        await requestLocalCloud("/workspaces", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ kind, name }),
        });
        return;
    }
    if (!cloudAccountSession) throw new Error("请先登录云端协同账号。");
    const detail = await createCloudWorkspaceDirect(authBridge, kind, name);
    if (kind === "personal" && cloudHasLegacyPairing) await dismissLegacyCloudPairing();
    cloudWorkspaces = await listCloudWorkspacesDirect(authBridge);
    await connectCloudWorkspace(detail.id, detail);
}

function acceptedGenerationKey(account: CloudAccountSession, workspaceId: string) {
    return "cloud-generation:" + JSON.stringify([account.address, account.account.id, workspaceId]);
}

function pauseCloudReset(connection: CloudWorkspaceConnection, observed?: number) {
    if (current !== connection) return;
    controller?.abort(); // 此函数也可能在 syncQueue 内执行，不能等待队列本身。
    cloudWorkspaceClient = undefined;
    cloudWorkspaceDetail = undefined;
    if (observed !== undefined) cloudWorkspaces = cloudWorkspaces.map((w) => w.id === connection.workspaceId ? { ...w, resetGeneration: observed } : w);
    setCloudUsageSyncEnabled(false);
    publish("offline", cloudResetMessage);
}

function acceptsDetail(connection: CloudWorkspaceConnection, detail: CloudWorkspaceStatus) {
    if (detail.id !== connection.workspaceId) return false;
    const observed = cloudResetGeneration(detail.resetGeneration);
    if (!cloudWorkspaces.some((w) => w.id === detail.id)) cloudWorkspaces = [...cloudWorkspaces, detail];
    if (observed === cloudResetGeneration(connection.resetGeneration)) return true;
    pauseCloudReset(connection, observed);
    return false;
}

export async function connectCloudWorkspace(workspaceId: string, preloaded?: CloudWorkspaceStatus, confirmedGeneration?: number) {
    if (localMode) {
        await requestLocalCloud(`/workspaces/${encodeURIComponent(workspaceId)}/connect`, {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ resetGeneration: confirmedGeneration }),
        });
        return;
    }
    if (!cloudAccountSession) throw new Error("请先登录云端协同账号。");
    const intent = ++connectionIntent;
    const account = cloudAccountSession;
    const expected = confirmedGeneration ?? await directory.getItem<number>(acceptedGenerationKey(account, workspaceId)) ?? 0;
    const detail = preloaded ?? await getCloudWorkspaceDetailDirect(authBridge, workspaceId);
    if (connectionIntent !== intent) return;
    if (cloudAccountSession?.loginId !== account.loginId || cloudAccountSession?.account.id !== account.account.id) throw new Error("登录账号已变更。");
    if (!canUseCanvas() && detail.kind === "shared") throw new Error("请在支持画布的设备上连接协作工作区。");
    if (detail.kind === "personal" && cloudHasLegacyPairing) await dismissLegacyCloudPairing();
    const connection: CloudWorkspaceConnection = {
        kind: "cloud",
        address: cloudAccountSession.address,
        accountId: cloudAccountSession.account.id,
        workspaceId: detail.id, resetGeneration: cloudResetGeneration(expected),
    };
    if (!cloudWorkspaces.some((w) => w.id === detail.id)) cloudWorkspaces = [...cloudWorkspaces, detail];
    if (cloudResetGeneration(detail.resetGeneration) !== expected) {
        // 不接受请求确认后再次发生的清理，也不把登录/加入等同于允许重新上传。
        if (!current || current.kind === "cloud" && current.workspaceId === workspaceId) {
            connect(connection);
            pauseCloudReset(connection, detail.resetGeneration);
        }
        throw new CloudSyncError(409, cloudResetMessage, "WORKSPACE_RESET", undefined, detail.resetGeneration);
    }
    if (confirmedGeneration !== undefined) await directory.setItem(acceptedGenerationKey(account, workspaceId), expected);
    await directory.removeItem("connection");
    if (connectionIntent !== intent) return;
    await directory.setItem(cloudActiveWorkspaceStorageKey, connection);
    if (connectionIntent === intent) connect(connection, detail);
}

export async function clearCloudWorkspace(workspaceId: string) {
    if (localMode) {
        await requestLocalCloud(`/workspaces/${encodeURIComponent(workspaceId)}/clear`, { method: "POST" });
        return;
    }
    if (!cloudAccountSession) throw new Error("请先登录云端协同账号。");
    const accountId = cloudAccountSession.account.id;
    await pauseClearedCloudWorkspace(workspaceId);
    const cleared = await clearCloudWorkspaceDirect(authBridge, workspaceId);
    await clearCloudSyncBaseline(accountId, workspaceId, cloudResetGeneration(cleared.resetGeneration));
    await refreshCloudWorkspaces();
}

async function pauseClearedCloudWorkspace(workspaceId: string) {
    const connection = current;
    if (connection?.kind !== "cloud" || connection.workspaceId !== workspaceId) return;
    controller?.abort();
    await syncQueue;
    if (current === connection) await disconnectLanSync();
}

async function clearCloudSyncBaseline(accountId: string, workspaceId: string, before = Infinity) {
    const legacy = `cloud-v2:${accountId}:${workspaceId}:`, scoped = `cloud-vg:${accountId}:${workspaceId}:`;
    for (const key of await directory.keys()) {
        const generation = key.startsWith(legacy) ? 0 : key.startsWith(scoped) ? Number(key.slice(scoped.length).split(":")[0]) : Infinity;
        if (generation < before) await directory.removeItem(key);
    }
}

export async function deleteCloudWorkspace(workspaceId: string) {
    if (localMode) {
        await requestLocalCloud(`/workspaces/${encodeURIComponent(workspaceId)}`, { method: "DELETE" });
        return;
    }
    if (!cloudAccountSession) throw new Error("请先登录云端协同账号。");
    await deleteCloudWorkspaceDirect(authBridge, workspaceId);
    await clearCloudSyncBaseline(cloudAccountSession.account.id, workspaceId);
    await directory.removeItem(acceptedGenerationKey(cloudAccountSession, workspaceId));
    if (current?.kind === "cloud" && current.workspaceId === workspaceId) {
        await disconnectLanSync();
    }
    cloudWorkspaces = await listCloudWorkspacesDirect(authBridge);
    publish(status.phase, status.error);
}

export async function createCloudInvite(workspaceId: string) {
    if (localMode) {
        const result = await requestLocalApi<{ id: string; code: string; expiresAt: string; state: LocalLanState }>(
            `/api/lan/cloud/workspaces/${encodeURIComponent(workspaceId)}/invites`,
            { method: "POST" },
        );
        receiveLocalLanState(result.state);
        return { id: result.id, code: result.code, expiresAt: result.expiresAt };
    }
    const created = await createCloudInviteDirect(authBridge, workspaceId);
    if (current?.kind === "cloud" && current.workspaceId === workspaceId) {
        cloudWorkspaceDetail = await getCloudWorkspaceDetailDirect(authBridge, workspaceId);
        publish(status.phase, status.error);
    }
    return created;
}

export async function cancelCloudInvite(workspaceId: string, inviteId: string) {
    if (localMode) {
        await requestLocalCloud(`/workspaces/${encodeURIComponent(workspaceId)}/invites/${encodeURIComponent(inviteId)}`, { method: "DELETE" });
        return;
    }
    await cancelCloudInviteDirect(authBridge, workspaceId, inviteId);
    if (current?.kind === "cloud" && current.workspaceId === workspaceId) {
        cloudWorkspaceDetail = await getCloudWorkspaceDetailDirect(authBridge, workspaceId);
        publish(status.phase, status.error);
    }
}

export async function redeemCloudInvite(code: string) {
    if (localMode) {
        await requestLocalCloud("/invites/redeem", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ code }),
        });
        return;
    }
    const detail = await redeemCloudInviteDirect(authBridge, code);
    cloudWorkspaces = await listCloudWorkspacesDirect(authBridge);
    await connectCloudWorkspace(detail.id, detail);
}

export async function revokeCloudMember(workspaceId: string, targetAccountId: string) {
    if (localMode) {
        await requestLocalCloud(`/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(targetAccountId)}/revoke`, { method: "POST" });
        return;
    }
    const updated = await revokeCloudMemberDirect(authBridge, workspaceId, targetAccountId);
    cloudWorkspaces = await listCloudWorkspacesDirect(authBridge);
    if (current?.kind === "cloud" && current.workspaceId === workspaceId) {
        if (!acceptsDetail(current, updated) || controller?.signal.aborted) return;
        cloudWorkspaceDetail = updated;
        cloudWorkspaceClient = createCloudWorkspaceClient(authBridge, updated, cloudResetGeneration(current.resetGeneration));
        reconnect?.();
        change();
    }
    publish(status.phase, status.error);
}

export async function leaveCloudWorkspace(workspaceId: string) {
    if (localMode) {
        await requestLocalCloud(`/workspaces/${encodeURIComponent(workspaceId)}/leave`, { method: "POST" });
        return;
    }
    await leaveCloudWorkspaceDirect(authBridge, workspaceId);
    if (current?.kind === "cloud" && current.workspaceId === workspaceId) {
        await disconnectLanSync();
    }
    cloudWorkspaces = await listCloudWorkspacesDirect(authBridge);
    publish(status.phase, status.error);
}

export async function copyProjectToCloudWorkspace(projectId: string, workspaceId: string) {
    if (localMode) {
        const result = await requestLocalApi<{ projectId: string; state: LocalLanState }>(
            `/api/lan/cloud/workspaces/${encodeURIComponent(workspaceId)}/copy-project`,
            {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ projectId }),
            },
        );
        receiveLocalLanState(result.state);
        return result.projectId;
    }
    if (!copyLocalProjectImpl) throw new Error("本地存储尚未就绪。");
    return copyLocalProjectImpl(projectId, workspaceId);
}

export async function canSwitchSync(kind: "lan" | "cloud") {
    if (localMode) {
        const state = await refreshLocalLanState();
        return kind === "lan" ? state.client.saved : Boolean(state.cloud?.account);
    }
    if (kind === "cloud") return Boolean(cloudAccountSession);
    const saved = await directory.getItem<LanConnection>("lan-pairing");
    return Boolean(saved);
}

export async function switchSync(kind: "lan" | "cloud") {
    if (localMode) {
        if (kind === "lan") await requestLocalLan("/reconnect", { method: "POST" });
        return;
    }
    if (kind === "lan") {
        const saved = await directory.getItem<LanConnection>("lan-pairing");
        if (!saved) throw new Error("此设备没有已保存的配对。");
        await directory.setItem("connection", saved);
        await directory.removeItem(cloudActiveWorkspaceStorageKey);
        connect(saved);
    }
}

async function suspendCloudRevoked(message: string) {
    controller?.abort();
    controller = undefined;
    current = undefined;
    cloudWorkspaceDetail = undefined;
    cloudWorkspaceClient = undefined;
    setCloudUsageSyncEnabled(false);
    await directory.removeItem(cloudActiveWorkspaceStorageKey).catch(() => {});
    if (cloudAccountSession) {
        cloudWorkspaces = await listCloudWorkspacesDirect(authBridge).catch(() => cloudWorkspaces);
    }
    publish("revoked", message);
}

function suspendCloudUnauthorized(message: string) {
    controller?.abort();
    controller = undefined;
    setCloudUsageSyncEnabled(false);
    publish("unauthorized", message);
}

function connect(connection: Connection, preloadedWorkspace?: CloudWorkspaceStatus) {
    connectionIntent++;
    controller?.abort();
    setLanRunTransport();
    current = connection;
    cloudWorkspaceDetail = connection.kind === "cloud" ? preloadedWorkspace : undefined;
    cloudWorkspaceClient = connection.kind === "cloud" && preloadedWorkspace
        ? createCloudWorkspaceClient(authBridge, preloadedWorkspace, cloudResetGeneration(connection.resetGeneration))
        : undefined;
    setCloudUsageSyncEnabled(connection.kind === "cloud");
    controller = new AbortController();
    const { signal } = controller;
    publish("connecting");
    if (connection.kind === "cloud") void watchCloud(connection, signal);
    else void watch(connection, signal);
}

export function waitForReconnect(signal: AbortSignal, delayMs = 3000, wakeOnline = false) {
    return new Promise<void>((resolve) => {
        const retry = setTimeout(stop, delayMs);
        function stop() {
            clearTimeout(retry);
            signal.removeEventListener("abort", stop);
            if (wakeOnline) window.removeEventListener("online", stop);
            resolve();
        }
        signal.addEventListener("abort", stop, { once: true });
        if (wakeOnline) window.addEventListener("online", stop, { once: true });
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
                const event = JSON.parse(data) as { type: "ready"; runs: WorkspaceRun[] } | { type: "run"; run: WorkspaceRun }
                    | { type: "record"; collection?: string; key?: string } | { type: "asset" };
                if (event.type === "ready") receiveWorkspaceRuns(event.runs);
                else if (event.type === "run") receiveWorkspaceRun(event.run);
                else if (event.type === "record") change(lanRecordTarget(event.collection, event.key));
                else if (status.error === lanMissingMediaMessage) change();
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

type CloudEvent =
    | import("@infinite-canvas/shared/peer").PeerNotice
    | { type: "ready"; workspace: CloudWorkspaceStatus; direct?: import("@infinite-canvas/shared/peer").PeerCapability }
    | { type: "record" | "asset"; slot: string; sourceSession?: string }
    | { type: "status" }
    | { type: "key_rotated"; epoch: number }
    | { type: "revoked" }
    | { type: "session_revoked" }
    | { type: "cleared"; resetGeneration?: number }
    | { type: "deleted" }
    | { type: "disabled" };

async function watchCloud(connection: CloudWorkspaceConnection, signal: AbortSignal) {
    let sseUnsupported = false;
    let consecutiveFailures = 0;
    let streamController: AbortController | undefined;
    const retry = () => { streamController?.abort(); };
    reconnect = retry;

    function reportEventStreamInterrupted(error?: string) {
        // 事件订阅与数据请求独立，重连期间让正在执行的同步继续报告结果。
        if (activeCloudSync === signal || status.phase === "offline" || status.phase === "unauthorized" || status.phase === "revoked") return;
        publish("offline", error ? `实时通知连接中断，正在重连。${error}` : "实时通知连接中断，正在重连。");
    }

    async function applyDetail(detail: CloudWorkspaceStatus, triggerSync: boolean) {
        if (signal.aborted) return false;
        if (!canUseCanvas() && detail.kind === "shared") {
            await disconnectLanSync();
            void refreshCloudWorkspaces().catch(() => {});
            return false;
        }
        if (!acceptsDetail(connection, detail)) return false;
        const previous = JSON.stringify(cloudWorkspaceDetail);
        const client = cloudWorkspaceClient && cloudWorkspaceDetail?.epoch === detail.epoch
            ? cloudWorkspaceClient
            : createCloudWorkspaceClient(authBridge, detail, cloudResetGeneration(connection.resetGeneration));
        await client;
        if (signal.aborted) return false;
        cloudWorkspaceDetail = detail;
        cloudWorkspaceClient = client;
        if (previous !== JSON.stringify(detail)) publish(status.phase, status.error);
        if (triggerSync) change();
        return true;
    }

    try {
        while (!signal.aborted) {
            if (!cloudWorkspaceClient) {
                try {
                    const detail = await getCloudWorkspaceDetailDirect(authBridge, connection.workspaceId, signal);
                    if (!await applyDetail(detail, false)) return;
                } catch (error) {
                    if (signal.aborted) return;
                    if (error instanceof CloudSyncError && (error.status === 401 || error.status === 403)) throw error;
                    publish("offline", error instanceof Error ? error.message : "无法连接云服务，联网后将自动重试。");
                    await waitForReconnect(signal, error instanceof CloudSyncError ? error.retryAfterMs ?? cloudFallbackPollMs : cloudFallbackPollMs, !(error instanceof CloudSyncError && error.status === 429));
                    continue;
                }
            }
            const api = await cloudWorkspaceClient!;
            if (signal.aborted) return;
            if (sseUnsupported) {
                try {
                    const detail = await api.detail(signal);
                    if (!await applyDetail(detail, true) || signal.aborted) return;
                } catch (error) {
                    if (signal.aborted) return;
                    if (error instanceof CloudSyncError && error.status === 401) {
                        suspendCloudUnauthorized(error.message);
                        return;
                    }
                    if (error instanceof CloudSyncError && error.status === 403) {
                        await suspendCloudRevoked(error.message);
                        return;
                    }
                    publish("offline", error instanceof Error ? error.message : undefined);
                }
                await waitForReconnect(signal, cloudFallbackPollMs);
                continue;
            }

            const stream = new AbortController();
            streamController = stream;
            const requestSignal = AbortSignal.any([signal, stream.signal]);
            let nextDelay = 3000;
            try {
                console.info("[P2P][云同步] 正在连接 /events，等待 SSE ready");
                const response = await api.openEvents(requestSignal);
                if (!response.ok || !response.body) console.warn("[P2P][云同步] 事件流不可用", { status: response.status, hasBody: !!response.body });
                if (response.status === 501) {
                    await response.body?.cancel().catch(() => {});
                    sseUnsupported = true;
                    continue;
                }
                if (response.status === 401) {
                    suspendCloudUnauthorized("登录会话已过期，请重新登录。");
                    return;
                }
                if (response.status === 403) {
                    const detail = await response.json().catch(() => null) as { error?: string } | null;
                    await suspendCloudRevoked(detail?.error || "您已失去该工作区的访问权限，本机已下载的副本仍保留。");
                    return;
                }
                if (!response.ok) {
                    const failure = await cloudResponseError(response);
                    if (failure.code === "WORKSPACE_RESET") { pauseCloudReset(connection, failure.resetGeneration); return; }
                    consecutiveFailures++;
                    if (response.status === 503) publish("offline", failure.message);
                    else reportEventStreamInterrupted(failure.message);
                    nextDelay = failure.retryAfterMs ?? (response.status === 503 || consecutiveFailures > 1 ? cloudFallbackPollMs : 3000);
                } else if (!response.body) {
                    sseUnsupported = true;
                    continue;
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
                            if (requestSignal.aborted) return;
                            if (event.type === "peer-signal" || event.type === "peer-left") {
                                void cloudWorkspaceClient?.then(client => {
                                    if (!requestSignal.aborted) return client.notice(event);
                                }).catch(() => {});
                                return;
                            }
                            if (event.type === "ready") {
                                if (!event.direct) console.warn("[P2P][云同步] SSE ready 缺少 direct，跳过设备注册，请核对云服务版本");
                                void applyDetail(event.workspace, false).then(async ok => {
                                    if (!ok || requestSignal.aborted || current !== connection) {
                                        console.info("[P2P][云同步] 工作区或连接已变更，跳过注册");
                                        return;
                                    }
                                    const ready = await cloudWorkspaceClient;
                                    if (requestSignal.aborted) return;
                                    if (!ready) console.warn("[P2P][云同步] 工作区客户端未就绪");
                                    if (event.direct) ready?.startDirect(event.direct, requestSignal);
                                    change();
                                }).catch((error) => {
                                    if (requestSignal.aborted || current !== connection) return;
                                    console.warn("[P2P][云同步] 处理 SSE ready 失败", peerFailure(error));
                                    publish("offline", error instanceof Error ? error.message : "工作区详情无效，请重试同步。");
                                    stream.abort();
                                });
                                return;
                            }
                            if (event.type === "record" || event.type === "asset") {
                                change();
                                return;
                            }
                            if (event.type === "cleared") {
                                if (signal.aborted || current !== connection) return;
                                stopped = true;
                                if (event.resetGeneration === undefined || event.resetGeneration !== cloudResetGeneration(connection.resetGeneration)) {
                                    pauseCloudReset(connection, event.resetGeneration);
                                } else stopped = false;
                                return;
                            }
                            if (event.type === "key_rotated") {
                                stream.abort();
                                return;
                            }
                            if (event.type === "status") {
                                void getCloudWorkspaceDetailDirect(authBridge, connection.workspaceId, requestSignal).then((detail) => {
                                    if (!requestSignal.aborted) return applyDetail(detail, true);
                                }).catch(() => {});
                                return;
                            }
                            if (event.type === "revoked" || event.type === "deleted") {
                                stopped = true;
                                void suspendCloudRevoked(event.type === "deleted" ? "该协作工作区已被所有者解散，本机已下载副本仍保留。" : "您已被移出该协作工作区，本机已下载副本仍保留。");
                                stream.abort();
                                return;
                            }
                            if (event.type === "session_revoked") {
                                stopped = true;
                                suspendCloudUnauthorized("当前账号会话已失效，请重新登录。");
                                stream.abort();
                                return;
                            }
                            if (event.type === "disabled") {
                                disabled = true;
                                publish("offline", "云端协同已暂停，修改已保存到本机。");
                                stream.abort();
                            }
                        },
                    });
                    const decoder = new TextDecoder();
                    // 通知是提示而不是变更日志；遗漏通知时仍会核对清单。
                    const verify = setInterval(() => {
                        if (!signal.aborted && activeCloudSync !== signal) change();
                    }, cloudFallbackPollMs);
                    try {
                        for (;;) {
                            const { done, value } = await reader.read();
                            if (done) break;
                            parser.feed(decoder.decode(value, { stream: true }));
                        }
                    } finally {
                        clearInterval(verify);
                        stream.abort();
                        reader.releaseLock();
                    }
                    if (stopped || signal.aborted) return;
                    if (disabled) {
                        nextDelay = cloudFallbackPollMs;
                    } else {
                        reportEventStreamInterrupted();
                        nextDelay = 3000;
                    }
                }
            } catch (error) {
                stream.abort();
                if (signal.aborted) return;
                console.warn("[P2P][云同步] 事件流异常", peerFailure(error));
                if (error instanceof CloudSyncError && error.status === 401) {
                    suspendCloudUnauthorized(error.message);
                    return;
                }
                consecutiveFailures++;
                reportEventStreamInterrupted(error instanceof Error ? error.message : undefined);
                nextDelay = consecutiveFailures > 1 ? cloudFallbackPollMs : 3000;
            } finally {
                if (streamController === stream) streamController = undefined;
            }
            await waitForReconnect(signal, nextDelay);
        }
    } catch (error) {
        if (!signal.aborted) {
            if (error instanceof CloudSyncError && error.status === 403) {
                await suspendCloudRevoked(error.message);
            } else if (error instanceof CloudSyncError && error.status === 401) {
                suspendCloudUnauthorized(error.message);
            } else {
                publish("offline", error instanceof Error ? error.message : "无法连接云端工作区。");
            }
        }
    } finally {
        if (reconnect === retry) reconnect = undefined;
    }
}

function recordPath({ collection, key }: Pick<Entry, "collection" | "key">) {
    return "/records/" + collection + "/" + encodeURIComponent(key);
}

function entryId({ collection, key }: Pick<Entry, "collection" | "key">) { return JSON.stringify([collection, key]); }

async function transferMedia(base: StorageAdapter, connection: LanConnection, entry: Entry, direction: "push" | "pull", signal: AbortSignal, seen: Set<string>) {
    let complete = true;
    for (const target of lanMediaReferences(entry.collection, entry.value)) {
        const id = JSON.stringify([direction, target.collection, target.key]);
        if (seen.has(id)) continue;
        const route = "/media/" + target.collection + "/" + encodeURIComponent(target.key);
        const destination = base[target.collection];
        if (direction === "push") {
            const present = await request(connection, route, { method: "HEAD", signal });
            await present.body?.cancel().catch(() => {});
            if (present.status === 404) {
                if (!await uploadMedia(destination, connection, target, route, signal)) {
                    complete = false;
                    continue;
                }
            } else check(present);
        } else {
            const native = isNativeWorkbench();
            if (native && await nativeMediaInfo(target.collection, target.key, signal) || await destination.getItem(target.key) !== null) {
                seen.add(id);
                continue;
            }
            const response = await request(connection, route, { signal }, native ? { destination: target } : undefined);
            if (response.status === 404) {
                await response.body?.cancel().catch(() => {});
                complete = false;
                continue;
            }
            check(response);
            if (native && response.headers.get("x-canvas-native-stored") === "1") {
                await response.body?.cancel();
            } else {
                // 原件按完整文件拉取。错误落盘的空文件或片段会让后续对账误判为原件已齐。
                if (response.status !== 200 || !response.body || response.headers.has("content-range")) {
                    await response.body?.cancel().catch(() => {});
                    complete = false;
                    continue;
                }
                const file = await response.blob();
                const length = response.headers.get("content-length");
                const encoding = response.headers.get("content-encoding");
                if (!file.size || (length !== null && (!encoding || encoding === "identity") && file.size !== Number(length))) {
                    complete = false;
                    continue;
                }
                await destination.setItem(target.key, file);
            }
        }
        seen.add(id);
    }
    return complete;
}

async function uploadMedia(storage: StorageCollection, connection: LanConnection, target: LanSyncMedia, route: string, signal: AbortSignal) {
    const headers = new Headers({ "x-canvas-client-id": connection.id });
    const native = isNativeWorkbench();
    let info = native ? await nativeMediaInfo(target.collection, target.key, signal) : null;
    const blob = info ? null : await storage.getItem<Blob>(target.key);
    if (!info && !blob) return false;
    if (native && !info && blob) {
        await importNativeMedia(target.collection, target.key, blob, signal);
        info = await nativeMediaInfo(target.collection, target.key, signal);
        if (!info) throw new Error("LAN_MEDIA_UNAVAILABLE");
    }
    headers.set("content-type", info?.mimeType || blob?.type || "application/octet-stream");
    check(await request(connection, route, { method: "PUT", headers, signal, body: native ? undefined : blob },
        native ? { parts: [{ file: target }] } : undefined));
    return true;
}

export function withLanSync(base: StorageAdapter, baseChannels: ChannelAdapter) {
    if (useStorage) throw new Error("LAN_SYNC_ALREADY_INITIALIZED");
    const syncCollections: readonly LanSyncCollection[] = canUseCanvas() ? lanSyncCollections
        : lanSyncCollections.filter((collection) => collection !== "projects" && collection !== "chats" && collection !== "styles" && collection !== "imageStyles");
    let writes = Promise.resolve<unknown>(undefined);
    let syncing = false;
    let cloudRetry: { signal: AbortSignal; at: number } | undefined;
    let pending = false;
    let pendingTarget: LanRecordTarget | undefined;
    const incoming = new Map<LanSyncCollection, Set<(key: string | null) => void>>();
    const channelListeners = new Set<() => void>();
    incoming.set("channels", channelListeners);
    let channelSnapshot: ModelChannel[] | null = null;

    function queue<T>(fn: () => Promise<T>): Promise<T> {
        const result = writes.then(fn);
        writes = result.catch(() => {});
        return result;
    }

    const stateKeys = { library: assetLibraryKey, scripts: callScriptDirectoryKey, appPreferences: appPreferencesKey };

    const noticeKey = appDatabase + ":sync-notice";
    let bus: BroadcastChannel | undefined;
    try { if (typeof BroadcastChannel !== "undefined") bus = new BroadcastChannel(noticeKey); } catch { /* 旧版 WebView */ }
    const noticeScope = () => current?.kind === "cloud" ? JSON.stringify([current.address, current.accountId, current.workspaceId, current.resetGeneration ?? 0]) : undefined;
    function relay(collection: LanSyncCollection, key: string | null) {
        const scope = noticeScope();
        if (!scope) return;
        const notice = { scope, collection, key };
        if (bus) { try { bus.postMessage(notice); return; } catch { /* 尝试存储事件 */ } }
        try { localStorage.setItem(noticeKey, JSON.stringify(notice)); localStorage.removeItem(noticeKey); } catch { /* 可能禁用存储事件 */ }
    }
    function onNotice(data: { scope?: string; collection?: LanSyncCollection; key?: string | null } | null) {
        if (!data?.scope || data.scope !== noticeScope() || !data.collection || !lanSyncCollections.includes(data.collection)) return;
        if (data.key === null) incoming.get(data.collection)?.forEach((listener) => listener(null));
        else if (typeof data.key === "string") notify(data.collection, data.key, false);
    }
    if (bus) bus.onmessage = ({ data }) => onNotice(data);
    window.addEventListener("storage", (event) => {
        if (event.key === noticeKey && event.newValue) { try { onNotice(JSON.parse(event.newValue)); } catch { /* 无效通知 */ } }
    });

    function notify(collection: LanSyncCollection, key: string, broadcast = true) {
        const storageKey = collection === "library" || collection === "scripts" || collection === "appPreferences" ? stateKeys[collection] : key;
        incoming.get(collection)?.forEach((listener) => listener(storageKey));
        if (broadcast) relay(collection, key);
    }

    async function read(collection: LanSyncCollection, key: string) {
        if (collection === "channels") return baseChannels.load();
        if (collection !== "library" && collection !== "scripts" && collection !== "appPreferences") return base[collection].getItem(key);
        const json = await base.state.getItem<string>(stateKeys[collection]);
        return json === null ? null : JSON.parse(json);
    }

    async function write(entry: Entry, raw: unknown) {
        const { collection, key } = entry;
        if (collection === "channels") await baseChannels.save((raw ?? []) as ModelChannel[]);
        else if (collection === "library" || collection === "scripts" || collection === "appPreferences") {
            const storageKey = stateKeys[collection];
            if (raw === null) await base.state.removeItem(storageKey);
            else await base.state.setItem(storageKey, JSON.stringify(raw));
        } else if (raw === null) await base[collection].removeItem(key);
        else await base[collection].setItem(key, raw);
        notify(entry.collection, entry.key);
    }

    // 自动保存可能与另一个标签页的同步写入同时提交。画布、资产库在同一事务内读、合并、写入。
    async function applyIncoming(entry: Entry, result: CloudSyncRow, signal: AbortSignal, cloud = false) {
        const { collection, key } = entry;
        const cloudChat = cloud && collection === "chats";
        let changed = false;
        let portable: unknown;
        const merge = (raw: unknown) => {
            signal.throwIfAborted();
            const current = portableLanValue(collection, key, raw);
            portable = cloud ? applyCloudRecord(entry, current, result) : mergeLanValue(collection, entry.value, current, result.value);
            changed = !sameLanRecord(collection, current, portable);
            return changed ? retainLanLocalFields(collection, portable, raw) : raw;
        };
        if (collection === "projects" && base.projects.updateDocument) {
            await base.projects.updateDocument(key, (raw) => merge(raw) as CanvasDocument | null);
            if (changed) notify(collection, key);
        } else if (collection === "library" && base.updateAssetLibrary) {
            await base.updateAssetLibrary(merge);
            if (changed) notify(collection, key);
        } else {
            const value = merge(await read(collection, key));
            if (changed) {
                try { await write(result, value); }
                catch (error) {
                    if (!cloudChat || !(error instanceof StorageError) || error.code !== "STORAGE_CHAT_DELETED") throw error;
                    // 同步取快照后才删除的对话，下一轮用已保存的删除记录覆盖远端旧副本。
                    return null;
                }
            }
        }
        return portable;
    }

    async function localEntries(options?: { sharedWorkspace?: { accountId: string; workspaceId: string }; excludeSharedProjects?: boolean }) {
        const entries = new Map<string, Entry>();
        const excludeSharedProjects = options?.excludeSharedProjects && syncCollections.includes("projects");
        if (options?.sharedWorkspace || excludeSharedProjects) cloudSharedProjects = await directory.getItem<Record<string, string[]>>(cloudSharedProjectsStorageKey) ?? {};
        function add(collection: LanSyncCollection, key: string, value: unknown) {
            const entry = { collection, key, value: portableLanValue(collection, key, value) };
            entries.set(entryId(entry), entry);
        }
        if (options?.sharedWorkspace) {
            const allowed = new Set(cloudSharedProjects[scopeKey(options.sharedWorkspace.accountId, options.sharedWorkspace.workspaceId)] ?? []);
            await base.projects.iterate<unknown, void>((value, key) => {
                if (allowed.has(key)) add("projects", key, value);
            });
            return entries;
        }
        const excluded = excludeSharedProjects ? allSharedProjectIds() : undefined;
        for (const collection of syncCollections) {
            if (collection === "library" || collection === "scripts" || collection === "channels" || collection === "appPreferences") {
                const key = lanSingletonKeys[collection]!;
                const value = await read(collection, key);
                if (value !== null) add(collection, key, value);
            } else if (collection === "chats") {
                // 会话正常删除会保留空记录，局域网和云端都要把它与本机记录缺失区分开。
                for (const { id, thread } of await base.chats.syncRecords()) add(collection, id, thread);
            } else {
                await base[collection].iterate<unknown, void>((value, key) => {
                    if (collection === "projects" && excluded?.has(key)) return;
                    add(collection, key, value);
                });
            }
        }
        if (excludeSharedProjects) {
            // 跨页签的“复制进协作区”可能在扫描途中提交；再次按最新归属过滤快照。
            cloudSharedProjects = await directory.getItem<Record<string, string[]>>(cloudSharedProjectsStorageKey) ?? {};
            for (const key of allSharedProjectIds()) entries.delete(entryId({ collection: "projects", key }));
        }
        return entries;
    }

    copyLocalProjectImpl = async (projectId: string, workspaceId: string) => {
        if (!cloudAccountSession) throw new Error("请先登录云端协同账号。");
        const target = cloudWorkspaces.find((item) => item.id === workspaceId);
        if (!target || target.kind !== "shared") throw new Error("请选择有效的协作工作区。");
        const newId = crypto.randomUUID();
        const accountId = cloudAccountSession.account.id;
        await queue(async () => {
            const source = await base.projects.getItem<CanvasDocument>(projectId);
            if (!source) throw new Error("找不到要复制的源画布。");
            const now = new Date().toISOString();
            const clone = portableLanValue("projects", newId, {
                ...structuredClone(source),
                id: newId,
                createdAt: now,
                updatedAt: now,
            });
            await registerSharedProjects(accountId, workspaceId, [newId]);
            await base.projects.setItem(newId, clone);
        });
        notify("projects", newId);
        publish(status.phase, status.error);
        if (current?.kind === "cloud" && current.workspaceId === workspaceId) change();
        return newId;
    };

    async function reconcile(connection: LanConnection, signal: AbortSignal, only?: Pick<Entry, "collection" | "key">) {
        if (only && !syncCollections.includes(only.collection)) return;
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
        let incomplete = false;
        let missingRecords = false;
        const missingProjects = new Set<string>();
        const missingParent = (value: unknown) => {
            const projectId = (value as { projectId?: string } | null)?.projectId;
            return projectId && missingProjects.has(projectId);
        };
        for (const collection of syncCollections) {
            for (const id of ids) {
                signal.throwIfAborted();
                const [domain, key] = JSON.parse(id) as [LanSyncCollection, string];
                if (domain !== collection) continue;
                const entry = local.get(id) ?? { collection, key, value: null };
                const baseline = await directory.getItem<LanBaseline>(prefix + id);
                const host = byId.get(id);
                // 正常删除会留下带版本的空记录；主机文件缺失不是删除指令。
                if (baseline?.value != null && (!host || (collection === "chats" && !local.has(id)))) {
                    missingRecords = true;
                    if (collection === "projects") missingProjects.add(key);
                    continue;
                }
                // 主机找不到父画布时，上传关联会话可能被当作删除；新会话也留到画布恢复后再接收。
                if (collection === "chats" && (missingParent(entry.value) || missingParent(baseline?.value))) continue;
                const changed = !sameLanRecord(collection, baseline?.value ?? null, entry.value);
                if (!changed && !baseline?.missingMedia && (baseline?.revision ?? "") === (host?.revision ?? "")) continue;
                let uploaded = true;
                let received: LanSyncRow;
                if (changed) {
                    uploaded = await transferMedia(base, connection, entry, "push", signal, media);
                    const response = await request(connection, recordPath(entry), { method: "PUT", signal,
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify({ base: baseline?.value ?? null, value: entry.value, clientId: connection.id }),
                    });
                    received = await check(response).json();
                } else if (host && "value" in host) {
                    received = host;
                } else if (host) {
                    const response = await request(connection, recordPath(entry), { signal });
                    received = await check(response).json();
                } else received = { ...entry, value: null, revision: "" };
                if (collection === "chats" && missingParent(received.value)) continue;
                if (baseline?.missingMedia && !changed) uploaded = await transferMedia(base, connection, received, "push", signal, media);
                const downloaded = await transferMedia(base, connection, received, "pull", signal, media);
                const complete = downloaded && (uploaded || !sameLanRecord(collection, entry.value, received.value));
                if (!complete) incomplete = true;
                await queue(async () => {
                    signal.throwIfAborted();
                    const merged = await applyIncoming(entry, received, signal);
                    await directory.setItem(prefix + id, complete ? received : { ...received, missingMedia: true });
                    if (!sameLanRecord(collection, merged, received.value)) change();
                });
            }
        }
        if (incomplete) return lanMissingMediaMessage;
        if (missingRecords) return "部分同步记录文件缺失，已保留现有副本。请检查工作区后重新连接。";
    }

    async function reconcileCloud(connection: CloudWorkspaceConnection, client: NonNullable<typeof cloudWorkspaceClient>, signal: AbortSignal) {
        const workspace = cloudWorkspaceDetail;
        signal.throwIfAborted();
        if (!workspace || workspace.id !== connection.workspaceId) return;
        const isShared = workspace.kind === "shared";
        if (isShared && !syncCollections.includes("projects")) return;
        const api = await client;
        const previousStatus = status;
        if (status.phase === "connecting" || status.phase === "syncing") publish("syncing", undefined, "reading-records");
        const allowedCollections: readonly LanSyncCollection[] = isShared ? cloudSharedSyncCollections : syncCollections;
        const generation = cloudResetGeneration(connection.resetGeneration);
        const prefix = generation === 0 ? `cloud-v2:${connection.accountId}:${connection.workspaceId}:`
            : `cloud-vg:${connection.accountId}:${connection.workspaceId}:${generation}:`;
        const local = await queue(() => localEntries(isShared
            ? { sharedWorkspace: { accountId: connection.accountId, workspaceId: connection.workspaceId } }
            : { excludeSharedProjects: true }));
        const entries = new Map<string, Entry>();
        await api.indexDirect(base, local.values(), signal);
        for (const entry of local.values()) entries.set(await api.recordSlot(entry.collection, entry.key), entry);
        const recovering = previousStatus.phase === "offline" && status.phase === "offline" && previousStatus.error === status.error;
        if (!signal.aborted && (status.phase === "syncing" || recovering)) publish("syncing", undefined, "applying-records");
        const transferred = new Set<string>();
        const failedFiles = new Map<string, Error>();
        let sharedListDirty = false;
        let firstFailure: string | undefined;
        let missingChats = false;
        const failedSlots = new Set<string>();
        const checkedProjects = new Set<string>();
        const skippedKey = prefix + "phone-skipped";
        const skipped = syncCollections.includes("projects") ? undefined :
            await directory.getItem<Record<string, string>>(skippedKey) ?? {};
        let skippedDirty = false;
        const manifest = new Map<string, string>();
        const pages: string[][] = []; // 只保留槽位和版本；不把整库密文/解密记录放进内存。
        for await (const page of api.pages(signal)) {
            pages.push(page.map(({ slot, revision }) => { manifest.set(slot, revision); return slot; }));
        }
        if (skipped) {
            for (const slot of Object.keys(skipped)) {
                if (manifest.get(slot) === skipped[slot]) continue;
                delete skipped[slot];
                skippedDirty = true;
            }
        }

        function noteFailure(slot: string, error: unknown) {
            signal.throwIfAborted();
            // 工作区级错误必须交回外层处理，不能继续用旧会话或旧代际写入。
            if (error instanceof CloudSyncError && ![404, 413].includes(error.status) &&
                !["RECORD_REVISION_CONFLICT", "ASSET_ID_CONFLICT", "ASSET_LEASE_EXPIRED", "ASSET_UPLOAD_INCOMPLETE"].includes(error.code ?? "")) throw error;
            if (error instanceof TypeError || (error instanceof Error && error.name === "AbortError")) throw error;
            failedSlots.add(slot);
            firstFailure ??= error instanceof CloudSyncError ? error.message : "记录或素材未通过校验，或未能写入本机。";
        }

        type Job = { slot: string; entry?: Entry; baseline: CloudSyncRow | null };
        async function jobFor(slot: string): Promise<Job | undefined> {
            signal.throwIfAborted();
            if (checkedProjects.has(slot) || failedSlots.has(slot)) return;
            const entry = entries.get(slot);
            if (!entry && skipped?.[slot]) return;
            const baseline = await directory.getItem<CloudSyncRow>(prefix + slot);
            if (baseline && !allowedCollections.includes(baseline.collection)) return;
            if (baseline?.collection === "chats" && baseline.value != null && !entry) {
                missingChats = true;
                return;
            }
            if (baseline && manifest.get(slot) === baseline.revision && sameLanRecord(baseline.collection, entry?.value ?? null, baseline.value)) return;
            return { slot, entry, baseline };
        }

        // 盲化槽位没有父子顺序。对话先到时只补读尚未处理的父画布，不能用坏画布推进对话基线。
        async function ensureProject(key: string): Promise<void> {
            const slot = await api.recordSlot("projects", key);
            if (!checkedProjects.has(slot) && !failedSlots.has(slot)) {
                const job = await jobFor(slot);
                if (job) {
                    const revision = manifest.get(slot);
                    await apply(job, revision ? job.baseline?.revision === revision ? job.baseline : api.getRecord(slot, signal) : undefined);
                }
                checkedProjects.add(slot);
            }
            if (failedSlots.has(slot)) throw new Error("关联画布尚未同步。");
        }

        async function apply(job: Job, sourceRow: CloudSyncRow | Promise<CloudSyncRow> | undefined) {
            const { slot, baseline } = job;
            let remote: CloudSyncRow | undefined;
            try { remote = await sourceRow; }
            catch (error) { noteFailure(slot, error); return; }
            const source = job.entry ?? remote ?? baseline;
            if (!source) return;
            if (!allowedCollections.includes(source.collection)) {
                // 仅缓存已验证的版本，不能将手机跳过的记录当作本地删除。
                if (skipped && remote) {
                    skipped[slot] = remote.revision;
                    skippedDirty = true;
                }
                return;
            }
            const { collection, key } = source;
            const entry: Entry = job.entry ?? { collection, key, value: null };
            const deletedChat = collection === "chats" && job.entry?.value === null;
            if (status.phase === "syncing" && status.cloudSyncStage !== collection) publish("syncing", undefined, collection);

            async function files(value: unknown, direction: "push" | "pull") {
                for (const target of lanMediaReferences(collection, value)) {
                    const id = JSON.stringify([direction, target.collection, target.key]);
                    if (transferred.has(id)) continue;
                    const previousFailure = failedFiles.get(id);
                    if (previousFailure) throw previousFailure;
                    try {
                        await observeAssetDownload(
                            via => api.asset(base[target.collection], target, direction, collection, signal, via),
                            assetDownload => {
                                if (signal.aborted || current !== connection) return;
                                status = { ...status, assetDownload };
                                observers.forEach(listener => listener());
                            },
                        );
                    } catch (error) {
                        if (error instanceof Error) failedFiles.set(id, error);
                        throw error;
                    }
                    transferred.add(id);
                }
            }

            try {
                let retried = false;
                for (;;) {
                    signal.throwIfAborted();
                    const merged = deletedChat ? { ...entry, value: null } : mergeCloudRecord(entry, baseline, remote);
                    const value = merged.value;
                    if (collection === "chats" && value && typeof value === "object" && "projectId" in value && typeof value.projectId === "string") {
                        await ensureProject(value.projectId);
                    }
                    if ((!deletedChat || remote) && sameCloudRecord(merged, remote)) break;
                    for (const target of lanMediaReferences(collection, remote?.value)) {
                        transferred.add(JSON.stringify(["push", target.collection, target.key]));
                    }
                    await files(value, "push");
                    try {
                        remote = await api.putRecord(slot, merged, remote?.revision ?? null, signal);
                        break;
                    } catch (error) {
                        if (!(error instanceof CloudSyncError) || error.code !== "RECORD_REVISION_CONFLICT" || retried) throw error;
                        // 仅重读争用的记录，使用原始共同基线重算一次；持续争用不阻塞其他槽位。
                        retried = true;
                        remote = await api.getRecord(slot, signal);
                    }
                }
                if (!remote) return;
                const result = remote;
                await files(result.value, "pull");
                if (isShared && collection === "projects" && result.value !== null) {
                    if (await registerSharedProjects(connection.accountId, connection.workspaceId, [key])) sharedListDirty = true;
                }
                await queue(async () => {
                    signal.throwIfAborted();
                    const value = await applyIncoming(entry, result, signal, true);
                    signal.throwIfAborted();
                    await directory.setItem(prefix + slot, result);
                    if (!sameLanRecord(collection, value, result.value)) pending = true;
                });
                if (collection === "projects") checkedProjects.add(slot);
            } catch (error) {
                noteFailure(slot, error);
            }
        }

        try {
            const handled = new Set<string>();
            // 确定的单例优先；脚本/频道配置先于依赖它们的画布落地。
            for (const collection of allowedCollections) {
                const key = lanSingletonKeys[collection];
                if (!key) continue;
                const slot = await api.recordSlot(collection, key);
                handled.add(slot);
                const job = await jobFor(slot);
                if (job) {
                    const revision = manifest.get(slot);
                    await apply(job, revision ? job.baseline?.revision === revision ? job.baseline : api.getRecord(slot, signal) : undefined);
                }
            }
            for (const slots of pages) {
                const missing = new Map<string, Job>();
                for (const slot of slots) {
                    if (handled.has(slot)) continue;
                    handled.add(slot);
                    const job = await jobFor(slot);
                    if (!job) continue;
                    if (job.baseline?.revision === manifest.get(slot) && job.baseline) await apply(job, job.baseline);
                    else missing.set(slot, job);
                }
                if (!missing.size) continue;
                for await (const item of api.batch([...missing.keys()], signal)) {
                    const job = missing.get(item.slot);
                    if (!job) throw new Error("云端批次包含未请求的记录。");
                    if (!checkedProjects.has(item.slot) && !failedSlots.has(item.slot)) await apply(job, api.decryptRecord(item.slot, item));
                    missing.delete(item.slot);
                }
                if (missing.size) throw new Error("云端记录列表已变动，稍后将重新核对。");
            }
            for (const slot of entries.keys()) {
                if (handled.has(slot)) continue;
                const job = await jobFor(slot);
                if (job) await apply(job, undefined);
            }
            if (skippedDirty && skipped) {
                signal.throwIfAborted();
                await directory.setItem(skippedKey, skipped);
            }
            if (firstFailure) return `部分记录尚未同步，本机副本已保留。${firstFailure}`;
            if (missingChats) return "部分本机会话记录缺失，未向云端发送删除。请检查本机存储后重新连接。";
        } finally {
            if (sharedListDirty) {
                if (!signal.aborted) publish(status.phase, status.error);
            }
        }
    }

    function synchronize(connection: Connection, signal: AbortSignal, only?: Pick<Entry, "collection" | "key">) {
        const run = syncQueue.then(() => {
            signal.throwIfAborted();
            const session = cloudWorkspaceClient;
            const apply = () => connection.kind === "cloud" ? reconcileCloud(connection, session!, signal) : reconcile(connection, signal, only);
            return navigator.locks ? navigator.locks.request("infinite-canvas-lan-sync", { signal }, apply) : apply();
        });
        syncQueue = run.then(() => {}, () => {});
        return run;
    }

    syncConversation = async (connection, signal, key) => {
        if (await synchronize(connection, signal, { collection: "agentRecords", key })) change();
    };

    change = (target) => {
        pendingTarget = !pending || (target && pendingTarget && entryId(target) === entryId(pendingTarget)) ? target : undefined;
        pending = true;
        if (syncing || !current || !controller || controller.signal.aborted) return;
        if (current.kind === "cloud" && !cloudWorkspaceClient) return;
        if (current.kind === "cloud" && (status.phase === "unauthorized" || status.phase === "revoked")) return;
        const connection = current, { signal } = controller;
        syncing = true;
        if (connection.kind === "cloud") activeCloudSync = signal;
        const run = async () => {
            while (pending && !signal.aborted) {
                if (cloudRetry?.signal === signal && cloudRetry.at > Date.now()) {
                    await waitForReconnect(signal, cloudRetry.at - Date.now());
                    if (signal.aborted) return;
                }
                const only = connection.kind !== "cloud" && status.phase === "online" ? pendingTarget : undefined;
                pendingTarget = undefined;
                pending = false;
                const partial = await synchronize(connection, signal, only);
                if (!signal.aborted) publish(partial ? "offline" : "online", partial || undefined);
            }
        };
        void run().catch(async (error) => {
            if (!signal.aborted) {
                pending = false;
                const reason = error instanceof Error ? error.message : "";
                if (connection.kind === "cloud") {
                    if (error instanceof CloudSyncError && error.status === 401) {
                        suspendCloudUnauthorized(reason);
                    } else if (error instanceof CloudSyncError && error.status === 403) {
                        await suspendCloudRevoked(reason);
                    } else if (error instanceof CloudSyncError && error.code === "WORKSPACE_RESET") {
                        pauseCloudReset(connection, error.resetGeneration);
                    } else if (error instanceof CloudSyncError && error.code === "KEY_EPOCH_CHANGED") {
                        await refreshCloudWorkspaces().catch(() => {});
                        cloudRetry = { signal, at: Date.now() + cloudFallbackPollMs };
                        pending = !signal.aborted;
                    } else if (error instanceof CloudSyncError && error.status === 429) {
                        cloudRetry = { signal, at: Date.now() + (error.retryAfterMs ?? cloudFallbackPollMs) };
                        publish("offline", reason || "云服务限流，稍后自动继续。");
                        pending = true;
                    } else if (error instanceof CloudSyncError && (error.status === 507 || error.status === 413 || error.status === 503)) {
                        publish("offline", reason);
                    } else {
                        publish("offline", reason || "有记录暂未同步，修改已保存在此设备。");
                    }
                    return;
                }
                if (!/^LAN_HTTP_4/.test(reason)) reconnect?.();
                publish(reason === "LAN_UNAUTHORIZED" ? "unauthorized" : "offline",
                    /^LAN_HTTP_[45]/.test(reason) ? "有记录暂未同步，修改已保存在此设备。" : undefined);
            }
        }).finally(() => {
            if (activeCloudSync === signal) activeCloudSync = undefined;
            syncing = false;
            if (pending) change();
        });
    };

    function localWrite<T>(fn: () => Promise<T>, scope?: { collection: LanSyncCollection; key?: string }) {
        return queue(fn).then((value) => {
            if (!current || (scope && !syncCollections.includes(scope.collection))) return value;
            if (current.kind === "cloud" && cloudWorkspaceDetail?.kind === "shared") {
                if (scope && scope.collection !== "projects") return value;
                if (scope?.key) {
                    const allowed = cloudSharedProjects[scopeKey(current.accountId, current.workspaceId)] ?? [];
                    if (!allowed.includes(scope.key)) return value;
                }
            }
            if (scope) relay(scope.collection, scope.key ?? null);
            change(current.kind === "cloud" ? undefined : lanRecordTarget(scope?.collection, scope?.key));
            return value;
        });
    }

    function wrapped(storage: StorageCollection, ...collections: LanSyncCollection[]): StorageCollection {
        const callbacks = new Set<(key: string | null) => void>();
        for (const collection of collections) incoming.set(collection, callbacks);
        const primary = collections[0];
        return {
            getItem: storage.getItem.bind(storage), iterate: storage.iterate.bind(storage),
            setItem: (key, value) => localWrite(() => storage.setItem(key, value), { collection: primary, key }),
            removeItem: (key) => localWrite(() => storage.removeItem(key), { collection: primary, key }),
            clear: () => localWrite(() => storage.clear(), { collection: primary }),
            subscribe(listener) { callbacks.add(listener); return () => { callbacks.delete(listener); }; },
        };
    }

    const state = wrapped(base.state, "library", "scripts", "appPreferences");
    let scriptSnapshot: string | null = null;
    const portableScripts = (json: string | null) => portableLanValue("scripts", "state", json === null ? null : JSON.parse(json));
    useStorage = {
        ...base,
        projects: { ...base.projects, ...wrapped(base.projects, "projects"),
            ...(base.projects.updateDocument && { updateDocument: (key: string, update: (raw: CanvasDocument | null) => CanvasDocument | null) =>
                localWrite(() => base.projects.updateDocument!(key, update), { collection: "projects", key }) }),
        },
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
                // 采集凭据、回执与待发队列只在本机保存，不触发工作区同步。
                if (key.startsWith("capture")) return base.state.setItem(key, value);
                if (key === appPreferencesKey) return localWrite(() => base.state.setItem(key, value), { collection: "appPreferences", key: "state" });
                if (key !== callScriptDirectoryKey || typeof value !== "string") return state.setItem(key, value);
                const expected = scriptSnapshot;
                return localWrite(async () => {
                    const current = await base.state.getItem<string>(key);
                    const merged = mergeLanValue("scripts", portableScripts(expected), portableScripts(value), portableScripts(current));
                    const json = JSON.stringify(retainLanLocalFields("scripts", merged, JSON.parse(value)));
                    scriptSnapshot = await base.state.setItem(key, json);
                    return json as T;
                }, { collection: "scripts", key: "state" });
            },
        },
        chats: { ...base.chats, ...wrapped(base.chats, "chats"),
            compareSync: (expected, next) => localWrite(() => base.chats.compareSync(expected, next), { collection: "chats" }),
            deleteThread: (id, projectId, updatedAt) => localWrite(() => base.chats.deleteThread(id, projectId, updatedAt), { collection: "chats", key: id }),
        },
        agentRecords: wrapped(base.agentRecords, "agentRecords"),
        styles: wrapped(base.styles, "styles"),
        imageStyles: wrapped(base.imageStyles, "imageStyles"),
        imageRecords: wrapped(base.imageRecords, "imageRecords"),
        videoRecords: wrapped(base.videoRecords, "videoRecords"),
        audioRecords: wrapped(base.audioRecords, "audioRecords"),
        ...(base.updateAssetLibrary && { updateAssetLibrary: (update: (current: unknown) => unknown) =>
            localWrite(() => base.updateAssetLibrary!(update), { collection: "library", key: "state" }) }),
        editAssetLibrary: (edits) => localWrite(() => base.editAssetLibrary(edits), { collection: "library", key: "state" }),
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
            }, { collection: "channels", key: "channels" });
        },
        subscribe(listener) { channelListeners.add(listener); return () => { channelListeners.delete(listener); }; },
    };
    return { storage: useStorage, channels };
}
