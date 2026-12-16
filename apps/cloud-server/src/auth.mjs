import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import express from "express";
import { grantRegistration } from "./credits.mjs";
import * as opaqueModule from "@serenity-kit/opaque";
import {
    CLOUD_ACCESS_TOKEN_TTL_SECONDS,
    CLOUD_CHALLENGE_TTL_SECONDS,
    CLOUD_LOGIN_FAIL_LIMIT,
    CLOUD_LOGIN_FAIL_WINDOW_SECONDS,
    CLOUD_LOGIN_LOCKOUT_SECONDS,
    CLOUD_REGISTRATION_INVITE_PREFIX,
    CLOUD_SESSION_MAX_TTL_SECONDS,
    cloudUsernameSchema,
    normalizeCloudUsername,
} from "@infinite-canvas/shared/cloud-sync";

const opaque = opaqueModule.default ?? opaqueModule;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const hex64Pattern = /^[0-9a-f]{64}$/;
const base64urlPattern = /^[A-Za-z0-9_-]{16,8192}$/;
const regInvitePattern = /^reg1\.[A-Za-z0-9_-]{32,128}$/;
const maxSessionsPerAccount = 10;

const digest = (value) => createHash("sha256").update(value).digest("hex");
const randomToken = () => randomBytes(32).toString("hex");

export class AuthError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

function requireInput(condition, message = "请求参数格式有误。") {
    if (!condition) throw new AuthError(400, message);
}

function setupCipherKey(secret) {
    return Buffer.from(hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.alloc(0), Buffer.from("infinite-canvas:opaque-setup:v1", "utf8"), 32));
}

function encryptServerSetup(secret, setup) {
    const key = setupCipherKey(secret);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const encrypted = Buffer.concat([cipher.update(Buffer.from(setup, "utf8")), cipher.final()]);
    return Buffer.concat([iv, encrypted, cipher.getAuthTag()]).toString("base64url");
}

function decryptServerSetup(secret, encoded) {
    const key = setupCipherKey(secret);
    const raw = Buffer.from(encoded, "base64url");
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(raw.length - 16);
    const body = raw.subarray(12, raw.length - 16);
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
}

function failureBucket(secret, username, ip) {
    return createHmac("sha256", secret).update(`auth-fail:${username}:${ip ?? ""}`).digest("hex");
}

function accountView(row) {
    return {
        id: row.id,
        username: row.display_name,
        publicKey: row.public_key,
    };
}

/** 初始化 OPAQUE 服务端配置及账号/会话/挑战/限流/注册码数据表，返回服务端 OPAQUE setup 字符串。 */
export async function initializeAuth(pool, { secret, configuredSetup }) {
    await opaque.ready;
    await pool.query(`
        CREATE TABLE IF NOT EXISTS cloud_auth_setup (
            singleton boolean PRIMARY KEY CHECK (singleton),
            encrypted_setup text NOT NULL,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );
        CREATE TABLE IF NOT EXISTS cloud_accounts (
            id uuid PRIMARY KEY,
            username text NOT NULL UNIQUE,
            display_name text NOT NULL,
            registration_record text NOT NULL,
            encrypted_account_key text NOT NULL,
            recovery_encrypted_account_key text NOT NULL,
            recovery_verifier text NOT NULL,
            public_key text NOT NULL,
            encrypted_private_key text NOT NULL,
            disabled boolean NOT NULL DEFAULT false,
            workspace_bytes_override bigint CHECK (workspace_bytes_override IS NULL OR workspace_bytes_override >= 1048576),
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );
        ALTER TABLE cloud_accounts ADD COLUMN IF NOT EXISTS disabled boolean NOT NULL DEFAULT false;
        ALTER TABLE cloud_accounts ADD COLUMN IF NOT EXISTS workspace_bytes_override bigint;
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
        CREATE TABLE IF NOT EXISTS cloud_auth_challenges (
            id uuid PRIMARY KEY,
            kind text NOT NULL CHECK (kind IN ('register', 'login', 'recover')),
            username text NOT NULL,
            display_name text NOT NULL,
            account_id uuid,
            registration_invite_id uuid,
            state text NOT NULL,
            expires_at timestamptz NOT NULL,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );
        ALTER TABLE cloud_auth_challenges ADD COLUMN IF NOT EXISTS registration_invite_id uuid;
        CREATE INDEX IF NOT EXISTS cloud_auth_challenges_expires ON cloud_auth_challenges (expires_at);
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

    if (configuredSetup) return configuredSetup;
    const existing = await pool.query("SELECT encrypted_setup FROM cloud_auth_setup WHERE singleton = true");
    if (existing.rows.length) return decryptServerSetup(secret, existing.rows[0].encrypted_setup);
    const created = opaque.server.createSetup();
    const encrypted = encryptServerSetup(secret, created);
    await pool.query(
        "INSERT INTO cloud_auth_setup (singleton, encrypted_setup) VALUES (true, $1) ON CONFLICT (singleton) DO NOTHING",
        [encrypted],
    );
    const reload = await pool.query("SELECT encrypted_setup FROM cloud_auth_setup WHERE singleton = true");
    return decryptServerSetup(secret, reload.rows[0].encrypted_setup);
}

/** 校验访问令牌并返回会话和账号信息，已禁用账号直接拒绝访问。 */
export async function authenticateSession(db, req) {
    const bearer = /^Bearer ([0-9a-f]{64})$/.exec(req.get("authorization") ?? "")?.[1];
    if (!bearer) throw new AuthError(401, "请先登录云端协同账号。");
    const { rows } = await db.query(
        `SELECT s.id AS session_id, s.account_id, s.access_expires_at, s.absolute_expires_at,
                a.username, a.display_name, a.public_key, a.disabled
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
        const error = new AuthError(429, `尝试失败次数过多，请 ${minutes} 分钟后重试。`);
        error.code = "RATE_LIMITED";
        error.retryAfter = row.remaining;
        throw error;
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

function validUsername(raw) {
    const parsed = cloudUsernameSchema.safeParse(raw);
    if (!parsed.success) throw new AuthError(400, parsed.error.issues[0]?.message || "用户名格式无效。");
    return { displayName: parsed.data, username: normalizeCloudUsername(parsed.data) };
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

/** 挂载账号注册（支持公开注册与后台一次性注册码）、OPAQUE 登录、密码恢复、令牌续期与退出路由。 */
export function mountAuthRoutes(router, { pool, settings, hub, secret, serverSetup, transact }) {
    const json = express.json({ limit: "256kb" });

    router.post("/auth/register/start", json, async (req, res) => {
        const publicOpen = settings.get().registrationEnabled;
        const inviteCode = typeof req.body?.inviteCode === "string" ? req.body.inviteCode.trim() : "";
        let inviteId = null;
        if (!publicOpen) {
            if (!inviteCode) {
                throw new AuthError(403, "当前未开放公开注册，请输入管理员发放的一次性注册码。");
            }
            inviteId = await validateRegistrationInvite(pool, inviteCode);
        } else if (inviteCode) {
            inviteId = await validateRegistrationInvite(pool, inviteCode);
        }

        const { displayName, username } = validUsername(req.body?.username);
        const registrationRequest = req.body?.registrationRequest;
        requireInput(typeof registrationRequest === "string" && base64urlPattern.test(registrationRequest), "注册请求格式无效。");

        const existing = await pool.query("SELECT 1 FROM cloud_accounts WHERE username = $1", [username]);
        if (existing.rows.length) throw new AuthError(409, "该用户名已被注册。");

        let response;
        try {
            response = opaque.server.createRegistrationResponse({
                serverSetup,
                userIdentifier: username,
                registrationRequest,
            });
        } catch {
            throw new AuthError(400, "注册请求校验失败。");
        }

        const challengeId = randomUUID();
        await pool.query(
            `INSERT INTO cloud_auth_challenges (id, kind, username, display_name, registration_invite_id, state, expires_at)
             VALUES ($1, 'register', $2, $3, $4, '', clock_timestamp() + ($5 * interval '1 second'))`,
            [challengeId, username, displayName, inviteId, CLOUD_CHALLENGE_TTL_SECONDS],
        );
        res.json({ challengeId, registrationResponse: response.registrationResponse });
    });

    router.post("/auth/register/finish", json, async (req, res) => {
        const {
            challengeId,
            registrationRecord,
            encryptedAccountKey,
            recoveryEncryptedAccountKey,
            recoveryVerifier,
            publicKey,
            encryptedPrivateKey,
        } = req.body ?? {};
        requireInput(
            typeof challengeId === "string" && uuidPattern.test(challengeId) &&
            typeof registrationRecord === "string" && base64urlPattern.test(registrationRecord) &&
            typeof encryptedAccountKey === "string" && base64urlPattern.test(encryptedAccountKey) &&
            typeof recoveryEncryptedAccountKey === "string" && base64urlPattern.test(recoveryEncryptedAccountKey) &&
            typeof recoveryVerifier === "string" && hex64Pattern.test(recoveryVerifier) &&
            typeof publicKey === "string" && base64urlPattern.test(publicKey) &&
            typeof encryptedPrivateKey === "string" && base64urlPattern.test(encryptedPrivateKey),
            "注册数据不完整或格式有误。",
        );

        const result = await transact(pool, async (db) => {
            const consumed = await db.query(
                `DELETE FROM cloud_auth_challenges
                 WHERE id = $1 AND kind = 'register' AND expires_at > clock_timestamp()
                 RETURNING username, display_name, registration_invite_id`,
                [challengeId],
            );
            if (!consumed.rows.length) throw new AuthError(401, "注册会话已过期，请重新提交。");
            const { username, display_name, registration_invite_id } = consumed.rows[0];
            if (!settings.get().registrationEnabled && !registration_invite_id) {
                throw new AuthError(403, "当前未开放公开注册，请使用管理员发放的一次性注册码。");
            }
            const accountId = randomUUID();
            const inserted = await db.query(
                `INSERT INTO cloud_accounts (
                    id, username, display_name, registration_record,
                    encrypted_account_key, recovery_encrypted_account_key, recovery_verifier,
                    public_key, encrypted_private_key
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
                ON CONFLICT (username) DO NOTHING
                RETURNING id, display_name, public_key, encrypted_account_key, encrypted_private_key`,
                [accountId, username, display_name, registrationRecord, encryptedAccountKey, recoveryEncryptedAccountKey, recoveryVerifier, publicKey, encryptedPrivateKey],
            );
            if (!inserted.rows.length) throw new AuthError(409, "该用户名已被注册。");
            await grantRegistration(db, accountId);
            if (registration_invite_id) {
                const redeemed = await db.query(
                    `UPDATE cloud_registration_invites
                     SET used_by = $2, used_at = clock_timestamp()
                     WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > clock_timestamp()`,
                    [registration_invite_id, accountId],
                );
                if (!redeemed.rowCount) {
                    throw new AuthError(403, "一次性注册码已失效或已被他人使用。");
                }
            }
            const session = await createSession(db, accountId);
            return { accountRow: inserted.rows[0], session };
        });

        res.status(201).json({
            account: accountView(result.accountRow),
            accessToken: result.session.accessToken,
            accessExpiresAt: result.session.accessExpiresAt,
            refreshToken: result.session.refreshToken,
            sessionExpiresAt: result.session.sessionExpiresAt,
            encryptedAccountKey: result.accountRow.encrypted_account_key,
            encryptedPrivateKey: result.accountRow.encrypted_private_key,
        });
    });

    router.post("/auth/login/start", json, async (req, res) => {
        const { displayName, username } = validUsername(req.body?.username);
        const startLoginRequest = req.body?.startLoginRequest;
        requireInput(typeof startLoginRequest === "string" && base64urlPattern.test(startLoginRequest), "登录请求格式无效。");

        const bucket = failureBucket(secret, username, req.ip);
        await ensureNotLocked(pool, bucket);

        const { rows } = await pool.query(
            "SELECT id, display_name, registration_record, disabled FROM cloud_accounts WHERE username = $1",
            [username],
        );
        const account = rows[0] ?? null;
        if (account?.disabled) throw new AuthError(403, "此账号已被管理员禁用。");

        let started;
        try {
            started = opaque.server.startLogin({
                serverSetup,
                userIdentifier: username,
                registrationRecord: account?.registration_record ?? null,
                startLoginRequest,
            });
        } catch {
            throw new AuthError(400, "登录请求校验失败。");
        }

        const challengeId = randomUUID();
        await pool.query(
            `INSERT INTO cloud_auth_challenges (id, kind, username, display_name, account_id, state, expires_at)
             VALUES ($1, 'login', $2, $3, $4, $5, clock_timestamp() + ($6 * interval '1 second'))`,
            [challengeId, username, account?.display_name ?? displayName, account?.id ?? null, started.serverLoginState, CLOUD_CHALLENGE_TTL_SECONDS],
        );
        res.json({ challengeId, loginResponse: started.loginResponse });
    });

    router.post("/auth/login/finish", json, async (req, res) => {
        const { challengeId, finishLoginRequest } = req.body ?? {};
        requireInput(
            typeof challengeId === "string" && uuidPattern.test(challengeId) &&
            typeof finishLoginRequest === "string" && base64urlPattern.test(finishLoginRequest),
            "登录凭证格式无效。",
        );

        const consumed = await pool.query(
            `DELETE FROM cloud_auth_challenges
             WHERE id = $1 AND kind = 'login' AND expires_at > clock_timestamp()
             RETURNING username, account_id, state`,
            [challengeId],
        );
        if (!consumed.rows.length) throw new AuthError(401, "登录挑战已过期，请重新登录。");
        const challenge = consumed.rows[0];
        const bucket = failureBucket(secret, challenge.username, req.ip);
        await ensureNotLocked(pool, bucket);

        if (!challenge.account_id) {
            await recordFailure(pool, bucket);
            throw new AuthError(401, "用户名或密码不正确。");
        }
        try {
            opaque.server.finishLogin({
                serverLoginState: challenge.state,
                finishLoginRequest,
            });
        } catch {
            await recordFailure(pool, bucket);
            throw new AuthError(401, "用户名或密码不正确。");
        }

        const result = await transact(pool, async (db) => {
            await clearFailure(db, bucket);
            const { rows } = await db.query(
                "SELECT id, display_name, public_key, encrypted_account_key, encrypted_private_key, disabled FROM cloud_accounts WHERE id = $1",
                [challenge.account_id],
            );
            if (!rows.length) throw new AuthError(401, "账号不存在。");
            if (rows[0].disabled) throw new AuthError(403, "此账号已被管理员禁用。");
            const session = await createSession(db, rows[0].id);
            return { accountRow: rows[0], session };
        });

        for (const evictedId of result.session.evictedSessionIds) {
            hub.disconnectSession(evictedId);
        }

        res.json({
            account: accountView(result.accountRow),
            accessToken: result.session.accessToken,
            accessExpiresAt: result.session.accessExpiresAt,
            refreshToken: result.session.refreshToken,
            sessionExpiresAt: result.session.sessionExpiresAt,
            encryptedAccountKey: result.accountRow.encrypted_account_key,
            encryptedPrivateKey: result.accountRow.encrypted_private_key,
        });
    });

    router.post("/auth/recover/start", json, async (req, res) => {
        const { username } = validUsername(req.body?.username);
        const { recoveryVerifier, registrationRequest } = req.body ?? {};
        requireInput(
            typeof recoveryVerifier === "string" && hex64Pattern.test(recoveryVerifier) &&
            typeof registrationRequest === "string" && base64urlPattern.test(registrationRequest),
            "恢复请求格式无效。",
        );

        const bucket = failureBucket(secret, username, req.ip);
        await ensureNotLocked(pool, bucket);

        const { rows } = await pool.query(
            `SELECT id, display_name, recovery_verifier, recovery_encrypted_account_key, public_key, encrypted_private_key, disabled
             FROM cloud_accounts WHERE username = $1`,
            [username],
        );
        const account = rows[0];
        if (account?.disabled) throw new AuthError(403, "此账号已被管理员禁用。");
        const expected = account ? Buffer.from(account.recovery_verifier, "hex") : null;
        const actual = Buffer.from(recoveryVerifier, "hex");
        if (!account || !expected || expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
            await recordFailure(pool, bucket);
            throw new AuthError(401, "用户名或紧急恢复密钥不正确。");
        }

        let response;
        try {
            response = opaque.server.createRegistrationResponse({
                serverSetup,
                userIdentifier: username,
                registrationRequest,
            });
        } catch {
            throw new AuthError(400, "密码恢复请求校验失败。");
        }

        const challengeId = randomUUID();
        await pool.query(
            `INSERT INTO cloud_auth_challenges (id, kind, username, display_name, account_id, state, expires_at)
             VALUES ($1, 'recover', $2, $3, $4, '', clock_timestamp() + ($5 * interval '1 second'))`,
            [challengeId, username, account.display_name, account.id, CLOUD_CHALLENGE_TTL_SECONDS],
        );
        res.json({
            challengeId,
            registrationResponse: response.registrationResponse,
            recoveryEncryptedAccountKey: account.recovery_encrypted_account_key,
            publicKey: account.public_key,
            encryptedPrivateKey: account.encrypted_private_key,
        });
    });

    router.post("/auth/recover/finish", json, async (req, res) => {
        const {
            challengeId,
            registrationRecord,
            encryptedAccountKey,
            recoveryEncryptedAccountKey,
            recoveryVerifier,
        } = req.body ?? {};
        requireInput(
            typeof challengeId === "string" && uuidPattern.test(challengeId) &&
            typeof registrationRecord === "string" && base64urlPattern.test(registrationRecord) &&
            typeof encryptedAccountKey === "string" && base64urlPattern.test(encryptedAccountKey) &&
            typeof recoveryEncryptedAccountKey === "string" && base64urlPattern.test(recoveryEncryptedAccountKey) &&
            typeof recoveryVerifier === "string" && hex64Pattern.test(recoveryVerifier),
            "恢复数据不完整或格式有误。",
        );

        const result = await transact(pool, async (db) => {
            const consumed = await db.query(
                `DELETE FROM cloud_auth_challenges
                 WHERE id = $1 AND kind = 'recover' AND expires_at > clock_timestamp()
                 RETURNING username, account_id`,
                [challengeId],
            );
            if (!consumed.rows.length || !consumed.rows[0].account_id) {
                throw new AuthError(401, "密码恢复会话已过期，请重新验证。");
            }
            const { username, account_id } = consumed.rows[0];
            await clearFailure(db, failureBucket(secret, username, req.ip));
            const updated = await db.query(
                `UPDATE cloud_accounts
                 SET registration_record = $2,
                     encrypted_account_key = $3,
                     recovery_encrypted_account_key = $4,
                     recovery_verifier = $5,
                     updated_at = clock_timestamp()
                 WHERE id = $1 AND NOT disabled
                 RETURNING id, display_name, public_key, encrypted_account_key, encrypted_private_key`,
                [account_id, registrationRecord, encryptedAccountKey, recoveryEncryptedAccountKey, recoveryVerifier],
            );
            if (!updated.rows.length) throw new AuthError(403, "账号不存在或已被禁用。");
            await db.query("DELETE FROM cloud_account_sessions WHERE account_id = $1", [account_id]);
            const session = await createSession(db, account_id);
            return { accountRow: updated.rows[0], session };
        });

        hub.disconnectAccount(result.accountRow.id);

        res.json({
            account: accountView(result.accountRow),
            accessToken: result.session.accessToken,
            accessExpiresAt: result.session.accessExpiresAt,
            refreshToken: result.session.refreshToken,
            sessionExpiresAt: result.session.sessionExpiresAt,
            encryptedAccountKey: result.accountRow.encrypted_account_key,
            encryptedPrivateKey: result.accountRow.encrypted_private_key,
        });
    });

    router.post("/auth/refresh", json, async (req, res) => {
        const refreshToken = req.body?.refreshToken;
        requireInput(typeof refreshToken === "string" && hex64Pattern.test(refreshToken), "刷新令牌格式无效。");

        const result = await transact(pool, async (db) => {
            const { rows } = await db.query(
                `SELECT s.id, s.account_id, s.absolute_expires_at, a.display_name, a.public_key, a.disabled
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
                account: { id: current.account_id, username: current.display_name, publicKey: current.public_key },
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
            "SELECT id, display_name, public_key, encrypted_account_key, encrypted_private_key FROM cloud_accounts WHERE id = $1",
            [session.account_id],
        );
        if (!rows.length) throw new AuthError(401, "账号不存在。");
        res.json({
            account: accountView(rows[0]),
            encryptedAccountKey: rows[0].encrypted_account_key,
            encryptedPrivateKey: rows[0].encrypted_private_key,
        });
    });
}

/** 清理已过期的认证挑战、过期会话、过期未使用注册码及过期登录失败记录。 */
export async function sweepAuth(pool) {
    await pool.query("DELETE FROM cloud_auth_challenges WHERE expires_at <= clock_timestamp()");
    await pool.query("DELETE FROM cloud_account_sessions WHERE absolute_expires_at <= clock_timestamp()");
    await pool.query("DELETE FROM cloud_registration_invites WHERE expires_at <= clock_timestamp() AND used_at IS NULL");
    await pool.query(
        `DELETE FROM cloud_auth_failures
         WHERE window_started_at + ($1 * interval '1 second') <= clock_timestamp()
           AND (locked_until IS NULL OR locked_until <= clock_timestamp())`,
        [CLOUD_LOGIN_FAIL_WINDOW_SECONDS],
    );
}
