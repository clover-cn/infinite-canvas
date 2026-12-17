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
        ALTER TABLE trial_settings ADD COLUMN IF NOT EXISTS input_rate bigint NOT NULL DEFAULT 10000;
        ALTER TABLE trial_settings ADD COLUMN IF NOT EXISTS output_rate bigint NOT NULL DEFAULT 5000;
        ALTER TABLE trial_accounts ADD COLUMN IF NOT EXISTS text_rest numeric NOT NULL DEFAULT 0;
        ALTER TABLE trial_accounts ADD COLUMN IF NOT EXISTS text_unit numeric NOT NULL DEFAULT 1;
        ALTER TABLE trial_entries ADD COLUMN IF NOT EXISTS text_usage jsonb;
        ALTER TABLE trial_pools ADD COLUMN IF NOT EXISTS text_models jsonb NOT NULL DEFAULT '{}';
        ALTER TABLE trial_settings ADD COLUMN IF NOT EXISTS audio_rate bigint NOT NULL DEFAULT 1000 CHECK(audio_rate>0);
        ALTER TABLE trial_accounts ADD COLUMN IF NOT EXISTS audio_rate bigint NOT NULL DEFAULT 1000;
        ALTER TABLE trial_accounts ADD COLUMN IF NOT EXISTS audio_rest bigint NOT NULL DEFAULT 0;
        ALTER TABLE trial_accounts ADD COLUMN IF NOT EXISTS audio_pending bigint NOT NULL DEFAULT 0;
        ALTER TABLE trial_entries ADD COLUMN IF NOT EXISTS tokens integer;
        ALTER TABLE trial_entries ADD COLUMN IF NOT EXISTS audio_rate bigint;
        ALTER TABLE trial_entries ADD COLUMN IF NOT EXISTS audio_rest bigint;
        CREATE INDEX IF NOT EXISTS trial_history ON trial_entries(account_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS trial_pending ON trial_entries(expires_at) WHERE state='pending';
    `);
}

// 与创建账号共用事务，老账号不触发赠送。
export async function grantRegistration(db, account) {
    const { rows: [settings] } = await db.query("SELECT gifting, gift FROM trial_settings");
    if (settings.gifting && settings.gift) await adjust(db, account, settings.gift, "注册赠送", "gift");
}

async function adjust(db, account, delta, reason, kind = "admin") {
    await db.query("INSERT INTO trial_accounts(account_id) VALUES($1) ON CONFLICT DO NOTHING", [account]);
    const result = await db.query(`UPDATE trial_accounts SET available=available+$2
        WHERE account_id=$1 AND available+$2>=0`, [account, delta]);
    if (!result.rowCount) throw new TrialError(409, "可用体验点不足，不能扣减冻结中的点数。");
    await db.query(`INSERT INTO trial_entries(account_id,id,kind,state,delta,reason)
        VALUES($1,$2,$3,'done',$4,$5)`, [account, randomUUID(), kind, delta, reason]);
}

export async function history(db, account) {
    const { rows } = await db.query(`SELECT e.kind,e.state,e.model,e.reserved,e.delta::float8 AS delta,
        e.text_usage AS "textUsage",e.tokens,e.audio_rate::float8 AS "audioRate",e.audio_rest::float8 AS "audioRest",
        e.reason,e.created_at AS time,p.name AS pool FROM trial_entries e
        LEFT JOIN trial_pools p ON p.id=e.pool_id WHERE e.account_id=$1 ORDER BY e.created_at DESC`, [account]);
    return rows;
}

export function mountCreditsAdmin(admin, pool, transact) {
    admin.get("/trial/settings", async (_req, res) => {
        res.json((await pool.query("SELECT enabled,gifting,gift,input_rate::float8 AS \"inputRate\",output_rate::float8 AS \"outputRate\",audio_rate::float8 AS \"audioRate\" FROM trial_settings")).rows[0]);
    });
    admin.put("/trial/settings", async (req, res) => {
        const { enabled, gifting, gift, audioRate, inputRate, outputRate } = req.body ?? {};
        if (![inputRate, outputRate].every(n => Number.isSafeInteger(n) && n > 0)) return res.status(400).json({ error: "文本输入和输出每点 token 数须为正整数。" });
        if (!Number.isSafeInteger(audioRate) || audioRate < 1) return res.status(400).json({ error: "每点音频 token 数须为正整数。" });
        if (typeof enabled !== "boolean" || typeof gifting !== "boolean" || !Number.isSafeInteger(gift) || gift < 0) {
            return res.status(400).json({ error: "请检查服务开关和赠送点数。" });
        }
        await transact(pool, async db => {
            await db.query("UPDATE trial_settings SET enabled=$1,gifting=$2,gift=$3,audio_rate=$4,input_rate=$5,output_rate=$6", [enabled, gifting, gift, audioRate, inputRate, outputRate]);
            // 有在途音频的账号待最后一笔结算时折算。
            await db.query(`UPDATE trial_accounts SET audio_rest=div(audio_rest::numeric*$1::bigint,audio_rate),audio_rate=$1
                WHERE audio_pending=0 AND audio_rate<>$1 AND audio_rest>0`, [audioRate]);
        });
        res.json({ ok: true });
    });
    admin.get("/users/:id/credits", async (req, res) => res.json(await history(pool, req.params.id)));
    admin.post("/users/:id/credits", async (req, res) => {
        const { delta, reason } = req.body ?? {};
        if (!Number.isSafeInteger(delta) || !delta || typeof reason !== "string" || !reason.trim()) {
            return res.status(400).json({ error: "请填写非零整数和调整原因。" });
        }
        await transact(pool, db => adjust(db, req.params.id, delta, reason.trim()));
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

// 同账号所有在途音频合计冻结，按成功顺序结算，余额和余数在同一事务内更新。
async function audioAccount(db, account) {
    const { rows: [settings] } = await db.query("SELECT audio_rate FROM trial_settings FOR SHARE");
    const { rows: [row] } = await db.query("SELECT audio_rest,audio_pending,audio_rate FROM trial_accounts WHERE account_id=$1 FOR UPDATE", [account]);
    if (!row) throw new TrialError(402, "至少需要 1 个可用体验点。");
    const pending = BigInt(row.audio_pending);
    const next = BigInt(settings.audio_rate);
    return { rest: BigInt(row.audio_rest), pending, rate: pending ? BigInt(row.audio_rate) : next, next };
}

export async function reserveAudio(db, account, id, poolId, model, tokens, timeout) {
    const { rest, pending, rate } = await audioAccount(db, account);
    const extra = (rest + pending + BigInt(tokens)) / rate - (rest + pending) / rate;
    const entry = await db.query(`INSERT INTO trial_entries(account_id,id,kind,state,pool_id,model,tokens,audio_rate,reserved,expires_at)
        VALUES($1,$2,'audio','pending',$3,$4,$5,$6,$7,clock_timestamp()+$8 * interval '1 millisecond') ON CONFLICT DO NOTHING`,
        [account, id, poolId, model, tokens, String(rate), String(extra), timeout]);
    if (!entry.rowCount) throw new TrialError(409, "请求已受理，请勿重复提交。");
    const result = await db.query(`UPDATE trial_accounts SET available=available-$2,frozen=frozen+$2,
        audio_pending=audio_pending+$3,audio_rate=$4 WHERE account_id=$1 AND available>0 AND available>=$2`,
        [account, String(extra), tokens, String(rate)]);
    if (!result.rowCount) throw new TrialError(402, `体验点不足，至少需要 ${extra || 1} 个可用体验点。`);
}

export async function settleAudio(db, account, id, reason = "") {
    const { rest, pending, rate, next } = await audioAccount(db, account);
    const { rows: [row] } = await db.query(`SELECT tokens FROM trial_entries
        WHERE account_id=$1 AND id=$2 AND kind='audio' AND state='pending'`, [account, id]);
    if (!row) return;
    const tokens = BigInt(row.tokens);
    const remaining = pending - tokens;
    const total = reason ? rest : rest + tokens;
    const paid = total / rate;
    const remainder = total % rate;
    const released = (rest + pending) / rate - (remainder + remaining) / rate;
    const newRate = remaining ? rate : next;
    await db.query(`UPDATE trial_accounts SET available=available+$2::bigint-$3::bigint,
        frozen=frozen-$2,spent=spent+$3,audio_rest=$4,audio_pending=$5,audio_rate=$6 WHERE account_id=$1`,
        [account, ...[released, paid, remainder * newRate / rate, remaining, newRate].map(String)]);
    await db.query(`UPDATE trial_entries SET state=$3,delta=$4,reason=$5,audio_rest=$6,expires_at=NULL
        WHERE account_id=$1 AND id=$2`, [account, id, reason ? "released" : "done", String(-paid), reason, String(remainder)]);
    return { tokens: row.tokens, paid: Number(paid) };
}

// 输入与输出换算成同一分母的整数，避免反复累计小数产生误差。
function textCost(input, output, { inputRate, outputRate }) {
    return BigInt(input) * BigInt(outputRate) + BigInt(output) * BigInt(inputRate);
}

export async function reserveText(db, account, id, poolId, model, limits, rates, timeout) {
    const unit = BigInt(rates.inputRate) * BigInt(rates.outputRate);
    const max = (textCost(limits.maxInput, limits.maxOutput, rates) + unit - 1n) / unit;
    const locked = await db.query("SELECT available FROM trial_accounts WHERE account_id=$1 FOR UPDATE", [account]);
    if (BigInt(locked.rows[0]?.available ?? 0) < max) throw new TrialError(402, `本次文本请求需预留 ${max} 点，可用体验点不足。`);
    const entry = await db.query(`INSERT INTO trial_entries(account_id,id,kind,state,pool_id,model,reserved,text_usage,expires_at)
        VALUES($1,$2,'text','pending',$3,$4,$5,$6,clock_timestamp()+$7 * interval '1 millisecond') ON CONFLICT DO NOTHING`,
        [account, id, poolId, model, String(max), rates, timeout]);
    if (!entry.rowCount) throw new TrialError(409, "请求已受理，请勿重复提交。");
    await db.query("UPDATE trial_accounts SET available=available-$2,frozen=frozen+$2 WHERE account_id=$1", [account, String(max)]);
}

export async function settleText(db, account, id, usage, reason = "") {
    const { rows: [wallet] } = await db.query("SELECT text_rest,text_unit FROM trial_accounts WHERE account_id=$1 FOR UPDATE", [account]);
    const { rows: [entry] } = await db.query("SELECT reserved,text_usage FROM trial_entries WHERE account_id=$1 AND id=$2 AND state='pending' AND kind='text'", [account,id]);
    if (!entry) return false;
    const rates = entry.text_usage;
    let rest = BigInt(wallet.text_rest), unit = BigInt(wallet.text_unit), paid = 0n;
    if (usage) {
        const cost = textCost(usage.input, usage.output, rates);
        const scale = BigInt(rates.inputRate) * BigInt(rates.outputRate);
        const cap = BigInt(entry.reserved) * scale;
        if (cost > cap) reason = "超出预留，按预留点数封顶";
        const total = rest * scale + (cost > cap ? cap : cost) * unit;
        unit *= scale;
        paid = total / unit;
        rest = total % unit;
        // 调价前后的分数精确相加，约分后保存，保留尚未扣满一点的进度。
        let divisor = unit, remainder = rest;
        while (remainder) [divisor, remainder] = [remainder, divisor % remainder];
        rest /= divisor;
        unit /= divisor;
    }
    await db.query(`UPDATE trial_accounts SET available=available+$2::bigint-$3::bigint,frozen=frozen-$2,spent=spent+$3,
        text_rest=$4,text_unit=$5 WHERE account_id=$1`, [account,entry.reserved,String(paid),String(rest),String(unit)]);
    await db.query(`UPDATE trial_entries SET state=$3,delta=$4,reason=$5,text_usage=$6,expires_at=NULL WHERE account_id=$1 AND id=$2`,
        [account,id,usage ? "done" : "released",String(-paid),reason,{ ...rates, ...usage, progress: Number(rest * 1000000n / unit) / 1000000 }]);
    return true;
}

export async function recoverCredits(pool, transact) {
    const { rows } = await pool.query("SELECT account_id,id,kind FROM trial_entries WHERE state='pending' AND expires_at < clock_timestamp()");
    for (const row of rows) {
        const reason = "超时或服务中断，结果未确认";
        if (row.kind === "audio") await transact(pool, db => settleAudio(db, row.account_id, row.id, reason));
        else if (row.kind === "text") await transact(pool, db => settleText(db, row.account_id, row.id, null, reason));
        else await settle(pool, row.account_id, row.id, 0, reason);
    }
}
