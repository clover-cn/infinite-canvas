import type { LanSyncCollection, LanSyncMedia, LanSyncRow } from "@infinite-canvas/shared/lan-sync";
import { lanSyncCollectionSchema } from "@infinite-canvas/shared/lan-sync";
import {
    cloudCipherBytes,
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
import type { StorageCollection } from "@infinite-canvas/shared/storage";
import { cloudServerAddress } from "./cloud-runtime";
import {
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
import { downloadCloudFile, uploadCloudFile } from "./cloud-stream";
import { network } from "./network/runtime";
import { nativeMediaInfo } from "./storage/mobile-media";
import { isNativeWorkbench } from "./workbench-device";

export type { CloudAccountInfo, CloudAvailability, CloudLimits, CloudWorkspaceStatus, CloudWorkspaceSummary };

export type CloudAccountSession = {
    address: string;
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

type Entry = Pick<LanSyncRow, "collection" | "key" | "value">;
type Manifest = { slot: string; revision: string; keyEpoch: number }[];
const encode = (value: string) => new TextEncoder().encode(value);
const decode = (value: ArrayBuffer) => new TextDecoder().decode(value);
const refreshMarginMs = 60_000;

export class CloudSyncError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
    }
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
        const detail = await response.json().catch(() => null) as { error?: string } | null;
        throw new CloudSyncError(response.status, detail?.error || (response.status === 404 ? "云服务未开启协同。" : `云端协同请求失败（${response.status}）。`));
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
    updateSession: (next: CloudAccountSession) => Promise<void>;
};

let refreshingPromise: Promise<void> | undefined;

export async function ensureFreshBrowserSession(bridge: CloudAuthBridge, signal?: AbortSignal) {
    const session = bridge.getSession();
    if (!session) throw new CloudSyncError(401, "请先登录云端协同账号。");
    const expiresAt = Date.parse(session.accessExpiresAt);
    if (Number.isFinite(expiresAt) && expiresAt - Date.now() > refreshMarginMs) return session;
    await refreshBrowserSession(bridge, signal);
    const updated = bridge.getSession();
    if (!updated) throw new CloudSyncError(401, "登录会话已失效，请重新登录。");
    return updated;
}

export async function refreshBrowserSession(bridge: CloudAuthBridge, signal?: AbortSignal) {
    if (refreshingPromise) return refreshingPromise;
    const session = bridge.getSession();
    if (!session) throw new CloudSyncError(401, "请先登录云端协同账号。");
    const work = (async () => {
        const result = await callPublic<{
            account: CloudAccountInfo;
            accessToken: string;
            accessExpiresAt: string;
            refreshToken: string;
            sessionExpiresAt: string;
        }>(session.address, "/auth/refresh", "POST", { refreshToken: session.refreshToken }, signal);
        const latest = bridge.getSession();
        if (!latest || latest.account.id !== session.account.id) return;
        await bridge.updateSession({
            ...latest,
            account: result.account,
            accessToken: result.accessToken,
            accessExpiresAt: result.accessExpiresAt,
            refreshToken: result.refreshToken,
            sessionExpiresAt: result.sessionExpiresAt,
        });
    })();
    refreshingPromise = work.finally(() => { refreshingPromise = undefined; });
    return refreshingPromise;
}

export async function callCloudAuth<T>(
    bridge: CloudAuthBridge,
    path: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    input?: unknown,
    signal?: AbortSignal,
    epoch?: number,
): Promise<T> {
    let session = await ensureFreshBrowserSession(bridge, signal);
    const run = (active: CloudAccountSession) => {
        const headers: Record<string, string> = { Authorization: `Bearer ${active.accessToken}` };
        if (epoch !== undefined) headers["X-Canvas-Epoch"] = String(epoch);
        return rawRequest(active.address, path, method, input, signal, headers);
    };
    let response = await run(session);
    if (response.status === 401 && bridge.getSession()?.account.id === session.account.id) {
        try {
            await refreshBrowserSession(bridge, signal);
            session = bridge.getSession()!;
            response = await run(session);
        } catch {
            // 刷新失败由下方抛出 401 错误。
        }
    }
    if (!response.ok) {
        const detail = await response.json().catch(() => null) as { error?: string } | null;
        throw new CloudSyncError(response.status, detail?.error || `云端协同请求失败（${response.status}）。`);
    }
    return response.json();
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
export async function createCloudWorkspaceClient(bridge: CloudAuthBridge, workspace: CloudWorkspaceStatus) {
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

    async function getRecord(slot: string, signal: AbortSignal): Promise<LanSyncRow> {
        const result = await callCloudAuth<{ revision: string; keyEpoch: number; cipher: string }>(
            bridge,
            `/workspaces/${workspaceId}/records/${slot}`,
            "GET",
            undefined,
            signal,
        );
        const keys = dataKeys.get(result.keyEpoch);
        if (!keys) throw new Error("缺少该记录对应代际的解密密钥。");
        const cipher = fromBase64Url(result.cipher);
        const plaintext = await crypto.subtle.decrypt(
            { name: "AES-GCM", iv: cipher.slice(0, 12), additionalData: encode(slot) },
            keys.recordKey,
            cipher.slice(12),
        );
        const value = JSON.parse(decode(plaintext)) as Entry;
        if (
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
            currentEpoch,
        );
        return { ...entry, revision: next.revision };
    }

    async function asset(storage: StorageCollection, target: LanSyncMedia, direction: "push" | "pull", sourceCollection: LanSyncCollection, signal: AbortSignal) {
        const native = isNativeWorkbench();
        const context = await slotFor("asset", target.collection, target.key);
        const path = `/workspaces/${workspaceId}/assets/${context}`;
        const existing = native ? await nativeMediaInfo(target.collection, target.key, signal) : null;
        const local = native ? null : await storage.getItem<Blob>(target.key);
        if (direction === "pull") {
            if (existing || local) return;
            const remote = await callCloudAuth<{ url: string; bytes: number; mime: string; keyEpoch: number }>(bridge, path, "GET", undefined, signal);
            const keys = dataKeys.get(remote.keyEpoch);
            if (!keys) throw new Error("缺少该素材对应代际的解密密钥。");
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
            await callCloudAuth(bridge, path, "GET", undefined, signal);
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
            currentEpoch,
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
        await callCloudAuth(bridge, `/workspaces/${workspaceId}/uploads/${lease.id}/commit`, "POST", undefined, signal, currentEpoch);
    }

    async function openEvents(signal: AbortSignal) {
        const active = await ensureFreshBrowserSession(bridge, signal);
        return rawRequest(active.address, `/workspaces/${workspaceId}/events`, "GET", undefined, signal, {
            Authorization: `Bearer ${active.accessToken}`,
        });
    }

    return {
        workspaceId,
        currentEpoch,
        recordSlot,
        getRecord,
        putRecord,
        asset,
        openEvents,
        manifest: (signal: AbortSignal) => callCloudAuth<Manifest>(bridge, `/workspaces/${workspaceId}/records`, "GET", undefined, signal),
        detail: (signal?: AbortSignal) => getCloudWorkspaceDetailDirect(bridge, workspaceId, signal),
    };
}
