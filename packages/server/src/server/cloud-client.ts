import { PeerExchange } from "@infinite-canvas/shared/peer-exchange";
import {
    observeAssetDownload, peerFailure, type AssetDownload, type PeerCapability,
    type PeerFeedback, type PeerNotice, type PeerPort, type PeerRoute, type TransferRoute,
} from "@infinite-canvas/shared/peer";
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, rm, stat } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { createParser } from "eventsource-parser";
import type { CanvasDocument } from "@infinite-canvas/shared/canvas/schema/canvas";
import {
    cloudCipherBlockBytes,
    cloudCipherBytes,
    cloudCipherHeaderBytes,
    cloudCipherTagBytes,
    cloudEmailCodeSchema,
    cloudEmailSchema,
    cloudPasswordSchema,
    cloudResetGeneration,
    cloudResetMessage,
    cloudSharedSyncCollections,
    formatCloudInviteCode,
    normalizeCloudEmail,
    parseCloudInviteCode,
    type CloudAccountInfo,
    type CloudAvailability,
    type CloudEmailCodePurpose,
    type CloudPhase,
    type CloudSyncStage,
    type CloudWorkspaceKind,
    type CloudWorkspaceStatus,
    type CloudWorkspaceSummary,
} from "@infinite-canvas/shared/cloud-sync";
import {
    lanMediaReferences,
    lanSingletonKeys,
    lanSyncCollections,
    lanSyncCollectionSchema,
    portableLanValue,
    sameLanRecord,
    type LanSyncCollection,
    type LanSyncMedia,
} from "@infinite-canvas/shared/lan-sync";
import { mergeCloudRecord, sameCloudRecord, type CloudSyncEntry, type CloudSyncRow } from "@infinite-canvas/shared/cloud-records";
import { lanStorageCollection, type FsStorage } from "../storage/fs-storage.js";
import { logger } from "../utils/logger.js";
import {
    aesGcmDecrypt,
    aesGcmEncrypt,
    decryptAccountPrivateKey,
    decryptInviteBundle,
    deriveEpochDataKeys,
    deriveWorkspaceSlotKey,
    encryptInviteBundle,
    fromHex,
    importAccountPrivateKey,
    randomBytesWeb,
    toBase64Url,
    unwrapWorkspaceKey,
    wrapWorkspaceKeyForMember,
} from "./cloud-crypto.js";

export type CloudClientStatus = {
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

type StoredCloudAccount = {
    address: string;
    account: CloudAccountInfo;
    accessToken: string;
    accessExpiresAt: string;
    refreshToken: string;
    sessionExpiresAt: string;
    accountKeyHex: string;
    privateKeyPkcs8B64: string;
};

type StoredActiveWorkspace = {
    address: string;
    accountId: string;
    workspaceId: string;
};

type AuthResponse = {
    account: CloudAccountInfo;
    accessToken: string;
    accessExpiresAt: string;
    refreshToken: string;
    sessionExpiresAt: string;
    accountKeyHex: string;
    encryptedPrivateKey: string;
};

type Entry = CloudSyncEntry;
type ManifestRow = { slot: string; revision: string; keyEpoch: number };
type CipherRow = ManifestRow & { cipher: string };
type RecordPage<T> = { records: T[]; nextCursor: string | null; resetGeneration: number };
type WorkspaceFence = { generation: number; paused: boolean };
type CloudEvent =
    | PeerNotice
    | { type: "ready"; workspace: CloudWorkspaceStatus; direct?: PeerCapability }
    | { type: "record" | "asset"; slot: string; sourceSession?: string }
    | { type: "status" }
    | { type: "key_rotated"; epoch: number }
    | { type: "revoked" }
    | { type: "session_revoked" }
    | { type: "cleared"; resetGeneration?: number }
    | { type: "deleted" }
    | { type: "disabled" };

type WorkspaceKeyRing = {
    workspaceId: string;
    currentEpoch: number;
    slotKey: Buffer;
    epochKeys: Map<number, Uint8Array<ArrayBuffer>>;
    dataKeys: Map<number, { recordKey: Buffer; mediaKey: Buffer }>;
};

const syncClientId = "cloud-sync-client";
const accountStorageKey = "cloud-sync-account";
const activeWorkspaceKey = "cloud-sync-active";
const sharedProjectsKey = "cloud-sync-shared-projects";
const legacyConnectionKey = "cloud-sync-connection";
const legacyPairingKey = "cloud-sync-pairing";
const baselinePrefix = "cloud-sync-v2-base-";
const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
const reconnectDelayMs = 3000;
const fallbackPollMs = 30_000;
const refreshMarginMs = 60_000;
// Electron 桌面版冷启动时，本地服务可能早于窗口 WebSocket 桥接连上云端，拉取缺失素材前最多等待 3 秒桥接就绪。
const desktopPeerBridgeWaitMs = 3000;

export class CloudSyncError extends Error {
    constructor(readonly status: number, message: string, readonly code?: string, readonly retryAfterMs?: number, readonly resetGeneration?: number) {
        super(message);
    }
}

async function cloudFailure(response: Response) {
    const detail = await response.json().catch(() => null) as { error?: string; code?: string; resetGeneration?: number } | null;
    const retry = response.headers.get("Retry-After");
    const delay = retry === null ? NaN : /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
    return new CloudSyncError(response.status, detail?.error || `云端协同请求失败（${response.status}）。`,
        detail?.code, Number.isFinite(delay) ? Math.max(0, delay) : undefined, detail?.resetGeneration);
}

function retryable(error: unknown) {
    return error instanceof TypeError || (error instanceof CloudSyncError && (
        error.status === 408 || error.status === 429 || (error.status >= 500 && error.status !== 507) ||
        error.code === "ASSET_LEASE_EXPIRED" || error.code === "ASSET_UPLOAD_INCOMPLETE" || error.code === "RECORD_REVISION_CONFLICT"));
}

function assertGeneration(expected: number, actual: unknown) {
    const generation = cloudResetGeneration(actual);
    if (generation !== expected) throw new CloudSyncError(409, cloudResetMessage, "WORKSPACE_RESET", undefined, generation);
}

function nextPage(cursor: string | null, previous?: string) {
    if (cursor !== null && (typeof cursor !== "string" || !/^[0-9a-f]{64}$/.test(cursor) || (previous !== undefined && cursor <= previous))) {
        throw new Error("云端返回了无效的分页游标。");
    }
    return cursor ?? undefined;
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
        // Node clamps timers beyond the signed 32-bit limit to 1 ms. Do not turn a long Retry-After into a hot loop.
        const deadline = Date.now() + delayMs;
        let timer: ReturnType<typeof setTimeout>;
        function arm() {
            const remaining = deadline - Date.now();
            if (remaining <= 0) return stop();
            timer = setTimeout(arm, Math.min(remaining, 0x7fffffff));
        }
        function stop() {
            clearTimeout(timer);
            signal.removeEventListener("abort", stop);
            resolve();
        }
        signal.addEventListener("abort", stop, { once: true });
        if (signal.aborted) stop();
        else arm();
    });
}

function isLanSyncCollection(name: string): name is LanSyncCollection {
    return (lanSyncCollections as readonly string[]).includes(name);
}

function scopeKey(accountId: string, workspaceId: string) {
    return `${accountId}:${workspaceId}`;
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
            else done(() => reject(new CloudSyncError(code, "云素材上传失败。", "ASSET_TRANSFER_FAILED")));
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
    if (!response.ok || !response.body) throw new CloudSyncError(response.status, "云素材下载失败。", "ASSET_TRANSFER_FAILED");
    const limit = cloudCipherBytes(plaintextBytes);
    await pipeline(response.body, async function* (chunks: AsyncIterable<Uint8Array>) {
        let total = 0;
        for await (const chunk of chunks) {
            total += chunk.byteLength;
            if (total > limit) throw new Error("云素材大小不符。");
            yield chunk;
        }
        if (total !== limit) throw new Error("云素材下载不完整。");
    }, createWriteStream(filePath, { mode: 0o600 }), { signal });
}

async function buildKeyRing(workspace: CloudWorkspaceStatus, privateKeyPkcs8B64: string): Promise<WorkspaceKeyRing> {
    const privateKey = await importAccountPrivateKey(privateKeyPkcs8B64);
    const epochKeys = new Map<number, Uint8Array<ArrayBuffer>>();
    for (const entry of workspace.keys) {
        const key = await unwrapWorkspaceKey(privateKey, entry.wrappedKey, entry.epoch);
        epochKeys.set(entry.epoch, key);
    }
    const epoch1Key = epochKeys.get(1);
    if (!epoch1Key || !epochKeys.has(workspace.epoch)) {
        throw new Error("无法解锁工作区密钥，请重新登录或联系所有者。");
    }
    const slotKeyRaw = await deriveWorkspaceSlotKey(workspace.id, epoch1Key);
    const dataKeys = new Map<number, { recordKey: Buffer; mediaKey: Buffer }>();
    for (const [epoch, key] of epochKeys) {
        const derived = await deriveEpochDataKeys(workspace.id, epoch, key);
        dataKeys.set(epoch, { recordKey: Buffer.from(derived.recordKey), mediaKey: Buffer.from(derived.mediaKey) });
    }
    return {
        workspaceId: workspace.id,
        currentEpoch: workspace.epoch,
        slotKey: Buffer.from(slotKeyRaw),
        epochKeys,
        dataKeys,
    };
}

/** 本地服务内置的账号云端协同客户端，支持 OPAQUE 登录、个人/协作工作区隔离、一次性协同码与端到端加密同步。 */
export class CloudSyncClient {
    private serviceUrl = "";
    private session?: StoredCloudAccount;
    private workspaces: CloudWorkspaceSummary[] = [];
    private activeWorkspaceId?: string;
    private activeWorkspace?: CloudWorkspaceStatus;
    private keyRing?: WorkspaceKeyRing;
    private sharedProjects: Record<string, string[]> = {};
    private sharedWrites = Promise.resolve();
    private hasLegacyPairing = false;
    private phase: CloudPhase = "idle";
    private syncStage?: CloudSyncStage;
    private assetDownload?: AssetDownload;
    private error?: string;
    private controller?: AbortController;
    private generation = 0;
    private fenceWrites: Promise<void> = Promise.resolve();
    private syncing = false;
    private pending = false;
    private syncQueue = Promise.resolve();
    private refreshingToken?: Promise<void>;
    private readonly listeners = new Set<() => void>();
    private readonly unwatch: () => void;

    constructor(private readonly storage: FsStorage, configuredUrl = "") {
        if (configuredUrl) {
            try { this.serviceUrl = normalizeCloudServiceUrl(configuredUrl); } catch { /* 忽略无效云服务地址配置 */ }
        }
        this.unwatch = storage.subscribe((event) => {
            if (event.clientId === syncClientId || !this.activeWorkspaceId || !this.session) return;
            const collection = event.collection === "privateChannels" && event.key === "channels" ? "channels" : event.collection;
            if (!isLanSyncCollection(collection)) return;
            const singleton = lanSingletonKeys[collection];
            if (singleton && event.key !== singleton) return;
            // 协作工作区仅监听属于该协作区的共享画布改动，忽略个人空间其他改动。
            if (this.activeWorkspace?.kind === "shared") {
                if (collection !== "projects") return;
                const scoped = this.sharedProjects[scopeKey(this.session.account.id, this.activeWorkspace.id)] ?? [];
                if (!scoped.includes(event.key)) return;
            }
            this.scheduleSync();
        });
    }

    active() {
        return Boolean(this.activeWorkspaceId && this.controller && !this.controller.signal.aborted);
    }

    isSyncing() { return this.syncing || this.phase === "connecting" || this.phase === "syncing" || !!this.assetDownload?.active; }

    status(): CloudClientStatus {
        return {
            phase: this.phase,
            syncStage: this.syncStage,
            assetDownload: this.assetDownload,
            availableRoute: this.peers?.availableRoute,
            address: this.activeWorkspaceId ? this.serviceUrl : undefined,
            serviceUrl: this.serviceUrl,
            error: this.error,
            account: this.session?.account ?? null,
            workspaces: this.workspaces,
            activeWorkspaceId: this.activeWorkspaceId,
            activeWorkspace: this.activeWorkspace,
            hasLegacyPairing: this.hasLegacyPairing,
            sharedProjects: this.sharedProjects,
        };
    }

    subscribe(listener: () => void) {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }

    private emit() {
        for (const listener of this.listeners) listener();
    }

    private publish(phase: CloudPhase, error?: string, syncStage?: CloudSyncStage) {
        this.phase = phase;
        this.error = error;
        this.syncStage = syncStage;
        if (phase !== "syncing" && phase !== "online") this.assetDownload = undefined;
        this.emit();
    }

    private allSharedProjectIds() {
        const ids = new Set<string>();
        for (const list of Object.values(this.sharedProjects)) {
            for (const id of list) ids.add(id);
        }
        return ids;
    }

    /** 手动复制和下载共用归属表，落盘成功后才允许画布出现在本地扫描中。 */
    private registerSharedProject(accountId: string, workspaceId: string, projectId: string) {
        const write = this.sharedWrites.then(async () => {
            const key = scopeKey(accountId, workspaceId);
            const list = this.sharedProjects[key] ?? [];
            if (list.includes(projectId)) return false;
            const next = { ...this.sharedProjects, [key]: [...list, projectId] };
            try {
                await this.storage.save("privateConfig", sharedProjectsKey, next, syncClientId);
            } catch (error) {
                logger.warn("保存协作画布归属失败", { error });
                throw new Error("无法保存协作画布归属，请检查工作区后重试。");
            }
            this.sharedProjects = next;
            return true;
        });
        this.sharedWrites = write.then(() => {}, () => {});
        return write;
    }

    private async callPublic<T>(route: string, method: "GET" | "POST", input?: unknown, signal?: AbortSignal): Promise<T> {
        if (!this.serviceUrl) throw new Error("此版本未配置云服务地址。");
        const headers: Record<string, string> = {};
        const body = input === undefined ? undefined : JSON.stringify(input);
        if (body !== undefined) headers["Content-Type"] = "application/json";
        const response = await fetch(`${this.serviceUrl}/v1/sync${route}`, { method, headers, body, signal, redirect: "error" });
        if (!response.ok) throw await cloudFailure(response);
        return response.json() as Promise<T>;
    }

    async trial(account: string, path: string, init: RequestInit) {
        if (!account || this.session?.account.id !== account) throw new Error("官方体验账号已变更，请重新登录。");
        await this.ensureFreshToken(init.signal ?? undefined);
        const session = this.session;
        if (session?.account.id !== account) throw new Error("官方体验账号已变更，请重新登录。");
        const headers = new Headers(init.headers);
        headers.set("Authorization", "Bearer " + session.accessToken);
        return fetch(this.serviceUrl + path, { ...init, headers, redirect: "error" });
    }

    /** 采集只使用当前账号，不读取工作区密钥，也不要求连接同步空间。 */
    async capture(account: string, room: string, action: string, data: unknown, signal: AbortSignal) {
        if (!/^[a-f0-9-]{36}$/.test(room) || !["events", "change", "reply"].includes(action)) {
            return Response.json({ error: "采集请求无效" }, { status: 400 });
        }
        const changed = () => Response.json({ error: "采集账号已变更，请重新开启接收。" }, { status: 403 });
        if (!account || this.session?.account.id !== account) return changed();
        await this.ensureFreshToken(signal);
        const session = this.session;
        if (!session || session.account.id !== account) return changed();
        const listen = action === "events";
        return fetch(`${this.serviceUrl}/v1/sync/capture/${room}/${action}`, {
            method: listen ? "GET" : "POST", signal, redirect: "error",
            headers: { Authorization: `Bearer ${session.accessToken}`, "Content-Type": "application/json" },
            body: listen ? undefined : JSON.stringify(data),
        });
    }

    private async ensureFreshToken(signal?: AbortSignal) {
        const session = this.session;
        if (!session) throw new CloudSyncError(401, "请先登录云端协同账号。");
        const expiresAt = Date.parse(session.accessExpiresAt);
        if (Number.isFinite(expiresAt) && expiresAt - Date.now() > refreshMarginMs) return;
        await this.refreshSessionToken(signal);
    }

    private async refreshSessionToken(signal?: AbortSignal) {
        if (this.refreshingToken) return this.refreshingToken;
        const session = this.session;
        if (!session) throw new CloudSyncError(401, "请先登录云端协同账号。");
        const work = (async () => {
            const result = await this.callPublic<{
                account: CloudAccountInfo;
                accessToken: string;
                accessExpiresAt: string;
                refreshToken: string;
                sessionExpiresAt: string;
            }>("/auth/refresh", "POST", { refreshToken: session.refreshToken }, signal);
            if (this.session?.account.id !== session.account.id || this.session.refreshToken !== session.refreshToken) return;
            this.session = {
                ...this.session,
                account: result.account,
                accessToken: result.accessToken,
                accessExpiresAt: result.accessExpiresAt,
                refreshToken: result.refreshToken,
                sessionExpiresAt: result.sessionExpiresAt,
            };
            await this.storage.save("privateConfig", accountStorageKey, this.session, syncClientId);
        })();
        this.refreshingToken = work.finally(() => { this.refreshingToken = undefined; });
        return this.refreshingToken;
    }

    private async callAuth<T>(route: string, method: "GET" | "POST" | "PUT" | "DELETE", input?: unknown, signal?: AbortSignal, epoch?: number, generation?: number): Promise<T> {
        await this.ensureFreshToken(signal);
        const attempt = async () => {
            const session = this.session;
            if (!session) throw new CloudSyncError(401, "请先登录云端协同账号。");
            const headers: Record<string, string> = { Authorization: `Bearer ${session.accessToken}` };
            if (epoch !== undefined) headers["X-Canvas-Epoch"] = String(epoch);
            if (generation !== undefined) headers["X-Canvas-Reset-Generation"] = String(generation);
            const body = input === undefined ? undefined : JSON.stringify(input);
            if (body !== undefined) headers["Content-Type"] = "application/json";
            return fetch(`${this.serviceUrl}/v1/sync${route}`, { method, headers, body, signal, redirect: "error" });
        };
        let response = await attempt();
        if (response.status === 401 && this.session) {
            await this.refreshSessionToken(signal);
            response = await attempt();
        }
        // 只在本轮已钉住清理代际的同步请求中等候配额，保留分页/素材/单条写入的进度。
        while (response.status === 429 && generation !== undefined && signal) {
            const failure = await cloudFailure(response);
            if (!signal.aborted) this.publish("offline", failure.message);
            await waitDelay(signal, Math.max(reconnectDelayMs, failure.retryAfterMs ?? fallbackPollMs));
            signal.throwIfAborted();
            await this.ensureFreshToken(signal);
            response = await attempt();
        }
        if (!response.ok) throw await cloudFailure(response);
        return response.json() as Promise<T>;
    }

    async restore(autoConnect: boolean) {
        if (!this.serviceUrl) {
            this.publish("idle");
            return;
        }
        const [savedLegacyPair, savedLegacyConn, savedShared, savedAccount, savedActive] = await Promise.all([
            this.storage.read<Record<string, unknown> | null>("privateConfig", legacyPairingKey),
            this.storage.read<Record<string, unknown> | null>("privateConfig", legacyConnectionKey),
            this.storage.read<Record<string, string[]> | null>("privateConfig", sharedProjectsKey),
            this.storage.read<StoredCloudAccount | null>("privateConfig", accountStorageKey),
            this.storage.read<StoredActiveWorkspace | null>("privateConfig", activeWorkspaceKey),
        ]);
        this.hasLegacyPairing = Boolean(savedLegacyPair?.value?.code || savedLegacyConn?.value?.code);
        if (savedShared?.value && typeof savedShared.value === "object") {
            this.sharedProjects = savedShared.value;
        }
        if (savedAccount?.value && savedAccount.value.address === this.serviceUrl) {
            this.session = savedAccount.value;
            try {
                this.workspaces = await this.callAuth<CloudWorkspaceSummary[]>("/workspaces", "GET");
            } catch (error) {
                if (error instanceof CloudSyncError && error.status === 401) {
                    this.publish("unauthorized", "登录会话已过期，请重新登录。");
                    return;
                }
            }
            if (
                autoConnect && savedActive?.value && savedActive.value.address === this.serviceUrl &&
                savedActive.value.accountId === this.session.account.id
            ) {
                await this.openWorkspace(savedActive.value.workspaceId, { automatic: true });
                return;
            }
        }
        this.publish("idle");
    }

    async availability(signal?: AbortSignal): Promise<CloudAvailability & { serviceUrl: string }> {
        if (!this.serviceUrl) return { enabled: false, registrationEnabled: false, serviceUrl: "" };
        const result = await this.callPublic<CloudAvailability>("/availability", "GET", undefined, signal);
        return { ...result, serviceUrl: this.serviceUrl };
    }

    private async applyAuthSession(response: AuthResponse, accountKeyHex: string, privateKeyPkcs8B64: string) {
        await this.stopConnection();
        this.session = {
            address: this.serviceUrl,
            account: response.account,
            accessToken: response.accessToken,
            accessExpiresAt: response.accessExpiresAt,
            refreshToken: response.refreshToken,
            sessionExpiresAt: response.sessionExpiresAt,
            accountKeyHex,
            privateKeyPkcs8B64,
        };
        await this.storage.save("privateConfig", accountStorageKey, this.session, syncClientId);
        try {
            this.workspaces = await this.callAuth<CloudWorkspaceSummary[]>("/workspaces", "GET");
        } catch (error) {
            // 云端协同关闭（503）时不阻断账号登录与注册，工作区列表保持为空。
            if (error instanceof CloudSyncError && error.status === 503) this.workspaces = [];
            else throw error;
        }
        this.activeWorkspaceId = undefined;
        this.activeWorkspace = undefined;
        this.keyRing = undefined;
        this.publish("idle");
    }

    async sendEmailCode(email: string, purpose: CloudEmailCodePurpose, inviteCode?: string) {
        const normalized = normalizeCloudEmail(cloudEmailSchema.parse(email));
        return this.callPublic<{ expiresInSeconds: number; cooldownSeconds: number }>(
            "/auth/email/send",
            "POST",
            { email: normalized, purpose, ...(inviteCode?.trim() ? { inviteCode: inviteCode.trim() } : {}) },
        );
    }

    async register(email: string, code: string, password: string, inviteCode?: string) {
        const normalized = normalizeCloudEmail(cloudEmailSchema.parse(email));
        const validCode = cloudEmailCodeSchema.parse(code);
        cloudPasswordSchema.parse(password);
        const auth = await this.callPublic<AuthResponse>("/auth/register", "POST", {
            email: normalized,
            code: validCode,
            password,
            ...(inviteCode?.trim() ? { inviteCode: inviteCode.trim() } : {}),
        });
        const privateKeyPkcs8B64 = await decryptAccountPrivateKey(fromHex(auth.accountKeyHex), auth.encryptedPrivateKey);
        await this.applyAuthSession(auth, auth.accountKeyHex, privateKeyPkcs8B64);
        return this.status();
    }

    async login(email: string, password: string, autoConnectPersonal = true) {
        const normalized = normalizeCloudEmail(cloudEmailSchema.parse(email));
        cloudPasswordSchema.parse(password);
        const auth = await this.callPublic<AuthResponse>("/auth/login", "POST", {
            email: normalized,
            password,
        });
        const privateKeyPkcs8B64 = await decryptAccountPrivateKey(fromHex(auth.accountKeyHex), auth.encryptedPrivateKey);
        await this.applyAuthSession(auth, auth.accountKeyHex, privateKeyPkcs8B64);
        // 账号已有个人工作区且无旧配对迁移确认阻断时，自动接续个人工作区同步。
        const personal = this.workspaces.find((item) => item.kind === "personal");
        if (autoConnectPersonal && personal && !this.hasLegacyPairing) {
            await this.openWorkspace(personal.id, { automatic: true });
        }
        return this.status();
    }

    async resetPassword(email: string, code: string, newPassword: string, autoConnectPersonal = true) {
        const normalized = normalizeCloudEmail(cloudEmailSchema.parse(email));
        const validCode = cloudEmailCodeSchema.parse(code);
        cloudPasswordSchema.parse(newPassword);
        const auth = await this.callPublic<AuthResponse>("/auth/password/reset", "POST", {
            email: normalized,
            code: validCode,
            newPassword,
        });
        const privateKeyPkcs8B64 = await decryptAccountPrivateKey(fromHex(auth.accountKeyHex), auth.encryptedPrivateKey);
        await this.applyAuthSession(auth, auth.accountKeyHex, privateKeyPkcs8B64);
        const personal = this.workspaces.find((item) => item.kind === "personal");
        if (autoConnectPersonal && personal && !this.hasLegacyPairing) {
            await this.openWorkspace(personal.id, { automatic: true });
        }
        return this.status();
    }

    async sendBindEmailCode(email: string) {
        const normalized = normalizeCloudEmail(cloudEmailSchema.parse(email));
        return this.callAuth<{ expiresInSeconds: number; cooldownSeconds: number }>(
            "/auth/email/bind/send",
            "POST",
            { email: normalized },
        );
    }

    async verifyBindEmailCode(email: string, code: string, password: string) {
        const normalized = normalizeCloudEmail(cloudEmailSchema.parse(email));
        const validCode = cloudEmailCodeSchema.parse(code);
        cloudPasswordSchema.parse(password);
        const result = await this.callAuth<{ account: CloudAccountInfo }>(
            "/auth/email/bind/verify",
            "POST",
            { email: normalized, code: validCode, password },
        );
        if (this.session) {
            this.session = { ...this.session, account: result.account };
            await this.storage.save("privateConfig", accountStorageKey, this.session, syncClientId);
            this.publish(this.phase);
        }
        return this.status();
    }

    async logout() {
        const current = this.session;
        await this.stopConnection();
        if (current) {
            await fetch(`${this.serviceUrl}/v1/sync/auth/logout`, {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${current.accessToken}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({ refreshToken: current.refreshToken }),
                redirect: "error",
            }).catch(() => {});
        }
        this.session = undefined;
        this.workspaces = [];
        this.activeWorkspaceId = undefined;
        this.activeWorkspace = undefined;
        this.keyRing = undefined;
        await this.storage.save("privateConfig", accountStorageKey, null, syncClientId);
        await this.storage.save("privateConfig", activeWorkspaceKey, null, syncClientId);
        this.publish("idle");
        return this.status();
    }

    async refreshWorkspaces() {
        const accountId = this.session?.account.id;
        if (!accountId) return this.status();
        const listed = await this.callAuth<CloudWorkspaceSummary[]>("/workspaces", "GET");
        if (this.session?.account.id !== accountId) return this.status();
        this.workspaces = listed;
        const workspaceId = this.activeWorkspaceId;
        const signal = this.controller?.signal;
        if (workspaceId && signal && !signal.aborted) {
            try {
                const detail = await this.callAuth<CloudWorkspaceStatus>(`/workspaces/${workspaceId}`, "GET", undefined, signal);
                await this.installWorkspaceDetail(detail, signal);
            } catch (error) {
                if (signal.aborted) return this.status();
                if (error instanceof CloudSyncError && error.code === "WORKSPACE_RESET") {
                    await this.pauseOnReset(workspaceId, error.resetGeneration);
                } else if (error instanceof CloudSyncError && [403, 404].includes(error.status)) {
                    await this.handleRevoked("您已失去该工作区的访问权限，本机已下载的副本仍保留。");
                } else throw error;
            }
        }
        this.emit();
        return this.status();
    }

    async dismissLegacyPairing() {
        this.hasLegacyPairing = false;
        await this.storage.save("privateConfig", legacyPairingKey, null, syncClientId);
        await this.storage.save("privateConfig", legacyConnectionKey, null, syncClientId);
        this.emit();
        return this.status();
    }

    async createWorkspace(kind: CloudWorkspaceKind, name?: string) {
        if (!this.session) throw new Error("请先登录云端协同账号。");
        const workspaceKey = randomBytesWeb(32);
        const wrappedKey = await wrapWorkspaceKeyForMember(this.session.account.publicKey, workspaceKey, 1);
        const detail = await this.callAuth<CloudWorkspaceStatus>("/workspaces", "POST", {
            kind,
            name: name?.trim() || (kind === "personal" ? "个人工作区" : "协作工作区"),
            wrappedKey,
        });
        if (kind === "personal" && this.hasLegacyPairing) {
            await this.dismissLegacyPairing();
        }
        this.workspaces = await this.callAuth<CloudWorkspaceSummary[]>("/workspaces", "GET");
        await this.openWorkspace(detail.id, { preloaded: detail, expected: 0 });
        return this.status();
    }

    private fenceKey(accountId: string, workspaceId: string) {
        return `cloud-sync-reset-${accountId}-${workspaceId}`;
    }

    // 对清理的确认独立于登录会话；注销/重启不能让旧本机副本获得新的上传授权。
    private pauseOnReset(workspaceId: string, observed?: number) {
        const accountId = this.session?.account.id;
        if (!accountId || this.activeWorkspaceId !== workspaceId) return Promise.resolve();
        const key = this.fenceKey(accountId, workspaceId);
        const generation = this.generation;
        this.controller?.abort();
        this.controller = undefined;
        this.pending = false;
        this.activeWorkspaceId = undefined;
        this.activeWorkspace = undefined;
        this.keyRing = undefined;
        if (observed !== undefined) {
            this.workspaces = this.workspaces.map((item) => item.id === workspaceId ? { ...item, resetGeneration: observed } : item);
        }
        this.fenceWrites = this.fenceWrites.catch(() => {}).then(async () => {
            await this.storage.save("privateConfig", key, { generation, paused: true } satisfies WorkspaceFence, syncClientId);
        });
        this.publish("offline", cloudResetMessage);
        return this.fenceWrites;
    }

    private async installWorkspaceDetail(detail: CloudWorkspaceStatus, signal: AbortSignal) {
        signal.throwIfAborted();
        if (!this.session || detail.id !== this.activeWorkspaceId) throw new Error("工作区连接已改变。");
        assertGeneration(this.generation, detail.resetGeneration);
        if (this.keyRing && detail.epoch < this.keyRing.currentEpoch) return;
        const ring = this.keyRing?.currentEpoch === detail.epoch ? this.keyRing : await buildKeyRing(detail, this.session.privateKeyPkcs8B64);
        signal.throwIfAborted();
        if (this.keyRing && detail.epoch < this.keyRing.currentEpoch) return;
        this.activeWorkspace = detail;
        this.keyRing = ring;
    }

    async connectWorkspace(workspaceId: string, expected?: number) {
        return this.openWorkspace(workspaceId, { expected });
    }

    private async openWorkspace(workspaceId: string, options: { expected?: number; preloaded?: CloudWorkspaceStatus; automatic?: boolean }) {
        if (!this.session) throw new Error("请先登录云端协同账号。");
        await this.stopConnection();
        const { account } = this.session;
        const key = this.fenceKey(account.id, workspaceId);
        const fence = (await this.storage.read<WorkspaceFence>("privateConfig", key))?.value;
        this.generation = cloudResetGeneration(fence?.generation);
        this.activeWorkspace = undefined;
        this.keyRing = undefined;
        this.activeWorkspaceId = workspaceId;
        this.controller = new AbortController();
        const { signal } = this.controller;
        try {
            if (options.automatic) {
                const known = this.workspaces.find((item) => item.id === workspaceId);
                if (fence?.paused || (known && cloudResetGeneration(known.resetGeneration) !== this.generation)) {
                    await this.pauseOnReset(workspaceId, known?.resetGeneration);
                    return this.status();
                }
                // 首次启动即使离线也保留连接意图；监听器会重试，ready 校验代际后才开始对账。
            } else {
                const detail = options.preloaded ?? await this.callAuth<CloudWorkspaceStatus>(`/workspaces/${workspaceId}`, "GET", undefined, signal);
                const current = cloudResetGeneration(detail.resetGeneration);
                if (options.expected === undefined ? fence?.paused || current !== this.generation : cloudResetGeneration(options.expected) !== current) {
                    await this.pauseOnReset(workspaceId, current);
                    throw new CloudSyncError(409, cloudResetMessage, "WORKSPACE_RESET", undefined, current);
                }
                if (fence?.paused || this.generation !== current) await this.clearSyncBaseline(account.id, workspaceId);
                this.generation = current;
                await this.installWorkspaceDetail(detail, signal);
                if (detail.kind === "personal" && this.hasLegacyPairing) await this.dismissLegacyPairing();
                await this.storage.save("privateConfig", key, { generation: current, paused: false } satisfies WorkspaceFence, syncClientId);
            }
            signal.throwIfAborted();
            await this.storage.save("privateConfig", activeWorkspaceKey, {
                address: this.serviceUrl, accountId: account.id, workspaceId,
            } satisfies StoredActiveWorkspace, syncClientId);
            signal.throwIfAborted();
            this.publish("connecting");
            void this.watch(workspaceId, signal);
            return this.status();
        } catch (error) {
            if (!signal.aborted) {
                this.controller?.abort();
                this.controller = undefined;
                this.activeWorkspaceId = undefined;
                this.activeWorkspace = undefined;
                this.keyRing = undefined;
                this.publish("offline", error instanceof Error ? error.message : "连接云工作区失败。");
            }
            throw error;
        }
    }

    async clearWorkspace(workspaceId: string) {
        if (!this.session) throw new Error("请先登录云端协同账号。");
        const accountId = this.session.account.id;
        if (this.activeWorkspaceId === workspaceId) await this.disconnect();
        const cleared = await this.callAuth<CloudWorkspaceStatus>(`/workspaces/${workspaceId}/clear`, "POST");
        await this.storage.save("privateConfig", this.fenceKey(accountId, workspaceId), {
            generation: cloudResetGeneration(cleared.resetGeneration), paused: true,
        } satisfies WorkspaceFence, syncClientId);
        await this.clearSyncBaseline(accountId, workspaceId);
        return this.refreshWorkspaces();
    }

    private async clearSyncBaseline(accountId: string, workspaceId: string) {
        const baseKey = `${baselinePrefix}${accountId}-${workspaceId}`;
        await this.storage.save("privateConfig", baseKey, {}, syncClientId);
    }

    async deleteWorkspace(workspaceId: string) {
        if (!this.session) throw new Error("请先登录云端协同账号。");
        await this.callAuth(`/workspaces/${workspaceId}`, "DELETE");
        const baseKey = `${baselinePrefix}${this.session.account.id}-${workspaceId}`;
        await this.storage.save("privateConfig", baseKey, null, syncClientId);
        if (this.activeWorkspaceId === workspaceId) {
            await this.disconnect();
        }
        this.workspaces = await this.callAuth<CloudWorkspaceSummary[]>("/workspaces", "GET");
        this.emit();
        return this.status();
    }

    async createInvite(workspaceId: string) {
        if (!this.session) throw new Error("请先登录云端协同账号。");
        const detail = await this.callAuth<CloudWorkspaceStatus>(`/workspaces/${workspaceId}`, "GET");
        const ring = await buildKeyRing(detail, this.session.privateKeyPkcs8B64);
        const inviteSecret = toBase64Url(randomBytesWeb(32));
        const encryptedBundle = await encryptInviteBundle(inviteSecret, ring.epochKeys);
        const created = await this.callAuth<{ id: string; token: string; expiresAt: string; createdAt: string }>(
            `/workspaces/${workspaceId}/invites`,
            "POST",
            { encryptedBundle },
        );
        if (this.activeWorkspaceId === workspaceId) await this.refreshWorkspaces();
        return {
            id: created.id,
            code: formatCloudInviteCode(created.token, inviteSecret),
            expiresAt: created.expiresAt,
            status: this.status(),
        };
    }

    async cancelInvite(workspaceId: string, inviteId: string) {
        if (!this.session) throw new Error("请先登录云端协同账号。");
        await this.callAuth(`/workspaces/${workspaceId}/invites/${inviteId}`, "DELETE");
        if (this.activeWorkspaceId === workspaceId) await this.refreshWorkspaces();
        return this.status();
    }

    async redeemInvite(code: string) {
        if (!this.session) throw new Error("请先登录云端协同账号。");
        const parsed = parseCloudInviteCode(code);
        if (!parsed) throw new Error("协同码格式无效，请核对后重试。");
        const claimed = await this.callAuth<{
            inviteId: string;
            workspace: { id: string; name: string; epoch: number };
            encryptedBundle: string;
        }>("/invites/claim", "POST", { token: parsed.token });
        const epochKeys = await decryptInviteBundle(parsed.secret, claimed.encryptedBundle);
        const memberKeys = await Promise.all(
            [...epochKeys.entries()].map(async ([epoch, key]) => ({
                epoch,
                wrappedKey: await wrapWorkspaceKeyForMember(this.session!.account.publicKey, key, epoch),
            })),
        );
        const detail = await this.callAuth<CloudWorkspaceStatus>(`/invites/${claimed.inviteId}/complete`, "POST", {
            token: parsed.token,
            memberKeys,
        });
        this.workspaces = await this.callAuth<CloudWorkspaceSummary[]>("/workspaces", "GET");
        await this.openWorkspace(detail.id, { preloaded: detail });
        return this.status();
    }

    async revokeMember(workspaceId: string, targetAccountId: string) {
        if (!this.session) throw new Error("请先登录云端协同账号。");
        const detail = await this.callAuth<CloudWorkspaceStatus>(`/workspaces/${workspaceId}`, "GET");
        const remaining = detail.members.filter((member) => member.accountId !== targetAccountId);
        const nextEpoch = detail.epoch + 1;
        const nextKey = randomBytesWeb(32);
        const memberKeys = await Promise.all(remaining.map(async (member) => ({
            accountId: member.accountId,
            wrappedKey: await wrapWorkspaceKeyForMember(member.publicKey, nextKey, nextEpoch),
        })));
        const updated = await this.callAuth<CloudWorkspaceStatus>(
            `/workspaces/${workspaceId}/members/${targetAccountId}/revoke`,
            "POST",
            { expectedEpoch: detail.epoch, memberKeys },
        );
        if (this.activeWorkspaceId === workspaceId && this.controller) {
            try {
                await this.installWorkspaceDetail(updated, this.controller.signal);
                this.scheduleSync();
            } catch (error) {
                if (error instanceof CloudSyncError && error.code === "WORKSPACE_RESET") await this.pauseOnReset(workspaceId, error.resetGeneration);
                else throw error;
            }
        }
        this.workspaces = await this.callAuth<CloudWorkspaceSummary[]>("/workspaces", "GET");
        this.emit();
        return this.status();
    }

    async leaveWorkspace(workspaceId: string) {
        if (!this.session) throw new Error("请先登录云端协同账号。");
        await this.callAuth(`/workspaces/${workspaceId}/leave`, "POST");
        if (this.activeWorkspaceId === workspaceId) {
            await this.disconnect();
        }
        this.workspaces = await this.callAuth<CloudWorkspaceSummary[]>("/workspaces", "GET");
        this.emit();
        return this.status();
    }

    /** 将个人画布复制为独立共享副本加入协作工作区，原个人画布与个人空间数据完全保留不动。 */
    async copyProjectToWorkspace(projectId: string, workspaceId: string) {
        if (!this.session) throw new Error("请先登录云端协同账号。");
        const accountId = this.session.account.id;
        const target = this.workspaces.find((item) => item.id === workspaceId);
        if (!target || target.kind !== "shared") throw new Error("请选择有效的协作工作区。");
        const row = await this.storage.read<CanvasDocument>("projects", projectId);
        if (!row?.value) throw new Error("找不到要复制的源画布。");
        const newId = randomUUID();
        const now = new Date().toISOString();
        const clone = portableLanValue("projects", newId, {
            ...structuredClone(row.value),
            id: newId,
            createdAt: now,
            updatedAt: now,
        });
        await this.registerSharedProject(accountId, workspaceId, newId);
        if (this.session?.account.id !== accountId) throw new Error("账号已切换，请重新复制画布。");
        await this.storage.save("projects", newId, clone, "cloud-copy");
        if (this.activeWorkspaceId === workspaceId) {
            this.scheduleSync();
        }
        this.emit();
        return { projectId: newId, status: this.status() };
    }

    private async stopConnection() {
        this.controller?.abort();
        this.controller = undefined;
        this.pending = false;
        await this.syncQueue;
        await this.fenceWrites;
    }

    async disconnect() {
        await this.stopConnection();
        this.activeWorkspaceId = undefined;
        this.activeWorkspace = undefined;
        this.keyRing = undefined;
        await this.storage.save("privateConfig", activeWorkspaceKey, null, syncClientId);
        this.publish("idle");
        return this.status();
    }

    async close() {
        this.unwatch();
        await this.stopConnection();
    }

    private async handleRevoked(message: string) {
        this.controller?.abort();
        this.controller = undefined;
        this.pending = false;
        this.activeWorkspaceId = undefined;
        this.activeWorkspace = undefined;
        this.keyRing = undefined;
        await this.storage.save("privateConfig", activeWorkspaceKey, null, syncClientId).catch(() => {});
        if (this.session) {
            this.workspaces = await this.callAuth<CloudWorkspaceSummary[]>("/workspaces", "GET").catch(() => this.workspaces);
        }
        this.publish("revoked", message);
    }

    private readonly ports = new Set<PeerPort>();
    private readonly peerPortWaiters = new Set<() => void>();
    private peerBridgeAttempted = false;
    private peers?: PeerExchange;
    private readonly peerAssets = new Map<string, LanSyncMedia>();

    private wakePeerPortWaiters() {
        for (const wake of [...this.peerPortWaiters]) wake();
    }

    /** Electron 桌面版冷启动首次拉取缺失素材前，短暂等待窗口 WebRTC 桥接就绪；纯 CLI 无窗口模式不等待。 */
    private async waitDesktopPeerPort(exchange: PeerExchange, signal: AbortSignal) {
        if (process.env.INFINITE_CANVAS_DESKTOP_HOST !== "1") return;
        if (this.ports.size > 0 || this.peerBridgeAttempted || this.peers !== exchange) return;
        this.peerBridgeAttempted = true;
        logger.info("[P2P][桌面] 等待桌面工作台桥接就绪后再拉取素材");
        await new Promise<void>((resolve) => {
            const done = () => {
                clearTimeout(timer);
                this.peerPortWaiters.delete(done);
                signal.removeEventListener("abort", done);
                resolve();
            };
            const timer = setTimeout(() => {
                logger.info("[P2P][桌面] 等待桌面工作台桥接超时，回退云端下载");
                done();
            }, desktopPeerBridgeWaitMs);
            this.peerPortWaiters.add(done);
            signal.addEventListener("abort", done, { once: true });
            if (signal.aborted || this.ports.size > 0 || this.peers !== exchange) done();
        });
    }

    /** 由一个在线工作台持有 WebRTC；该页关闭时换用另一在线窗口。 */
    peerPort(send: PeerPort) {
        this.ports.add(send);
        logger.info("[P2P][桌面] 工作台桥接已就绪", { windows: this.ports.size });
        const selected = () => this.ports.values().next().value;
        if (send === selected()) this.peers?.attach(send);
        this.wakePeerPortWaiters();
        return {
            receive: (message: PeerFeedback) => {
                if (send !== selected()) return;
                const peers = this.peers;
                void peers?.feedback(message).catch(error => {
                    logger.warn("[P2P][桌面] 处理工作台消息失败", { reason: peerFailure(error) });
                    peers.detach(true);
                });
            },
            close: () => {
                const active = selected() === send;
                this.ports.delete(send);
                logger.info("[P2P][桌面] 工作台桥接已关闭", { windows: this.ports.size });
                if (!active) return;
                this.peers?.detach(true);
                const next = selected();
                if (next) this.peers?.attach(next);
            },
        };
    }

    private startDirect(capability: PeerCapability, signal: AbortSignal) {
        const ring = this.keyRing;
        const accountId = this.session?.account.id;
        if (signal.aborted) return;
        if (!ring || !accountId) return logger.warn("[P2P][桌面] 工作区密钥或账号未就绪，跳过注册");
        if (capability.protocol !== "canvas-peer-v1") return logger.warn("[P2P][桌面] 直连协议不匹配，跳过注册");
        logger.info("[P2P][桌面] 收到直连能力", { stunConfigured: !!capability.stun });
        const { workspaceId, currentEpoch } = ring;
        const generation = this.generation;
        const exchange = new PeerExchange(capability, [workspaceId, accountId, currentEpoch, generation], {
            log: message => logger.info(`[P2P][桌面] ${message}`),
            uuid: randomUUID,
            linksChanged: () => this.emit(),
            pack: value => new TextEncoder().encode(JSON.stringify(value)),
            unpack: bytes => JSON.parse(new TextDecoder().decode(bytes)),
            seal: aesGcmEncrypt,
            open: aesGcmDecrypt,
            key: epoch => {
                const key = ring.dataKeys.get(epoch)?.mediaKey;
                return key && new Uint8Array(key);
            },
            signal: body => this.callAuth(`/workspaces/${workspaceId}/peers`, "POST", body, signal, currentEpoch, generation),
            read: async ({ slot, offset, epoch, bytes }, length) => {
                const target = this.peerAssets.get(slot);
                if (!target || this.session?.account.id !== accountId || this.keyRing !== ring) return;
                if (!offset) {
                    const metadata = await this.callAuth<{ bytes: number; keyEpoch: number }>(
                        `/workspaces/${workspaceId}/assets/${slot}`, "GET", undefined, signal, undefined, generation);
                    if (metadata.bytes !== bytes || metadata.keyEpoch !== epoch) return;
                }
                signal.throwIfAborted();
                const source = await this.storage.openAsset(target.collection, target.key);
                if (!source) return;
                try {
                    if ((await source.handle.stat()).size !== bytes) return;
                    const data = new Uint8Array(length);
                    if ((await source.handle.read(data, 0, length, offset)).bytesRead === length) return data;
                } finally { await source.handle.close(); }
            },
        });
        this.peers = exchange;
        this.peerBridgeAttempted = false;
        signal.addEventListener("abort", () => {
            exchange.detach();
            if (this.peers === exchange) {
                this.peers = undefined;
                this.peerAssets.clear();
            }
            this.wakePeerPortWaiters();
        }, { once: true });
        const port = this.ports.values().next().value;
        if (port) exchange.attach(port);
        else logger.info("[P2P][桌面] 等待工作台桥接，尚未注册设备");
    }

    private async watch(workspaceId: string, signal: AbortSignal) {
        let consecutiveFailures = 0;
        let streamController: AbortController | undefined;
        const reportEventStreamInterrupted = (error?: string) => {
            // 事件订阅重连时，素材请求仍由正在执行的同步负责回报结果。
            if (this.syncing || this.phase === "offline" || this.phase === "unauthorized" || this.phase === "revoked") return;
            this.publish("offline", error ? `实时通知连接中断，正在重连。${error}` : "实时通知连接中断，正在重连。");
        };
        while (!signal.aborted) {
            const stream = new AbortController();
            streamController = stream;
            const requestSignal = AbortSignal.any([signal, stream.signal]);
            let nextDelay = reconnectDelayMs;
            try {
                await this.ensureFreshToken(requestSignal);
                const session = this.session;
                if (!session) return;
                logger.info("[P2P][桌面] 正在连接 /events，等待 SSE ready");
                const response = await fetch(`${this.serviceUrl}/v1/sync/workspaces/${workspaceId}/events`, {
                    method: "GET",
                    headers: { Authorization: `Bearer ${session.accessToken}` },
                    signal: requestSignal,
                    redirect: "error",
                });
                if (!response.ok || !response.body) logger.warn("[P2P][桌面] 事件流不可用", { status: response.status, hasBody: !!response.body });
                if (response.status === 401) {
                    try {
                        await this.refreshSessionToken(requestSignal);
                        continue;
                    } catch (error) {
                        if (error instanceof CloudSyncError && error.status === 401) {
                            this.publish("unauthorized", "登录会话已失效，请重新登录。");
                            return;
                        }
                        throw error;
                    }
                }
                if (response.status === 403 || response.status === 404) {
                    const failure = await cloudFailure(response);
                    signal.throwIfAborted();
                    await this.handleRevoked(failure.message);
                    return;
                }
                if (!response.ok) {
                    const failure = await cloudFailure(response);
                    consecutiveFailures++;
                    reportEventStreamInterrupted(failure.message);
                    nextDelay = Math.max(failure.retryAfterMs ?? 0, response.status === 503 || consecutiveFailures > 1 ? fallbackPollMs : reconnectDelayMs);
                } else if (!response.body) {
                    const detail = await this.callAuth<CloudWorkspaceStatus>(`/workspaces/${workspaceId}`, "GET", undefined, signal);
                    await this.installWorkspaceDetail(detail, signal);
                    this.scheduleSync();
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
                            if (requestSignal.aborted) return;
                            if (event.type === "peer-signal" || event.type === "peer-left") {
                                void this.peers?.notice(event).catch(() => {});
                                return;
                            }
                            if (event.type === "ready") {
                                void (async () => {
                                    if (!this.session || signal.aborted) return;
                                    await this.installWorkspaceDetail(event.workspace, signal);
                                    if (requestSignal.aborted) return;
                                    if (event.direct) this.startDirect(event.direct, requestSignal);
                                    else logger.warn("[P2P][桌面] SSE ready 缺少 direct，跳过设备注册，请核对云服务版本");
                                    this.emit();
                                    this.scheduleSync();
                                })().catch(async (error) => {
                                    if (signal.aborted) return;
                                    stopped = true;
                                    logger.warn("[P2P][桌面] 处理 SSE ready 失败", { reason: peerFailure(error) });
                                    if (error instanceof CloudSyncError && error.code === "WORKSPACE_RESET") {
                                        await this.pauseOnReset(workspaceId, error.resetGeneration);
                                        return;
                                    }
                                    this.publish("unauthorized", "无法解锁工作区密钥，请重新登录。");
                                    stream.abort();
                                });
                                return;
                            }
                            if (event.type === "record" || event.type === "asset") {
                                this.scheduleSync();
                                return;
                            }
                            if (event.type === "cleared") {
                                if (signal.aborted || this.activeWorkspaceId !== workspaceId) return;
                                stopped = true;
                                void this.pauseOnReset(workspaceId, event.resetGeneration).catch((error) => logger.warn("保存云副本清理状态失败", { error }));
                                return;
                            }
                            if (event.type === "key_rotated") {
                                stream.abort();
                                return;
                            }
                            if (event.type === "status") {
                                void this.callAuth<CloudWorkspaceStatus>(`/workspaces/${workspaceId}`, "GET", undefined, requestSignal).then(async (detail) => {
                                    if (requestSignal.aborted || !this.session) return;
                                    await this.installWorkspaceDetail(detail, signal);
                                    signal.throwIfAborted();
                                    this.emit();
                                    this.scheduleSync();
                                }).catch(async (error) => {
                                    if (!signal.aborted && error instanceof CloudSyncError && error.code === "WORKSPACE_RESET") {
                                        await this.pauseOnReset(workspaceId, error.resetGeneration);
                                    }
                                });
                                return;
                            }
                            if (event.type === "revoked" || event.type === "deleted") {
                                stopped = true;
                                void this.handleRevoked(event.type === "deleted" ? "该协作工作区已被所有者解散，本机已下载副本仍保留。" : "您已被移出该协作工作区，本机已下载副本仍保留。");
                                stream.abort();
                                return;
                            }
                            if (event.type === "session_revoked") {
                                stopped = true;
                                this.controller?.abort();
                                this.pending = false;
                                this.publish("unauthorized", "当前账号会话已失效，请重新登录。");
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
                        reportEventStreamInterrupted();
                        nextDelay = reconnectDelayMs;
                    }
                }
            } catch (error) {
                stream.abort();
                if (signal.aborted) return;
                logger.warn("[P2P][桌面] 事件流异常", { reason: peerFailure(error) });
                if (error instanceof CloudSyncError && error.code === "WORKSPACE_RESET") {
                    await this.pauseOnReset(workspaceId, error.resetGeneration);
                    return;
                }
                if (error instanceof CloudSyncError && error.status === 401) {
                    this.publish("unauthorized", error.message);
                    return;
                }
                consecutiveFailures++;
                reportEventStreamInterrupted(error instanceof Error ? error.message : undefined);
                nextDelay = Math.max(error instanceof CloudSyncError ? error.retryAfterMs ?? 0 : 0,
                    consecutiveFailures > 1 ? fallbackPollMs : reconnectDelayMs);
            } finally {
                if (streamController === stream) streamController = undefined;
            }
            await waitDelay(signal, nextDelay);
        }
    }

    private scheduleSync() {
        if (!this.keyRing || !this.activeWorkspaceId || !this.controller || this.controller.signal.aborted) return;
        if (this.phase === "unauthorized" || this.phase === "revoked") return;
        this.pending = true;
        if (this.syncing) return;
        const workspaceId = this.activeWorkspaceId;
        const { signal } = this.controller;
        this.syncing = true;
        const run = async () => {
            while (this.pending && !signal.aborted) {
                this.pending = false;
                try {
                    let partial: string | undefined;
                    await this.enqueue(async () => { partial = await this.reconcile(workspaceId, signal); });
                    if (!signal.aborted) this.publish(partial ? "offline" : "online", partial);
                } catch (error) {
                    if (signal.aborted) return;
                    const reason = error instanceof Error ? error.message : "有记录暂未同步，修改已保存在此设备。";
                    logger.warn("本地服务云端协同同步失败", { workspaceId, reason });
                    if (error instanceof CloudSyncError && error.code === "WORKSPACE_RESET") {
                        await this.pauseOnReset(workspaceId, error.resetGeneration);
                        return;
                    }
                    if (error instanceof CloudSyncError && error.status === 401) {
                        this.publish("unauthorized", reason);
                        return;
                    }
                    if (error instanceof CloudSyncError && error.status === 403) {
                        await this.handleRevoked(reason);
                        return;
                    }
                    this.publish("offline", reason);
                    const rotated = error instanceof CloudSyncError && error.code === "KEY_EPOCH_CHANGED";
                    if (!rotated && !retryable(error)) return;
                    await waitDelay(signal, Math.max(reconnectDelayMs, error instanceof CloudSyncError ? error.retryAfterMs ?? 0 : 0));
                    if (signal.aborted) return;
                    if (rotated) {
                        // 单独取新代际；仅在下一轮读取到对应工作区的有效密钥后重试。
                        await this.refreshWorkspaces().catch(() => {});
                    }
                    this.pending = true;
                }
            }
        };
        void run().catch((error) => logger.warn("云端同步中断", { error })).finally(() => {
            this.syncing = false;
            // 旧任务结束时可能已经切换到另一个工作区。
            if (this.pending) this.scheduleSync();
        });
    }

    private enqueue(fn: () => Promise<void>) {
        const run = this.syncQueue.then(fn);
        this.syncQueue = run.catch(() => {});
        return run;
    }

    private async localEntries(accountId: string, workspace: CloudWorkspaceStatus) {
        const entries = new Map<string, Entry>();
        const add = (collection: LanSyncCollection, key: string, value: unknown) => {
            const entry = { collection, key, value: portableLanValue(collection, key, value) };
            entries.set(JSON.stringify([collection, key]), entry);
        };
        if (workspace.kind === "shared") {
            const allowed = new Set(this.sharedProjects[scopeKey(accountId, workspace.id)] ?? []);
            for (const row of await this.storage.list("projects")) {
                if (allowed.has(row.key) && (row.value !== null || row.deletedAt)) add("projects", row.key, row.value);
            }
            return entries;
        }
        for (const collection of lanSyncCollections) {
            const name = lanStorageCollection(collection);
            const singleton = lanSingletonKeys[collection];
            if (singleton) {
                const row = await this.storage.read(name, singleton);
                if (row && (row.value !== null || row.deletedAt)) add(collection, singleton, row.value);
            } else {
                const rows = await this.storage.list(name);
                const excludedProjects = collection === "projects" ? this.allSharedProjectIds() : undefined;
                for (const row of rows) {
                    if (row.value === null && !row.deletedAt) continue;
                    if (excludedProjects?.has(row.key)) continue;
                    add(collection, row.key, row.value);
                }
            }
        }
        return entries;
    }

    private async transferAsset(workspaceId: string, ring: WorkspaceKeyRing, target: LanSyncMedia, direction: "push" | "pull",
        signal: AbortSignal, generation: number, via: (route: TransferRoute) => void) {
        const context = createHmac("sha256", ring.slotKey).update(JSON.stringify(["asset", target.collection, target.key])).digest("hex");
        const route = `/workspaces/${workspaceId}/assets/${context}`;
        if (this.peers && this.keyRing === ring) this.peerAssets.set(context, target);
        const existing = await this.storage.openAsset(target.collection, target.key);
        if (direction === "pull") {
            if (existing) {
                await existing.handle.close();
                return;
            }
            const remote = await this.callAuth<{ url: string; bytes: number; mime: string; keyEpoch: number }>(route, "GET", undefined, signal, undefined, generation);
            const keys = ring.dataKeys.get(remote.keyEpoch);
            if (!keys) throw new CloudSyncError(409, "素材使用了新的工作区密钥，正在刷新。", "KEY_EPOCH_CHANGED");
            const tempDir = path.join(this.storage.directory, "private", "cloud-transfer");
            await mkdir(tempDir, { recursive: true, mode: 0o700 });
            const encryptedTemp = path.join(tempDir, `${randomUUID()}.enc`);
            const plainTemp = path.join(tempDir, `${randomUUID()}.bin`);
            try {
                const exchange = this.keyRing === ring ? this.peers : undefined;
                if (exchange) await this.waitDesktopPeerPort(exchange, signal);
                signal.throwIfAborted();
                const received = this.keyRing === ring && await this.peers?.pull(context, remote, signal, async (write, source) => {
                    via(source);
                    const out = await open(plainTemp, "wx", 0o600);
                    try {
                        await write(block => out.writeFile(block));
                        if ((await out.stat()).size !== remote.bytes) throw new Error("素材下载不完整。");
                    } finally { await out.close(); }
                });
                signal.throwIfAborted();
                if (!received) {
                    via("cloud");
                    await downloadEncryptedFile(remote.url, encryptedTemp, remote.bytes, signal);
                    await cryptDiskFile(encryptedTemp, plainTemp, remote.bytes, keys.mediaKey, context, false, signal);
                }
                signal.throwIfAborted();
                await this.storage.saveLanAsset(target.collection, target.key, createReadStream(plainTemp), remote.mime || "application/octet-stream", syncClientId);
            } finally {
                await rm(encryptedTemp, { force: true }).catch(() => {});
                await rm(plainTemp, { force: true }).catch(() => {});
            }
            return;
        }
        if (!existing) {
            await this.callAuth(route, "GET", undefined, signal, undefined, generation);
            return;
        }
        const currentKeys = ring.dataKeys.get(ring.currentEpoch);
        if (!currentKeys) {
            await existing.handle.close();
            throw new Error("缺少当前代际的工作区加密密钥。");
        }
        const tempDir = path.join(this.storage.directory, "private", "cloud-transfer");
        await mkdir(tempDir, { recursive: true, mode: 0o700 });
        const sourceTemp = path.join(tempDir, `${randomUUID()}.src`);
        const encryptedTemp = path.join(tempDir, `${randomUUID()}.enc`);
        try {
            const { size } = await existing.handle.stat();
            const mime = (existing.mime || "application/octet-stream").split(";")[0].trim().toLowerCase();
            const encryptedSize = cloudCipherBytes(size);
            const lease = await this.callAuth<{ ready?: boolean; id: string; url: string }>(
                route,
                "POST",
                { bytes: encryptedSize, plaintextBytes: size, mime },
                signal,
                ring.currentEpoch, generation,
            );
            if (lease.ready) return;
            await pipeline(existing.handle.createReadStream({ autoClose: false }), createWriteStream(sourceTemp, { mode: 0o600 }));
            await cryptDiskFile(sourceTemp, encryptedTemp, size, currentKeys.mediaKey, context, true, signal);
            await uploadEncryptedFile(lease.url, encryptedTemp, encryptedSize, signal);
            await this.callAuth(`/workspaces/${workspaceId}/uploads/${lease.id}/commit`, "POST", undefined, signal, ring.currentEpoch, generation);
        } finally {
            await existing.handle.close();
            await rm(sourceTemp, { force: true }).catch(() => {});
            await rm(encryptedTemp, { force: true }).catch(() => {});
        }
    }

    private async reconcile(workspaceId: string, signal: AbortSignal) {
        signal.throwIfAborted();
        const session = this.session;
        const workspace = this.activeWorkspace;
        const ring = this.keyRing;
        if (!session || !workspace || !ring || workspace.id !== workspaceId) return;
        const generation = this.generation;
        const wasOffline = this.phase === "offline";
        const previousError = this.error;
        if (this.phase === "connecting" || this.phase === "syncing") this.publish("syncing", undefined, "reading-records");

        const allowedCollections: readonly LanSyncCollection[] = workspace.kind === "shared"
            ? cloudSharedSyncCollections
            : lanSyncCollections;
        const slotFor = (collection: LanSyncCollection, key: string) =>
            createHmac("sha256", ring.slotKey).update(JSON.stringify(["record", collection, key])).digest("hex");

        const decodeRecord = (slot: string, result: Omit<CipherRow, "slot">): CloudSyncRow => {
            const keys = ring.dataKeys.get(result.keyEpoch);
            if (!keys) throw new CloudSyncError(409, "记录使用了新的工作区密钥，正在刷新。", "KEY_EPOCH_CHANGED");
            const raw = Buffer.from(result.cipher, "base64url");
            const iv = raw.subarray(0, 12);
            const tag = raw.subarray(raw.length - 16);
            const body = raw.subarray(12, raw.length - 16);
            const decipher = createDecipheriv("aes-256-gcm", keys.recordKey, iv);
            decipher.setAAD(Buffer.from(slot, "utf8"));
            decipher.setAuthTag(tag);
            const plain = Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
            const value = JSON.parse(plain) as Entry;
            if (!value || typeof value !== "object" || !("value" in value) || !lanSyncCollectionSchema.safeParse(value.collection).success ||
                typeof value.key !== "string" || slotFor(value.collection, value.key) !== slot) {
                throw new Error("云端记录完整性验证失败。");
            }
            if (workspace.kind === "shared" && value.collection !== "projects") {
                throw new Error("协作工作区不允许同步非画布记录。");
            }
            return { ...value, revision: result.revision };
        };

        const putRecord = async (slot: string, entry: Entry, revision: string | null): Promise<CloudSyncRow> => {
            const currentKeys = ring.dataKeys.get(ring.currentEpoch);
            if (!currentKeys) throw new Error("缺少当前代际的工作区加密密钥。");
            const iv = randomBytes(12);
            const cipher = createCipheriv("aes-256-gcm", currentKeys.recordKey, iv);
            cipher.setAAD(Buffer.from(slot, "utf8"));
            const encrypted = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(entry), "utf8")), cipher.final()]);
            const payload = Buffer.concat([iv, encrypted, cipher.getAuthTag()]).toString("base64url");
            const next = await this.callAuth<{ revision: string }>(
                `/workspaces/${workspaceId}/records/${slot}`,
                "PUT",
                { revision, cipher: payload },
                signal,
                ring.currentEpoch, generation,
            );
            return { ...entry, revision: next.revision };
        };

        const baseStorageKey = `${baselinePrefix}${session.account.id}-${workspaceId}`;
        const [local, savedBaselines] = await Promise.all([
            this.localEntries(session.account.id, workspace),
            this.storage.read<Record<string, CloudSyncRow>>("privateConfig", baseStorageKey).then((row) => row?.value ?? {}),
        ]);
        const baselines: Record<string, CloudSyncRow> = { ...savedBaselines };
        let baselineDirty = false;
        let sharedListDirty = false;
        const route = `/workspaces/${workspaceId}/records`;
        const entries = new Map<string, Entry>();
        if (this.peers && this.keyRing === ring) {
            this.peerAssets.clear();
            for (const { collection, value } of local.values()) {
                for (const target of lanMediaReferences(collection, value)) {
                    const slot = createHmac("sha256", ring.slotKey).update(JSON.stringify(["asset", target.collection, target.key])).digest("hex");
                    this.peerAssets.set(slot, target);
                }
            }
        }
        for (const entry of local.values()) {
            const slot = slotFor(entry.collection, entry.key);
            if (entry.collection === "projects" && entry.value === null && !baselines[slot]) continue;
            entries.set(slot, entry);
        }
        for (const [slot, baseline] of Object.entries(baselines)) {
            if (!allowedCollections.includes(baseline.collection)) continue;
            if (!entries.has(slot)) entries.set(slot, { collection: baseline.collection, key: baseline.key, value: null });
        }
        const recovering = wasOffline && this.phase === "offline" && previousError === this.error;
        if (!signal.aborted && (this.phase === "syncing" || recovering)) {
            this.publish("syncing", undefined, "applying-records");
        }
        const transferred = new Set<string>();
        const syncFiles = async (collection: LanSyncCollection, value: unknown, direction: "push" | "pull") => {
            for (const target of lanMediaReferences(collection, value)) {
                const id = JSON.stringify([direction, target.collection, target.key]);
                if (transferred.has(id)) continue;
                await observeAssetDownload(
                    via => this.transferAsset(workspaceId, ring, target, direction, signal, generation, via),
                    download => {
                        if (signal.aborted || this.controller?.signal !== signal) return;
                        this.assetDownload = download;
                        this.emit();
                    },
                );
                transferred.add(id);
            }
        };

        // 磁盘存储会清除孤立聊天。清单按盲化槽位排序，不能假设父画布比聊天先到。
        const projectEntries = new Map([...entries].filter(([, entry]) => entry.collection === "projects"));
        const projectResults = new Map<string, boolean>();
        let partial: string | undefined;
        let deferred: Error | undefined;
        const noteFailure = (error: unknown) => {
            signal.throwIfAborted();
            if (error instanceof CloudSyncError && (error.code === "WORKSPACE_RESET" || error.code === "KEY_EPOCH_CHANGED" ||
                ((error.status === 401 || error.status === 403) && error.code !== "ASSET_TRANSFER_FAILED"))) throw error;
            const reason = error instanceof Error ? error.message : "记录无法同步。";
            // 单个损坏/超限记录或永久素材冲突不能阻塞其他画布，失败记录的基线保持不变。
            partial ??= `部分记录尚未同步，本机副本已保留：${reason}`;
            if (retryable(error) || (error instanceof CloudSyncError && error.code === "ASSET_TRANSFER_FAILED" && [401, 403].includes(error.status))) {
                deferred ??= error instanceof CloudSyncError && error.code === "ASSET_TRANSFER_FAILED"
                    ? new CloudSyncError(503, reason) : error as Error;
            }
        };
        const applySlot = async (slot: string, entry: Entry, remote?: CloudSyncRow) => {
            signal.throwIfAborted();
            const { collection } = entry;
            if (!allowedCollections.includes(collection)) throw new Error("云端记录类型不属于当前工作区。");
            const baseline = baselines[slot];
            // 归属缺失或文件暂时缺失都不能充当删除意图。
            if (baseline?.value != null && !local.has(JSON.stringify([collection, entry.key]))) {
                throw new Error(collection === "projects" ? "画布归属或本地文件缺失，已暂停此画布同步，请检查工作区。"
                    : "本地记录文件缺失，已暂停此记录同步，请检查工作区。");
            }
            const deletedChat = collection === "chats" && local.get(JSON.stringify([collection, entry.key]))?.value === null;
            if ((!deletedChat || remote) && remote?.revision === baseline?.revision && sameLanRecord(collection, entry.value, baseline?.value ?? null)) return;
            if (this.phase === "syncing" && this.syncStage !== collection) this.publish("syncing", undefined, collection);
            const merged = deletedChat ? { ...entry, value: null } : mergeCloudRecord(entry, baseline, remote);
            const value = merged.value;
            if (collection === "chats" && value && typeof value === "object" && "projectId" in value && typeof value.projectId === "string") {
                await ensureParentProject(value.projectId);
            }
            let received = remote;
            if ((deletedChat && !remote) || !sameCloudRecord(merged, remote)) {
                for (const target of lanMediaReferences(collection, remote?.value)) {
                    transferred.add(JSON.stringify(["push", target.collection, target.key]));
                }
                await syncFiles(collection, value, "push");
                received = await putRecord(slot, merged, remote?.revision ?? null);
            }
            if (!received) return;
            await syncFiles(collection, received.value, "pull");
            signal.throwIfAborted();
            if (workspace.kind === "shared" && collection === "projects" && received.value !== null) {
                if (await this.registerSharedProject(session.account.id, workspaceId, entry.key)) sharedListDirty = true;
                signal.throwIfAborted();
            }
            const { needsPush } = await this.storage.applyLanSyncRecord(collection, entry.key, entry.value, received.value, syncClientId, received);
            baselines[slot] = received;
            baselineDirty = true;
            if (needsPush) this.pending = true;
        };
        const syncSlot = async (slot: string, localEntry?: Entry, remote?: CloudSyncRow) => {
            const entry = localEntry ?? (remote && { collection: remote.collection, key: remote.key, value: null });
            if (!entry) return;
            if (entry.collection === "projects" && projectResults.has(slot)) {
                if (projectResults.get(slot) && remote && remote.revision !== baselines[slot]?.revision) this.pending = true;
                return;
            }
            try {
                try {
                    await applySlot(slot, entry, remote);
                } catch (error) {
                    if (!(error instanceof CloudSyncError) || error.code !== "RECORD_REVISION_CONFLICT") throw error;
                    // CAS 竞争只刷新这个槽位，保留共同基线并重新三方合并；持续争用留到下一轮。
                    const fresh = await this.callAuth<CipherRow>(`${route}/${slot}`, "GET", undefined, signal, undefined, generation);
                    await applySlot(slot, entry, decodeRecord(slot, fresh));
                }
                if (entry.collection === "projects") projectResults.set(slot, true);
            } catch (error) {
                if (entry.collection === "projects") projectResults.set(slot, false);
                noteFailure(error);
            }
        };
        const ensureParentProject = async (projectId: string) => {
            const slot = slotFor("projects", projectId);
            if (!projectResults.has(slot)) {
                let parent: CloudSyncRow | undefined;
                try {
                    const row = await this.callAuth<CipherRow>(`${route}/${slot}`, "GET", undefined, signal, undefined, generation);
                    parent = decodeRecord(slot, row);
                } catch (error) {
                    if (!(error instanceof CloudSyncError) || error.status !== 404) throw error;
                }
                // 只在父项已成功同步时让聊天进入磁盘的外键检查；单个父项每轮最多补读一次。
                const localParent = projectEntries.get(slot);
                if (parent || localParent) await syncSlot(slot, localParent, parent);
                else projectResults.set(slot, false);
            }
            if (!projectResults.get(slot)) throw new Error("聊天关联的画布尚未同步，已保留本机聊天。");
        };
        try {
            let after: string | undefined;
            do {
                const page: RecordPage<ManifestRow> = await this.callAuth(`${route}/page${after ? `?after=${after}` : ""}`, "GET", undefined, signal, undefined, generation);
                assertGeneration(generation, page.resetGeneration);
                const changed = new Map<string, Entry | undefined>();
                for (const { slot, revision } of page.records) {
                    const entry = entries.get(slot);
                    entries.delete(slot);
                    const baseline = baselines[slot];
                    if (projectResults.has(slot)) {
                        if (projectResults.get(slot) && baseline?.revision !== revision) this.pending = true;
                        continue;
                    }
                    if (baseline?.revision === revision) await syncSlot(slot, entry, baseline);
                    else changed.set(slot, entry);
                }
                if (changed.size) {
                    const slots = [...changed.keys()];
                    let batchAfter: string | undefined;
                    do {
                        const batch: RecordPage<CipherRow> = await this.callAuth(`${route}/batch`, "POST",
                            { slots, after: batchAfter }, signal, undefined, generation);
                        assertGeneration(generation, batch.resetGeneration);
                        for (const row of batch.records) {
                            if (!changed.has(row.slot)) throw new Error("批量响应中包含未请求的记录。");
                            const entry = changed.get(row.slot);
                            changed.delete(row.slot);
                            try { await syncSlot(row.slot, entry, decodeRecord(row.slot, row)); }
                            catch (error) { noteFailure(error); }
                        }
                        batchAfter = nextPage(batch.nextCursor, batchAfter);
                    } while (batchAfter);
                    // 不把两次读取间消失的行当成远端删除或可上传的本地新记录。
                    if (changed.size) deferred ??= new CloudSyncError(409, "云端记录已变化，稍后重试。", "RECORD_REVISION_CONFLICT");
                }
                after = nextPage(page.nextCursor, after);
            } while (after);
            // 只有完整扫描同一清理代际的清单后，才允许提交不在清单中的本地记录。
            for (const [slot, entry] of entries) await syncSlot(slot, entry);
            if (deferred) throw deferred;
            return partial;
        } finally {
            if (sharedListDirty) this.emit();
            if (baselineDirty) {
                await this.storage.save("privateConfig", baseStorageKey, baselines, syncClientId).catch((error) => {
                    logger.warn("保存云端协同同步基线失败", { error });
                });
            }
        }
    }
}
