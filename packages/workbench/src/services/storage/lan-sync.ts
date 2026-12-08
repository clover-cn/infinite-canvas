import localforage from "localforage";
import { createParser } from "eventsource-parser";
import type { CanvasDocument } from "@infinite-canvas/shared/canvas/schema/canvas";
import type { StorageAdapter, StorageCollection } from "@infinite-canvas/shared/storage";
import {
    cloudSharedSyncCollections,
    type CloudAccountInfo,
    type CloudAvailability,
    type CloudPhase,
    type CloudSyncStage,
    type CloudWorkspaceKind,
    type CloudWorkspaceStatus,
    type CloudWorkspaceSummary,
} from "@infinite-canvas/shared/cloud-sync";
import { assetLibraryKey } from "@infinite-canvas/shared/sync-records";
import {
    appPreferencesKey,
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
import { appDatabase } from "@workbench/utils/indexed-db";
import type { ChannelAdapter } from "../channels/runtime";
import { network, type NativeTransfer } from "../network/runtime";
import { importNativeMedia, nativeMediaInfo } from "./mobile-media";
import { isNativeWorkbench } from "../workbench-device";
import { nanoid } from "nanoid";
import { receiveWorkspaceRun, receiveWorkspaceRuns, setLanRunTransport, type WorkspaceRun } from "../lan-workspace";
import { cloudServerAddress, setCloudUsageSyncEnabled } from "../cloud-runtime";
import {
    cancelCloudInviteDirect,
    clearCloudWorkspaceDirect,
    CloudSyncError,
    createCloudInviteDirect,
    createCloudWorkspaceClient,
    createCloudWorkspaceDirect,
    deleteCloudWorkspaceDirect,
    getCloudWorkspaceDetailDirect,
    leaveCloudWorkspaceDirect,
    listCloudWorkspacesDirect,
    loginCloudAccountDirect,
    logoutCloudAccountDirect,
    recoverCloudPasswordDirect,
    redeemCloudInviteDirect,
    registerCloudAccountDirect,
    revokeCloudMemberDirect,
    type CloudAccountSession,
    type CloudAuthBridge,
} from "../cloud-collaboration";

type LanConnection = { kind?: "lan"; address: string; fingerprint: string; workspace: string; token: string; id: string };
type CloudWorkspaceConnection = { kind: "cloud"; address: string; accountId: string; workspaceId: string };
type Connection = LanConnection | CloudWorkspaceConnection;

export type LocalCloudState = {
    phase: CloudPhase;
    syncStage?: CloudSyncStage;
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

export type LocalLanState = {
    sharing: boolean;
    hostAddress?: string;
    platform?: "cli" | "desktop";
    cloudReleaseChannel?: string;
    client: { phase: "idle" | "connecting" | "online" | "offline" | "unauthorized"; address?: string; error?: string; saved: boolean };
    cloud?: LocalCloudState;
};

type Status = {
    kind?: "lan" | "cloud";
    address?: string;
    phase: CloudPhase;
    cloudSyncStage?: CloudSyncStage;
    error?: string;
    hostSharing?: boolean;
    hostAddress?: string;
    savedLan?: boolean;
    localPlatform?: "cli" | "desktop";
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
let controller: AbortController | undefined;
let useStorage: StorageAdapter | undefined;
let change: () => void = () => {};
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
    updateSession: async (next) => {
        cloudAccountSession = next;
        await directory.setItem(cloudAccountStorageKey, next);
    },
};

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

function addSharedProject(accountId: string, workspaceId: string, projectId: string) {
    const key = scopeKey(accountId, workspaceId);
    const list = cloudSharedProjects[key] ?? [];
    if (list.includes(projectId)) return false;
    cloudSharedProjects = { ...cloudSharedProjects, [key]: [...list, projectId] };
    return true;
}

export function getLanSyncStatus() { return status; }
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
        error: cloudActive ? state.cloud!.error : lanActive ? state.client.error : undefined,
        hostSharing: state.sharing,
        hostAddress: state.hostAddress,
        savedLan: state.client.saved,
        localPlatform: state.platform ?? "cli",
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
    const data = await response.json().catch(() => null) as (T & { message?: string }) | null;
    if (!response.ok) throw new Error(data?.message || "操作失败，请重试。");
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
    const address = cloudServerAddress();
    if (!address) return;
    const [legacyPair, legacyConn, savedShared, savedAccount, savedActive] = await Promise.all([
        directory.getItem<Record<string, unknown>>("cloud-pairing"),
        directory.getItem<Record<string, unknown>>("connection"),
        directory.getItem<Record<string, string[]>>(cloudSharedProjectsStorageKey),
        directory.getItem<CloudAccountSession>(cloudAccountStorageKey),
        directory.getItem<CloudWorkspaceConnection>(cloudActiveWorkspaceStorageKey),
    ]);
    cloudHasLegacyPairing = Boolean(legacyPair?.code || (legacyConn?.kind === "cloud" && legacyConn.code));
    if (savedShared && typeof savedShared === "object") cloudSharedProjects = savedShared;
    if (savedAccount && savedAccount.address === address) {
        cloudAccountSession = savedAccount;
        try {
            cloudWorkspaces = await listCloudWorkspacesDirect(authBridge);
        } catch (error) {
            if (error instanceof CloudSyncError && error.status === 401) {
                publish("unauthorized", "登录会话已过期，请重新登录。");
                return;
            }
        }
        if (
            savedActive &&
            savedActive.kind === "cloud" &&
            savedActive.address === address &&
            savedActive.accountId === savedAccount.account.id &&
            !current
        ) {
            await connectCloudWorkspace(savedActive.workspaceId).catch((error) => {
                publish("offline", error instanceof Error ? error.message : "暂时无法连接云端工作区。");
            });
            return;
        }
    }
    publish(status.phase, status.error);
}

async function applyBrowserAccountSession(session: CloudAccountSession) {
    if (current?.kind === "cloud") await disconnectLanSync();
    cloudAccountSession = session;
    await directory.setItem(cloudAccountStorageKey, session);
    cloudWorkspaces = await listCloudWorkspacesDirect(authBridge);
    cloudWorkspaceDetail = undefined;
    cloudWorkspaceClient = undefined;
    publish(current ? status.phase : "idle");
}

export async function registerCloudAccount(username: string, password: string, inviteCode?: string) {
    if (localMode) {
        const result = await requestLocalApi<{ recoveryKey: string; state: LocalLanState }>("/api/lan/cloud/register", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ username, password, ...(inviteCode?.trim() ? { inviteCode: inviteCode.trim() } : {}) }),
        });
        receiveLocalLanState(result.state);
        return { recoveryKey: result.recoveryKey };
    }
    const { session, recoveryKey } = await registerCloudAccountDirect(username, password, inviteCode);
    await applyBrowserAccountSession(session);
    return { recoveryKey };
}

export async function loginCloudAccount(username: string, password: string) {
    if (localMode) {
        await requestLocalCloud("/login", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ username, password }),
        });
        return;
    }
    const session = await loginCloudAccountDirect(username, password);
    await applyBrowserAccountSession(session);
    const personal = cloudWorkspaces.find((item) => item.kind === "personal");
    if (personal && !cloudHasLegacyPairing && current?.kind !== "lan") {
        await connectCloudWorkspace(personal.id);
    }
}

export async function recoverCloudPassword(username: string, recoveryKey: string, newPassword: string) {
    if (localMode) {
        const result = await requestLocalApi<{ recoveryKey: string; state: LocalLanState }>("/api/lan/cloud/recover", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ username, recoveryKey, newPassword }),
        });
        receiveLocalLanState(result.state);
        return { recoveryKey: result.recoveryKey };
    }
    const { session, recoveryKey: nextRecoveryKey } = await recoverCloudPasswordDirect(username, recoveryKey, newPassword);
    await applyBrowserAccountSession(session);
    return { recoveryKey: nextRecoveryKey };
}

export async function logoutCloudAccount() {
    if (localMode) {
        await requestLocalCloud("/logout", { method: "POST" });
        return;
    }
    const active = cloudAccountSession;
    if (current?.kind === "cloud") await disconnectLanSync();
    if (active) await logoutCloudAccountDirect(active);
    cloudAccountSession = undefined;
    cloudWorkspaces = [];
    cloudWorkspaceDetail = undefined;
    cloudWorkspaceClient = undefined;
    await directory.removeItem(cloudAccountStorageKey);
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
            const detail = await getCloudWorkspaceDetailDirect(authBridge, current.workspaceId);
            cloudWorkspaceDetail = detail;
            cloudWorkspaceClient = createCloudWorkspaceClient(authBridge, detail);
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

export async function connectCloudWorkspace(workspaceId: string, preloaded?: CloudWorkspaceStatus) {
    if (localMode) {
        await requestLocalCloud(`/workspaces/${encodeURIComponent(workspaceId)}/connect`, { method: "POST" });
        return;
    }
    if (!cloudAccountSession) throw new Error("请先登录云端协同账号。");
    const detail = preloaded ?? await getCloudWorkspaceDetailDirect(authBridge, workspaceId);
    if (detail.kind === "personal" && cloudHasLegacyPairing) await dismissLegacyCloudPairing();
    const connection: CloudWorkspaceConnection = {
        kind: "cloud",
        address: cloudAccountSession.address,
        accountId: cloudAccountSession.account.id,
        workspaceId: detail.id,
    };
    cloudWorkspaceDetail = detail;
    await directory.removeItem("connection");
    await directory.setItem(cloudActiveWorkspaceStorageKey, connection);
    connect(connection, detail);
}

export async function clearCloudWorkspace(workspaceId: string) {
    if (localMode) {
        await requestLocalCloud(`/workspaces/${encodeURIComponent(workspaceId)}/clear`, { method: "POST" });
        return;
    }
    if (!cloudAccountSession) throw new Error("请先登录云端协同账号。");
    const accountId = cloudAccountSession.account.id;
    await pauseClearedCloudWorkspace(workspaceId);
    await clearCloudWorkspaceDirect(authBridge, workspaceId);
    await clearCloudSyncBaseline(accountId, workspaceId);
    await refreshCloudWorkspaces();
}

async function pauseClearedCloudWorkspace(workspaceId: string) {
    const connection = current;
    if (connection?.kind !== "cloud" || connection.workspaceId !== workspaceId) return;
    controller?.abort();
    await syncQueue;
    if (current === connection) await disconnectLanSync();
}

async function clearCloudSyncBaseline(accountId: string, workspaceId: string) {
    const prefix = `cloud-v2:${accountId}:${workspaceId}:`;
    const keys = await directory.keys();
    for (const key of keys) {
        if (key.startsWith(prefix)) await directory.removeItem(key);
    }
}

export async function deleteCloudWorkspace(workspaceId: string) {
    if (localMode) {
        await requestLocalCloud(`/workspaces/${encodeURIComponent(workspaceId)}`, { method: "DELETE" });
        return;
    }
    if (!cloudAccountSession) throw new Error("请先登录云端协同账号。");
    await deleteCloudWorkspaceDirect(authBridge, workspaceId);
    const prefix = `cloud-v2:${cloudAccountSession.account.id}:${workspaceId}:`;
    const keys = await directory.keys();
    for (const key of keys) {
        if (key.startsWith(prefix)) await directory.removeItem(key);
    }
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
        cloudWorkspaceDetail = updated;
        cloudWorkspaceClient = createCloudWorkspaceClient(authBridge, updated);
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
    controller?.abort();
    setLanRunTransport();
    current = connection;
    cloudWorkspaceDetail = connection.kind === "cloud" ? preloadedWorkspace : undefined;
    cloudWorkspaceClient = connection.kind === "cloud" && preloadedWorkspace
        ? createCloudWorkspaceClient(authBridge, preloadedWorkspace)
        : undefined;
    setCloudUsageSyncEnabled(connection.kind === "cloud");
    controller = new AbortController();
    const { signal } = controller;
    publish("connecting");
    if (connection.kind === "cloud") void watchCloud(connection, signal);
    else void watch(connection, signal);
}

function waitForReconnect(signal: AbortSignal, delayMs = 3000) {
    return new Promise<void>((resolve) => {
        const retry = setTimeout(stop, delayMs);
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

const cloudFallbackPollMs = 30_000;

type CloudEvent =
    | { type: "ready"; workspace: CloudWorkspaceStatus }
    | { type: "record" | "asset"; slot: string; sourceSession?: string }
    | { type: "status" }
    | { type: "key_rotated"; epoch: number }
    | { type: "revoked" }
    | { type: "session_revoked" }
    | { type: "cleared" }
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
        const previous = JSON.stringify(cloudWorkspaceDetail);
        cloudWorkspaceDetail = detail;
        cloudWorkspaceClient = createCloudWorkspaceClient(authBridge, detail);
        await cloudWorkspaceClient;
        if (signal.aborted) return false;
        if (previous !== JSON.stringify(detail)) publish(status.phase, status.error);
        if (triggerSync) change();
        return true;
    }

    try {
        if (!cloudWorkspaceClient) {
            const detail = await getCloudWorkspaceDetailDirect(authBridge, connection.workspaceId, signal);
            await applyDetail(detail, false);
        }
        while (!signal.aborted) {
            const api = await cloudWorkspaceClient!;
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
                const response = await api.openEvents(requestSignal);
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
                    const detail = await response.json().catch(() => null) as { error?: string } | null;
                    const message = detail?.error || `云端协同连接失败（${response.status}）。`;
                    consecutiveFailures++;
                    if (response.status === 503 && detail?.error) publish("offline", message);
                    else reportEventStreamInterrupted(message);
                    nextDelay = response.status === 503 || consecutiveFailures > 1 ? cloudFallbackPollMs : 3000;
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
                            if (event.type === "ready") {
                                void applyDetail(event.workspace, true).catch(() => {
                                    stopped = true;
                                    suspendCloudUnauthorized("无法解锁工作区密钥，请重新登录。");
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
                                void pauseClearedCloudWorkspace(connection.workspaceId).then(async () => {
                                    await clearCloudSyncBaseline(connection.accountId, connection.workspaceId);
                                    await refreshCloudWorkspaces();
                                }).catch((error) => console.error("[云端协同] 清理后暂停同步失败", error));
                                return;
                            }
                            if (event.type === "status" || event.type === "key_rotated") {
                                void getCloudWorkspaceDetailDirect(authBridge, connection.workspaceId, requestSignal).then((detail) => {
                                    if (!requestSignal.aborted) void applyDetail(detail, true);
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
                        nextDelay = cloudFallbackPollMs;
                    } else {
                        reportEventStreamInterrupted();
                        nextDelay = 3000;
                    }
                }
            } catch (error) {
                stream.abort();
                if (signal.aborted) return;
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
            } else {
                suspendCloudUnauthorized(error instanceof Error ? error.message : "无法解锁工作区密钥，请重新登录。");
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

    const stateKeys = { library: assetLibraryKey, scripts: callScriptDirectoryKey, appPreferences: appPreferencesKey };

    function notify(collection: LanSyncCollection, key: string) {
        const storageKey = collection === "library" || collection === "scripts" || collection === "appPreferences" ? stateKeys[collection] : key;
        incoming.get(collection)?.forEach((listener) => listener(storageKey));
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

    async function localEntries(options?: { sharedWorkspace?: { accountId: string; workspaceId: string }; excludeSharedProjects?: boolean }) {
        const entries = new Map<string, Entry>();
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
        const excluded = options?.excludeSharedProjects ? allSharedProjectIds() : undefined;
        for (const collection of lanSyncCollections) {
            if (collection === "library" || collection === "scripts" || collection === "channels" || collection === "appPreferences") {
                const key = lanSingletonKeys[collection]!;
                const value = await read(collection, key);
                if (value !== null) add(collection, key, value);
            } else {
                await base[collection].iterate<unknown, void>((value, key) => {
                    if (collection === "projects" && excluded?.has(key)) return;
                    add(collection, key, value);
                });
            }
        }
        return entries;
    }

    copyLocalProjectImpl = async (projectId: string, workspaceId: string) => {
        if (!cloudAccountSession) throw new Error("请先登录云端协同账号。");
        const target = cloudWorkspaces.find((item) => item.id === workspaceId);
        if (!target || target.kind !== "shared") throw new Error("请选择有效的协作工作区。");
        const newId = crypto.randomUUID();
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
            await base.projects.setItem(newId, clone);
        });
        if (addSharedProject(cloudAccountSession.account.id, workspaceId, newId)) {
            await directory.setItem(cloudSharedProjectsStorageKey, cloudSharedProjects);
        }
        notify("projects", newId);
        publish(status.phase, status.error);
        if (current?.kind === "cloud" && current.workspaceId === workspaceId) change();
        return newId;
    };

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

    async function reconcileCloud(connection: CloudWorkspaceConnection, client: NonNullable<typeof cloudWorkspaceClient>, signal: AbortSignal) {
        const api = await client;
        const workspace = cloudWorkspaceDetail;
        signal.throwIfAborted();
        if (!workspace || workspace.id !== connection.workspaceId) return;
        const previousStatus = status;
        if (status.phase === "connecting" || status.phase === "syncing") publish("syncing", undefined, "reading-records");
        const isShared = workspace.kind === "shared";
        const allowedCollections: readonly LanSyncCollection[] = isShared ? cloudSharedSyncCollections : lanSyncCollections;
        const prefix = `cloud-v2:${connection.accountId}:${connection.workspaceId}:`;
        const [local, manifest, keys] = await Promise.all([
            queue(() => localEntries(isShared
                ? { sharedWorkspace: { accountId: connection.accountId, workspaceId: connection.workspaceId } }
                : { excludeSharedProjects: true })),
            api.manifest(signal),
            directory.keys(),
        ]);
        const indexed = new Map(manifest.map((row) => [row.slot, row.revision]));
        const baselines = new Map<string, LanSyncRow>();
        const entries = new Map<string, Entry>();
        for (const key of keys) {
            if (!key.startsWith(prefix)) continue;
            const baseline = await directory.getItem<LanSyncRow>(key);
            if (baseline && allowedCollections.includes(baseline.collection)) baselines.set(key.slice(prefix.length), baseline);
        }
        for (const entry of local.values()) entries.set(await api.recordSlot(entry.collection, entry.key), entry);
        for (const [slot, baseline] of baselines) if (!entries.has(slot)) entries.set(slot, { collection: baseline.collection, key: baseline.key, value: null });
        const recovering = previousStatus.phase === "offline" && status.phase === "offline" && previousStatus.error === status.error;
        if (!signal.aborted && (status.phase === "syncing" || recovering)) {
            publish("syncing", undefined, "applying-records");
        }
        const transferred = new Set<string>();
        let sharedListDirty = false;
        let remoteEntriesLoaded = false;
        try {
            for (const collection of allowedCollections) {
                const key = lanSingletonKeys[collection];
                if (key) {
                    const slot = await api.recordSlot(collection, key);
                    if (indexed.has(slot) && !entries.has(slot)) entries.set(slot, { collection, key, value: null });
                } else if (!remoteEntriesLoaded) {
                    // 先按确定的槽位同步配置和素材库，再逐条读取其他远端记录的分类。
                    for (const slot of indexed.keys()) {
                        if (entries.has(slot)) continue;
                        const remote = await api.getRecord(slot, signal);
                        entries.set(slot, { ...remote, value: null });
                    }
                    remoteEntriesLoaded = true;
                }
                for (const [slot, entry] of entries) {
                    if (entry.collection !== collection) continue;
                    signal.throwIfAborted();
                    const baseline = baselines.get(slot);
                    const revision = indexed.get(slot);
                    if (revision === baseline?.revision && sameLanRecord(collection, entry.value, baseline?.value ?? null)) continue;
                    if (status.phase === "syncing" && status.cloudSyncStage !== collection) publish("syncing", undefined, collection);
                    const remote = revision ? revision === baseline?.revision ? baseline : await api.getRecord(slot, signal) : undefined;
                    const merged = mergeLanValue(collection, baseline?.value ?? null, entry.value, remote?.value ?? null);
                    let received = remote;
                    if (!sameLanRecord(collection, merged, remote?.value ?? null)) {
                        // 云端记录提交前已确认其素材，更新记录时复用已有引用。
                        for (const target of lanMediaReferences(collection, remote?.value)) {
                            transferred.add(JSON.stringify(["push", target.collection, target.key]));
                        }
                        await files(merged, "push");
                        received = await api.putRecord(slot, { ...entry, value: merged }, remote?.revision ?? null, signal);
                    }
                    if (!received) continue;
                    await files(received.value, "pull");
                    const result = received;
                    if (isShared && collection === "projects" && result.value !== null) {
                        if (addSharedProject(connection.accountId, connection.workspaceId, entry.key)) sharedListDirty = true;
                    }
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
                            await api.asset(base[target.collection], target, direction, collection, signal);
                            transferred.add(key);
                        }
                    }
                }
            }
        } finally {
            if (sharedListDirty) {
                await directory.setItem(cloudSharedProjectsStorageKey, cloudSharedProjects).catch(() => {});
                publish(status.phase, status.error);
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
        syncQueue = run.catch(() => {});
        return run;
    }

    syncConversation = (connection, signal, key) => synchronize(connection, signal, { collection: "agentRecords", key });

    change = () => {
        pending = true;
        if (syncing || !current || !controller || controller.signal.aborted) return;
        if (current.kind === "cloud" && (status.phase === "unauthorized" || status.phase === "revoked")) return;
        const connection = current, { signal } = controller;
        syncing = true;
        if (connection.kind === "cloud") activeCloudSync = signal;
        const run = async () => {
            while (pending && !signal.aborted) {
                pending = false;
                await synchronize(connection, signal);
                if (!signal.aborted) publish("online");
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
                    } else if (error instanceof CloudSyncError && error.status === 409) {
                        await refreshCloudWorkspaces().catch(() => {});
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
            if (!current) return value;
            if (current.kind === "cloud" && cloudWorkspaceDetail?.kind === "shared") {
                if (scope && scope.collection !== "projects") return value;
                if (scope?.key) {
                    const allowed = cloudSharedProjects[scopeKey(current.accountId, current.workspaceId)] ?? [];
                    if (!allowed.includes(scope.key)) return value;
                }
            }
            change();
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
        imageRecords: wrapped(base.imageRecords, "imageRecords"),
        videoRecords: wrapped(base.videoRecords, "videoRecords"),
        audioRecords: wrapped(base.audioRecords, "audioRecords"),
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
