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
    cloudPasswordSchema,
    cloudSharedSyncCollections,
    cloudUsernameSchema,
    formatCloudInviteCode,
    normalizeCloudUsername,
    parseCloudInviteCode,
    type CloudAccountInfo,
    type CloudAvailability,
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
    mergeLanValue,
    portableLanValue,
    sameLanRecord,
    type LanSyncCollection,
    type LanSyncMedia,
    type LanSyncRow,
} from "@infinite-canvas/shared/lan-sync";
import { lanStorageCollection, type FsStorage } from "../storage/fs-storage.js";
import { logger } from "../utils/logger.js";
import {
    computeRecoveryVerifier,
    decryptAccountPrivateKey,
    decryptInviteBundle,
    deriveEpochDataKeys,
    deriveWorkspaceSlotKey,
    encryptInviteBundle,
    ensureOpaqueReady,
    fromHex,
    generateAccountKeyMaterial,
    importAccountPrivateKey,
    normalizeRecoveryKey,
    randomBytesWeb,
    rewrapAccountKeyForRecovery,
    toBase64Url,
    toHex,
    unwrapAccountKeyWithExportKey,
    unwrapAccountKeyWithRecovery,
    unwrapWorkspaceKey,
    wrapWorkspaceKeyForMember,
} from "./cloud-crypto.js";

export type CloudClientStatus = {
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
    encryptedAccountKey: string;
    encryptedPrivateKey: string;
};

type Entry = Pick<LanSyncRow, "collection" | "key" | "value">;
type Manifest = { slot: string; revision: string; keyEpoch: number }[];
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
    private hasLegacyPairing = false;
    private phase: CloudPhase = "idle";
    private syncStage?: CloudSyncStage;
    private error?: string;
    private controller?: AbortController;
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

    status(): CloudClientStatus {
        return {
            phase: this.phase,
            syncStage: this.syncStage,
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
        this.emit();
    }

    private async persistSharedProjects() {
        await this.storage.save("privateConfig", sharedProjectsKey, this.sharedProjects, syncClientId);
    }

    private allSharedProjectIds() {
        const ids = new Set<string>();
        for (const list of Object.values(this.sharedProjects)) {
            for (const id of list) ids.add(id);
        }
        return ids;
    }

    private addSharedProject(accountId: string, workspaceId: string, projectId: string) {
        const key = scopeKey(accountId, workspaceId);
        const list = this.sharedProjects[key] ?? [];
        if (list.includes(projectId)) return false;
        this.sharedProjects = { ...this.sharedProjects, [key]: [...list, projectId] };
        return true;
    }

    private async callPublic<T>(route: string, method: "GET" | "POST", input?: unknown, signal?: AbortSignal): Promise<T> {
        if (!this.serviceUrl) throw new Error("此版本未配置云服务地址。");
        const headers: Record<string, string> = {};
        const body = input === undefined ? undefined : JSON.stringify(input);
        if (body !== undefined) headers["Content-Type"] = "application/json";
        const response = await fetch(`${this.serviceUrl}/v1/sync${route}`, { method, headers, body, signal, redirect: "error" });
        if (!response.ok) {
            const detail = await response.json().catch(() => null) as { error?: string } | null;
            throw new CloudSyncError(response.status, detail?.error || `云端协同请求失败（${response.status}）。`);
        }
        return response.json() as Promise<T>;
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
            if (this.session?.account.id !== session.account.id) return;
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

    private async callAuth<T>(route: string, method: "GET" | "POST" | "PUT" | "DELETE", input?: unknown, signal?: AbortSignal, epoch?: number): Promise<T> {
        await this.ensureFreshToken(signal);
        const attempt = async () => {
            const session = this.session;
            if (!session) throw new CloudSyncError(401, "请先登录云端协同账号。");
            const headers: Record<string, string> = { Authorization: `Bearer ${session.accessToken}` };
            if (epoch !== undefined) headers["X-Canvas-Epoch"] = String(epoch);
            const body = input === undefined ? undefined : JSON.stringify(input);
            if (body !== undefined) headers["Content-Type"] = "application/json";
            return fetch(`${this.serviceUrl}/v1/sync${route}`, { method, headers, body, signal, redirect: "error" });
        };
        let response = await attempt();
        if (response.status === 401 && this.session) {
            try {
                await this.refreshSessionToken(signal);
                response = await attempt();
            } catch {
                // 刷新失败时走下方错误处理。
            }
        }
        if (!response.ok) {
            const detail = await response.json().catch(() => null) as { error?: string } | null;
            throw new CloudSyncError(response.status, detail?.error || `云端协同请求失败（${response.status}）。`);
        }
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
                autoConnect &&
                savedActive?.value &&
                savedActive.value.address === this.serviceUrl &&
                savedActive.value.accountId === this.session.account.id
            ) {
                await this.connectWorkspace(savedActive.value.workspaceId).catch((error) => {
                    logger.warn("恢复云端工作区连接失败", { error });
                    this.publish("offline", error instanceof Error ? error.message : "暂时无法连接云端工作区。");
                });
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
        this.workspaces = await this.callAuth<CloudWorkspaceSummary[]>("/workspaces", "GET");
        this.activeWorkspaceId = undefined;
        this.activeWorkspace = undefined;
        this.keyRing = undefined;
        this.publish("idle");
    }

    async register(username: string, password: string, inviteCode?: string) {
        const validName = cloudUsernameSchema.parse(username);
        cloudPasswordSchema.parse(password);
        const opaque = await ensureOpaqueReady();
        const started = opaque.client.startRegistration({ password });
        const step1 = await this.callPublic<{ challengeId: string; registrationResponse: string }>(
            "/auth/register/start",
            "POST",
            {
                username: validName,
                registrationRequest: started.registrationRequest,
                ...(inviteCode?.trim() ? { inviteCode: inviteCode.trim() } : {}),
            },
        );
        const finished = opaque.client.finishRegistration({
            password,
            registrationResponse: step1.registrationResponse,
            clientRegistrationState: started.clientRegistrationState,
        });
        const material = await generateAccountKeyMaterial(finished.exportKey);
        const auth = await this.callPublic<AuthResponse>("/auth/register/finish", "POST", {
            challengeId: step1.challengeId,
            registrationRecord: finished.registrationRecord,
            encryptedAccountKey: material.encryptedAccountKey,
            recoveryEncryptedAccountKey: material.recoveryEncryptedAccountKey,
            recoveryVerifier: material.recoveryVerifier,
            publicKey: material.publicKey,
            encryptedPrivateKey: material.encryptedPrivateKey,
        });
        await this.applyAuthSession(auth, material.accountKeyHex, material.privateKeyPkcs8B64);
        return { recoveryKey: material.recoveryKey, status: this.status() };
    }

    async login(username: string, password: string, autoConnectPersonal = true) {
        const validName = cloudUsernameSchema.parse(username);
        cloudPasswordSchema.parse(password);
        const opaque = await ensureOpaqueReady();
        const started = opaque.client.startLogin({ password });
        const step1 = await this.callPublic<{ challengeId: string; loginResponse: string }>(
            "/auth/login/start",
            "POST",
            { username: validName, startLoginRequest: started.startLoginRequest },
        );
        const finished = opaque.client.finishLogin({
            clientLoginState: started.clientLoginState,
            loginResponse: step1.loginResponse,
            password,
        });
        if (!finished) throw new Error("用户名或密码不正确。");
        const auth = await this.callPublic<AuthResponse>("/auth/login/finish", "POST", {
            challengeId: step1.challengeId,
            finishLoginRequest: finished.finishLoginRequest,
        });
        const accountKey = await unwrapAccountKeyWithExportKey(finished.exportKey, auth.encryptedAccountKey);
        const privateKeyPkcs8B64 = await decryptAccountPrivateKey(accountKey, auth.encryptedPrivateKey);
        await this.applyAuthSession(auth, toHex(accountKey), privateKeyPkcs8B64);
        // 账号已有个人工作区且无旧配对迁移确认阻断时，自动接续个人工作区同步。
        const personal = this.workspaces.find((item) => item.kind === "personal");
        if (autoConnectPersonal && personal && !this.hasLegacyPairing) {
            await this.connectWorkspace(personal.id);
        }
        return this.status();
    }

    async recoverPassword(username: string, recoveryKeyInput: string, newPassword: string) {
        const validName = cloudUsernameSchema.parse(username);
        const cleanRecovery = normalizeRecoveryKey(recoveryKeyInput);
        cloudPasswordSchema.parse(newPassword);
        const opaque = await ensureOpaqueReady();
        const started = opaque.client.startRegistration({ password: newPassword });
        const verifier = await computeRecoveryVerifier(cleanRecovery);
        const step1 = await this.callPublic<{
            challengeId: string;
            registrationResponse: string;
            recoveryEncryptedAccountKey: string;
            publicKey: string;
            encryptedPrivateKey: string;
        }>("/auth/recover/start", "POST", {
            username: normalizeCloudUsername(validName),
            recoveryVerifier: verifier,
            registrationRequest: started.registrationRequest,
        });
        const accountKey = await unwrapAccountKeyWithRecovery(cleanRecovery, step1.recoveryEncryptedAccountKey);
        const privateKeyPkcs8B64 = await decryptAccountPrivateKey(accountKey, step1.encryptedPrivateKey);
        const finished = opaque.client.finishRegistration({
            password: newPassword,
            registrationResponse: step1.registrationResponse,
            clientRegistrationState: started.clientRegistrationState,
        });
        const rewrapped = await rewrapAccountKeyForRecovery(finished.exportKey, accountKey);
        const auth = await this.callPublic<AuthResponse>("/auth/recover/finish", "POST", {
            challengeId: step1.challengeId,
            registrationRecord: finished.registrationRecord,
            encryptedAccountKey: rewrapped.encryptedAccountKey,
            recoveryEncryptedAccountKey: rewrapped.recoveryEncryptedAccountKey,
            recoveryVerifier: rewrapped.recoveryVerifier,
        });
        await this.applyAuthSession(auth, toHex(accountKey), privateKeyPkcs8B64);
        return { recoveryKey: rewrapped.recoveryKey, status: this.status() };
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
        if (!this.session) return this.status();
        this.workspaces = await this.callAuth<CloudWorkspaceSummary[]>("/workspaces", "GET");
        if (this.activeWorkspaceId) {
            try {
                const detail = await this.callAuth<CloudWorkspaceStatus>(`/workspaces/${this.activeWorkspaceId}`, "GET");
                this.activeWorkspace = detail;
                this.keyRing = await buildKeyRing(detail, this.session.privateKeyPkcs8B64);
            } catch (error) {
                if (error instanceof CloudSyncError && error.status === 403) {
                    await this.handleRevoked("您已被移出该协作工作区，本机已下载的副本仍保留。");
                    return this.status();
                }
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
        await this.connectWorkspace(detail.id, detail);
        return this.status();
    }

    async connectWorkspace(workspaceId: string, preloaded?: CloudWorkspaceStatus) {
        if (!this.session) throw new Error("请先登录云端协同账号。");
        await this.stopConnection();
        const detail = preloaded ?? await this.callAuth<CloudWorkspaceStatus>(`/workspaces/${workspaceId}`, "GET");
        const ring = await buildKeyRing(detail, this.session.privateKeyPkcs8B64);
        if (detail.kind === "personal" && this.hasLegacyPairing) {
            await this.dismissLegacyPairing();
        }
        this.activeWorkspaceId = detail.id;
        this.activeWorkspace = detail;
        this.keyRing = ring;
        await this.storage.save("privateConfig", activeWorkspaceKey, {
            address: this.serviceUrl,
            accountId: this.session.account.id,
            workspaceId: detail.id,
        } satisfies StoredActiveWorkspace, syncClientId);
        this.controller = new AbortController();
        const { signal } = this.controller;
        this.publish("connecting");
        void this.watch(detail.id, signal);
        return this.status();
    }

    async clearWorkspace(workspaceId: string) {
        if (!this.session) throw new Error("请先登录云端协同账号。");
        const accountId = this.session.account.id;
        if (this.activeWorkspaceId === workspaceId) await this.disconnect();
        await this.callAuth<CloudWorkspaceStatus>(`/workspaces/${workspaceId}/clear`, "POST");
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
        if (this.activeWorkspaceId === workspaceId) {
            this.activeWorkspace = await this.callAuth<CloudWorkspaceStatus>(`/workspaces/${workspaceId}`, "GET");
            this.emit();
        }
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
        if (this.activeWorkspaceId === workspaceId) {
            this.activeWorkspace = await this.callAuth<CloudWorkspaceStatus>(`/workspaces/${workspaceId}`, "GET");
            this.emit();
        }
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
        await this.connectWorkspace(detail.id, detail);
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
        this.workspaces = await this.callAuth<CloudWorkspaceSummary[]>("/workspaces", "GET");
        if (this.activeWorkspaceId === workspaceId) {
            this.activeWorkspace = updated;
            this.keyRing = await buildKeyRing(updated, this.session.privateKeyPkcs8B64);
            this.scheduleSync();
        }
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
        await this.storage.save("projects", newId, clone, "cloud-copy");
        if (this.addSharedProject(this.session.account.id, workspaceId, newId)) {
            await this.persistSharedProjects();
        }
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
                const response = await fetch(`${this.serviceUrl}/v1/sync/workspaces/${workspaceId}/events`, {
                    method: "GET",
                    headers: { Authorization: `Bearer ${session.accessToken}` },
                    signal: requestSignal,
                    redirect: "error",
                });
                if (response.status === 401) {
                    try {
                        await this.refreshSessionToken(requestSignal);
                        continue;
                    } catch {
                        this.publish("unauthorized", "登录会话已失效，请重新登录。");
                        return;
                    }
                }
                if (response.status === 403) {
                    const detail = await response.json().catch(() => null) as { error?: string } | null;
                    await this.handleRevoked(detail?.error || "您已失去该工作区的访问权限，本机已下载的副本仍保留。");
                    return;
                }
                if (!response.ok) {
                    const detail = await response.json().catch(() => null) as { error?: string } | null;
                    const message = detail?.error || `云端协同连接失败（${response.status}）。`;
                    consecutiveFailures++;
                    if (response.status === 503 && detail?.error) this.publish("offline", message);
                    else reportEventStreamInterrupted(message);
                    nextDelay = response.status === 503 || consecutiveFailures > 1 ? fallbackPollMs : reconnectDelayMs;
                } else if (!response.body) {
                    const detail = await this.callAuth<CloudWorkspaceStatus>(`/workspaces/${workspaceId}`, "GET", undefined, signal);
                    this.activeWorkspace = detail;
                    this.keyRing = await buildKeyRing(detail, session.privateKeyPkcs8B64);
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
                            if (event.type === "ready") {
                                void (async () => {
                                    if (!this.session || signal.aborted) return;
                                    this.activeWorkspace = event.workspace;
                                    this.keyRing = await buildKeyRing(event.workspace, this.session.privateKeyPkcs8B64);
                                    this.emit();
                                    this.scheduleSync();
                                })().catch(() => {
                                    stopped = true;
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
                                const accountId = this.session?.account.id;
                                if (!accountId || signal.aborted || this.activeWorkspaceId !== workspaceId) return;
                                stopped = true;
                                void this.disconnect().then(async () => {
                                    await this.clearSyncBaseline(accountId, workspaceId);
                                    await this.refreshWorkspaces();
                                }).catch((error) => logger.warn("清理云副本后暂停同步失败", { error }));
                                return;
                            }
                            if (event.type === "status" || event.type === "key_rotated") {
                                void this.callAuth<CloudWorkspaceStatus>(`/workspaces/${workspaceId}`, "GET", undefined, requestSignal).then(async (detail) => {
                                    if (requestSignal.aborted || !this.session) return;
                                    this.activeWorkspace = detail;
                                    this.keyRing = await buildKeyRing(detail, this.session.privateKeyPkcs8B64);
                                    this.emit();
                                    this.scheduleSync();
                                }).catch(() => {});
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
                if (error instanceof CloudSyncError && error.status === 401) {
                    this.publish("unauthorized", error.message);
                    return;
                }
                consecutiveFailures++;
                reportEventStreamInterrupted(error instanceof Error ? error.message : undefined);
                nextDelay = consecutiveFailures > 1 ? fallbackPollMs : reconnectDelayMs;
            } finally {
                if (streamController === stream) streamController = undefined;
            }
            await waitDelay(signal, nextDelay);
        }
    }

    private scheduleSync() {
        this.pending = true;
        if (this.syncing || !this.activeWorkspaceId || !this.controller || this.controller.signal.aborted) return;
        if (this.phase === "unauthorized" || this.phase === "revoked") return;
        const workspaceId = this.activeWorkspaceId;
        const { signal } = this.controller;
        this.syncing = true;
        const run = async () => {
            while (this.pending && !signal.aborted) {
                this.pending = false;
                await this.enqueue(() => this.reconcile(workspaceId, signal));
                if (!signal.aborted) this.publish("online");
            }
        };
        void run().catch(async (error) => {
            if (signal.aborted) return;
            this.pending = false;
            const reason = error instanceof Error ? error.message : "";
            logger.warn("本地服务云端协同同步失败", { workspaceId, error: reason });
            if (error instanceof CloudSyncError && error.status === 401) {
                this.publish("unauthorized", reason);
            } else if (error instanceof CloudSyncError && error.status === 403) {
                await this.handleRevoked(reason);
            } else if (error instanceof CloudSyncError && error.status === 409 && this.session) {
                // 遇到密钥轮换冲突时拉取新密钥并重新排队同步。
                await this.refreshWorkspaces().catch(() => {});
                this.pending = true;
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

    private async localEntries(accountId: string, workspace: CloudWorkspaceStatus) {
        const entries = new Map<string, Entry>();
        const add = (collection: LanSyncCollection, key: string, value: unknown) => {
            const entry = { collection, key, value: portableLanValue(collection, key, value) };
            entries.set(JSON.stringify([collection, key]), entry);
        };
        if (workspace.kind === "shared") {
            const allowed = new Set(this.sharedProjects[scopeKey(accountId, workspace.id)] ?? []);
            for (const row of await this.storage.list("projects")) {
                if (row.value !== null && allowed.has(row.key)) add("projects", row.key, row.value);
            }
            return entries;
        }
        const excludedProjects = this.allSharedProjectIds();
        for (const collection of lanSyncCollections) {
            const name = lanStorageCollection(collection);
            const singleton = lanSingletonKeys[collection];
            if (singleton) {
                const row = await this.storage.read(name, singleton);
                if (row && row.value !== null) add(collection, singleton, row.value);
            } else {
                for (const row of await this.storage.list(name)) {
                    if (row.value === null) continue;
                    if (collection === "projects" && excludedProjects.has(row.key)) continue;
                    add(collection, row.key, row.value);
                }
            }
        }
        return entries;
    }

    private async transferAsset(workspaceId: string, ring: WorkspaceKeyRing, target: LanSyncMedia, direction: "push" | "pull", signal: AbortSignal) {
        const context = createHmac("sha256", ring.slotKey).update(JSON.stringify(["asset", target.collection, target.key])).digest("hex");
        const route = `/workspaces/${workspaceId}/assets/${context}`;
        const existing = await this.storage.openAsset(target.collection, target.key);
        if (direction === "pull") {
            if (existing) {
                await existing.handle.close();
                return;
            }
            const remote = await this.callAuth<{ url: string; bytes: number; mime: string; keyEpoch: number }>(route, "GET", undefined, signal);
            const keys = ring.dataKeys.get(remote.keyEpoch);
            if (!keys) throw new Error("缺少该素材对应代际的解密密钥。");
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
            await this.callAuth(route, "GET", undefined, signal);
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
                ring.currentEpoch,
            );
            if (lease.ready) return;
            await pipeline(existing.handle.createReadStream({ autoClose: false }), createWriteStream(sourceTemp, { mode: 0o600 }));
            await cryptDiskFile(sourceTemp, encryptedTemp, size, currentKeys.mediaKey, context, true, signal);
            await uploadEncryptedFile(lease.url, encryptedTemp, encryptedSize, signal);
            await this.callAuth(`/workspaces/${workspaceId}/uploads/${lease.id}/commit`, "POST", undefined, signal, ring.currentEpoch);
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
        const wasOffline = this.phase === "offline";
        const previousError = this.error;
        if (this.phase === "connecting" || this.phase === "syncing") this.publish("syncing", undefined, "reading-records");

        const allowedCollections: readonly LanSyncCollection[] = workspace.kind === "shared"
            ? cloudSharedSyncCollections
            : lanSyncCollections;
        const slotFor = (collection: LanSyncCollection, key: string) =>
            createHmac("sha256", ring.slotKey).update(JSON.stringify(["record", collection, key])).digest("hex");

        const getRecord = async (slot: string): Promise<LanSyncRow> => {
            const result = await this.callAuth<{ revision: string; keyEpoch: number; cipher: string }>(
                `/workspaces/${workspaceId}/records/${slot}`,
                "GET",
                undefined,
                signal,
            );
            const keys = ring.dataKeys.get(result.keyEpoch);
            if (!keys) throw new Error("缺少该记录对应代际的解密密钥。");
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
            if (workspace.kind === "shared" && value.collection !== "projects") {
                throw new Error("协作工作区不允许同步非画布记录。");
            }
            return { ...value, revision: result.revision };
        };

        const putRecord = async (slot: string, entry: Entry, revision: string | null): Promise<LanSyncRow> => {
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
                ring.currentEpoch,
            );
            return { ...entry, revision: next.revision };
        };

        const baseStorageKey = `${baselinePrefix}${session.account.id}-${workspaceId}`;
        const [local, manifest, savedBaselines] = await Promise.all([
            this.localEntries(session.account.id, workspace),
            this.callAuth<Manifest>(`/workspaces/${workspaceId}/records`, "GET", undefined, signal),
            this.storage.read<Record<string, LanSyncRow>>("privateConfig", baseStorageKey).then((row) => row?.value ?? {}),
        ]);
        const baselines: Record<string, LanSyncRow> = { ...savedBaselines };
        let baselineDirty = false;
        let sharedListDirty = false;
        const indexed = new Map(manifest.map((row) => [row.slot, row.revision]));
        const entries = new Map<string, Entry>();
        for (const entry of local.values()) entries.set(slotFor(entry.collection, entry.key), entry);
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
                await this.transferAsset(workspaceId, ring, target, direction, signal);
                transferred.add(id);
            }
        };

        let remoteEntriesLoaded = false;
        try {
            for (const collection of allowedCollections) {
                const key = lanSingletonKeys[collection];
                if (key) {
                    const slot = slotFor(collection, key);
                    if (indexed.has(slot) && !entries.has(slot)) entries.set(slot, { collection, key, value: null });
                } else if (!remoteEntriesLoaded) {
                    // 先按确定的槽位同步配置和素材库，再逐条读取其他远端记录的分类。
                    for (const slot of indexed.keys()) {
                        if (entries.has(slot)) continue;
                        const remote = await getRecord(slot);
                        entries.set(slot, { ...remote, value: null });
                    }
                    remoteEntriesLoaded = true;
                }
                for (const [slot, entry] of entries) {
                    if (entry.collection !== collection) continue;
                    signal.throwIfAborted();
                    const baseline = baselines[slot];
                    const revision = indexed.get(slot);
                    if (revision === baseline?.revision && sameLanRecord(collection, entry.value, baseline?.value ?? null)) continue;
                    if (this.phase === "syncing" && this.syncStage !== collection) this.publish("syncing", undefined, collection);
                    const remote = revision ? (revision === baseline?.revision ? baseline : await getRecord(slot)) : undefined;
                    const merged = mergeLanValue(collection, baseline?.value ?? null, entry.value, remote?.value ?? null);
                    let received = remote;
                    if (!sameLanRecord(collection, merged, remote?.value ?? null)) {
                        // 云端记录提交前已确认其素材，更新记录时复用已有引用。
                        for (const target of lanMediaReferences(collection, remote?.value)) {
                            transferred.add(JSON.stringify(["push", target.collection, target.key]));
                        }
                        await syncFiles(collection, merged, "push");
                        received = await putRecord(slot, { ...entry, value: merged }, remote?.revision ?? null);
                    }
                    if (!received) continue;
                    await syncFiles(collection, received.value, "pull");
                    signal.throwIfAborted();
                    if (workspace.kind === "shared" && collection === "projects" && received.value !== null) {
                        if (this.addSharedProject(session.account.id, workspaceId, entry.key)) sharedListDirty = true;
                    }
                    const { needsPush } = await this.storage.applyLanSyncRecord(collection, entry.key, entry.value, received.value, syncClientId);
                    baselines[slot] = received;
                    baselineDirty = true;
                    if (needsPush) this.pending = true;
                }
            }
        } finally {
            if (sharedListDirty) {
                await this.persistSharedProjects().catch(() => {});
                this.emit();
            }
            if (baselineDirty) {
                await this.storage.save("privateConfig", baseStorageKey, baselines, syncClientId).catch((error) => {
                    logger.warn("保存云端协同同步基线失败", { error });
                });
            }
        }
    }
}
