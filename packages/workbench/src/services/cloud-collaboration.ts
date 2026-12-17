import type { LanSyncCollection, LanSyncMedia } from "@infinite-canvas/shared/lan-sync";
import type { CloudSyncEntry, CloudSyncRow } from "@infinite-canvas/shared/cloud-records";
import { PeerExchange } from "@infinite-canvas/shared/peer-exchange";
import type { PeerCapability, PeerNotice, TransferRoute } from "@infinite-canvas/shared/peer";
import { PeerMesh } from "./peer-mesh";
import { lanMediaReferences, lanSyncCollectionSchema } from "@infinite-canvas/shared/lan-sync";
import {
    cloudCipherBytes,
    cloudResetGeneration,
    cloudResetMessage,
    cloudPasswordSchema,
    cloudUsernameSchema,
    formatCloudInviteCode,
    normalizeCloudUsername,
    parseCloudInviteCode,
    type CloudAccountInfo,
    type CloudAvailability,
    type CloudLimits,
    type CloudWorkspaceKind,
    type CloudWorkspaceStatus,
    type CloudWorkspaceSummary,
} from "@infinite-canvas/shared/cloud-sync";
import type { StorageAdapter, StorageCollection } from "@infinite-canvas/shared/storage";
import { cloudServerAddress } from "./cloud-runtime";
import {
    aesGcmDecrypt,
    aesGcmEncrypt,
    computeRecoveryVerifier,
    decryptAccountPrivateKey,
    decryptInviteBundle,
    deriveEpochDataKeys,
    deriveWorkspaceSlotKey,
    encryptInviteBundle,
    ensureOpaqueReady,
    fromBase64Url,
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
} from "./cloud-crypto";
import { downloadCloudFile, temporaryFile, uploadCloudFile } from "./cloud-stream";
import { network } from "./network/runtime";
import { importNativeMedia, nativeMediaBlock, nativeMediaInfo } from "./storage/mobile-media";
import { isNativeWorkbench } from "./workbench-device";

export type { CloudAccountInfo, CloudAvailability, CloudLimits, CloudWorkspaceStatus, CloudWorkspaceSummary };

export type CloudAccountSession = {
    address: string;
    loginId?: string;
    account: CloudAccountInfo;
    accessToken: string;
    accessExpiresAt: string;
    refreshToken: string;
    sessionExpiresAt: string;
    accountKeyHex: string;
    privateKeyPkcs8B64: string;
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

type Entry = CloudSyncEntry;
type Manifest = { slot: string; revision: string; keyEpoch: number }[];
const encode = (value: string) => new TextEncoder().encode(value);
const decode = (value: ArrayBuffer) => new TextDecoder().decode(value);
const refreshMarginMs = 60_000;
export const cloudFallbackPollMs = 30_000;

export class CloudSyncError extends Error {
    constructor(readonly status: number, message: string, readonly code?: string, readonly retryAfterMs?: number, readonly resetGeneration?: number) {
        super(message);
    }
}

export async function cloudResponseError(response: Response, fallback?: string) {
    const detail = await response.json().catch(() => null) as { error?: string; code?: string; resetGeneration?: number } | null;
    const retry = response.headers.get("retry-after");
    const milliseconds = retry === null ? NaN : /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
    return new CloudSyncError(response.status, detail?.error || fallback || `云端协同请求失败（${response.status}）。`,
        detail?.code, Number.isFinite(milliseconds) ? Math.max(0, milliseconds) : undefined, detail?.resetGeneration);
}

async function rawRequest(address: string, path: string, method: "GET" | "POST" | "PUT" | "DELETE", input: unknown, signal?: AbortSignal, headersInit?: Record<string, string>) {
    const headers = new Headers(headersInit);
    const body = input === undefined ? undefined : JSON.stringify(input);
    if (body !== undefined) headers.set("Content-Type", "application/json");
    const url = `${address}/v1/sync${path}`;
    const init = { method, headers, body, signal, credentials: "omit" as const, redirect: "error" as const };
    return isNativeWorkbench() && network.request ? network.request(url, init, "cloud-sync") : fetch(url, init);
}

async function callPublic<T>(address: string, path: string, method: "GET" | "POST", input?: unknown, signal?: AbortSignal): Promise<T> {
    const response = await rawRequest(address, path, method, input, signal);
    if (!response.ok) {
        throw await cloudResponseError(response, response.status === 404 ? "云服务未开启协同。" : undefined);
    }
    return response.json();
}

export async function readCloudAvailability(signal?: AbortSignal): Promise<CloudAvailability> {
    const address = cloudServerAddress();
    if (!address) return { enabled: false, registrationEnabled: false };
    return callPublic<CloudAvailability>(address, "/availability", "GET", undefined, signal);
}

export async function checkCloudAvailability(signal?: AbortSignal) {
    return (await readCloudAvailability(signal)).enabled;
}

export async function registerCloudAccountDirect(username: string, password: string, inviteCode?: string): Promise<{ session: CloudAccountSession; recoveryKey: string }> {
    const address = cloudServerAddress();
    if (!address) throw new Error("此版本未配置云服务地址。");
    const validName = cloudUsernameSchema.parse(username);
    cloudPasswordSchema.parse(password);
    const opaque = await ensureOpaqueReady();
    const started = opaque.client.startRegistration({ password });
    const step1 = await callPublic<{ challengeId: string; registrationResponse: string }>(
        address,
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
    const auth = await callPublic<AuthResponse>(address, "/auth/register/finish", "POST", {
        challengeId: step1.challengeId,
        registrationRecord: finished.registrationRecord,
        encryptedAccountKey: material.encryptedAccountKey,
        recoveryEncryptedAccountKey: material.recoveryEncryptedAccountKey,
        recoveryVerifier: material.recoveryVerifier,
        publicKey: material.publicKey,
        encryptedPrivateKey: material.encryptedPrivateKey,
    });
    return {
        recoveryKey: material.recoveryKey,
        session: {
            address,
            account: auth.account,
            accessToken: auth.accessToken,
            accessExpiresAt: auth.accessExpiresAt,
            refreshToken: auth.refreshToken,
            sessionExpiresAt: auth.sessionExpiresAt,
            accountKeyHex: material.accountKeyHex,
            privateKeyPkcs8B64: material.privateKeyPkcs8B64,
        },
    };
}

export async function loginCloudAccountDirect(username: string, password: string): Promise<CloudAccountSession> {
    const address = cloudServerAddress();
    if (!address) throw new Error("此版本未配置云服务地址。");
    const validName = cloudUsernameSchema.parse(username);
    cloudPasswordSchema.parse(password);
    const opaque = await ensureOpaqueReady();
    const started = opaque.client.startLogin({ password });
    const step1 = await callPublic<{ challengeId: string; loginResponse: string }>(
        address,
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
    const auth = await callPublic<AuthResponse>(address, "/auth/login/finish", "POST", {
        challengeId: step1.challengeId,
        finishLoginRequest: finished.finishLoginRequest,
    });
    const accountKey = await unwrapAccountKeyWithExportKey(finished.exportKey, auth.encryptedAccountKey);
    const privateKeyPkcs8B64 = await decryptAccountPrivateKey(accountKey, auth.encryptedPrivateKey);
    return {
        address,
        account: auth.account,
        accessToken: auth.accessToken,
        accessExpiresAt: auth.accessExpiresAt,
        refreshToken: auth.refreshToken,
        sessionExpiresAt: auth.sessionExpiresAt,
        accountKeyHex: toHex(accountKey),
        privateKeyPkcs8B64,
    };
}

export async function recoverCloudPasswordDirect(username: string, recoveryKeyInput: string, newPassword: string): Promise<{ session: CloudAccountSession; recoveryKey: string }> {
    const address = cloudServerAddress();
    if (!address) throw new Error("此版本未配置云服务地址。");
    const validName = cloudUsernameSchema.parse(username);
    const cleanRecovery = normalizeRecoveryKey(recoveryKeyInput);
    cloudPasswordSchema.parse(newPassword);
    const opaque = await ensureOpaqueReady();
    const started = opaque.client.startRegistration({ password: newPassword });
    const verifier = await computeRecoveryVerifier(cleanRecovery);
    const step1 = await callPublic<{
        challengeId: string;
        registrationResponse: string;
        recoveryEncryptedAccountKey: string;
        publicKey: string;
        encryptedPrivateKey: string;
    }>(address, "/auth/recover/start", "POST", {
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
    const auth = await callPublic<AuthResponse>(address, "/auth/recover/finish", "POST", {
        challengeId: step1.challengeId,
        registrationRecord: finished.registrationRecord,
        encryptedAccountKey: rewrapped.encryptedAccountKey,
        recoveryEncryptedAccountKey: rewrapped.recoveryEncryptedAccountKey,
        recoveryVerifier: rewrapped.recoveryVerifier,
    });
    return {
        recoveryKey: rewrapped.recoveryKey,
        session: {
            address,
            account: auth.account,
            accessToken: auth.accessToken,
            accessExpiresAt: auth.accessExpiresAt,
            refreshToken: auth.refreshToken,
            sessionExpiresAt: auth.sessionExpiresAt,
            accountKeyHex: toHex(accountKey),
            privateKeyPkcs8B64,
        },
    };
}

export async function logoutCloudAccountDirect(session: CloudAccountSession) {
    await rawRequest(session.address, "/auth/logout", "POST", { refreshToken: session.refreshToken }, undefined, {
        Authorization: `Bearer ${session.accessToken}`,
    }).catch(() => {});
}

export type CloudAuthBridge = {
    getSession: () => CloudAccountSession | undefined;
    readSession: () => Promise<CloudAccountSession | null>;
    adoptSession: (session: CloudAccountSession) => void;
    onDataBackoff?: (error: CloudSyncError) => void;
    updateSession: (next: CloudAccountSession) => Promise<void>;
};

const refreshJobs = new Map<string, Promise<void>>();
export function withCloudSessionLock<T>(action: () => Promise<T>): Promise<T> {
    return navigator.locks ? navigator.locks.request("infinite-canvas-cloud-session-v2", action) : action();
}
function sameLogin(a: CloudAccountSession | null | undefined, b: CloudAccountSession) {
    return a?.address === b.address && a.account.id === b.account.id && a.loginId === b.loginId;
}

export async function ensureFreshBrowserSession(bridge: CloudAuthBridge, signal?: AbortSignal) {
    const session = bridge.getSession();
    if (!session) throw new CloudSyncError(401, "请先登录云端协同账号。");
    const expiresAt = Date.parse(session.accessExpiresAt);
    if (Number.isFinite(expiresAt) && expiresAt - Date.now() > refreshMarginMs) return session;
    await refreshBrowserSession(bridge, signal);
    const updated = bridge.getSession();
    if (!updated || !sameLogin(updated, session)) throw new CloudSyncError(401, "登录会话已变更，请重新登录。");
    return updated;
}

export async function refreshBrowserSession(bridge: CloudAuthBridge, signal?: AbortSignal, rejected = bridge.getSession()?.accessToken) {
    const session = bridge.getSession();
    if (!session) throw new CloudSyncError(401, "请先登录云端协同账号。");
    const jobKey = JSON.stringify([session.address, session.account.id, session.loginId, session.refreshToken]);
    const existing = refreshJobs.get(jobKey);
    if (existing) return existing;
    // 不让单个已取消的请求中断其他标签页共同进行的令牌轮换。
    signal?.throwIfAborted();
    const work = withCloudSessionLock(async () => {
        const saved = await bridge.readSession();
        if (!saved || !sameLogin(saved, session) || !sameLogin(bridge.getSession(), session)) {
            throw new CloudSyncError(401, "账号会话已变更，请重新登录。");
        }
        bridge.adoptSession(saved);
        if (saved.accessToken !== rejected && Date.parse(saved.accessExpiresAt) > Date.now()) return;
        const result = await callPublic<{
            account: CloudAccountInfo;
            accessToken: string;
            accessExpiresAt: string;
            refreshToken: string;
            sessionExpiresAt: string;
        }>(saved.address, "/auth/refresh", "POST", { refreshToken: saved.refreshToken });
        const latest = bridge.getSession();
        if (!latest || !sameLogin(latest, saved) || latest.refreshToken !== saved.refreshToken) return;
        await bridge.updateSession({
            ...latest,
            account: result.account,
            accessToken: result.accessToken,
            accessExpiresAt: result.accessExpiresAt,
            refreshToken: result.refreshToken,
            sessionExpiresAt: result.sessionExpiresAt,
        });
    }).finally(() => { refreshJobs.delete(jobKey); });
    refreshJobs.set(jobKey, work);
    return work;
}

export async function callCloudAuth<T>(
    bridge: CloudAuthBridge,
    path: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    input?: unknown,
    signal?: AbortSignal,
    epoch?: number,
    generation?: number,
): Promise<T> {
    let session = await ensureFreshBrowserSession(bridge, signal);
    const run = (active: CloudAccountSession) => {
        const headers: Record<string, string> = { Authorization: `Bearer ${active.accessToken}` };
        if (epoch !== undefined) headers["X-Canvas-Epoch"] = String(epoch);
        if (generation !== undefined) headers["X-Canvas-Reset-Generation"] = String(generation);
        return rawRequest(active.address, path, method, input, signal, headers);
    };
    for (;;) {
        let response = await run(session);
        if (response.status === 401 && sameLogin(bridge.getSession(), session)) {
            await response.body?.cancel().catch(() => {});
            await refreshBrowserSession(bridge, signal, session.accessToken);
            signal?.throwIfAborted();
            const latest = bridge.getSession();
            if (!latest || !sameLogin(latest, session)) throw new CloudSyncError(401, "账号会话已变更，请重新登录。");
            session = latest;
            response = await run(session);
        }
        if (response.ok) return response.json();
        const error = await cloudResponseError(response);
        if (error.status !== 429 || generation === undefined || !signal) throw error;
        // 保留同一请求、游标和已完成记录；大工作区跨越多个配额窗口时不能从第一页重新开始。
        signal.throwIfAborted();
        bridge.onDataBackoff?.(error);
        await new Promise<void>((resolve) => {
            const timer = setTimeout(done, error.retryAfterMs ?? cloudFallbackPollMs);
            function done() { clearTimeout(timer); signal!.removeEventListener("abort", done); resolve(); }
            signal.addEventListener("abort", done, { once: true });
        });
        signal.throwIfAborted();
        const fresh = await ensureFreshBrowserSession(bridge, signal);
        if (!sameLogin(fresh, session)) throw new CloudSyncError(401, "账号会话已变更，请重新登录。");
        session = fresh;
    }
}

export function listCloudWorkspacesDirect(bridge: CloudAuthBridge, signal?: AbortSignal) {
    return callCloudAuth<CloudWorkspaceSummary[]>(bridge, "/workspaces", "GET", undefined, signal);
}

export function getCloudWorkspaceDetailDirect(bridge: CloudAuthBridge, workspaceId: string, signal?: AbortSignal) {
    return callCloudAuth<CloudWorkspaceStatus>(bridge, `/workspaces/${workspaceId}`, "GET", undefined, signal);
}

export async function createCloudWorkspaceDirect(bridge: CloudAuthBridge, kind: CloudWorkspaceKind, name?: string) {
    const session = bridge.getSession();
    if (!session) throw new Error("请先登录云端协同账号。");
    const workspaceKey = randomBytesWeb(32);
    const wrappedKey = await wrapWorkspaceKeyForMember(session.account.publicKey, workspaceKey, 1);
    return callCloudAuth<CloudWorkspaceStatus>(bridge, "/workspaces", "POST", {
        kind,
        name: name?.trim() || (kind === "personal" ? "个人工作区" : "协作工作区"),
        wrappedKey,
    });
}

export async function clearCloudWorkspaceDirect(bridge: CloudAuthBridge, workspaceId: string) {
    return callCloudAuth<CloudWorkspaceStatus>(bridge, `/workspaces/${workspaceId}/clear`, "POST");
}

export async function deleteCloudWorkspaceDirect(bridge: CloudAuthBridge, workspaceId: string) {
    return callCloudAuth<{ ok: boolean }>(bridge, `/workspaces/${workspaceId}`, "DELETE");
}

export async function createCloudInviteDirect(bridge: CloudAuthBridge, workspaceId: string) {
    const session = bridge.getSession();
    if (!session) throw new Error("请先登录云端协同账号。");
    const detail = await getCloudWorkspaceDetailDirect(bridge, workspaceId);
    const privateKey = await importAccountPrivateKey(session.privateKeyPkcs8B64);
    const epochKeys = new Map<number, Uint8Array<ArrayBuffer>>();
    for (const entry of detail.keys) {
        epochKeys.set(entry.epoch, await unwrapWorkspaceKey(privateKey, entry.wrappedKey, entry.epoch));
    }
    const inviteSecret = toBase64Url(randomBytesWeb(32));
    const encryptedBundle = await encryptInviteBundle(inviteSecret, epochKeys);
    const created = await callCloudAuth<{ id: string; token: string; expiresAt: string; createdAt: string }>(
        bridge,
        `/workspaces/${workspaceId}/invites`,
        "POST",
        { encryptedBundle },
    );
    return { id: created.id, code: formatCloudInviteCode(created.token, inviteSecret), expiresAt: created.expiresAt };
}

export async function cancelCloudInviteDirect(bridge: CloudAuthBridge, workspaceId: string, inviteId: string) {
    return callCloudAuth<{ ok: boolean }>(bridge, `/workspaces/${workspaceId}/invites/${inviteId}`, "DELETE");
}

export async function redeemCloudInviteDirect(bridge: CloudAuthBridge, code: string) {
    const session = bridge.getSession();
    if (!session) throw new Error("请先登录云端协同账号。");
    const parsed = parseCloudInviteCode(code);
    if (!parsed) throw new Error("协同码格式无效，请核对后重试。");
    const claimed = await callCloudAuth<{
        inviteId: string;
        workspace: { id: string; name: string; epoch: number };
        encryptedBundle: string;
    }>(bridge, "/invites/claim", "POST", { token: parsed.token });
    const epochKeys = await decryptInviteBundle(parsed.secret, claimed.encryptedBundle);
    const memberKeys = await Promise.all(
        [...epochKeys.entries()].map(async ([epoch, key]) => ({
            epoch,
            wrappedKey: await wrapWorkspaceKeyForMember(session.account.publicKey, key, epoch),
        })),
    );
    return callCloudAuth<CloudWorkspaceStatus>(bridge, `/invites/${claimed.inviteId}/complete`, "POST", {
        token: parsed.token,
        memberKeys,
    });
}

export async function revokeCloudMemberDirect(bridge: CloudAuthBridge, workspaceId: string, targetAccountId: string) {
    const detail = await getCloudWorkspaceDetailDirect(bridge, workspaceId);
    const remaining = detail.members.filter((member) => member.accountId !== targetAccountId);
    const nextEpoch = detail.epoch + 1;
    const nextKey = randomBytesWeb(32);
    const memberKeys = await Promise.all(remaining.map(async (member) => ({
        accountId: member.accountId,
        wrappedKey: await wrapWorkspaceKeyForMember(member.publicKey, nextKey, nextEpoch),
    })));
    return callCloudAuth<CloudWorkspaceStatus>(bridge, `/workspaces/${workspaceId}/members/${targetAccountId}/revoke`, "POST", {
        expectedEpoch: detail.epoch,
        memberKeys,
    });
}

export async function leaveCloudWorkspaceDirect(bridge: CloudAuthBridge, workspaceId: string) {
    return callCloudAuth<{ ok: boolean }>(bridge, `/workspaces/${workspaceId}/leave`, "POST");
}

/** 创建指定工作区的端到端加密同步客户端（自动按记录/素材 keyEpoch 选择历史或最新代际密钥）。 */
export async function createCloudWorkspaceClient(bridge: CloudAuthBridge, workspace: CloudWorkspaceStatus, generation: number) {
    function checkGeneration(value: unknown) {
        if (value === undefined) throw new Error("云服务尚未支持安全的多设备同步，请更新云服务后重试。");
        if (cloudResetGeneration(value) !== generation) throw new CloudSyncError(409, cloudResetMessage, "WORKSPACE_RESET", undefined, cloudResetGeneration(value));
    }
    checkGeneration(workspace.resetGeneration);
    const session = bridge.getSession();
    if (!session) throw new Error("请先登录云端协同账号。");
    const privateKey = await importAccountPrivateKey(session.privateKeyPkcs8B64);
    const epochKeys = new Map<number, Uint8Array<ArrayBuffer>>();
    for (const entry of workspace.keys) {
        epochKeys.set(entry.epoch, await unwrapWorkspaceKey(privateKey, entry.wrappedKey, entry.epoch));
    }
    const epoch1Key = epochKeys.get(1);
    if (!epoch1Key || !epochKeys.has(workspace.epoch)) {
        throw new Error("无法解锁工作区密钥，请重新登录或联系所有者。");
    }
    const slotKeyRaw = await deriveWorkspaceSlotKey(workspace.id, epoch1Key);
    const indexKey = await crypto.subtle.importKey("raw", slotKeyRaw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);

    const dataKeys = new Map<number, { recordKey: CryptoKey; mediaKey: Uint8Array<ArrayBuffer>; mediaSecret: string }>();
    for (const [epoch, key] of epochKeys) {
        const derived = await deriveEpochDataKeys(workspace.id, epoch, key);
        const recordKey = await crypto.subtle.importKey("raw", derived.recordKey, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
        dataKeys.set(epoch, { recordKey, mediaKey: derived.mediaKey, mediaSecret: toHex(derived.mediaKey) });
    }

    const slotFor = async (domain: string, collection: string, key: string) =>
        toHex(await crypto.subtle.sign("HMAC", indexKey, encode(JSON.stringify([domain, collection, key]))));
    const recordSlot = (collection: string, key: string) => slotFor("record", collection, key);
    const workspaceId = workspace.id;
    const currentEpoch = workspace.epoch;

    async function getRecord(slot: string, signal: AbortSignal): Promise<CloudSyncRow> {
        const result = await callCloudAuth<{ revision: string; keyEpoch: number; cipher: string }>(
            bridge,
            `/workspaces/${workspaceId}/records/${slot}`,
            "GET",
            undefined, signal, undefined, generation,
        );
        return decryptRecord(slot, result);
    }

    type CipherRow = { slot: string; revision: string; keyEpoch: number; cipher: string };
    async function decryptRecord(slot: string, result: Omit<CipherRow, "slot">): Promise<CloudSyncRow> {
        const keys = dataKeys.get(result.keyEpoch);
        if (!keys) throw new CloudSyncError(409, "工作区密钥已更新，正在重新获取。", "KEY_EPOCH_CHANGED");
        const cipher = fromBase64Url(result.cipher);
        const plaintext = await crypto.subtle.decrypt(
            { name: "AES-GCM", iv: cipher.slice(0, 12), additionalData: encode(slot) },
            keys.recordKey,
            cipher.slice(12),
        );
        const value = JSON.parse(decode(plaintext)) as Entry;
        if (
            !value || typeof value !== "object" || !("value" in value) ||
            !lanSyncCollectionSchema.safeParse(value.collection).success ||
            typeof value.key !== "string" ||
            await recordSlot(value.collection, value.key) !== slot
        ) {
            throw new Error("云端记录完整性验证失败。");
        }
        if (workspace.kind === "shared" && value.collection !== "projects") {
            throw new Error("协作工作区不允许同步非画布记录。");
        }
        return { ...value, revision: result.revision };
    }

    async function putRecord(slot: string, entry: Entry, revision: string | null, signal: AbortSignal) {
        const keys = dataKeys.get(currentEpoch);
        if (!keys) throw new Error("缺少当前代际的工作区加密密钥。");
        const nonce = randomBytesWeb(12);
        const cipher = await crypto.subtle.encrypt(
            { name: "AES-GCM", iv: nonce, additionalData: encode(slot) },
            keys.recordKey,
            encode(JSON.stringify(entry)),
        );
        const payload = new Uint8Array(nonce.length + cipher.byteLength);
        payload.set(nonce);
        payload.set(new Uint8Array(cipher), nonce.length);
        const next = await callCloudAuth<{ revision: string }>(
            bridge,
            `/workspaces/${workspaceId}/records/${slot}`,
            "PUT",
            { revision, cipher: toBase64Url(payload) },
            signal,
            currentEpoch, generation,
        );
        return { ...entry, revision: next.revision };
    }

    let peers: PeerExchange | undefined;
    let sources = new Map<string, { storage: StorageCollection; target: LanSyncMedia }>();

    function startDirect(capability: PeerCapability, signal: AbortSignal) {
        if (signal.aborted) return;
        if (typeof RTCPeerConnection === "undefined") return console.warn("[P2P][云同步] 当前环境不支持 WebRTC，跳过注册");
        if (capability.protocol !== "canvas-peer-v1") return console.warn("[P2P][云同步] 直连协议不匹配，跳过注册");
        console.info("[P2P][云同步] 收到直连能力", { stunConfigured: !!capability.stun });
        const login = session!;
        const exchange = new PeerExchange(capability, [workspaceId, login.account.id, currentEpoch, generation], {
            log: message => console.info("[P2P][云同步]", message),
            uuid: () => crypto.randomUUID(),
            pack: value => encode(JSON.stringify(value)),
            unpack: bytes => JSON.parse(decode(bytes.buffer)),
            seal: aesGcmEncrypt,
            open: aesGcmDecrypt,
            key: epoch => dataKeys.get(epoch)?.mediaKey,
            signal: body => callCloudAuth(bridge, `/workspaces/${workspaceId}/peers`, "POST", body, signal, currentEpoch, generation),
            async read({ slot, offset, bytes, epoch }, length) {
                const source = sources.get(slot);
                if (!source || !sameLogin(bridge.getSession(), login)) return;
                signal.throwIfAborted();
                if (!offset) {
                    const metadata = await callCloudAuth<{ bytes: number; keyEpoch: number }>(
                        bridge, `/workspaces/${workspaceId}/assets/${slot}`, "GET", undefined, signal, undefined, generation);
                    if (metadata.bytes !== bytes || metadata.keyEpoch !== epoch) return;
                }
                const { target, storage } = source;
                if (isNativeWorkbench()) return nativeMediaBlock(target.collection, target.key, offset, length, bytes, signal);
                const file = await storage.getItem<Blob>(target.key);
                if (file?.size !== bytes) return;
                return new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
            },
        });
        const mesh = new PeerMesh(message => { void exchange.feedback(message).catch(() => exchange.detach()); });
        peers = exchange;
        signal.addEventListener("abort", () => {
            exchange.detach();
            if (peers === exchange) {
                peers = undefined;
                sources.clear();
            }
        }, { once: true });
        exchange.attach(mesh.command);
    }

    // 索引来自本工作区实际同步的记录，不接受对端给出的文件路径或存储键。
    async function indexDirect(base: StorageAdapter, entries: Iterable<Entry>, signal: AbortSignal) {
        if (!peers) return;
        const index = new Map<string, { storage: StorageCollection; target: LanSyncMedia }>();
        const seen = new Set<string>();
        for (const { collection, value } of entries) {
            for (const target of lanMediaReferences(collection, value)) {
                signal.throwIfAborted();
                const name = JSON.stringify([target.collection, target.key]);
                if (seen.has(name)) continue;
                seen.add(name);
                const slot = await slotFor("asset", target.collection, target.key);
                index.set(slot, { storage: base[target.collection], target });
            }
        }
        if (peers) sources = index;
    }

    async function asset(storage: StorageCollection, target: LanSyncMedia, direction: "push" | "pull",
        sourceCollection: LanSyncCollection, signal: AbortSignal, via: (route: TransferRoute) => void) {
        const native = isNativeWorkbench();
        const context = await slotFor("asset", target.collection, target.key);
        const path = `/workspaces/${workspaceId}/assets/${context}`;
        if (peers) sources.set(context, { storage, target });
        const existing = native ? await nativeMediaInfo(target.collection, target.key, signal) : null;
        const local = native ? null : await storage.getItem<Blob>(target.key);
        if (direction === "pull") {
            if (existing || local) return;
            const remote = await callCloudAuth<{ url: string; bytes: number; mime: string; keyEpoch: number }>(bridge, path, "GET", undefined, signal, undefined, generation);
            const keys = dataKeys.get(remote.keyEpoch);
            if (!keys) throw new CloudSyncError(409, "素材密钥已更新，正在重新获取。", "KEY_EPOCH_CHANGED");
            if (peers && typeof navigator.storage?.getDirectory === "function") {
                const received = await peers.pull(context, remote, signal, (write, route) => {
                    via(route);
                    return temporaryFile(out => write(block => out.write(block)), async file => {
                        if (file.size !== remote.bytes) throw new Error("素材下载不完整。");
                        signal.throwIfAborted();
                        const media = file.slice(0, file.size, remote.mime);
                        if (native) {
                            await importNativeMedia(target.collection, target.key, media, signal);
                        } else {
                            const detached = await new Response(media.stream(), { headers: { "Content-Type": remote.mime } }).blob();
                            signal.throwIfAborted();
                            await storage.setItem(target.key, detached);
                        }
                    });
                });
                if (received) return;
            }
            signal.throwIfAborted();
            via("cloud");
            if (native && network.request) {
                const response = await network.request(remote.url, { signal }, "cloud-asset", {
                    destination: target,
                    cloudCipher: { secret: keys.mediaSecret, context, bytes: remote.bytes, mime: remote.mime },
                });
                await response.body?.cancel();
                if (!response.ok || response.headers.get("x-canvas-native-stored") !== "1") throw new Error("云素材未通过校验或未写入本机。");
            } else {
                await downloadCloudFile(remote.url, remote.bytes, remote.mime, keys.mediaKey, context,
                    sourceCollection, signal, (blob) => storage.setItem(target.key, blob));
            }
            return;
        }
        if (!existing && !local) {
            await callCloudAuth(bridge, path, "GET", undefined, signal, undefined, generation);
            return;
        }
        const currentKeys = dataKeys.get(currentEpoch);
        if (!currentKeys) throw new Error("缺少当前代际的工作区加密密钥。");
        const size = existing?.bytes ?? local!.size;
        const mime = (existing?.mimeType || local?.type || "application/octet-stream").split(";")[0].trim().toLowerCase();
        const lease = await callCloudAuth<{ ready?: boolean; id: string; url: string }>(
            bridge,
            path,
            "POST",
            { bytes: cloudCipherBytes(size), plaintextBytes: size, mime },
            signal,
            currentEpoch, generation,
        );
        if (lease.ready) return;
        if (native && network.request) {
            const response = await network.request(lease.url, { method: "PUT", signal }, "cloud-asset", {
                parts: [{ file: target }],
                cloudCipher: { secret: currentKeys.mediaSecret, context, bytes: size, mime },
            });
            await response.body?.cancel();
            if (!response.ok && response.status !== 412) throw new Error("云素材上传失败。");
        } else if (local) {
            await uploadCloudFile(lease.url, local, currentKeys.mediaKey, context, signal);
        } else {
            throw new Error("本机找不到云端协同所需的原始素材。");
        }
        await callCloudAuth(bridge, `/workspaces/${workspaceId}/uploads/${lease.id}/commit`, "POST", undefined, signal, currentEpoch, generation);
    }

    async function openEvents(signal: AbortSignal) {
        const active = await ensureFreshBrowserSession(bridge, signal);
        const open = (session: CloudAccountSession) => rawRequest(session.address, `/workspaces/${workspaceId}/events`, "GET", undefined, signal, {
            Authorization: `Bearer ${session.accessToken}`,
            "X-Canvas-Reset-Generation": String(generation),
        });
        const response = await open(active);
        if (response.status !== 401 || !sameLogin(bridge.getSession(), active)) return response;
        await response.body?.cancel().catch(() => {});
        await refreshBrowserSession(bridge, signal, active.accessToken);
        const refreshed = bridge.getSession();
        if (!refreshed || !sameLogin(refreshed, active)) throw new CloudSyncError(401, "登录会话已变更，请重新登录。");
        return open(refreshed);
    }

    return {
        workspaceId,
        currentEpoch,
        recordSlot,
        getRecord,
        decryptRecord,
        putRecord,
        asset,
        openEvents,
        startDirect,
        indexDirect,
        notice: (event: PeerNotice) => peers?.notice(event),
        async *pages(signal: AbortSignal) {
            let after = "";
            do {
                const path = `/workspaces/${workspaceId}/records/page` + (after ? `?after=${encodeURIComponent(after)}` : "");
                const page = await callCloudAuth<{ records: Manifest; nextCursor: string | null; resetGeneration: number }>(bridge, path, "GET", undefined, signal, undefined, generation);
                checkGeneration(page.resetGeneration);
                if (page.nextCursor !== null && (!page.nextCursor || page.nextCursor <= after)) throw new Error("云端记录分页游标无效。");
                yield page.records;
                after = page.nextCursor ?? "";
            } while (after);
        },
        async *batch(slots: string[], signal: AbortSignal) {
            let after = "";
            do {
                const page = await callCloudAuth<{ records: CipherRow[]; nextCursor: string | null; resetGeneration: number }>(
                    bridge, `/workspaces/${workspaceId}/records/batch`, "POST", { slots, ...(after && { after }) }, signal, undefined, generation);
                checkGeneration(page.resetGeneration);
                if (page.nextCursor !== null && (!page.nextCursor || page.nextCursor <= after)) throw new Error("云端记录分页游标无效。");
                // 由调用方先核对请求槽位，再逐条解密，避免坏记录终止整个分页迭代。
                yield* page.records;
                after = page.nextCursor ?? "";
            } while (after);
        },
        detail: (signal?: AbortSignal) => getCloudWorkspaceDetailDirect(bridge, workspaceId, signal),
    };
}
