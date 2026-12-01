import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import express from "express";
import { cloudCipherBytes } from "@infinite-canvas/shared/cloud-sync";

const lifetime = "interval '72 hours'";
const credential = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const digest = (value) => createHash("sha256").update(value).digest("hex");
const token = () => randomBytes(32).toString("hex");

class SyncError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

function requireInput(condition) {
    if (!condition) throw new SyncError(400, "云同步请求格式有误。");
}

async function transact(pool, fn) {
    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        const result = await fn(client);
        await client.query("COMMIT");
        return result;
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        client.release();
    }
}

export async function initializeSync(pool) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS cloud_sync_workspaces (
            id uuid PRIMARY KEY, recovery text NOT NULL UNIQUE,
            epoch integer NOT NULL DEFAULT 1, expires_at timestamptz NOT NULL,
            purged boolean NOT NULL DEFAULT false, bytes bigint NOT NULL DEFAULT 0 CHECK (bytes >= 0)
        );
        CREATE INDEX IF NOT EXISTS cloud_sync_due ON cloud_sync_workspaces (expires_at) WHERE NOT purged;
        CREATE TABLE IF NOT EXISTS cloud_sync_devices (
            id uuid PRIMARY KEY, workspace uuid NOT NULL REFERENCES cloud_sync_workspaces,
            epoch integer NOT NULL, token text NOT NULL UNIQUE, created_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );
        CREATE INDEX IF NOT EXISTS cloud_sync_workspace_devices ON cloud_sync_devices (workspace, epoch);
        CREATE TABLE IF NOT EXISTS cloud_sync_records (
            workspace uuid NOT NULL REFERENCES cloud_sync_workspaces, slot text NOT NULL,
            revision uuid NOT NULL, cipher bytea NOT NULL, PRIMARY KEY (workspace, slot)
        );
        CREATE TABLE IF NOT EXISTS cloud_sync_assets (
            id uuid PRIMARY KEY, workspace uuid NOT NULL REFERENCES cloud_sync_workspaces,
            epoch integer NOT NULL, slot text NOT NULL, bytes bigint NOT NULL CHECK (bytes > 0),
            plaintext_bytes bigint NOT NULL CHECK (plaintext_bytes >= 0), mime text NOT NULL,
            lease_until timestamptz NOT NULL, ready boolean NOT NULL DEFAULT false,
            obsolete boolean NOT NULL DEFAULT false
        );
        CREATE UNIQUE INDEX IF NOT EXISTS cloud_sync_asset_slot ON cloud_sync_assets (workspace, epoch, slot) WHERE NOT obsolete;
        CREATE INDEX IF NOT EXISTS cloud_sync_asset_cleanup ON cloud_sync_assets (lease_until) WHERE obsolete OR NOT ready;
        CREATE TABLE IF NOT EXISTS cloud_sync_totals (
            singleton boolean PRIMARY KEY CHECK (singleton), bytes bigint NOT NULL CHECK (bytes >= 0)
        );
        INSERT INTO cloud_sync_totals VALUES (true, 0) ON CONFLICT DO NOTHING;
        CREATE TABLE IF NOT EXISTS cloud_sync_sources (source text PRIMARY KEY, minute bigint NOT NULL, count integer NOT NULL);
    `);
}

function state(row) {
    return { workspace: row.workspace ?? row.id, epoch: row.epoch, expiresAt: row.expires_at, expired: row.expired };
}

async function newDevice(db, workspace, epoch, maximum) {
    const { rows } = await db.query("SELECT count(*)::int AS count FROM cloud_sync_devices WHERE workspace = $1 AND epoch = $2", [workspace, epoch]);
    if (rows[0].count >= maximum) throw new SyncError(409, "此工作区已达到配对设备上限。");
    const id = randomUUID(), bearer = token();
    await db.query("INSERT INTO cloud_sync_devices (id, workspace, epoch, token) VALUES ($1, $2, $3, $4)", [id, workspace, epoch, digest(bearer)]);
    return { id, token: bearer };
}

async function adjust(db, config, workspace, amount) {
    if (amount === 0) return;
    const result = await db.query("UPDATE cloud_sync_totals SET bytes = bytes + $1::bigint WHERE ($1::bigint <= 0 OR bytes + $1::bigint <= $2::bigint)", [amount, config.totalBytes]);
    if (!result.rowCount) throw new SyncError(507, "全站云存储已达上限，请稍后重试。");
    if (workspace) {
        const local = await db.query("UPDATE cloud_sync_workspaces SET bytes = bytes + $2::bigint WHERE id = $1 AND ($2::bigint <= 0 OR bytes + $2::bigint <= $3::bigint)", [workspace, amount, config.workspaceBytes]);
        if (!local.rowCount) throw new SyncError(507, "工作区云存储已达上限。");
    }
}

async function touch(db, id) {
    const result = await db.query(`UPDATE cloud_sync_workspaces SET expires_at = clock_timestamp() + ${lifetime}
        WHERE id = $1 AND expires_at > clock_timestamp()`, [id]);
    if (!result.rowCount) throw new SyncError(410, "云副本已经过期，请从仍保有数据的设备手动恢复。");
}

async function expire(db, config, id) {
    const result = await db.query("DELETE FROM cloud_sync_records WHERE workspace = $1 RETURNING octet_length(cipher) AS bytes", [id]);
    await adjust(db, config, null, -result.rows.reduce((sum, row) => sum + row.bytes, 0));
    await db.query("UPDATE cloud_sync_assets SET obsolete = true WHERE workspace = $1 AND NOT obsolete", [id]);
    await db.query("UPDATE cloud_sync_workspaces SET bytes = 0, purged = true WHERE id = $1", [id]);
}

function objectKey(row) {
    return `${row.workspace}/${row.epoch}/${row.id}`;
}

function secondsRemaining(row, config) {
    const seconds = Math.min(config.linkSeconds, Math.floor((row.expires_at.getTime() - Date.now()) / 1000));
    if (seconds < 1) throw new SyncError(410, "云副本已经过期，请从仍保有数据的设备手动恢复。");
    return seconds;
}

async function authorize(db, req, mode) {
    const input = /^Bearer ([0-9a-f]{64})$/.exec(req.get("authorization") ?? "")?.[1];
    if (!input) throw new SyncError(401, "请配对此设备。");
    const { rows } = await db.query(`SELECT d.id, d.workspace, d.epoch AS device_epoch, w.epoch, w.expires_at, w.purged,
            w.expires_at <= clock_timestamp() AS expired
        FROM cloud_sync_devices d JOIN cloud_sync_workspaces w ON w.id = d.workspace
        WHERE d.token = $1 FOR ${mode === "write" || mode === "restore" ? "UPDATE" : "SHARE"} OF w`, [digest(input)]);
    const row = rows[0];
    if (!row) throw new SyncError(401, "此设备已断开配对。");
    if (mode !== "status") {
        if (req.get("x-canvas-epoch") !== String(row.epoch) || row.device_epoch !== row.epoch) throw new SyncError(409, "工作区代际已变化，旧同步队列不能写入。");
        if (row.expired && mode !== "restore") throw new SyncError(410, "云副本已经过期，请从仍保有数据的设备手动恢复。");
    }
    return row;
}

export function serveSync(app, pool, config, secret) {
    const router = express.Router();
    app.use("/v1/sync", router);
    router.get("/availability", (_req, res) => res.json({ enabled: config !== null }));
    if (!config) return;
    router.use(async (req, res, next) => {
        const source = createHmac("sha256", secret).update(`sync:${req.ip}`).digest("hex");
        const { rowCount } = await pool.query(`
            INSERT INTO cloud_sync_sources VALUES ($1, floor(extract(epoch from clock_timestamp())/60), 1)
            ON CONFLICT (source) DO UPDATE SET minute = EXCLUDED.minute,
                count = CASE WHEN cloud_sync_sources.minute < EXCLUDED.minute THEN 1 ELSE cloud_sync_sources.count + 1 END
            WHERE cloud_sync_sources.minute < EXCLUDED.minute OR cloud_sync_sources.count < $2
        `, [source, config.requests]);
        if (!rowCount) return void res.status(429).json({ error: "请求过于频繁，请稍后重试。" });
        next();
    });

    const json = express.json();
    const operation = (mode, fn) => async (req, res) => {
        const result = await transact(pool, async (db) => fn(db, await authorize(db, req, mode), req));
        res.json(result);
    };
    router.post("/workspaces", json, async (req, res) => {
        requireInput(credential.test(req.body?.recovery ?? ""));
        const result = await transact(pool, async (db) => {
            const id = randomUUID();
            const { rows } = await db.query(`INSERT INTO cloud_sync_workspaces (id, recovery, expires_at)
                VALUES ($1, $2, clock_timestamp() + ${lifetime}) ON CONFLICT (recovery) DO NOTHING RETURNING *`, [id, digest(req.body.recovery)]);
            if (!rows.length) throw new SyncError(409, "恢复码已用于另一工作区。");
            return { ...state(rows[0]), ...await newDevice(db, id, rows[0].epoch, config.devices) };
        });
        res.status(201).json(result);
    });
    router.post("/devices", json, async (req, res) => {
        requireInput(credential.test(req.body?.recovery ?? ""));
        const result = await transact(pool, async (db) => {
            const { rows } = await db.query(`SELECT *, expires_at <= clock_timestamp() AS expired
                FROM cloud_sync_workspaces WHERE recovery = $1 FOR UPDATE`, [digest(req.body.recovery)]);
            if (!rows.length || rows[0].expired) throw new SyncError(401, "恢复码无效或云副本已过期。");
            return { ...state(rows[0]), ...await newDevice(db, rows[0].id, rows[0].epoch, config.devices) };
        });
        res.status(201).json(result);
    });
    router.get("/status", operation("status", async (db, row) => {
        const { rows } = await db.query("SELECT id, created_at FROM cloud_sync_devices WHERE workspace = $1 AND epoch = $2 ORDER BY created_at", [row.workspace, row.epoch]);
        return { ...state(row), device: row.id, devices: rows };
    }));
    router.post("/restore", operation("restore", async (db, row) => {
        if (!row.expired) throw new SyncError(409, "云副本尚未过期。");
        if (!row.purged) await expire(db, config, row.workspace);
        const { rows } = await db.query(`UPDATE cloud_sync_workspaces SET epoch = epoch + 1,
            purged = false, expires_at = clock_timestamp() + ${lifetime} WHERE id = $1 RETURNING *`, [row.workspace]);
        await db.query("UPDATE cloud_sync_devices SET epoch = $2 WHERE id = $1", [row.id, rows[0].epoch]);
        return state(rows[0]);
    }));
    router.post("/devices/:id/revoke", operation("write", async (db, row, req) => {
        requireInput(uuid.test(req.params.id));
        await db.query("DELETE FROM cloud_sync_devices WHERE id = $1 AND workspace = $2", [req.params.id, row.workspace]);
        return { ok: true };
    }));
    router.get("/records", operation("read", async (db, row) => {
        const { rows } = await db.query("SELECT slot, revision FROM cloud_sync_records WHERE workspace = $1", [row.workspace]);
        return rows;
    }));
    router.get("/records/:slot", operation("read", async (db, row, req) => {
        const { rows } = await db.query("SELECT revision, cipher FROM cloud_sync_records WHERE workspace = $1 AND slot = $2", [row.workspace, req.params.slot]);
        if (!rows.length) throw new SyncError(404, "云端记录不存在。");
        return { revision: rows[0].revision, cipher: rows[0].cipher.toString("base64url") };
    }));
    router.put("/records/:slot", async (req, _res, next) => {
        await authorize(pool, req, "read");
        next();
    }, express.json({ limit: Math.ceil(config.recordBytes * 4 / 3) + 256 }), operation("write", async (db, row, req) => {
        const { revision, cipher } = req.body ?? {};
        const slot = req.params.slot;
        requireInput(credential.test(slot) && (revision === null || typeof revision === "string" && uuid.test(revision)) &&
            typeof cipher === "string" && /^[A-Za-z0-9_-]+$/.test(cipher));
        const encoded = Buffer.from(cipher, "base64url");
        requireInput(encoded.byteLength >= 30);
        if (encoded.byteLength > config.recordBytes) throw new SyncError(413, "加密记录超过单条大小限制。");
        const { rows } = await db.query("SELECT revision, octet_length(cipher) AS bytes FROM cloud_sync_records WHERE workspace = $1 AND slot = $2", [row.workspace, slot]);
        if ((rows[0]?.revision ?? null) !== revision) throw new SyncError(409, "云端记录已更新，请重新读取后合并。");
        await adjust(db, config, row.workspace, encoded.byteLength - (rows[0]?.bytes ?? 0));
        const updated = randomUUID();
        await db.query(`INSERT INTO cloud_sync_records VALUES ($1, $2, $3, $4)
            ON CONFLICT (workspace, slot) DO UPDATE SET revision = EXCLUDED.revision, cipher = EXCLUDED.cipher`, [row.workspace, slot, updated, encoded]);
        await touch(db, row.workspace);
        return { revision: updated };
    }));
    router.get("/assets/:slot", operation("read", async (db, row, req) => {
        const { rows } = await db.query("SELECT * FROM cloud_sync_assets WHERE workspace = $1 AND epoch = $2 AND slot = $3 AND ready AND NOT obsolete", [row.workspace, row.epoch, req.params.slot]);
        if (!rows.length) throw new SyncError(404, "云端素材不存在。");
        const asset = rows[0];
        return { url: await config.link(objectKey(asset), "GET", secondsRemaining(row, config)), bytes: Number(asset.plaintext_bytes), mime: asset.mime };
    }));
    router.post("/assets/:slot", json, operation("write", async (db, row, req) => {
        const { bytes, plaintextBytes, mime } = req.body ?? {};
        const slot = req.params.slot;
        requireInput(credential.test(slot) && Number.isSafeInteger(bytes) && Number.isSafeInteger(plaintextBytes) && plaintextBytes >= 0 && bytes === cloudCipherBytes(plaintextBytes) &&
            typeof mime === "string" && mime.length <= 255 && /^[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+$/.test(mime));
        if (plaintextBytes > config.assetBytes || bytes > config.workspaceBytes) throw new SyncError(413, "素材超过单文件大小限制。");
        const query = [row.workspace, row.epoch, slot];
        const { rows } = await db.query("SELECT * FROM cloud_sync_assets WHERE workspace = $1 AND epoch = $2 AND slot = $3 AND NOT obsolete", query);
        const asset = rows[0];
        if (asset) {
            if (asset.bytes !== String(bytes) || asset.mime !== mime) throw new SyncError(409, "云端已使用此素材标识保存了不同文件。");
            if (asset.ready) return { ready: true };
            const remaining = Math.floor((asset.lease_until.getTime() - Date.now()) / 1000);
            if (remaining < 1) throw new SyncError(409, "上次上传凭证已过期，清理后可重试。");
            return { id: asset.id, url: await config.link(objectKey(asset), "PUT", Math.min(remaining, secondsRemaining(row, config)), bytes) };
        }
        await adjust(db, config, row.workspace, bytes);
        const ttl = secondsRemaining(row, config);
        const id = randomUUID();
        await db.query(`INSERT INTO cloud_sync_assets (id, workspace, epoch, slot, bytes, plaintext_bytes, mime, lease_until)
            VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp() + $8 * interval '1 second')`, [id, ...query, bytes, plaintextBytes, mime, ttl]);
        return { id, url: await config.link(objectKey({ ...row, id }), "PUT", ttl, bytes) };
    }));
    router.post("/uploads/:id/commit", operation("write", async (db, row, req) => {
        requireInput(uuid.test(req.params.id));
        const { rows } = await db.query("SELECT * FROM cloud_sync_assets WHERE workspace = $1 AND epoch = $2 AND id = $3 AND NOT obsolete", [row.workspace, row.epoch, req.params.id]);
        if (!rows.length) throw new SyncError(404, "上传凭证已失效。");
        if (rows[0].ready) return { ready: true };
        if (await config.size(objectKey(rows[0])) !== String(rows[0].bytes)) throw new SyncError(409, "对象尚未上传完成或大小不符。");
        await db.query("UPDATE cloud_sync_assets SET ready = true WHERE id = $1", [req.params.id]);
        await touch(db, row.workspace);
        return { ready: true };
    }));
    router.use((error, _req, res, next) => {
        if (!(error instanceof SyncError)) return next(error);
        res.status(error.status).json({ error: error.message });
    });
}

export async function sweepSync(pool, config) {
    await pool.query("DELETE FROM cloud_sync_sources WHERE minute < floor(extract(epoch from clock_timestamp())/60)");
    for (;;) {
        const expired = await transact(pool, async (db) => {
            const { rows } = await db.query("SELECT id FROM cloud_sync_workspaces WHERE NOT purged AND expires_at <= clock_timestamp() ORDER BY expires_at LIMIT 1 FOR UPDATE SKIP LOCKED");
            if (!rows.length) return false;
            await expire(db, config, rows[0].id);
            return true;
        });
        if (!expired) break;
    }
    let cursor = null;
    for (;;) {
        const { rows } = await pool.query(`SELECT id, workspace FROM cloud_sync_assets
            WHERE lease_until <= clock_timestamp() AND (obsolete OR NOT ready) AND ($1::uuid IS NULL OR id > $1)
            ORDER BY id LIMIT 256`, [cursor]);
        if (!rows.length) break;
        for (const { id, workspace } of rows) {
            await transact(pool, async (db) => {
                const locked = await db.query("SELECT epoch, purged FROM cloud_sync_workspaces WHERE id = $1 FOR UPDATE SKIP LOCKED", [workspace]);
                if (!locked.rows.length) return;
                const result = await db.query("SELECT * FROM cloud_sync_assets WHERE id = $1 AND lease_until <= clock_timestamp() AND (obsolete OR NOT ready) FOR UPDATE", [id]);
                const asset = result.rows[0];
                if (!asset) return;
                await config.remove(objectKey(asset));
                const current = locked.rows[0];
                await adjust(db, config, current.epoch === asset.epoch && !current.purged ? workspace : null, -Number(asset.bytes));
                await db.query("DELETE FROM cloud_sync_assets WHERE id = $1", [id]);
            }).catch(() => console.error("云端协同对象清理失败，将在后续重试。"));
            cursor = id;
        }
    }
}
