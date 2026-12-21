import express from "express";
import { forwardText, textSettings } from "./trial-text.mjs";
import { countTokens } from "gpt-tokenizer/encoding/o200k_base";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { authenticateSession, AuthError } from "./auth.mjs";
import { history, reserve, startTokens, settle, settleTokens, TrialError } from "./credits.mjs";
import { mountReferralRoutes } from "./referral.mjs";

const timeout = 600000;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

// 用独立的派生密钥将凭据绑定到池及地址，修改地址必须重新填密钥。
function keyFor(secret, id, url) {
    return hkdfSync("sha256", secret, id, "canvas:trial:v1:" + url, 32);
}

function seal(value, key) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    return Buffer.concat([iv, cipher.update(value), cipher.final(), cipher.getAuthTag()]).toString("base64url");
}

function unseal(value, key) {
    const data = Buffer.from(value, "base64url");
    const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
    cipher.setAuthTag(data.subarray(-16));
    return Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]).toString();
}

function validateVoices(voices, models, capability) {
    if (!voices || typeof voices !== "object" || Array.isArray(voices)) throw new TrialError(400, "音色配置无效。");
    const valid = value => typeof value === "string" && value.trim() && value === value.trim();
    for (const [name, list] of Object.entries(voices)) {
        if (capability !== "audio" || !models.includes(name) || !Array.isArray(list?.options) ||
            list.options.some(item => !valid(item?.label) || !valid(item.value)) ||
            new Set(list.options.map(item => item.value)).size !== list.options.length ||
            !list.options.some(item => item.value === list.defaultVoice)) {
            throw new TrialError(400, `请检查「${name}」的音色名称、唯一的 voice 值和默认音色。`);
        }
    }
    return Object.fromEntries(Object.entries(voices).map(([name, { options, defaultVoice }]) =>
        [name, { defaultVoice, options: options.map(({ label, value }) => ({ label, value })) }]));
}

export function mountPoolAdmin(admin, pool, transact, secret) {
    admin.get("/trial/pools", async (_req, res) => {
        res.json((await pool.query(`SELECT id,name,capability,voices,text_models AS "textModels",base_url AS "baseUrl",models,enabled,default_model AS "defaultModel"
            FROM trial_pools ORDER BY name,id`)).rows);
    });
    admin.put("/trial/pools", async (req, res) => {
        const { id = randomUUID(), capability = "image", name, baseUrl, apiKey = "", models, enabled, defaultModel } = req.body ?? {};
        if (!["image", "audio", "text"].includes(capability) || !uuid.test(id) || typeof name !== "string" || !name.trim() || typeof apiKey !== "string" ||
            typeof enabled !== "boolean" || !Array.isArray(models) || !models.length ||
            models.some(m => typeof m !== "string" || !m.trim() || m !== m.trim()) ||
            (defaultModel && (!enabled || !models.includes(defaultModel)))) {
            throw new TrialError(400, "请检查渠道名称、模型列表和默认模型。");
        }
        const textModels = textSettings(capability, models, req.body.textModels);
        const voices = validateVoices(req.body.voices ?? {}, models, capability);
        const url = typeof baseUrl === "string" && URL.canParse(baseUrl) ? new URL(baseUrl) : null;
        if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
            throw new TrialError(400, "请填写不含凭据、查询参数或片段的 HTTP(S) 接口地址。");
        }
        const base = url.href.replace(/\/+$/, "");
        await transact(pool, async db => {
            const { rows: [old] } = await db.query("SELECT * FROM trial_pools WHERE id=$1 FOR UPDATE", [id]);
            if (old && old.capability !== capability) throw new TrialError(400, "请新建对应类型的渠道。");
            if (!apiKey.trim() && old?.base_url !== base) throw new TrialError(400, "新增渠道或修改地址时必须填写密钥。");
            const encrypted = apiKey.trim() ? seal(apiKey.trim(), keyFor(secret, id, base)) : old.encrypted_key;
            if (defaultModel) await db.query("UPDATE trial_pools SET default_model=NULL WHERE default_model IS NOT NULL AND id<>$1 AND capability=$2", [id, capability]);
            await db.query(`INSERT INTO trial_pools(id,name,base_url,encrypted_key,models,enabled,default_model,capability,voices,text_models)
                VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(id) DO UPDATE SET name=excluded.name,
                base_url=excluded.base_url,encrypted_key=excluded.encrypted_key,models=excluded.models,
                enabled=excluded.enabled,default_model=excluded.default_model,voices=excluded.voices,text_models=excluded.text_models`,
            [id, name.trim(), base, encrypted, [...new Set(models)], enabled, defaultModel || null, capability, voices, textModels]);
        });
        res.json({ id });
    });
    admin.delete("/trial/pools/:id", async (req, res) => {
        const { id } = req.params;
        if (!uuid.test(id)) throw new TrialError(400, "渠道标识无效。");
        const { rowCount } = await pool.query("DELETE FROM trial_pools WHERE id=$1", [id]);
        if (!rowCount) throw new TrialError(404, "官方渠道不存在或已删除。");
        res.json({ ok: true });
    });
}

async function audioBytes(response, limit) {
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body ?? []) {
        size += chunk.length;
        if (size > limit) throw new TrialError(413, "音频超出大小限制，未扣 token。");
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}

async function readRequest(req, limit, audio) {
    const edit = req.path.endsWith("/edits");
    if (!req.is(edit ? "multipart/form-data" : "application/json")) throw new TrialError(415, "图片请求格式不正确。");
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
        total += chunk.length;
        if (total > limit) throw new TrialError(413, "请求过大，请减少参考图或压缩后重试。");
        chunks.push(chunk);
    }
    let body, model, n;
    try {
        const bytes = Buffer.concat(chunks);
        if (edit) {
            const form = await new Response(bytes, { headers: { "content-type": req.get("content-type") } }).formData();
            if (form.getAll("model").length !== 1 || form.getAll("n").length > 1 || form.getAll("stream").some(v => v !== "false")) throw new Error();
            model = form.get("model");
            n = form.get("n") ?? "1";
            body = form;
        } else {
            const data = JSON.parse(bytes.toString());
            if (audio) {
                if (typeof data.input !== "string" || !data.input.trim() || typeof data.model !== "string" ||
                    Object.keys(data).some(key => !["model", "input", "voice", "response_format", "speed", "instructions"].includes(key))) throw new Error();
                const count = countTokens(data.input, { disallowedSpecial: new Set() });
                return { body: data, model: data.model, count };
            }
            if (data.stream && data.stream !== "false") throw new Error();
            model = data.model;
            n = data.n === undefined ? 1 : data.n;
            body = JSON.stringify(data);
        }
    } catch { throw new TrialError(400, audio ? "请检查 Speech 朗读文案和参数。" : "请使用同步 Images 生图或编辑请求。"); }
    if (typeof model !== "string" || !["string","number"].includes(typeof n) || !/^(?:[1-9]|1[0-5])$/.test(String(n))) {
        throw new TrialError(400, "请检查模型及生图张数（1–15 张）。");
    }
    return { body, model, count: Number(n) };
}

export function imageCount(result, limit) {
    if (result?.error || (result?.code !== undefined && result.code !== 0)) return 0;
    const images = result?.data ?? result?.images ?? result?.results;
    if (!Array.isArray(images)) return 0;
    return images.filter(item => {
        const url = typeof item === "string" ? item : item?.url;
        if (typeof url === "string" && /^https?:\/\//i.test(url) && URL.canParse(url)) return true;
        const data = item?.b64_json;
        if (typeof data !== "string" || !data.trim() || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return false;
        const size = Buffer.byteLength(data, "base64");
        if (size > limit) throw new TrialError(413, "生成图片超出大小限制。");
        return size > 0;
    }).length;
}

export function trialRouter(pool, settings, secret, transact) {
    const router = express.Router();
    router.use(async (req, res, next) => {
        const session = await authenticateSession(pool, req);
        res.locals.account = session.account_id;
        res.set("Cache-Control", "no-store");
        next();
    });
    router.get("/models", async (_req, res) => {
        const { rows } = await pool.query(`SELECT id,name,capability,voices,text_models AS "textModels",models,default_model AS "defaultModel" FROM trial_pools
            WHERE enabled AND (SELECT enabled FROM trial_settings) ORDER BY default_model IS NULL,name,id`);
        res.json(rows);
    });
    router.get("/balance", async (req, res) => {
        const id = req.query.request;
        if (id !== undefined && (typeof id !== "string" || !uuid.test(id))) throw new TrialError(400, "请求标识无效。");
        const [{ rows: [row] }, { rows: [setting] }] = await Promise.all([
            pool.query(`SELECT a.available,a.frozen,a.spent,a.token_balance,a.token_spent,e.tokens,e.delta
                FROM trial_accounts a LEFT JOIN trial_entries e ON e.account_id=a.account_id AND e.id=$2 AND e.kind='audio' AND e.unit='token' AND e.state='done'
                WHERE a.account_id=$1`, [res.locals.account, id]),
            pool.query("SELECT referral_enabled, referral_campaign FROM trial_settings"),
        ]);
        const referralEnabled = Boolean(setting?.referral_enabled);
        const referralCampaign = Number(setting?.referral_campaign ?? 1);
        if (!row) return res.json({ available: 0, frozen: 0, spent: 0, tokenBalance: 0, tokenSpent: 0, referralEnabled, referralCampaign });
        res.json({ available: Number(row.available), frozen: Number(row.frozen), spent: Number(row.spent),
            tokenBalance: Number(row.token_balance), tokenSpent: Number(row.token_spent), referralEnabled, referralCampaign,
            ...(row.tokens && { receipt: { tokens: row.tokens, paid: -Number(row.delta) } }) });
    });
    router.get("/transactions", async (_req, res) => res.json(await history(pool, res.locals.account)));
    mountReferralRoutes(router, pool, transact);
    router.post("/pools/:poolId/text", (req, res, next) =>
        express.json({ limit: settings.get().recordBytes })(req, res, next), async (req, res) => {
        const { poolId } = req.params;
        const id = req.get("X-Canvas-Request-Id");
        if (!uuid.test(poolId) || !uuid.test(id) || typeof req.body?.model !== "string") throw new TrialError(400, "文本请求无效。");
        await forwardText({ res, pool, transact, timeout, account: res.locals.account, id, poolId, data: req.body,
            getKey: row => unseal(row.encrypted_key, keyFor(secret, poolId, row.base_url)) });
    });
    router.post(["/pools/:poolId/v1/images/generations", "/pools/:poolId/v1/images/edits", "/pools/:poolId/v1/audio/speech"], async (req, res) => {
        const account = res.locals.account;
        const { poolId } = req.params;
        const id = req.get("X-Canvas-Request-Id");
        if (!uuid.test(poolId) || !uuid.test(id)) throw new TrialError(400, "生成请求标识无效。");
        const { assetBytes, recordBytes } = settings.get();
        const audio = /\/audio\/speech\/?$/i.test(req.path);
        const { body, model, count } = await readRequest(req, req.path.endsWith("/edits") ? assetBytes : recordBytes, audio);
        const provider = await transact(pool, async db => {
            const { rows: [row] } = await db.query(`SELECT p.* FROM trial_pools p,trial_settings s
                WHERE p.id=$1 AND p.enabled AND s.enabled AND $2=ANY(p.models) AND p.capability=$3 FOR SHARE`, [poolId, model, audio ? "audio" : "image"]);
            if (!row) throw new TrialError(403, "官方生成已暂停或模型不可用。");
            if (audio && Object.hasOwn(row.voices, model)) {
                const { options, defaultVoice } = row.voices[model];
                if (body.voice == null || body.voice === "") body.voice = defaultVoice;
                if (!options.some(item => item.value === body.voice)) {
                    throw new TrialError(400, "该音色不可用，请刷新官方渠道后重新选择。");
                }
            }
            if (audio) await startTokens(db, account, id, poolId, model, "audio", timeout, count);
            else await reserve(db, account, id, poolId, model, count, timeout);
            return row;
        });
        // 客户端断线后仍读取上游结果并结算，绝不重发已受理的请求。
        const finish = (used, reason) => audio
            ? transact(pool, db => settleTokens(db, account, id, !reason, reason))
            : settle(pool, account, id, used, reason);
        let response, bytes, used = 0, reason = "";
        try {
            const key = unseal(provider.encrypted_key, keyFor(secret, poolId, provider.base_url));
            const headers = { Authorization: "Bearer " + key };
            if (audio || typeof body === "string") headers["Content-Type"] = "application/json";
            const action = req.path.endsWith("/edits") ? "edits" : "generations";
            response = await fetch(provider.base_url + (audio ? "/audio/speech" : "/images/" + action), {
                method: "POST", headers, body: audio ? JSON.stringify(body) : body, redirect: "error", signal: AbortSignal.timeout(timeout),
            });
            bytes = audio ? await audioBytes(response, assetBytes) : Buffer.from(await response.arrayBuffer());
            if (bytes.includes(key)) throw new TrialError(502, "上游响应包含渠道凭据，已拦截。");
            if (response.ok && audio) {
                if (!bytes.length || !/^(audio\/|application\/octet-stream\b)/i.test(response.headers.get("content-type") ?? "")) {
                    throw new TrialError(502, "上游未返回有效音频。");
                }
            } else if (response.ok) {
                const actual = imageCount(JSON.parse(bytes.toString()), assetBytes);
                used = Math.min(count, actual);
                if (used !== count) reason = used ? "部分出图" : "无有效图片";
            } else reason = "上游 HTTP " + response.status;
        } catch (error) {
            const expired = error.name === "TimeoutError";
            reason = expired ? "上游超时" : "上游异常或结果无效";
            await finish(0, reason);
            if (error instanceof TrialError) throw error;
            throw new TrialError(expired ? 504 : 502, reason + (audio ? "，未扣 token。" : "，已释放预留点数。"));
        }
        const receipt = await finish(used, reason);
        if (!receipt) throw new TrialError(409, "本次请求已结束，请查看额度流水。");
        if (res.destroyed) return;
        if (audio && response.ok) {
            res.set("X-Canvas-Audio-Tokens", String(receipt.tokens));
            res.set("X-Canvas-Tokens-Paid", String(receipt.paid));
            return res.status(response.status).set("Content-Type", response.headers.get("content-type")).end(bytes);
        }
        res.status(response.status).type("application/json").end(bytes);
    });
    router.use((error, _req, res, next) => {
        if (res.headersSent) return next(error);
        if (error.type === "entity.too.large") return res.status(413).json({ error: "文本请求过大，请压缩上下文或减少图片。" });
        if (error instanceof TrialError || error instanceof AuthError) return res.status(error.status).json({ error: error.message });
        next(error);
    });
    return router;
}
