import { createCipheriv, createDecipheriv, createHash, createHmac, generateKeyPairSync, hkdfSync, randomBytes, randomInt, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import express from "express";
import nodemailer from "nodemailer";
import {
    CLOUD_ACCESS_TOKEN_TTL_SECONDS,
    CLOUD_EMAIL_CODE_COOLDOWN_SECONDS,
    CLOUD_EMAIL_CODE_HOURLY_LIMIT,
    CLOUD_EMAIL_CODE_IP_MINUTE_LIMIT,
    CLOUD_EMAIL_CODE_MAX_ATTEMPTS,
    CLOUD_EMAIL_CODE_TTL_SECONDS,
    CLOUD_LOGIN_FAIL_LIMIT,
    CLOUD_LOGIN_FAIL_WINDOW_SECONDS,
    CLOUD_LOGIN_LOCKOUT_SECONDS,
    CLOUD_REGISTRATION_INVITE_PREFIX,
    CLOUD_SESSION_MAX_TTL_SECONDS,
    cloudEmailCodeSchema,
    cloudEmailSchema,
    cloudPasswordSchema,
    normalizeCloudEmail,
} from "@infinite-canvas/shared/cloud-sync";
import { grantRegistration } from "./credits.mjs";
import { ensureReferralCode } from "./referral.mjs";
import { cloudErrorFields, cloudLog } from "./logger.mjs";

const hex64Pattern = /^[0-9a-f]{64}$/;
const regInvitePattern = /^reg1\.[A-Za-z0-9_-]{32,128}$/;
const maxSessionsPerAccount = 10;
const externalTimeoutMs = 15_000;
const scryptKeyBytes = 64;
const scryptOptions = { N: 16384, r: 8, p: 1 };
const defaultHuaweiTokenUrl = "https://oauth-login.cloud.huawei.com/oauth2/v3/token";
const defaultHuaweiUserInfoUrl = "https://account.cloud.huawei.com/rest.php?nsp_svc=GOpen.User.getInfo";

const digest = (value) => createHash("sha256").update(value).digest("hex");
const randomToken = () => randomBytes(32).toString("hex");

export class AuthError extends Error {
    constructor(status, message, code, retryAfter) {
        super(message);
        this.status = status;
        if (code) this.code = code;
        if (retryAfter !== undefined) this.retryAfter = retryAfter;
    }
}

function requireInput(condition, message = "请求参数格式有误。") {
    if (!condition) throw new AuthError(400, message);
}

function deriveScrypt(password, salt) {
    return new Promise((resolve, reject) => {
        scrypt(password, salt, scryptKeyBytes, scryptOptions, (error, derived) => {
            if (error) reject(error);
            else resolve(derived);
        });
    });
}

async function hashPassword(password) {
    const salt = randomBytes(16);
    const derived = await deriveScrypt(password, salt);
    return `scrypt$${salt.toString("hex")}$${derived.toString("hex")}`;
}

async function verifyPassword(password, stored) {
    if (typeof stored !== "string") return false;
    const parts = stored.split("$");
    if (parts.length !== 3 || parts[0] !== "scrypt") return false;
    const [, saltHex, hashHex] = parts;
    if (!/^[0-9a-f]{32}$/.test(saltHex) || !/^[0-9a-f]{128}$/.test(hashHex)) return false;
    const derived = await deriveScrypt(password, Buffer.from(saltHex, "hex"));
    const expected = Buffer.from(hashHex, "hex");
    return derived.length === expected.length && timingSafeEqual(derived, expected);
}

function custodyCipherKey(secret) {
    return Buffer.from(hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.alloc(0), Buffer.from("infinite-canvas:account-key-custody:v1", "utf8"), 32));
}

function aesGcmEncryptBuffer(key, plaintext, aad) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(aad, "utf8"));
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return Buffer.concat([iv, encrypted, cipher.getAuthTag()]).toString("base64url");
}

function aesGcmDecryptBuffer(key, encoded, aad) {
    const raw = Buffer.from(encoded, "base64url");
    if (raw.length < 28) throw new Error("密文长度无效。");
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(raw.length - 16);
    const body = raw.subarray(12, raw.length - 16);
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]);
}

function wrapAccountKey(secret, accountId, accountKey) {
    return aesGcmEncryptBuffer(custodyCipherKey(secret), accountKey, `account-key:custody:${accountId}`);
}

function unwrapAccountKey(secret, accountId, wrapped) {
    return aesGcmDecryptBuffer(custodyCipherKey(secret), wrapped, `account-key:custody:${accountId}`);
}

/** 为新账号生成主密钥、服务端托管封套与 ECDH P-256 密钥对（与客户端 WebCrypto 格式完全兼容）。 */
function createAccountCryptoMaterial(secret, accountId) {
    const accountKey = randomBytes(32);
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const spki = publicKey.export({ type: "spki", format: "der" });
    const pkcs8 = privateKey.export({ type: "pkcs8", format: "der" });
    return {
        accountKeyHex: accountKey.toString("hex"),
        publicKey: Buffer.from(spki).toString("base64url"),
        encryptedPrivateKey: aesGcmEncryptBuffer(accountKey, Buffer.from(pkcs8), "account-private-key:v1"),
        serverWrappedAccountKey: wrapAccountKey(secret, accountId, accountKey),
    };
}

function failureBucket(secret, key, ip) {
    return createHmac("sha256", secret).update(`auth-fail:${key}:${ip ?? ""}`).digest("hex");
}

function ipHash(secret, ip) {
    return createHmac("sha256", secret).update(`auth-ip:${ip ?? ""}`).digest("hex");
}

function hashEmailCode(secret, codeId, code) {
    return createHmac("sha256", secret).update(`email-code:${codeId}:${code}`).digest("hex");
}

function accountView(row) {
    return {
        id: row.id,
        username: row.display_name,
        email: row.email ?? null,
        huaweiLinked: Boolean(row.huawei_union_id),
        publicKey: row.public_key,
    };
}

function validEmail(raw) {
    const parsed = cloudEmailSchema.safeParse(raw);
    if (!parsed.success) throw new AuthError(400, parsed.error.issues[0]?.message || "请输入有效的邮箱地址。");
    return normalizeCloudEmail(parsed.data);
}

function validPassword(raw) {
    const parsed = cloudPasswordSchema.safeParse(raw);
    if (!parsed.success) throw new AuthError(400, parsed.error.issues[0]?.message || "密码长度至少为 8 位。");
    return parsed.data;
}

function validEmailCode(raw) {
    const parsed = cloudEmailCodeSchema.safeParse(raw);
    if (!parsed.success) throw new AuthError(400, parsed.error.issues[0]?.message || "请输入 6 位数字验证码。");
    return parsed.data;
}

/** 从环境变量解析 SMTP 发信和华为账号服务配置。 */
export function createAuthProviders(env = process.env) {
    const smtpHost = env.CLOUD_SMTP_HOST?.trim() || "";
    const smtpPortRaw = Number(env.CLOUD_SMTP_PORT);
    const smtpSecureRaw = env.CLOUD_SMTP_SECURE?.trim().toLowerCase();
    const smtpSecure = smtpSecureRaw === "true" ? true : smtpSecureRaw === "false" ? false : (!Number.isFinite(smtpPortRaw) || smtpPortRaw === 465);
    const smtpPort = Number.isSafeInteger(smtpPortRaw) && smtpPortRaw >= 1 && smtpPortRaw <= 65535 ? smtpPortRaw : (smtpSecure ? 465 : 587);
    const smtpUser = env.CLOUD_SMTP_USER?.trim() || "";
    const smtpPass = env.CLOUD_SMTP_PASS ?? "";
    const smtpFrom = env.CLOUD_SMTP_FROM?.trim() || smtpUser;
    const emailEnabled = Boolean(smtpHost && smtpFrom);
    const transporter = emailEnabled
        ? nodemailer.createTransport({
            host: smtpHost,
            port: smtpPort,
            secure: smtpSecure,
            ...(smtpUser ? { auth: { user: smtpUser, pass: smtpPass } } : {}),
            connectionTimeout: externalTimeoutMs,
            greetingTimeout: externalTimeoutMs,
            socketTimeout: externalTimeoutMs,
        })
        : null;

    const huaweiClientId = env.CLOUD_HUAWEI_CLIENT_ID?.trim() || "";
    const huaweiClientSecret = env.CLOUD_HUAWEI_CLIENT_SECRET?.trim() || "";
    const huaweiRedirectUri = env.CLOUD_HUAWEI_REDIRECT_URI?.trim() || "";
    const huaweiTokenUrl = env.CLOUD_HUAWEI_TOKEN_URL?.trim() || defaultHuaweiTokenUrl;
    const huaweiUserInfoUrl = env.CLOUD_HUAWEI_USERINFO_URL?.trim() || defaultHuaweiUserInfoUrl;
    const huaweiEnabled = Boolean(huaweiClientId && huaweiClientSecret);

    return {
        emailEnabled,
        huaweiEnabled,
        async sendEmailCode(to, code, purpose) {
            if (!transporter) throw new AuthError(503, "云服务尚未配置邮箱发信服务，请联系管理员。");
            const action = purpose === "bind" ? "绑定邮箱" : purpose === "reset" ? "重置密码" : "注册账号";
            const subject = `星序画布${action}验证码：${code}`;
            const text = [
                `您正在星序画布${action}，验证码为：${code}`,
                "",
                `验证码 ${Math.round(CLOUD_EMAIL_CODE_TTL_SECONDS / 60)} 分钟内有效，请勿向他人泄露。如非本人操作，请忽略此邮件。`,
            ].join("\n");
            const html = `
                <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:460px;margin:0 auto;padding:24px;color:#171717;line-height:1.6;">
                    <h2 style="margin:0 0 12px;font-size:18px;">星序画布 · ${action}</h2>
                    <p style="margin:0 0 16px;font-size:14px;color:#525252;">请使用下方 6 位数字验证码完成${action}：</p>
                    <div style="margin:0 0 16px;padding:14px 18px;border-radius:10px;background:#f5f5f5;font-size:28px;font-weight:700;letter-spacing:6px;text-align:center;color:#111111;">${code}</div>
                    <p style="margin:0;font-size:12px;color:#737373;">验证码 ${Math.round(CLOUD_EMAIL_CODE_TTL_SECONDS / 60)} 分钟内有效，且仅可使用一次。如非本人操作，请忽略此邮件。</p>
                </div>
            `.trim();
            await transporter.sendMail({ from: smtpFrom, to, subject, text, html });
        },
        async verifyHuaweiCode(authorizationCode) {
            if (!huaweiEnabled) throw new AuthError(503, "云服务尚未配置华为账号登录，请联系管理员。");
            return exchangeHuaweiAuthorizationCode({
                clientId: huaweiClientId,
                clientSecret: huaweiClientSecret,
                redirectUri: huaweiRedirectUri,
                tokenUrl: huaweiTokenUrl,
                userInfoUrl: huaweiUserInfoUrl,
            }, authorizationCode);
        },
    };
}

function decodeJwtPayload(token) {
    if (typeof token !== "string") return null;
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    try {
        return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    } catch {
        return null;
    }
}

function nonEmptyText(value, maxLength = 80) {
    if (typeof value !== "string") return "";
    const trimmed = value.trim();
    return trimmed ? trimmed.slice(0, maxLength) : "";
}

/** 使用华为 OAuth 2.0 换取访问令牌并查询用户 UnionID / OpenID 与显示名。 */
async function exchangeHuaweiAuthorizationCode(config, authorizationCode) {
    const tokenParams = new URLSearchParams({
        grant_type: "authorization_code",
        code: authorizationCode,
        client_id: config.clientId,
        client_secret: config.clientSecret,
    });
    if (config.redirectUri) tokenParams.set("redirect_uri", config.redirectUri);

    let tokenResponse;
    try {
        tokenResponse = await fetch(config.tokenUrl, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: tokenParams.toString(),
            signal: AbortSignal.timeout(externalTimeoutMs),
        });
    } catch (error) {
        cloudLog("warn", "请求华为 OAuth 换票接口失败", cloudErrorFields(error));
        throw new AuthError(503, "连接华为账号服务超时或失败，请稍后重试。");
    }

    const tokenData = await tokenResponse.json().catch(() => null);
    if (!tokenResponse.ok || !tokenData || tokenData.error || typeof tokenData.access_token !== "string" || !tokenData.access_token) {
        cloudLog("warn", "华为 OAuth 换票被拒绝", { status: tokenResponse.status, error: tokenData?.error, subError: tokenData?.sub_error });
        throw new AuthError(401, "华为账号授权无效或已过期，请重新登录。");
    }

    const idPayload = decodeJwtPayload(tokenData.id_token);
    if (idPayload && idPayload.aud !== undefined) {
        const audList = Array.isArray(idPayload.aud) ? idPayload.aud : [idPayload.aud];
        if (!audList.includes(config.clientId)) {
            throw new AuthError(401, "华为账号凭证与应用配置不匹配。");
        }
    }

    let userInfo = null;
    try {
        const infoParams = new URLSearchParams({
            access_token: tokenData.access_token,
            getNickName: "1",
        });
        const infoResponse = await fetch(config.userInfoUrl, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: infoParams.toString(),
            signal: AbortSignal.timeout(externalTimeoutMs),
        });
        if (infoResponse.ok) {
            userInfo = await infoResponse.json().catch(() => null);
        }
    } catch (error) {
        cloudLog("warn", "查询华为账号资料接口失败，将回退解析 ID Token", cloudErrorFields(error));
    }

    const rawUnionId = nonEmptyText(userInfo?.unionID ?? userInfo?.union_id ?? idPayload?.union_id, 128);
    const rawOpenId = nonEmptyText(userInfo?.openID ?? userInfo?.open_id ?? idPayload?.open_id ?? idPayload?.sub, 128);
    const huaweiUnionId = rawUnionId || (rawOpenId ? `open:${rawOpenId}` : "");
    if (!huaweiUnionId) {
        throw new AuthError(502, "未能从华为账号服务获取有效用户标识，请检查应用权限配置。");
    }
    const displayName = nonEmptyText(userInfo?.displayName ?? userInfo?.display_name ?? idPayload?.display_name, 48);
    return { huaweiUnionId, huaweiOpenId: rawOpenId || null, displayName };
}

/** 初始化账号、邮箱验证码、会话、防爆破限流与一次性注册码数据表。 */
export async function initializeAuth(pool) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS cloud_accounts (
            id uuid PRIMARY KEY,
            username text NOT NULL UNIQUE,
            display_name text NOT NULL,
            email text,
            password_hash text,
            huawei_union_id text,
            huawei_open_id text,
            server_wrapped_account_key text,
            registration_record text NOT NULL DEFAULT '',
            encrypted_account_key text NOT NULL DEFAULT '',
            recovery_encrypted_account_key text NOT NULL DEFAULT '',
            recovery_verifier text NOT NULL DEFAULT '',
            public_key text NOT NULL,
            encrypted_private_key text NOT NULL,
            disabled boolean NOT NULL DEFAULT false,
            workspace_bytes_override bigint CHECK (workspace_bytes_override IS NULL OR workspace_bytes_override >= 1048576),
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );
        ALTER TABLE cloud_accounts ADD COLUMN IF NOT EXISTS email text;
        ALTER TABLE cloud_accounts ADD COLUMN IF NOT EXISTS password_hash text;
        ALTER TABLE cloud_accounts ADD COLUMN IF NOT EXISTS huawei_union_id text;
        ALTER TABLE cloud_accounts ADD COLUMN IF NOT EXISTS huawei_open_id text;
        ALTER TABLE cloud_accounts ADD COLUMN IF NOT EXISTS server_wrapped_account_key text;
        ALTER TABLE cloud_accounts ADD COLUMN IF NOT EXISTS disabled boolean NOT NULL DEFAULT false;
        ALTER TABLE cloud_accounts ADD COLUMN IF NOT EXISTS workspace_bytes_override bigint;
        ALTER TABLE cloud_accounts ALTER COLUMN registration_record SET DEFAULT '';
        ALTER TABLE cloud_accounts ALTER COLUMN encrypted_account_key SET DEFAULT '';
        ALTER TABLE cloud_accounts ALTER COLUMN recovery_encrypted_account_key SET DEFAULT '';
        ALTER TABLE cloud_accounts ALTER COLUMN recovery_verifier SET DEFAULT '';
        CREATE UNIQUE INDEX IF NOT EXISTS cloud_accounts_email_unique ON cloud_accounts (email) WHERE email IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS cloud_accounts_huawei_union_unique ON cloud_accounts (huawei_union_id) WHERE huawei_union_id IS NOT NULL;
        CREATE TABLE IF NOT EXISTS cloud_registration_invites (
            id uuid PRIMARY KEY,
            code_hash text NOT NULL UNIQUE,
            code_hint text NOT NULL,
            note text NOT NULL DEFAULT '',
            expires_at timestamptz NOT NULL,
            used_by uuid REFERENCES cloud_accounts ON DELETE SET NULL,
            used_at timestamptz,
            revoked_at timestamptz,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );
        CREATE INDEX IF NOT EXISTS cloud_registration_invites_expires ON cloud_registration_invites (expires_at);
        CREATE TABLE IF NOT EXISTS cloud_email_codes (
            id uuid PRIMARY KEY,
            purpose text NOT NULL CHECK (purpose IN ('login', 'register', 'reset', 'bind')),
            email text NOT NULL,
            ip_hash text NOT NULL,
            account_id uuid,
            code_hash text NOT NULL,
            attempts integer NOT NULL DEFAULT 0,
            consumed_at timestamptz,
            expires_at timestamptz NOT NULL,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );
        ALTER TABLE cloud_email_codes DROP CONSTRAINT IF EXISTS cloud_email_codes_purpose_check;
        ALTER TABLE cloud_email_codes ADD CONSTRAINT cloud_email_codes_purpose_check CHECK (purpose IN ('login', 'register', 'reset', 'bind'));
        CREATE INDEX IF NOT EXISTS cloud_email_codes_email_created ON cloud_email_codes (email, created_at DESC);
        CREATE INDEX IF NOT EXISTS cloud_email_codes_ip_created ON cloud_email_codes (ip_hash, created_at DESC);
        CREATE INDEX IF NOT EXISTS cloud_email_codes_created ON cloud_email_codes (created_at);
        CREATE TABLE IF NOT EXISTS cloud_auth_failures (
            bucket text PRIMARY KEY,
            fail_count integer NOT NULL,
            window_started_at timestamptz NOT NULL,
            locked_until timestamptz
        );
        CREATE INDEX IF NOT EXISTS cloud_auth_failures_window ON cloud_auth_failures (window_started_at);
        CREATE TABLE IF NOT EXISTS cloud_account_sessions (
            id uuid PRIMARY KEY,
            account_id uuid NOT NULL REFERENCES cloud_accounts ON DELETE CASCADE,
            access_token_hash text NOT NULL UNIQUE,
            access_expires_at timestamptz NOT NULL,
            refresh_token_hash text NOT NULL UNIQUE,
            absolute_expires_at timestamptz NOT NULL,
            last_used_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            created_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );
        CREATE INDEX IF NOT EXISTS cloud_account_sessions_account ON cloud_account_sessions (account_id, last_used_at);
        CREATE INDEX IF NOT EXISTS cloud_account_sessions_expires ON cloud_account_sessions (absolute_expires_at);
    `);
}

/** 校验访问令牌并返回会话和账号信息，已禁用账号直接拒绝访问。 */
export async function authenticateSession(db, req) {
    const bearer = /^Bearer ([0-9a-f]{64})$/.exec(req.get("authorization") ?? "")?.[1];
    if (!bearer) throw new AuthError(401, "请先登录云端协同账号。");
    const { rows } = await db.query(
        `SELECT s.id AS session_id, s.account_id, s.access_expires_at, s.absolute_expires_at,
                a.username, a.display_name, a.email, a.huawei_union_id, a.public_key, a.disabled
         FROM cloud_account_sessions s
         JOIN cloud_accounts a ON a.id = s.account_id
         WHERE s.access_token_hash = $1
           AND s.access_expires_at > clock_timestamp()
           AND s.absolute_expires_at > clock_timestamp()`,
        [digest(bearer)],
    );
    if (!rows.length) throw new AuthError(401, "登录已过期，请刷新会话或重新登录。");
    if (rows[0].disabled) throw new AuthError(403, "此账号已被管理员禁用。");
    return rows[0];
}

async function ensureNotLocked(db, bucket) {
    const { rows } = await db.query(
        "SELECT locked_until, ceil(extract(epoch from (locked_until - clock_timestamp())))::int AS remaining FROM cloud_auth_failures WHERE bucket = $1",
        [bucket],
    );
    const row = rows[0];
    if (row?.locked_until && row.remaining > 0) {
        const minutes = Math.max(1, Math.ceil(row.remaining / 60));
        throw new AuthError(429, `尝试失败次数过多，请 ${minutes} 分钟后重试。`, "RATE_LIMITED", row.remaining);
    }
}

async function recordFailure(pool, bucket) {
    await pool.query(
        `INSERT INTO cloud_auth_failures (bucket, fail_count, window_started_at, locked_until)
         VALUES ($1, 1, clock_timestamp(), NULL)
         ON CONFLICT (bucket) DO UPDATE SET
            fail_count = CASE
                WHEN cloud_auth_failures.window_started_at + ($2 * interval '1 second') <= clock_timestamp()
                     AND (cloud_auth_failures.locked_until IS NULL OR cloud_auth_failures.locked_until <= clock_timestamp())
                THEN 1
                ELSE cloud_auth_failures.fail_count + 1
            END,
            window_started_at = CASE
                WHEN cloud_auth_failures.window_started_at + ($2 * interval '1 second') <= clock_timestamp()
                     AND (cloud_auth_failures.locked_until IS NULL OR cloud_auth_failures.locked_until <= clock_timestamp())
                THEN clock_timestamp()
                ELSE cloud_auth_failures.window_started_at
            END,
            locked_until = CASE
                WHEN (CASE
                    WHEN cloud_auth_failures.window_started_at + ($2 * interval '1 second') <= clock_timestamp()
                         AND (cloud_auth_failures.locked_until IS NULL OR cloud_auth_failures.locked_until <= clock_timestamp())
                    THEN 1
                    ELSE cloud_auth_failures.fail_count + 1
                END) >= $3
                THEN clock_timestamp() + ($4 * interval '1 second')
                ELSE NULL
            END`,
        [bucket, CLOUD_LOGIN_FAIL_WINDOW_SECONDS, CLOUD_LOGIN_FAIL_LIMIT, CLOUD_LOGIN_LOCKOUT_SECONDS],
    );
}

async function clearFailure(db, bucket) {
    await db.query("DELETE FROM cloud_auth_failures WHERE bucket = $1", [bucket]);
}

async function createSession(db, accountId) {
    const id = randomUUID();
    const accessToken = randomToken();
    const refreshToken = randomToken();
    const { rows } = await db.query(
        `INSERT INTO cloud_account_sessions (
            id, account_id, access_token_hash, access_expires_at, refresh_token_hash, absolute_expires_at
        ) VALUES (
            $1, $2, $3,
            clock_timestamp() + ($4 * interval '1 second'),
            $5,
            clock_timestamp() + ($6 * interval '1 second')
        ) RETURNING id, access_expires_at, absolute_expires_at`,
        [id, accountId, digest(accessToken), CLOUD_ACCESS_TOKEN_TTL_SECONDS, digest(refreshToken), CLOUD_SESSION_MAX_TTL_SECONDS],
    );
    const evicted = await db.query(
        `DELETE FROM cloud_account_sessions
         WHERE id IN (
             SELECT id FROM cloud_account_sessions
             WHERE account_id = $1
             ORDER BY last_used_at DESC, created_at DESC
             OFFSET $2
         ) RETURNING id`,
        [accountId, maxSessionsPerAccount],
    );
    return {
        sessionId: rows[0].id,
        accessToken,
        accessExpiresAt: rows[0].access_expires_at,
        refreshToken,
        sessionExpiresAt: rows[0].absolute_expires_at,
        evictedSessionIds: evicted.rows.map((row) => row.id),
    };
}

async function validateRegistrationInvite(db, inviteCode) {
    if (typeof inviteCode !== "string" || !inviteCode.trim()) return null;
    const trimmed = inviteCode.trim();
    if (!trimmed.startsWith(CLOUD_REGISTRATION_INVITE_PREFIX) || !regInvitePattern.test(trimmed)) {
        throw new AuthError(400, "一次性注册码格式无效。");
    }
    const { rows } = await db.query(
        `SELECT id, expires_at, used_at, revoked_at
         FROM cloud_registration_invites
         WHERE code_hash = $1`,
        [digest(trimmed)],
    );
    const invite = rows[0];
    if (!invite) throw new AuthError(403, "一次性注册码无效。");
    if (invite.revoked_at) throw new AuthError(403, "该注册码已被管理员取消。");
    if (invite.used_at) throw new AuthError(403, "该注册码已被使用。");
    if (new Date(invite.expires_at).getTime() <= Date.now()) throw new AuthError(403, "该注册码已过期。");
    return invite.id;
}

async function redeemRegistrationInvite(db, inviteId, accountId) {
    if (!inviteId) return;
    const redeemed = await db.query(
        `UPDATE cloud_registration_invites
         SET used_by = $2, used_at = clock_timestamp()
         WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > clock_timestamp()`,
        [inviteId, accountId],
    );
    if (!redeemed.rowCount) {
        throw new AuthError(403, "一次性注册码已失效或已被他人使用。");
    }
}

async function checkEmailSendRateLimits(pool, email, ipDigest) {
    const [ipResult, cooldownResult, hourlyResult] = await Promise.all([
        pool.query(
            `SELECT count(*)::int AS count
             FROM cloud_email_codes
             WHERE ip_hash = $1 AND created_at > clock_timestamp() - interval '60 seconds'`,
            [ipDigest],
        ),
        pool.query(
            `SELECT ceil(extract(epoch FROM (created_at + ($2 * interval '1 second') - clock_timestamp())))::int AS remaining
             FROM cloud_email_codes
             WHERE email = $1 AND created_at > clock_timestamp() - ($2 * interval '1 second')
             ORDER BY created_at DESC
             LIMIT 1`,
            [email, CLOUD_EMAIL_CODE_COOLDOWN_SECONDS],
        ),
        pool.query(
            `SELECT count(*)::int AS count
             FROM cloud_email_codes
             WHERE email = $1 AND created_at > clock_timestamp() - interval '1 hour'`,
            [email],
        ),
    ]);
    if (ipResult.rows[0].count >= CLOUD_EMAIL_CODE_IP_MINUTE_LIMIT) {
        throw new AuthError(429, "验证码请求过于频繁，请 1 分钟后重试。", "RATE_LIMITED", 60);
    }
    const cooldown = cooldownResult.rows[0]?.remaining ?? 0;
    if (cooldown > 0) {
        throw new AuthError(429, `验证码发送过于频繁，请 ${cooldown} 秒后重试。`, "RATE_LIMITED", cooldown);
    }
    if (hourlyResult.rows[0].count >= CLOUD_EMAIL_CODE_HOURLY_LIMIT) {
        throw new AuthError(429, "该邮箱本小时发送验证码次数已达上限，请稍后再试。", "RATE_LIMITED", 600);
    }
}

async function issueEmailVerificationCode(pool, providers, secret, { purpose, email, ip, accountId = null }) {
    if (!providers.emailEnabled) {
        throw new AuthError(503, "云服务尚未配置邮箱发信服务，请联系管理员。");
    }
    const hashedIp = ipHash(secret, ip);
    await checkEmailSendRateLimits(pool, email, hashedIp);

    const codeId = randomUUID();
    const code = randomInt(0, 1_000_000).toString().padStart(6, "0");
    await pool.query(
        `UPDATE cloud_email_codes
         SET consumed_at = clock_timestamp()
         WHERE email = $1 AND purpose = $2 AND consumed_at IS NULL`,
        [email, purpose],
    );
    await pool.query(
        `INSERT INTO cloud_email_codes (id, purpose, email, ip_hash, account_id, code_hash, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp() + ($7 * interval '1 second'))`,
        [codeId, purpose, email, hashedIp, accountId, hashEmailCode(secret, codeId, code), CLOUD_EMAIL_CODE_TTL_SECONDS],
    );
    try {
        await providers.sendEmailCode(email, code, purpose);
    } catch (error) {
        await pool.query("DELETE FROM cloud_email_codes WHERE id = $1", [codeId]).catch(() => {});
        if (error instanceof AuthError) throw error;
        cloudLog("error", "发送邮箱验证码失败", { purpose, ...cloudErrorFields(error) });
        throw new AuthError(503, "验证码邮件发送失败，请稍后重试。");
    }
    return {
        expiresInSeconds: CLOUD_EMAIL_CODE_TTL_SECONDS,
        cooldownSeconds: CLOUD_EMAIL_CODE_COOLDOWN_SECONDS,
    };
}

async function verifyPendingEmailCode(pool, secret, { purpose, email, code, ip, accountId = null }) {
    const bucket = failureBucket(secret, `${purpose}:${email}`, ip);
    await ensureNotLocked(pool, bucket);

    const { rows } = await pool.query(
        `SELECT id, code_hash, attempts
         FROM cloud_email_codes
         WHERE purpose = $1
           AND email = $2
           AND ($3::uuid IS NULL OR account_id = $3)
           AND consumed_at IS NULL
           AND expires_at > clock_timestamp()
         ORDER BY created_at DESC
         LIMIT 1`,
        [purpose, email, accountId],
    );
    const pending = rows[0];
    if (!pending) {
        await recordFailure(pool, bucket);
        throw new AuthError(401, "验证码已过期或不存在，请重新获取。");
    }
    const expected = Buffer.from(pending.code_hash, "hex");
    const actual = Buffer.from(hashEmailCode(secret, pending.id, code), "hex");
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
        const nextAttempts = pending.attempts + 1;
        await pool.query(
            `UPDATE cloud_email_codes
             SET attempts = $2,
                 consumed_at = CASE WHEN $2 >= $3 THEN clock_timestamp() ELSE consumed_at END
             WHERE id = $1`,
            [pending.id, nextAttempts, CLOUD_EMAIL_CODE_MAX_ATTEMPTS],
        );
        await recordFailure(pool, bucket);
        if (nextAttempts >= CLOUD_EMAIL_CODE_MAX_ATTEMPTS) {
            throw new AuthError(401, "该验证码错误次数过多已失效，请重新获取。");
        }
        throw new AuthError(401, "验证码不正确，请核对后重试。");
    }
    return { codeId: pending.id, bucket };
}

function resolveAccountKeyHex(secret, accountRow) {
    if (!accountRow.server_wrapped_account_key) {
        throw new AuthError(409, "当前账号尚未迁移到新登录方式，请联系管理员处理。");
    }
    return unwrapAccountKey(secret, accountRow.id, accountRow.server_wrapped_account_key).toString("hex");
}

function authSessionPayload(accountRow, session, accountKeyHex) {
    return {
        account: accountView(accountRow),
        accessToken: session.accessToken,
        accessExpiresAt: session.accessExpiresAt,
        refreshToken: session.refreshToken,
        sessionExpiresAt: session.sessionExpiresAt,
        accountKeyHex,
        encryptedPrivateKey: accountRow.encrypted_private_key,
    };
}

/** 挂载邮箱注册、邮箱密码登录、忘记密码重置、鸿蒙华为登录、邮箱绑定、令牌续期与退出路由。 */
export function mountAuthRoutes(router, { pool, settings, hub, secret, providers, transact }) {
    const json = express.json({ limit: "256kb" });

    router.post("/auth/email/send", json, async (req, res) => {
        const email = validEmail(req.body?.email);
        const purpose = req.body?.purpose === "reset" ? "reset" : "register";
        const inviteCode = typeof req.body?.inviteCode === "string" ? req.body.inviteCode.trim() : "";
        const { rows } = await pool.query("SELECT id, disabled FROM cloud_accounts WHERE email = $1", [email]);
        const existing = rows[0];
        if (existing?.disabled) throw new AuthError(403, "此账号已被管理员禁用。");

        if (purpose === "register") {
            if (existing) {
                throw new AuthError(409, "该邮箱已注册，请直接登录或点击「忘记密码」。");
            }
            if (!settings.get().registrationEnabled) {
                if (!inviteCode) {
                    throw new AuthError(403, "当前未开放公开注册，请输入管理员发放的一次性注册码后再获取验证码。", "INVITE_REQUIRED");
                }
                await validateRegistrationInvite(pool, inviteCode);
            } else if (inviteCode) {
                await validateRegistrationInvite(pool, inviteCode);
            }
        } else if (!existing) {
            throw new AuthError(404, "该邮箱尚未注册，请先注册账号。");
        }

        const issued = await issueEmailVerificationCode(pool, providers, secret, {
            purpose,
            email,
            ip: req.ip,
        });
        res.json(issued);
    });

    router.post("/auth/register", json, async (req, res) => {
        const email = validEmail(req.body?.email);
        const code = validEmailCode(req.body?.code);
        const password = validPassword(req.body?.password);
        const inviteCode = typeof req.body?.inviteCode === "string" ? req.body.inviteCode.trim() : "";

        const { codeId, bucket } = await verifyPendingEmailCode(pool, secret, {
            purpose: "register",
            email,
            code,
            ip: req.ip,
        });
        const passwordHash = await hashPassword(password);

        const result = await transact(pool, async (db) => {
            const consumed = await db.query(
                `UPDATE cloud_email_codes
                 SET consumed_at = clock_timestamp()
                 WHERE id = $1 AND consumed_at IS NULL AND expires_at > clock_timestamp()
                 RETURNING id`,
                [codeId],
            );
            if (!consumed.rows.length) throw new AuthError(401, "验证码已使用或已过期，请重新获取。");
            await clearFailure(db, bucket);

            const existing = await db.query("SELECT id FROM cloud_accounts WHERE email = $1", [email]);
            if (existing.rows.length) throw new AuthError(409, "该邮箱已注册，请直接登录。");

            let inviteId = null;
            if (!settings.get().registrationEnabled) {
                if (!inviteCode) {
                    throw new AuthError(403, "当前未开放公开注册，请输入管理员发放的一次性注册码。", "INVITE_REQUIRED");
                }
                inviteId = await validateRegistrationInvite(db, inviteCode);
            } else if (inviteCode) {
                inviteId = await validateRegistrationInvite(db, inviteCode);
            }

            const accountId = randomUUID();
            const material = createAccountCryptoMaterial(secret, accountId);
            const inserted = await db.query(
                `INSERT INTO cloud_accounts (
                    id, username, display_name, email, password_hash,
                    server_wrapped_account_key, public_key, encrypted_private_key
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                RETURNING id, display_name, email, huawei_union_id, public_key, encrypted_private_key, server_wrapped_account_key`,
                [accountId, email, email, email, passwordHash, material.serverWrappedAccountKey, material.publicKey, material.encryptedPrivateKey],
            );
            await grantRegistration(db, accountId);
            await ensureReferralCode(db, accountId);
            await redeemRegistrationInvite(db, inviteId, accountId);
            const session = await createSession(db, accountId);
            return { accountRow: inserted.rows[0], session, accountKeyHex: material.accountKeyHex };
        });

        res.status(201).json(authSessionPayload(result.accountRow, result.session, result.accountKeyHex));
    });

    router.post("/auth/login", json, async (req, res) => {
        const email = validEmail(req.body?.email);
        const password = validPassword(req.body?.password);
        const bucket = failureBucket(secret, `password:${email}`, req.ip);
        await ensureNotLocked(pool, bucket);

        const { rows } = await pool.query(
            `SELECT id, display_name, email, password_hash, huawei_union_id, public_key, encrypted_private_key, server_wrapped_account_key, disabled
             FROM cloud_accounts
             WHERE email = $1`,
            [email],
        );
        const accountRow = rows[0];
        if (accountRow?.disabled) throw new AuthError(403, "此账号已被管理员禁用。");
        if (!accountRow) {
            await recordFailure(pool, bucket);
            throw new AuthError(401, "邮箱或密码不正确。");
        }
        if (!accountRow.password_hash) {
            throw new AuthError(401, "当前账号尚未设置密码，请点击「忘记密码」通过邮箱验证码设置密码。");
        }
        const matched = await verifyPassword(password, accountRow.password_hash);
        if (!matched) {
            await recordFailure(pool, bucket);
            throw new AuthError(401, "邮箱或密码不正确。");
        }

        const accountKeyHex = resolveAccountKeyHex(secret, accountRow);
        const session = await transact(pool, async (db) => {
            await clearFailure(db, bucket);
            return createSession(db, accountRow.id);
        });

        for (const evictedId of session.evictedSessionIds) {
            hub.disconnectSession(evictedId);
        }
        res.json(authSessionPayload(accountRow, session, accountKeyHex));
    });

    router.post("/auth/password/reset", json, async (req, res) => {
        const email = validEmail(req.body?.email);
        const code = validEmailCode(req.body?.code);
        const newPassword = validPassword(req.body?.newPassword);

        const { codeId, bucket } = await verifyPendingEmailCode(pool, secret, {
            purpose: "reset",
            email,
            code,
            ip: req.ip,
        });
        const passwordHash = await hashPassword(newPassword);

        const result = await transact(pool, async (db) => {
            const consumed = await db.query(
                `UPDATE cloud_email_codes
                 SET consumed_at = clock_timestamp()
                 WHERE id = $1 AND consumed_at IS NULL AND expires_at > clock_timestamp()
                 RETURNING id`,
                [codeId],
            );
            if (!consumed.rows.length) throw new AuthError(401, "验证码已使用或已过期，请重新获取。");
            await clearFailure(db, bucket);
            await clearFailure(db, failureBucket(secret, `password:${email}`, req.ip));

            const updated = await db.query(
                `UPDATE cloud_accounts
                 SET password_hash = $2,
                     updated_at = clock_timestamp()
                 WHERE email = $1 AND NOT disabled
                 RETURNING id, display_name, email, huawei_union_id, public_key, encrypted_private_key, server_wrapped_account_key`,
                [email, passwordHash],
            );
            if (!updated.rows.length) throw new AuthError(404, "账号不存在或已被管理员禁用。");
            const accountRow = updated.rows[0];
            const accountKeyHex = resolveAccountKeyHex(secret, accountRow);
            await db.query("DELETE FROM cloud_account_sessions WHERE account_id = $1", [accountRow.id]);
            const session = await createSession(db, accountRow.id);
            return { accountRow, session, accountKeyHex };
        });

        hub.disconnectAccount(result.accountRow.id);
        res.json(authSessionPayload(result.accountRow, result.session, result.accountKeyHex));
    });

    router.post("/auth/huawei/login", json, async (req, res) => {
        const authorizationCode = typeof req.body?.authorizationCode === "string" ? req.body.authorizationCode.trim() : "";
        const inviteCode = typeof req.body?.inviteCode === "string" ? req.body.inviteCode.trim() : "";
        requireInput(authorizationCode.length >= 8 && authorizationCode.length <= 2048, "华为账号授权码格式无效。");

        const identity = await providers.verifyHuaweiCode(authorizationCode);

        const result = await transact(pool, async (db) => {
            const { rows } = await db.query(
                `SELECT id, display_name, email, huawei_union_id, public_key, encrypted_private_key, server_wrapped_account_key, disabled
                 FROM cloud_accounts
                 WHERE huawei_union_id = $1
                 FOR UPDATE`,
                [identity.huaweiUnionId],
            );
            let accountRow = rows[0];
            let accountKeyHex;
            let created = false;
            if (accountRow) {
                if (accountRow.disabled) throw new AuthError(403, "此账号已被管理员禁用。");
                accountKeyHex = resolveAccountKeyHex(secret, accountRow);
            } else {
                let inviteId = null;
                if (!settings.get().registrationEnabled) {
                    if (!inviteCode) {
                        throw new AuthError(403, "当前未开放公开注册，请输入管理员发放的一次性注册码后完成华为账号首次注册。", "INVITE_REQUIRED");
                    }
                    inviteId = await validateRegistrationInvite(db, inviteCode);
                } else if (inviteCode) {
                    inviteId = await validateRegistrationInvite(db, inviteCode);
                }
                const accountId = randomUUID();
                const material = createAccountCryptoMaterial(secret, accountId);
                const shortHash = digest(identity.huaweiUnionId);
                const username = `huawei:${shortHash.slice(0, 16)}`;
                const displayName = identity.displayName || `华为用户_${shortHash.slice(0, 6)}`;
                const inserted = await db.query(
                    `INSERT INTO cloud_accounts (
                        id, username, display_name, huawei_union_id, huawei_open_id,
                        server_wrapped_account_key, public_key, encrypted_private_key
                    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                    RETURNING id, display_name, email, huawei_union_id, public_key, encrypted_private_key, server_wrapped_account_key`,
                    [
                        accountId,
                        username,
                        displayName,
                        identity.huaweiUnionId,
                        identity.huaweiOpenId,
                        material.serverWrappedAccountKey,
                        material.publicKey,
                        material.encryptedPrivateKey,
                    ],
                );
                accountRow = inserted.rows[0];
                accountKeyHex = material.accountKeyHex;
                created = true;
                await grantRegistration(db, accountId);
                await ensureReferralCode(db, accountId);
                await redeemRegistrationInvite(db, inviteId, accountId);
            }
            const session = await createSession(db, accountRow.id);
            return { accountRow, session, accountKeyHex, created };
        });

        for (const evictedId of result.session.evictedSessionIds) {
            hub.disconnectSession(evictedId);
        }
        res.status(result.created ? 201 : 200).json(authSessionPayload(result.accountRow, result.session, result.accountKeyHex));
    });

    router.post("/auth/email/bind/send", json, async (req, res) => {
        const session = await authenticateSession(pool, req);
        const email = validEmail(req.body?.email);
        if (session.email && session.email === email) {
            throw new AuthError(409, "当前账号已绑定此邮箱。");
        }
        const conflict = await pool.query("SELECT id FROM cloud_accounts WHERE email = $1 AND id <> $2", [email, session.account_id]);
        if (conflict.rows.length) {
            throw new AuthError(409, "该邮箱已绑定其他账号，请更换邮箱或直接使用该邮箱登录。");
        }
        const issued = await issueEmailVerificationCode(pool, providers, secret, {
            purpose: "bind",
            email,
            ip: req.ip,
            accountId: session.account_id,
        });
        res.json(issued);
    });

    router.post("/auth/email/bind/verify", json, async (req, res) => {
        const session = await authenticateSession(pool, req);
        const email = validEmail(req.body?.email);
        const code = validEmailCode(req.body?.code);
        const password = validPassword(req.body?.password);

        const { codeId, bucket } = await verifyPendingEmailCode(pool, secret, {
            purpose: "bind",
            email,
            code,
            ip: req.ip,
            accountId: session.account_id,
        });
        const passwordHash = await hashPassword(password);

        const accountRow = await transact(pool, async (db) => {
            const consumed = await db.query(
                `UPDATE cloud_email_codes
                 SET consumed_at = clock_timestamp()
                 WHERE id = $1 AND account_id = $2 AND consumed_at IS NULL AND expires_at > clock_timestamp()
                 RETURNING id`,
                [codeId, session.account_id],
            );
            if (!consumed.rows.length) throw new AuthError(401, "验证码已使用或已过期，请重新获取。");
            await clearFailure(db, bucket);

            const conflict = await db.query("SELECT id FROM cloud_accounts WHERE email = $1 AND id <> $2", [email, session.account_id]);
            if (conflict.rows.length) {
                throw new AuthError(409, "该邮箱已绑定其他账号，请更换邮箱或直接使用该邮箱登录。");
            }
            const updated = await db.query(
                `UPDATE cloud_accounts
                 SET email = $2,
                     password_hash = $3,
                     display_name = CASE WHEN display_name LIKE '华为用户_%' THEN $2 ELSE display_name END,
                     updated_at = clock_timestamp()
                 WHERE id = $1 AND NOT disabled
                 RETURNING id, display_name, email, huawei_union_id, public_key`,
                [session.account_id, email, passwordHash],
            );
            if (!updated.rows.length) throw new AuthError(403, "账号不存在或已被禁用。");
            return updated.rows[0];
        });

        res.json({ account: accountView(accountRow) });
    });

    router.post("/auth/refresh", json, async (req, res) => {
        const refreshToken = req.body?.refreshToken;
        requireInput(typeof refreshToken === "string" && hex64Pattern.test(refreshToken), "刷新令牌格式无效。");

        const result = await transact(pool, async (db) => {
            const { rows } = await db.query(
                `SELECT s.id, s.account_id, s.absolute_expires_at, a.display_name, a.email, a.huawei_union_id, a.public_key, a.disabled
                 FROM cloud_account_sessions s
                 JOIN cloud_accounts a ON a.id = s.account_id
                 WHERE s.refresh_token_hash = $1 AND s.absolute_expires_at > clock_timestamp()
                 FOR UPDATE OF s`,
                [digest(refreshToken)],
            );
            if (!rows.length) throw new AuthError(401, "登录会话已超过 30 天或已失效，请重新登录。");
            const current = rows[0];
            if (current.disabled) throw new AuthError(403, "此账号已被管理员禁用。");
            const nextAccessToken = randomToken();
            const nextRefreshToken = randomToken();
            const updated = await db.query(
                `UPDATE cloud_account_sessions
                 SET access_token_hash = $2,
                     access_expires_at = LEAST(absolute_expires_at, clock_timestamp() + ($3 * interval '1 second')),
                     refresh_token_hash = $4,
                     last_used_at = clock_timestamp()
                 WHERE id = $1
                 RETURNING access_expires_at, absolute_expires_at`,
                [current.id, digest(nextAccessToken), CLOUD_ACCESS_TOKEN_TTL_SECONDS, digest(nextRefreshToken)],
            );
            return {
                account: {
                    id: current.account_id,
                    username: current.display_name,
                    email: current.email ?? null,
                    huaweiLinked: Boolean(current.huawei_union_id),
                    publicKey: current.public_key,
                },
                accessToken: nextAccessToken,
                accessExpiresAt: updated.rows[0].access_expires_at,
                refreshToken: nextRefreshToken,
                sessionExpiresAt: updated.rows[0].absolute_expires_at,
            };
        });

        res.json(result);
    });

    router.post("/auth/logout", json, async (req, res) => {
        const bearer = /^Bearer ([0-9a-f]{64})$/.exec(req.get("authorization") ?? "")?.[1];
        const refreshToken = typeof req.body?.refreshToken === "string" && hex64Pattern.test(req.body.refreshToken) ? req.body.refreshToken : null;
        if (!bearer && !refreshToken) return void res.json({ ok: true });
        const deleted = await pool.query(
            `DELETE FROM cloud_account_sessions
             WHERE ($1::text IS NOT NULL AND access_token_hash = $1)
                OR ($2::text IS NOT NULL AND refresh_token_hash = $2)
             RETURNING id`,
            [bearer ? digest(bearer) : null, refreshToken ? digest(refreshToken) : null],
        );
        for (const row of deleted.rows) hub.disconnectSession(row.id);
        res.json({ ok: true });
    });

    router.get("/auth/me", async (req, res) => {
        const session = await authenticateSession(pool, req);
        const { rows } = await pool.query(
            "SELECT id, display_name, email, huawei_union_id, public_key, encrypted_private_key FROM cloud_accounts WHERE id = $1",
            [session.account_id],
        );
        if (!rows.length) throw new AuthError(401, "账号不存在。");
        res.json({
            account: accountView(rows[0]),
            encryptedPrivateKey: rows[0].encrypted_private_key,
        });
    });
}

/** 清理已过期的邮箱验证码记录、过期会话、过期未使用注册码及过期登录失败记录。 */
export async function sweepAuth(pool) {
    await pool.query("DELETE FROM cloud_email_codes WHERE created_at <= clock_timestamp() - interval '1 hour'");
    await pool.query("DELETE FROM cloud_account_sessions WHERE absolute_expires_at <= clock_timestamp()");
    await pool.query("DELETE FROM cloud_registration_invites WHERE expires_at <= clock_timestamp() AND used_at IS NULL");
    await pool.query(
        `DELETE FROM cloud_auth_failures
         WHERE window_started_at + ($1 * interval '1 second') <= clock_timestamp()
           AND (locked_until IS NULL OR locked_until <= clock_timestamp())`,
        [CLOUD_LOGIN_FAIL_WINDOW_SECONDS],
    );
}
