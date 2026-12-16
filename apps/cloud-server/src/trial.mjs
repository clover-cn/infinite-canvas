import express from "express";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { authenticateSession, AuthError } from "./auth.mjs";
import { history, reserve, settle, TrialError } from "./credits.mjs";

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

export function mountPoolAdmin(admin, pool, transact, secret) {
    admin.get("/trial/pools", async (_req, res) => {
        res.json((await pool.query(`SELECT id,name,base_url AS "baseUrl",models,enabled,default_model AS "defaultModel"
            FROM trial_pools ORDER BY name,id`)).rows);
    });
    admin.put("/trial/pools", async (req, res) => {
        const { id = randomUUID(), name, baseUrl, apiKey = "", models, enabled, defaultModel } = req.body ?? {};
        if (!uuid.test(id) || typeof name !== "string" || !name.trim() || typeof apiKey !== "string" ||
            typeof enabled !== "boolean" || !Array.isArray(models) || !models.length ||
            models.some(m => typeof m !== "string" || !m.trim() || m !== m.trim()) ||
            (defaultModel && (!enabled || !models.includes(defaultModel)))) {
            throw new TrialError(400, "请检查渠道名称、模型列表和默认模型。");
        }
        const url = typeof baseUrl === "string" && URL.canParse(baseUrl) ? new URL(baseUrl) : null;
        if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
            throw new TrialError(400, "请填写不含凭据、查询参数或片段的 HTTP(S) 接口地址。");
        }
        const base = url.href.replace(/\/+$/, "");
        await transact(pool, async db => {
            const { rows: [old] } = await db.query("SELECT * FROM trial_pools WHERE id=$1 FOR UPDATE", [id]);
            if (!apiKey.trim() && old?.base_url !== base) throw new TrialError(400, "新增渠道或修改地址时必须填写密钥。");
            const encrypted = apiKey.trim() ? seal(apiKey.trim(), keyFor(secret, id, base)) : old.encrypted_key;
            if (defaultModel) await db.query("UPDATE trial_pools SET default_model=NULL WHERE default_model IS NOT NULL AND id<>$1", [id]);
            await db.query(`INSERT INTO trial_pools(id,name,base_url,encrypted_key,models,enabled,default_model)
                VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(id) DO UPDATE SET name=excluded.name,
                base_url=excluded.base_url,encrypted_key=excluded.encrypted_key,models=excluded.models,
                enabled=excluded.enabled,default_model=excluded.default_model`,
            [id, name.trim(), base, encrypted, [...new Set(models)], enabled, defaultModel || null]);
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

async function readRequest(req, limit) {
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
            if (data.stream && data.stream !== "false") throw new Error();
            model = data.model;
            n = data.n === undefined ? 1 : data.n;
            body = JSON.stringify(data);
        }
    } catch { throw new TrialError(400, "请使用同步 Images 生图或编辑请求。"); }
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
        const { rows } = await pool.query(`SELECT id,name,models,default_model AS "defaultModel" FROM trial_pools
            WHERE enabled AND (SELECT enabled FROM trial_settings) ORDER BY default_model IS NULL,name,id`);
        res.json(rows);
    });
    router.get("/balance", async (_req, res) => {
        const { rows: [row] } = await pool.query("SELECT available,frozen,spent FROM trial_accounts WHERE account_id=$1", [res.locals.account]);
        res.json({ available: Number(row?.available ?? 0), frozen: Number(row?.frozen ?? 0), spent: Number(row?.spent ?? 0) });
    });
    router.get("/transactions", async (_req, res) => res.json(await history(pool, res.locals.account)));
    router.post(["/pools/:poolId/v1/images/generations", "/pools/:poolId/v1/images/edits"], async (req, res) => {
        const account = res.locals.account;
        const { poolId } = req.params;
        const id = req.get("X-Canvas-Request-Id");
        if (!uuid.test(poolId) || !uuid.test(id)) throw new TrialError(400, "生成请求标识无效。");
        const { assetBytes, recordBytes } = settings.get();
        const { body, model, count } = await readRequest(req, req.path.endsWith("/edits") ? assetBytes : recordBytes);
        const provider = await transact(pool, async db => {
            const { rows: [row] } = await db.query(`SELECT p.* FROM trial_pools p,trial_settings s
                WHERE p.id=$1 AND p.enabled AND s.enabled AND $2=ANY(p.models) FOR SHARE`, [poolId, model]);
            if (!row) throw new TrialError(403, "官方生成已暂停或模型不可用。");
            await reserve(db, account, id, poolId, model, count, timeout);
            return row;
        });
        // 客户端断线后仍读取上游结果并结算，绝不重发已受理的请求。
        let response, bytes, used = 0, reason = "";
        try {
            const key = unseal(provider.encrypted_key, keyFor(secret, poolId, provider.base_url));
            const headers = { Authorization: "Bearer " + key };
            if (typeof body === "string") headers["Content-Type"] = "application/json";
            const action = req.path.endsWith("/edits") ? "edits" : "generations";
            response = await fetch(provider.base_url + "/images/" + action, {
                method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(timeout),
            });
            bytes = Buffer.from(await response.arrayBuffer());
            if (bytes.includes(key)) throw new TrialError(502, "上游响应包含渠道凭据，已拦截。");
            if (response.ok) {
                const actual = imageCount(JSON.parse(bytes.toString()), assetBytes);
                used = Math.min(count, actual);
                if (used !== count) reason = used ? "部分出图" : "无有效图片";
            } else reason = "上游 HTTP " + response.status;
        } catch (error) {
            const expired = error.name === "TimeoutError";
            reason = expired ? "上游超时" : "上游异常或结果无效";
            await settle(pool, account, id, 0, reason);
            if (error instanceof TrialError) throw error;
            throw new TrialError(expired ? 504 : 502, reason + "，已释放预留点数。");
        }
        if (!await settle(pool, account, id, used, reason)) throw new TrialError(409, "本次请求已结束，请查看体验点流水。");
        if (!res.destroyed) res.status(response.status).type("application/json").end(bytes);
    });
    router.use((error, _req, res, next) => {
        if (error instanceof TrialError || error instanceof AuthError) return res.status(error.status).json({ error: error.message });
        next(error);
    });
    return router;
}
