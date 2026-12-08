import { z } from "zod";
import type { LanSyncCollection } from "./lan-sync.js";

export type CloudPhase = "idle" | "connecting" | "syncing" | "online" | "offline" | "unauthorized" | "revoked";
export type CloudSyncStage = "reading-records" | "applying-records" | LanSyncCollection;

export type CloudWorkspaceKind = "personal" | "shared";
export type CloudWorkspaceRole = "owner" | "editor";

/** 账号、令牌与协同码的协议级边界常量。 */
export const CLOUD_USERNAME_PATTERN = /^[a-zA-Z0-9_-]{3,32}$/;
export const CLOUD_PASSWORD_MIN_LENGTH = 8;
export const CLOUD_PASSWORD_MAX_LENGTH = 128;
export const CLOUD_WORKSPACE_NAME_MAX_LENGTH = 60;
export const CLOUD_CHALLENGE_TTL_SECONDS = 5 * 60;
export const CLOUD_ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
export const CLOUD_SESSION_MAX_TTL_SECONDS = 30 * 24 * 60 * 60;
export const CLOUD_LOGIN_FAIL_WINDOW_SECONDS = 5 * 60;
export const CLOUD_LOGIN_FAIL_LIMIT = 5;
export const CLOUD_LOGIN_LOCKOUT_SECONDS = 5 * 60;
export const CLOUD_INVITE_TTL_SECONDS = 24 * 60 * 60;
export const CLOUD_INVITE_PREFIX = "ic1.";
export const CLOUD_REGISTRATION_INVITE_TTL_SECONDS = 24 * 60 * 60;
export const CLOUD_REGISTRATION_INVITE_PREFIX = "reg1.";

/** 协作工作区仅同步共享画布及其引用的素材，个人空间其余数据不进入协作区。 */
export const cloudSharedSyncCollections = ["projects"] as const;

export const cloudUsernameSchema = z.string().trim().regex(CLOUD_USERNAME_PATTERN, "用户名需为 3–32 位字母、数字、下划线或连字符。");
export const cloudPasswordSchema = z.string().min(CLOUD_PASSWORD_MIN_LENGTH, `密码长度至少为 ${CLOUD_PASSWORD_MIN_LENGTH} 位。`).max(CLOUD_PASSWORD_MAX_LENGTH, `密码长度不能超过 ${CLOUD_PASSWORD_MAX_LENGTH} 位。`);
export const cloudWorkspaceNameSchema = z.string().trim().min(1, "请输入工作区名称。").max(CLOUD_WORKSPACE_NAME_MAX_LENGTH, `工作区名称不能超过 ${CLOUD_WORKSPACE_NAME_MAX_LENGTH} 个字符。`);

export function normalizeCloudUsername(username: string) {
    return username.trim().toLowerCase();
}

export function formatCloudInviteCode(token: string, secret: string) {
    return `${CLOUD_INVITE_PREFIX}${token}.${secret}`;
}

export function parseCloudInviteCode(input: string): { token: string; secret: string } | null {
    const trimmed = input.trim();
    if (!trimmed.startsWith(CLOUD_INVITE_PREFIX)) return null;
    const body = trimmed.slice(CLOUD_INVITE_PREFIX.length);
    const parts = body.split(".");
    if (parts.length !== 2) return null;
    const [token, secret] = parts;
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(token) || !/^[A-Za-z0-9_-]{32,128}$/.test(secret)) return null;
    return { token, secret };
}

export type CloudAccountInfo = {
    id: string;
    username: string;
    publicKey: string;
};

export type CloudWorkspaceKeyEnvelope = {
    epoch: number;
    wrappedKey: string;
};

export const cloudResetMessage = "云端副本已被清理，自动同步已暂停。本机内容仍保留；只有确认重新连接后，才会重新上传。";

export function cloudResetGeneration(value: unknown): number {
    if (value === undefined) return 0; // 兼容尚无清理代际字段的工作区。
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("工作区清理代际无效。");
    return value;
}

export type CloudWorkspaceSummary = {
    resetGeneration: number;
    id: string;
    kind: CloudWorkspaceKind;
    name: string;
    role: CloudWorkspaceRole;
    epoch: number;
    bytes: number;
    quotaBytes?: number;
    memberCount: number;
    updatedAt: string;
};

export type CloudWorkspaceMember = {
    accountId: string;
    username: string;
    publicKey: string;
    role: CloudWorkspaceRole;
    joinedAt: string;
};

export type CloudWorkspaceInviteInfo = {
    id: string;
    expiresAt: string;
    createdAt: string;
    claimedBy?: string | null;
};

export type CloudWorkspaceStatus = CloudWorkspaceSummary & {
    members: CloudWorkspaceMember[];
    invites: CloudWorkspaceInviteInfo[];
    keys: CloudWorkspaceKeyEnvelope[];
};

export type CloudLimits = {
    workspaceBytes: number;
    assetBytes: number;
    members: number;
    sharedWorkspaces: number;
    linkSeconds: number;
};

export type CloudAvailability = {
    enabled: boolean;
    registrationEnabled: boolean;
    limits?: CloudLimits;
};

// Tink AES-GCM-HKDF Streaming，32 字节派生密钥、SHA-256、1 MiB 密文分块。
export const cloudCipherBlockBytes = 1024 * 1024;
export const cloudCipherHeaderBytes = 40;
export const cloudCipherTagBytes = 16;

export function cloudCipherBytes(plaintextBytes: number) {
    const payload = cloudCipherBlockBytes - cloudCipherTagBytes;
    const segments = Math.ceil((plaintextBytes + cloudCipherHeaderBytes) / payload);
    return cloudCipherHeaderBytes + plaintextBytes + segments * cloudCipherTagBytes;
}
