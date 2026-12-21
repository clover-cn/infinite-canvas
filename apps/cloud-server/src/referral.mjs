import { randomInt } from "node:crypto";
import express from "express";
import { normalizeReferralCode } from "@infinite-canvas/shared/trial";
import { adjust, TrialError } from "./credits.mjs";

const REFERRAL_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const REFERRAL_CODE_LENGTH = 6;
const REFERRAL_CODE_PATTERN = /^[A-Z0-9]{4,16}$/;
// 防猜码限流：同一账号 15 分钟内连续输错 5 次后锁定 15 分钟。
const REFERRAL_FAIL_WINDOW_SECONDS = 15 * 60;
const REFERRAL_FAIL_LIMIT = 5;
const REFERRAL_LOCKOUT_SECONDS = 15 * 60;

function generateCode() {
    let code = "";
    for (let i = 0; i < REFERRAL_CODE_LENGTH; i += 1) {
        code += REFERRAL_ALPHABET[randomInt(0, REFERRAL_ALPHABET.length)];
    }
    return code;
}

function validateShareUrl(raw) {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed) return "";
    if (!URL.canParse(trimmed)) return null;
    const parsed = new URL(trimmed);
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
        return null;
    }
    return parsed.href.replace(/\/+$/, "");
}

/** 初始化好友邀请配置字段、专属邀请码表、兑现记录表与猜码限流表。 */
export async function initializeReferral(pool) {
    await pool.query(`
        ALTER TABLE trial_settings ADD COLUMN IF NOT EXISTS referral_enabled boolean NOT NULL DEFAULT false;
        ALTER TABLE trial_settings ADD COLUMN IF NOT EXISTS referral_campaign integer NOT NULL DEFAULT 1 CHECK(referral_campaign >= 1);
        ALTER TABLE trial_settings ADD COLUMN IF NOT EXISTS referral_points integer NOT NULL DEFAULT 20 CHECK(referral_points >= 0);
        ALTER TABLE trial_settings ADD COLUMN IF NOT EXISTS referral_tokens bigint NOT NULL DEFAULT 500000 CHECK(referral_tokens >= 0);
        ALTER TABLE trial_settings ADD COLUMN IF NOT EXISTS referral_max_uses integer NOT NULL DEFAULT 10 CHECK(referral_max_uses >= 1);
        ALTER TABLE trial_settings ADD COLUMN IF NOT EXISTS referral_window_hours integer NOT NULL DEFAULT 48 CHECK(referral_window_hours >= 1);
        ALTER TABLE trial_settings ADD COLUMN IF NOT EXISTS referral_share_url text NOT NULL DEFAULT '';
        CREATE TABLE IF NOT EXISTS trial_referral_codes (
            account_id uuid PRIMARY KEY REFERENCES cloud_accounts(id) ON DELETE CASCADE,
            code text NOT NULL UNIQUE,
            used_count integer NOT NULL DEFAULT 0 CHECK(used_count >= 0),
            created_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );
        CREATE TABLE IF NOT EXISTS trial_referrals (
            invitee_id uuid PRIMARY KEY REFERENCES cloud_accounts(id) ON DELETE CASCADE,
            inviter_id uuid NOT NULL REFERENCES cloud_accounts(id) ON DELETE CASCADE,
            code text NOT NULL,
            points_granted integer NOT NULL DEFAULT 0 CHECK(points_granted >= 0),
            tokens_granted bigint NOT NULL DEFAULT 0 CHECK(tokens_granted >= 0),
            created_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );
        CREATE INDEX IF NOT EXISTS trial_referrals_inviter ON trial_referrals(inviter_id, created_at DESC);
        CREATE TABLE IF NOT EXISTS trial_referral_failures (
            account_id uuid PRIMARY KEY REFERENCES cloud_accounts(id) ON DELETE CASCADE,
            fail_count integer NOT NULL,
            window_started_at timestamptz NOT NULL,
            locked_until timestamptz
        );
        CREATE INDEX IF NOT EXISTS trial_referral_failures_window ON trial_referral_failures(window_started_at);
    `);
}

/** 清理已过期的邀请码失败计数记录。 */
export async function sweepReferralFailures(pool) {
    await pool.query(
        `DELETE FROM trial_referral_failures
         WHERE window_started_at + ($1 * interval '1 second') <= clock_timestamp()
           AND (locked_until IS NULL OR locked_until <= clock_timestamp())`,
        [REFERRAL_FAIL_WINDOW_SECONDS],
    );
}

/** 确保指定账号拥有唯一的专属邀请码（新账号注册时生成，老账号首次访问时自动补齐）。 */
export async function ensureReferralCode(db, accountId) {
    const existing = await db.query(
        "SELECT code, used_count FROM trial_referral_codes WHERE account_id = $1",
        [accountId],
    );
    if (existing.rows.length) {
        return { code: existing.rows[0].code, usedCount: Number(existing.rows[0].used_count) };
    }
    for (let attempt = 0; attempt < 8; attempt += 1) {
        const candidate = generateCode();
        const inserted = await db.query(
            `INSERT INTO trial_referral_codes (account_id, code)
             VALUES ($1, $2)
             ON CONFLICT DO NOTHING
             RETURNING code, used_count`,
            [accountId, candidate],
        );
        if (inserted.rows.length) {
            return { code: inserted.rows[0].code, usedCount: Number(inserted.rows[0].used_count) };
        }
        const concurrent = await db.query(
            "SELECT code, used_count FROM trial_referral_codes WHERE account_id = $1",
            [accountId],
        );
        if (concurrent.rows.length) {
            return { code: concurrent.rows[0].code, usedCount: Number(concurrent.rows[0].used_count) };
        }
    }
    throw new TrialError(503, "生成专属邀请码失败，请稍后重试。");
}

async function readReferralSettings(db) {
    const { rows: [row] } = await db.query(
        `SELECT referral_enabled, referral_points, referral_tokens, referral_max_uses, referral_window_hours, referral_share_url
         FROM trial_settings`,
    );
    return {
        enabled: Boolean(row?.referral_enabled),
        points: Number(row?.referral_points ?? 0),
        tokens: Number(row?.referral_tokens ?? 0),
        maxUses: Number(row?.referral_max_uses ?? 10),
        windowHours: Number(row?.referral_window_hours ?? 48),
        shareUrl: typeof row?.referral_share_url === "string" ? row.referral_share_url : "",
    };
}

async function ensureReferralNotLocked(pool, accountId) {
    const { rows: [row] } = await pool.query(
        `SELECT locked_until, ceil(extract(epoch FROM (locked_until - clock_timestamp())))::int AS remaining
         FROM trial_referral_failures
         WHERE account_id = $1`,
        [accountId],
    );
    if (row?.locked_until && row.remaining > 0) {
        const minutes = Math.max(1, Math.ceil(row.remaining / 60));
        throw new TrialError(429, `邀请码连续输错次数过多，请 ${minutes} 分钟后重试。`);
    }
}

async function recordReferralFailure(pool, accountId) {
    const { rows: [row] } = await pool.query(
        `INSERT INTO trial_referral_failures (account_id, fail_count, window_started_at, locked_until)
         VALUES ($1, 1, clock_timestamp(), NULL)
         ON CONFLICT (account_id) DO UPDATE SET
            fail_count = CASE
                WHEN trial_referral_failures.window_started_at + ($2 * interval '1 second') <= clock_timestamp()
                     AND (trial_referral_failures.locked_until IS NULL OR trial_referral_failures.locked_until <= clock_timestamp())
                THEN 1
                ELSE trial_referral_failures.fail_count + 1
            END,
            window_started_at = CASE
                WHEN trial_referral_failures.window_started_at + ($2 * interval '1 second') <= clock_timestamp()
                     AND (trial_referral_failures.locked_until IS NULL OR trial_referral_failures.locked_until <= clock_timestamp())
                THEN clock_timestamp()
                ELSE trial_referral_failures.window_started_at
            END,
            locked_until = CASE
                WHEN (CASE
                    WHEN trial_referral_failures.window_started_at + ($2 * interval '1 second') <= clock_timestamp()
                         AND (trial_referral_failures.locked_until IS NULL OR trial_referral_failures.locked_until <= clock_timestamp())
                    THEN 1
                    ELSE trial_referral_failures.fail_count + 1
                END) >= $3
                THEN clock_timestamp() + ($4 * interval '1 second')
                ELSE NULL
            END
         RETURNING fail_count, locked_until`,
        [accountId, REFERRAL_FAIL_WINDOW_SECONDS, REFERRAL_FAIL_LIMIT, REFERRAL_LOCKOUT_SECONDS],
    );
    return {
        failCount: Number(row?.fail_count ?? 1),
        locked: Boolean(row?.locked_until),
    };
}

/** 读取当前账号的好友邀请信息；后台关闭时仅返回 enabled: false。 */
export async function readReferralInfo(pool, accountId) {
    const settings = await readReferralSettings(pool);
    if (!settings.enabled) return { enabled: false };

    const own = await ensureReferralCode(pool, accountId);
    const [earnedResult, accountResult] = await Promise.all([
        pool.query(
            `SELECT COALESCE(SUM(points_granted), 0)::bigint AS points,
                    COALESCE(SUM(tokens_granted), 0)::bigint AS tokens
             FROM trial_referrals
             WHERE inviter_id = $1`,
            [accountId],
        ),
        pool.query(
            `SELECT (a.created_at + ($2 * interval '1 hour')) AS deadline_at,
                    (a.created_at + ($2 * interval '1 hour') > clock_timestamp()) AS within_window,
                    EXISTS(SELECT 1 FROM trial_referrals r WHERE r.invitee_id = a.id) AS redeemed
             FROM cloud_accounts a
             WHERE a.id = $1`,
            [accountId, settings.windowHours],
        ),
    ]);
    const accountRow = accountResult.rows[0];
    const redeemed = Boolean(accountRow?.redeemed);
    const withinWindow = Boolean(accountRow?.within_window);
    const deadlineAt = accountRow?.deadline_at
        ? (accountRow.deadline_at instanceof Date ? accountRow.deadline_at.toISOString() : String(accountRow.deadline_at))
        : null;

    return {
        enabled: true,
        code: own.code,
        usedCount: own.usedCount,
        maxUses: settings.maxUses,
        remainingUses: Math.max(0, settings.maxUses - own.usedCount),
        pointsReward: settings.points,
        tokensReward: settings.tokens,
        windowHours: settings.windowHours,
        shareBaseUrl: settings.shareUrl,
        earnedPoints: Number(earnedResult.rows[0]?.points ?? 0),
        earnedTokens: Number(earnedResult.rows[0]?.tokens ?? 0),
        canRedeem: !redeemed && withinWindow,
        redeemDeadlineAt: deadlineAt,
        redeemed,
    };
}

/** 兑现好友邀请码：校验开关、限流、48 小时窗口、邀请次数上限并在单事务内双向入账。 */
export async function redeemReferralCode(pool, transact, accountId, rawCode) {
    await ensureReferralNotLocked(pool, accountId);

    const code = normalizeReferralCode(rawCode);
    const initialSettings = await readReferralSettings(pool);
    if (!initialSettings.enabled) {
        throw new TrialError(403, "好友邀请活动暂未开启或已关闭。");
    }
    if (!REFERRAL_CODE_PATTERN.test(code)) {
        const failure = await recordReferralFailure(pool, accountId);
        if (failure.locked) {
            throw new TrialError(429, "邀请码连续输错次数过多，请 15 分钟后重试。");
        }
        throw new TrialError(400, "邀请码格式无效，请核对后重试。");
    }

    const outcome = await transact(pool, async (db) => {
        const settings = await readReferralSettings(db);
        if (!settings.enabled) {
            throw new TrialError(403, "好友邀请活动暂未开启或已关闭。");
        }
        if (settings.points <= 0 && settings.tokens <= 0) {
            throw new TrialError(403, "当前暂未设置邀请奖励额度，请稍后再试。");
        }

        const { rows: [invitee] } = await db.query(
            `SELECT a.id, a.disabled,
                    (a.created_at + ($2 * interval '1 hour') > clock_timestamp()) AS within_window
             FROM cloud_accounts a
             WHERE a.id = $1
             FOR UPDATE`,
            [accountId, settings.windowHours],
        );
        if (!invitee || invitee.disabled) {
            throw new TrialError(403, "当前账号不可用。");
        }

        const existingRedemption = await db.query(
            "SELECT 1 FROM trial_referrals WHERE invitee_id = $1",
            [accountId],
        );
        if (existingRedemption.rows.length) {
            throw new TrialError(409, "你已经领取过好友邀请奖励，每个账号仅限一次。");
        }
        if (!invitee.within_window) {
            throw new TrialError(403, `仅支持注册后 ${settings.windowHours} 小时内填写好友邀请码。`);
        }

        const { rows: [inviter] } = await db.query(
            `SELECT c.account_id, c.code, c.used_count, a.disabled
             FROM trial_referral_codes c
             JOIN cloud_accounts a ON a.id = c.account_id
             WHERE c.code = $1
             FOR UPDATE OF c`,
            [code],
        );
        if (!inviter) {
            return { invalidCode: true };
        }
        if (inviter.account_id === accountId) {
            throw new TrialError(400, "不能填写自己的邀请码。");
        }
        if (inviter.disabled) {
            throw new TrialError(403, "该邀请码对应的账号已停用。");
        }
        if (Number(inviter.used_count) >= settings.maxUses) {
            throw new TrialError(409, "该邀请码已达到使用次数上限。");
        }

        await db.query(
            `INSERT INTO trial_referrals (invitee_id, inviter_id, code, points_granted, tokens_granted)
             VALUES ($1, $2, $3, $4, $5)`,
            [accountId, inviter.account_id, inviter.code, settings.points, settings.tokens],
        );
        await db.query(
            "UPDATE trial_referral_codes SET used_count = used_count + 1 WHERE account_id = $1",
            [inviter.account_id],
        );

        if (settings.points > 0) {
            await adjust(db, inviter.account_id, settings.points, "邀请好友奖励", "point", "referral");
            await adjust(db, accountId, settings.points, "填写邀请码奖励", "point", "referral");
        }
        if (settings.tokens > 0) {
            await adjust(db, inviter.account_id, settings.tokens, "邀请好友奖励", "token", "referral");
            await adjust(db, accountId, settings.tokens, "填写邀请码奖励", "token", "referral");
        }
        await db.query("DELETE FROM trial_referral_failures WHERE account_id = $1", [accountId]);

        return {
            invalidCode: false,
            pointsGranted: settings.points,
            tokensGranted: settings.tokens,
        };
    });

    if (outcome.invalidCode) {
        const failure = await recordReferralFailure(pool, accountId);
        if (failure.locked) {
            throw new TrialError(429, "邀请码连续输错次数过多，请 15 分钟后重试。");
        }
        const left = Math.max(1, REFERRAL_FAIL_LIMIT - failure.failCount);
        throw new TrialError(404, `邀请码不存在，请核对后重试（还可尝试 ${left} 次）。`);
    }

    return {
        pointsGranted: outcome.pointsGranted,
        tokensGranted: outcome.tokensGranted,
        referral: await readReferralInfo(pool, accountId),
    };
}

/** 挂载用户端好友邀请查询与兑现路由（位于 /v1/trial 下，已具备会话鉴权）。 */
export function mountReferralRoutes(router, pool, transact) {
    router.get("/referral", async (_req, res) => {
        res.json(await readReferralInfo(pool, res.locals.account));
    });
    router.post("/referral/redeem", express.json({ limit: "16kb" }), async (req, res) => {
        const rawCode = typeof req.body?.code === "string" ? req.body.code : "";
        res.json(await redeemReferralCode(pool, transact, res.locals.account, rawCode));
    });
}

/** 挂载后台好友邀请配置与汇总统计路由（位于 /v1/admin 下）。 */
export function mountReferralAdmin(admin, pool) {
    async function snapshot() {
        const [settings, statsResult] = await Promise.all([
            readReferralSettings(pool),
            pool.query(
                `SELECT COUNT(*)::int AS total_referrals,
                        COALESCE(SUM(points_granted), 0)::bigint AS total_points,
                        COALESCE(SUM(tokens_granted), 0)::bigint AS total_tokens
                 FROM trial_referrals`,
            ),
        ]);
        const stats = statsResult.rows[0];
        return {
            ...settings,
            totalReferrals: Number(stats?.total_referrals ?? 0),
            totalPointsGranted: Number(stats?.total_points ?? 0) * 2,
            totalTokensGranted: Number(stats?.total_tokens ?? 0) * 2,
        };
    }

    admin.get("/trial/referral", async (_req, res) => {
        res.json(await snapshot());
    });
    admin.put("/trial/referral", async (req, res) => {
        const { enabled, points, tokens, maxUses, windowHours, shareUrl = "" } = req.body ?? {};
        const validShareUrl = validateShareUrl(shareUrl);
        if (
            typeof enabled !== "boolean" ||
            !Number.isSafeInteger(points) || points < 0 ||
            !Number.isSafeInteger(tokens) || tokens < 0 ||
            !Number.isSafeInteger(maxUses) || maxUses < 1 || maxUses > 100000 ||
            !Number.isSafeInteger(windowHours) || windowHours < 1 || windowHours > 8760 ||
            validShareUrl === null
        ) {
            return res.status(400).json({ error: "请检查好友邀请开关、奖励数量、总次数上限、有效小时数与推荐链接地址。" });
        }
        // 仅在活动从关闭重新开启时递增期号，便于新一期活动向老用户再次展示红点提醒。
        await pool.query(
            `UPDATE trial_settings
             SET referral_campaign = CASE WHEN NOT referral_enabled AND $1 THEN referral_campaign + 1 ELSE referral_campaign END,
                 referral_enabled = $1,
                 referral_points = $2,
                 referral_tokens = $3,
                 referral_max_uses = $4,
                 referral_window_hours = $5,
                 referral_share_url = $6`,
            [enabled, points, tokens, maxUses, windowHours, validShareUrl],
        );
        res.json(await snapshot());
    });
}
