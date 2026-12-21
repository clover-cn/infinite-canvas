import { randomUUID } from "node:crypto";

export class TrialError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

export async function initializeCredits(pool) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS trial_settings (
            singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
            enabled boolean NOT NULL DEFAULT false,
            gifting boolean NOT NULL DEFAULT true,
            gift integer NOT NULL DEFAULT 50 CHECK(gift >= 0)
        );
        INSERT INTO trial_settings(singleton) VALUES(true) ON CONFLICT DO NOTHING;
        CREATE TABLE IF NOT EXISTS trial_pools (
            id uuid PRIMARY KEY, name text NOT NULL, base_url text NOT NULL,
            encrypted_key text NOT NULL, models text[] NOT NULL,
            enabled boolean NOT NULL, default_model text
        );
        ALTER TABLE trial_pools ADD COLUMN IF NOT EXISTS voices jsonb NOT NULL DEFAULT '{}';
        ALTER TABLE trial_pools ADD COLUMN IF NOT EXISTS capability text NOT NULL DEFAULT 'image';
        CREATE UNIQUE INDEX IF NOT EXISTS trial_default_capability ON trial_pools (capability) WHERE default_model IS NOT NULL;
        DROP INDEX IF EXISTS trial_default_pool;
        CREATE TABLE IF NOT EXISTS trial_accounts (
            account_id uuid PRIMARY KEY REFERENCES cloud_accounts(id) ON DELETE CASCADE,
            available bigint NOT NULL DEFAULT 0 CHECK(available >= 0),
            frozen bigint NOT NULL DEFAULT 0 CHECK(frozen >= 0),
            spent bigint NOT NULL DEFAULT 0 CHECK(spent >= 0)
        );
        CREATE TABLE IF NOT EXISTS trial_entries (
            account_id uuid NOT NULL REFERENCES trial_accounts(account_id) ON DELETE CASCADE,
            id uuid NOT NULL, kind text NOT NULL, state text NOT NULL,
            pool_id uuid, model text, reserved integer NOT NULL DEFAULT 0,
            delta bigint NOT NULL DEFAULT 0, reason text NOT NULL DEFAULT '',
            created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz,
            PRIMARY KEY(account_id, id)
        );
        ALTER TABLE trial_settings ADD COLUMN IF NOT EXISTS token_gifting boolean NOT NULL DEFAULT true;
        ALTER TABLE trial_settings ADD COLUMN IF NOT EXISTS token_gift bigint NOT NULL DEFAULT 1000000 CHECK(token_gift>=0);
        ALTER TABLE trial_accounts ADD COLUMN IF NOT EXISTS token_balance bigint NOT NULL DEFAULT 0 CHECK(token_balance>=0);
        ALTER TABLE trial_accounts ADD COLUMN IF NOT EXISTS token_spent bigint NOT NULL DEFAULT 0;
        ALTER TABLE trial_entries ADD COLUMN IF NOT EXISTS unit text NOT NULL DEFAULT 'point';
        ALTER TABLE trial_entries ADD COLUMN IF NOT EXISTS tokens integer;
        ALTER TABLE trial_entries ADD COLUMN IF NOT EXISTS text_usage jsonb;
        ALTER TABLE trial_pools ADD COLUMN IF NOT EXISTS text_models jsonb NOT NULL DEFAULT '{}';
        CREATE INDEX IF NOT EXISTS trial_history ON trial_entries(account_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS trial_pending ON trial_entries(expires_at) WHERE state='pending';
    `);
}

// 与创建账号共用事务，老账号不触发赠送。
export async function grantRegistration(db, account) {
    const { rows: [settings] } = await db.query("SELECT gifting, gift, token_gifting, token_gift FROM trial_settings");
    if (settings.gifting && settings.gift) await adjust(db, account, settings.gift, "注册赠送", "point", "gift");
    if (settings.token_gifting && Number(settings.token_gift)) await adjust(db, account, settings.token_gift, "注册赠送", "token", "gift");
}

export async function adjust(db, account, delta, reason, unit, kind = "admin") {
    await db.query("INSERT INTO trial_accounts(account_id) VALUES($1) ON CONFLICT DO NOTHING", [account]);
    const balance = unit === "token" ? "token_balance" : "available";
    const result = await db.query(`UPDATE trial_accounts SET ${balance}=${balance}+$2
        WHERE account_id=$1 AND ${balance}+$2>=0`, [account, delta]);
    if (!result.rowCount) throw new TrialError(409, unit === "token" ? "可用 token 不足。" : "可用体验点不足，不能扣减冻结中的点数。");
    await db.query(`INSERT INTO trial_entries(account_id,id,kind,state,delta,reason,unit)
        VALUES($1,$2,$3,'done',$4,$5,$6)`, [account, randomUUID(), kind, delta, reason, unit]);
}

export async function history(db, account) {
    const { rows } = await db.query(`SELECT e.kind,e.state,e.model,e.reserved,e.delta::float8 AS delta,
        e.text_usage AS "textUsage",e.tokens,e.unit,
        e.reason,e.created_at AS time,p.name AS pool FROM trial_entries e
        LEFT JOIN trial_pools p ON p.id=e.pool_id WHERE e.account_id=$1 ORDER BY e.created_at DESC`, [account]);
    return rows;
}

export function mountCreditsAdmin(admin, pool, transact) {
    admin.get("/trial/settings", async (_req, res) => {
        res.json((await pool.query(`SELECT enabled,gifting,gift,token_gifting AS "tokenGifting",token_gift::float8 AS "tokenGift" FROM trial_settings`)).rows[0]);
    });
    admin.put("/trial/settings", async (req, res) => {
        const { enabled, gifting, gift, tokenGifting, tokenGift } = req.body ?? {};
        if (![enabled, gifting, tokenGifting].every(value => typeof value === "boolean") ||
            ![gift, tokenGift].every(value => Number.isSafeInteger(value) && value >= 0)) {
            return res.status(400).json({ error: "请检查服务开关和注册赠送数量。" });
        }
        await pool.query("UPDATE trial_settings SET enabled=$1,gifting=$2,gift=$3,token_gifting=$4,token_gift=$5",
            [enabled, gifting, gift, tokenGifting, tokenGift]);
        res.json({ ok: true });
    });
    admin.get("/users/:id/credits", async (req, res) => res.json(await history(pool, req.params.id)));
    admin.post("/users/:id/credits", async (req, res) => {
        const { delta, reason, unit } = req.body ?? {};
        if (!["point", "token"].includes(unit) || !Number.isSafeInteger(delta) || !delta || typeof reason !== "string" || !reason.trim()) {
            return res.status(400).json({ error: "请填写非零整数和调整原因。" });
        }
        await transact(pool, db => adjust(db, req.params.id, delta, reason.trim(), unit));
        res.json({ ok: true });
    });
}

// 先登记请求再冻结额度，任何一步失败都会回滚整个事务。
export async function reserve(db, account, id, poolId, model, count, timeout) {
    const entry = await db.query(`INSERT INTO trial_entries(account_id,id,kind,state,pool_id,model,reserved,expires_at)
        SELECT account_id,$2,'image','pending',$3,$4,$5,clock_timestamp()+$6 * interval '1 millisecond'
        FROM trial_accounts WHERE account_id=$1 ON CONFLICT DO NOTHING`, [account, id, poolId, model, count, timeout]);
    if (!entry.rowCount) {
        const duplicate = await db.query("SELECT 1 FROM trial_entries WHERE account_id=$1 AND id=$2", [account, id]);
        if (duplicate.rowCount) throw new TrialError(409, "请求已受理，请查看体验点流水，勿重复提交。");
        throw new TrialError(402, "体验点不足，请切换自定义渠道。");
    }
    const result = await db.query(`UPDATE trial_accounts SET available=available-$2,frozen=frozen+$2
        WHERE account_id=$1 AND available >= $2`, [account, count]);
    if (!result.rowCount) throw new TrialError(402, "体验点不足，请减少张数或切换自定义渠道。");
}

// 结算和异常回收竞争同一条待处理记录，只有一次能更新余额。
export async function settle(db, account, id, used, reason) {
    const { rowCount } = await db.query(`WITH paid AS (
        UPDATE trial_entries SET state=CASE WHEN $3::integer>0 THEN 'done' ELSE 'released' END,
            delta=-$3::integer,reason=$4,expires_at=NULL
        WHERE account_id=$1 AND id=$2 AND kind='image' AND state='pending' AND reserved >= $3::integer
        RETURNING account_id,reserved
    ) UPDATE trial_accounts a SET available=available+paid.reserved-$3::integer,
        frozen=frozen-paid.reserved,spent=spent+$3::integer FROM paid WHERE a.account_id=paid.account_id`,
    [account, id, used, reason]);
    return rowCount > 0;
}

// 只登记请求以防重放，不冻结余额。并发请求可以使用同一时刻的余额。
export async function startTokens(db, account, id, poolId, model, kind, timeout, tokens = null) {
    const { rows: [wallet] } = await db.query("SELECT token_balance FROM trial_accounts WHERE account_id=$1", [account]);
    const balance = Number(wallet?.token_balance ?? 0);
    if (!balance) throw new TrialError(402, "可用 token 已用完，请切换自定义渠道。");
    if (tokens > balance) throw new TrialError(402, `朗读需要 ${tokens} token，剩余 ${balance}，请缩短文案。`);
    const entry = await db.query(`INSERT INTO trial_entries(account_id,id,kind,state,pool_id,model,unit,tokens,expires_at)
        VALUES($1,$2,$3,'pending',$4,$5,'token',$6,clock_timestamp()+$7 * interval '1 millisecond') ON CONFLICT DO NOTHING`,
        [account, id, kind, poolId, model, tokens, timeout]);
    if (!entry.rowCount) throw new TrialError(409, "请求已受理，请勿重复提交。");
    return balance;
}

// 在结算事务中串行扣款，保留实际用量和实扣数量，余额最低为零。
export async function settleTokens(db, account, id, success, reason = "", usage = null) {
    const { rows: [wallet] } = await db.query("SELECT token_balance FROM trial_accounts WHERE account_id=$1 FOR UPDATE", [account]);
    const { rows: [entry] } = await db.query("SELECT tokens FROM trial_entries WHERE account_id=$1 AND id=$2 AND unit='token' AND state='pending' FOR UPDATE", [account,id]);
    if (!entry) return false;
    const tokens = usage?.output ?? entry.tokens;
    const paid = success ? Math.min(Number(wallet.token_balance), tokens) : 0;
    if (paid) await db.query("UPDATE trial_accounts SET token_balance=token_balance-$2,token_spent=token_spent+$2 WHERE account_id=$1", [account, paid]);
    if (success && paid < tokens) reason = [reason, `余额不足，平台承担 ${tokens - paid} token`].filter(Boolean).join(" · ");
    await db.query(`UPDATE trial_entries SET state=$3,delta=$4,reason=$5,text_usage=$6,tokens=$7,expires_at=NULL WHERE account_id=$1 AND id=$2`,
        [account,id,success ? "done" : "released",-paid,reason,usage,tokens]);
    return { tokens, paid };
}

export async function recoverCredits(pool, transact) {
    const { rows } = await pool.query("SELECT account_id,id,kind FROM trial_entries WHERE state='pending' AND expires_at < clock_timestamp()");
    for (const row of rows) {
        const reason = "超时或服务中断，结果未确认";
        if (row.kind !== "image") await transact(pool, db => settleTokens(db, row.account_id, row.id, false, reason));
        else await settle(pool, row.account_id, row.id, 0, reason);
    }
}
