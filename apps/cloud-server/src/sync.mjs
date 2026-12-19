import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import express from "express";
import {
    CLOUD_INVITE_TTL_SECONDS,
    CLOUD_REGISTRATION_INVITE_PREFIX,
    CLOUD_REGISTRATION_INVITE_TTL_SECONDS,
    cloudCipherBytes,
    cloudWorkspaceNameSchema,
} from "@infinite-canvas/shared/cloud-sync";
import { peerOptions } from "./peer.mjs";
import { trialRouter } from "./trial.mjs";
import { mountCaptureRelay } from "./capture.mjs";
import { AuthError, authenticateSession, initializeAuth, mountAuthRoutes, sweepAuth } from "./auth.mjs";
import { cloudErrorFields, cloudLog } from "./logger.mjs";

const credential = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const wrappedKeyPattern = /^[A-Za-z0-9_-]{32,16384}$/;
const inviteTokenPattern = /^[A-Za-z0-9_-]{32,128}$/;
const digest = (value) => createHash("sha256").update(value).digest("hex");
const randomUrlToken = () => randomBytes(32).toString("base64url");
const sseHeartbeatMs = 25_000;

class SyncError extends Error {
    constructor(status, message, code) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

function requireInput(condition, message = "云同步请求格式有误。") {
    if (!condition) throw new SyncError(400, message);
}

export async function transact(pool, fn) {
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

/** 维护云端协同的 SSE 实时订阅连接，并通过 PostgreSQL LISTEN/NOTIFY 支持多实例事件同步。 */
export class SyncEventHub {
    #instanceId = randomUUID();
    #workspaces = new Map();
    #all = new Set();
    #waitingForDrain = new WeakSet();
    #listenerClient;
    #reconnectTimer;
    #closed = false;

    constructor(pool, onSettingsChange) {
        this.pool = pool;
        this.onSettingsChange = onSettingsChange;
    }

    async start() {
        await this.#connectListener();
    }

    async #connectListener() {
        if (this.#closed) return;
        let client;
        try {
            client = await this.pool.connect();
            if (this.#closed) return client.release(true);
            this.#listenerClient = client;
            client.on("notification", (msg) => {
                if (msg.channel !== "cloud_sync_events" || !msg.payload) return;
                try {
                    const event = JSON.parse(msg.payload);
                    if (event.origin === this.#instanceId) return;
                    if (event.type === "settings") {
                        void this.onSettingsChange?.().catch((error) => {
                            cloudLog("warn", "同步跨实例云端配置失败", cloudErrorFields(error));
                        });
                    } else {
                        this.#deliver(event);
                    }
                } catch { /* 忽略格式异常的通知 */ }
            });
            client.on("error", (error) => {
                if (this.#listenerClient !== client) return;
                cloudLog("warn", "云端同步数据库通知连接异常", cloudErrorFields(error));
                this.#cleanupListener();
                if (!this.#closed) this.#scheduleReconnect();
            });
            client.on("end", () => {
                if (this.#listenerClient !== client) return;
                cloudLog("warn", "云端同步数据库通知连接已结束");
                this.#cleanupListener();
                if (!this.#closed) this.#scheduleReconnect();
            });
            await client.query("LISTEN cloud_sync_events");
            if (this.#listenerClient !== client) return;
            // 监听中断期间的通知无法重放。先恢复配置，再让已有连接重新鉴权并对账。
            await this.onSettingsChange?.();
            if (this.#listenerClient !== client) return;
            for (const entry of [...this.#all]) this.#end(entry, "listener_restored");
            cloudLog("info", "云端同步数据库通知已连接");
        } catch (error) {
            if (client && this.#listenerClient !== client) return;
            if (!this.#closed) cloudLog("warn", "云端同步数据库通知订阅失败", cloudErrorFields(error));
            this.#cleanupListener();
            if (!this.#closed) this.#scheduleReconnect();
        }
    }

    #cleanupListener() {
        const client = this.#listenerClient;
        this.#listenerClient = undefined;
        if (client) {
            try { client.release(true); } catch { /* 忽略释放异常 */ }
        }
    }

    #scheduleReconnect() {
        if (this.#reconnectTimer || this.#closed) return;
        this.#reconnectTimer = setTimeout(() => {
            this.#reconnectTimer = undefined;
            void this.#connectListener();
        }, 3000);
    }

    connectionCount(workspace) {
        return workspace ? this.#workspaces.get(workspace)?.size ?? 0 : this.#all.size;
    }

    // 与 SSE 实例同生共灭，不经 pg_notify 广播设备身份、候选地址或协商密文。
    #peers(entry) {
        return [...(this.#workspaces.get(entry.workspace) ?? [])].filter(other =>
            other.peer && other.accountId === entry.accountId && other.sessionId !== entry.sessionId &&
            other.epoch === entry.epoch && other.generation === entry.generation &&
            other.expires > Date.now() && !other.res.destroyed && !other.res.writableEnded);
    }

    #leave(entry) {
        if (!entry.peer) return;
        for (const other of this.#peers(entry)) this.#send(other.res, { type: "peer-left", id: entry.peer });
        entry.peer = undefined;
    }

    direct(session, workspace, body) {
        const { device, from, to, cipher, leave } = body ?? {};
        requireInput(uuid.test(device) && uuid.test(from));
        const group = [...(this.#workspaces.get(workspace.id) ?? [])];
        const entry = group.find(e => e.device === device && e.sessionId === session.session_id &&
            e.accountId === session.account_id && e.epoch === workspace.epoch && e.generation === workspace.reset_generation &&
            !e.res.destroyed && !e.res.writableEnded);
        if (!entry) throw new SyncError(409, "工作区事件连接已更新。");
        if (leave === true) {
            if (entry.peer === from) this.#leave(entry);
            return {};
        }
        if (to === undefined && cipher === undefined) {
            requireInput(!group.some(e => e !== entry && e.peer === from));
            this.#leave(entry);
            entry.peer = from;
            return { peers: this.#peers(entry).map(e => e.peer) };
        }
        requireInput(entry.peer === from && uuid.test(to) && typeof cipher === "string" && /^[A-Za-z0-9_-]+$/.test(cipher));
        const other = this.#peers(entry).find(e => e.peer === to);
        if (!other) throw new SyncError(409, "对端不在线。");
        this.#send(other.res, { type: "peer-signal", signal: { from, to, cipher } });
        return {};
    }

    attach(entry) {
        this.#all.add(entry);
        let group = this.#workspaces.get(entry.workspace);
        if (!group) {
            group = new Set();
            this.#workspaces.set(entry.workspace, group);
        }
        group.add(entry);
        const timer = setInterval(() => {
            if (entry.expires <= Date.now()) {
                this.#leave(entry);
                this.#end(entry, "expired");
                return;
            }
            if (entry.res.writableEnded || entry.res.destroyed || entry.res.writableNeedDrain) return;
            entry.heartbeatsWritten++;
            entry.lastHeartbeatAt = performance.now();
            if (!entry.res.write(": ping\n\n")) entry.heartbeatBackpressure++;
        }, sseHeartbeatMs);
        return () => {
            clearInterval(timer);
            this.#leave(entry);
            this.#all.delete(entry);
            group.delete(entry);
            if (!group.size) this.#workspaces.delete(entry.workspace);
        };
    }

    #send(res, payload) {
        if (res.writableEnded || res.destroyed) return;
        // 记录与素材事件都会触发清单对账，积压时保留一次唤醒。撤权、清空等控制事件照常发送。
        if (res.writableNeedDrain && (payload.type === "record" || payload.type === "asset")) {
            if (this.#waitingForDrain.has(res)) return;
            this.#waitingForDrain.add(res);
            res.once("drain", () => {
                this.#waitingForDrain.delete(res);
                this.#send(res, payload);
            });
            return;
        }
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
    }

    #end(entry, reason) {
        if (entry.res.writableEnded || entry.res.destroyed) return;
        this.#leave(entry);
        entry.closeReason ??= reason;
        entry.res.end();
    }

    #deliver(event) {
        if (event.type === "disabled") {
            for (const entry of [...this.#all]) {
                this.#send(entry.res, { type: "disabled" });
                this.#end(entry, "disabled");
            }
            return;
        }
        if (event.type === "session_revoked") {
            for (const entry of [...this.#all]) {
                if (entry.sessionId === event.sessionId) {
                    this.#send(entry.res, { type: "session_revoked" });
                    this.#end(entry, "session_revoked");
                }
            }
            return;
        }
        if (event.type === "account_revoked") {
            for (const entry of [...this.#all]) {
                if (entry.accountId === event.accountId) {
                    this.#send(entry.res, { type: "session_revoked" });
                    this.#end(entry, "account_revoked");
                }
            }
            return;
        }
        const group = this.#workspaces.get(event.workspace);
        if (!group) return;
        for (const entry of [...group]) {
            if (["member_revoked", "cleared", "key_rotated"].includes(event.type)) this.#leave(entry);
            if (event.type === "member_revoked") {
                if (entry.accountId === event.accountId) {
                    this.#send(entry.res, { type: "revoked" });
                    this.#end(entry, "member_revoked");
                } else {
                    this.#send(entry.res, { type: "key_rotated", epoch: event.epoch });
                }
                continue;
            }
            if (event.type === "deleted") {
                this.#send(entry.res, { type: "deleted" });
                this.#end(entry, "deleted");
                continue;
            }
            this.#send(entry.res, event);
        }
    }

    /** 跨实例的数据通知与记录一起提交，事务回滚时不会发送。 */
    notify(db, event) {
        const payload = JSON.stringify({ ...event, origin: this.#instanceId });
        return db.query("SELECT pg_notify('cloud_sync_events', $1)", [payload]);
    }

    publishLocal(event) {
        this.#deliver(event);
    }

    publish(event) {
        this.#deliver(event);
        void this.notify(this.pool, event).catch((error) => {
            cloudLog("warn", "发送跨实例云端同步通知失败", { type: event.type, ...cloudErrorFields(error) });
        });
    }

    disconnectSession(sessionId) {
        this.publish({ type: "session_revoked", sessionId });
    }

    disconnectAccount(accountId) {
        this.publish({ type: "account_revoked", accountId });
    }

    notifyDisabled() {
        this.#deliver({ type: "disabled" });
    }

    close() {
        this.#closed = true;
        if (this.#reconnectTimer) {
            clearTimeout(this.#reconnectTimer);
            this.#reconnectTimer = undefined;
        }
        this.#cleanupListener();
        for (const entry of [...this.#all]) {
            this.#end(entry, "shutdown");
        }
        this.#all.clear();
        this.#workspaces.clear();
    }
}

export async function initializeSync(pool) {
    await initializeAuth(pool);
    await pool.query(`
        CREATE TABLE IF NOT EXISTS cloud_workspaces (
            id uuid PRIMARY KEY,
            kind text NOT NULL CHECK (kind IN ('personal', 'shared')),
            name text NOT NULL,
            owner_id uuid NOT NULL REFERENCES cloud_accounts ON DELETE CASCADE,
            epoch integer NOT NULL DEFAULT 1 CHECK (epoch >= 1),
            bytes bigint NOT NULL DEFAULT 0 CHECK (bytes >= 0),
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );
        ALTER TABLE cloud_workspaces ADD COLUMN IF NOT EXISTS reset_generation integer NOT NULL DEFAULT 0 CHECK (reset_generation >= 0);
        CREATE UNIQUE INDEX IF NOT EXISTS cloud_workspaces_personal_owner
            ON cloud_workspaces (owner_id) WHERE kind = 'personal';
        CREATE TABLE IF NOT EXISTS cloud_workspace_members (
            workspace_id uuid NOT NULL REFERENCES cloud_workspaces ON DELETE CASCADE,
            account_id uuid NOT NULL REFERENCES cloud_accounts ON DELETE CASCADE,
            role text NOT NULL CHECK (role IN ('owner', 'editor')),
            joined_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            PRIMARY KEY (workspace_id, account_id)
        );
        CREATE INDEX IF NOT EXISTS cloud_workspace_members_account ON cloud_workspace_members (account_id);
        CREATE TABLE IF NOT EXISTS cloud_workspace_member_keys (
            workspace_id uuid NOT NULL,
            account_id uuid NOT NULL,
            epoch integer NOT NULL CHECK (epoch >= 1),
            wrapped_key text NOT NULL,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            PRIMARY KEY (workspace_id, account_id, epoch),
            FOREIGN KEY (workspace_id, account_id) REFERENCES cloud_workspace_members (workspace_id, account_id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS cloud_workspace_invites (
            id uuid PRIMARY KEY,
            workspace_id uuid NOT NULL REFERENCES cloud_workspaces ON DELETE CASCADE,
            created_by uuid NOT NULL REFERENCES cloud_accounts ON DELETE CASCADE,
            token_hash text NOT NULL UNIQUE,
            encrypted_bundle text NOT NULL,
            expires_at timestamptz NOT NULL,
            claimed_by uuid REFERENCES cloud_accounts ON DELETE SET NULL,
            claimed_at timestamptz,
            redeemed_at timestamptz,
            revoked_at timestamptz,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp()
        );
        CREATE INDEX IF NOT EXISTS cloud_workspace_invites_workspace ON cloud_workspace_invites (workspace_id, expires_at);
        CREATE TABLE IF NOT EXISTS cloud_workspace_records (
            workspace_id uuid NOT NULL REFERENCES cloud_workspaces ON DELETE CASCADE,
            slot text NOT NULL,
            key_epoch integer NOT NULL DEFAULT 1,
            revision uuid NOT NULL,
            cipher bytea NOT NULL,
            updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            PRIMARY KEY (workspace_id, slot)
        );
        CREATE TABLE IF NOT EXISTS cloud_workspace_assets (
            id uuid PRIMARY KEY,
            workspace_id uuid REFERENCES cloud_workspaces ON DELETE SET NULL,
            storage_workspace_id uuid NOT NULL,
            epoch integer NOT NULL CHECK (epoch >= 1),
            slot text NOT NULL,
            bytes bigint NOT NULL CHECK (bytes > 0),
            plaintext_bytes bigint NOT NULL CHECK (plaintext_bytes >= 0),
            mime text NOT NULL,
            lease_until timestamptz NOT NULL,
            ready boolean NOT NULL DEFAULT false,
            obsolete boolean NOT NULL DEFAULT false,
            counted_in_workspace boolean NOT NULL DEFAULT true
        );
        CREATE UNIQUE INDEX IF NOT EXISTS cloud_workspace_asset_slot
            ON cloud_workspace_assets (workspace_id, epoch, slot) WHERE NOT obsolete AND workspace_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS cloud_workspace_asset_lookup
            ON cloud_workspace_assets (workspace_id, slot, epoch DESC) WHERE ready AND NOT obsolete AND workspace_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS cloud_workspace_asset_cleanup
            ON cloud_workspace_assets (lease_until) WHERE obsolete OR NOT ready;
        CREATE TABLE IF NOT EXISTS cloud_sync_totals (
            singleton boolean PRIMARY KEY CHECK (singleton),
            bytes bigint NOT NULL CHECK (bytes >= 0)
        );
        INSERT INTO cloud_sync_totals VALUES (true, 0) ON CONFLICT DO NOTHING;
        CREATE TABLE IF NOT EXISTS cloud_sync_sources (
            source text PRIMARY KEY,
            minute bigint NOT NULL,
            count integer NOT NULL
        );
    `);
}

async function adjust(db, limits, workspaceId, amount) {
    if (amount === 0) return;
    const total = await db.query(
        "UPDATE cloud_sync_totals SET bytes = GREATEST(0, bytes + $1::bigint) WHERE ($1::bigint <= 0 OR bytes + $1::bigint <= $2::bigint)",
        [amount, limits.totalBytes],
    );
    if (!total.rowCount) throw new SyncError(507, "全站云存储已达上限，修改已保存到本机，请稍后重试。", "SITE_QUOTA_EXCEEDED");
    if (workspaceId) {
        const local = await db.query(
            `UPDATE cloud_workspaces w
             SET bytes = GREATEST(0, w.bytes + $2::bigint)
             FROM cloud_accounts a
             WHERE w.id = $1 AND a.id = w.owner_id
               AND ($2::bigint <= 0 OR w.bytes + $2::bigint <= COALESCE(a.workspace_bytes_override, $3::bigint))`,
            [workspaceId, amount, limits.workspaceBytes],
        );
        if (!local.rowCount) throw new SyncError(507, "工作区云存储已达上限，修改已保存到本机，请清理部分画布或素材后重试。", "WORKSPACE_QUOTA_EXCEEDED");
    }
}

function objectKey(row) {
    return `${row.storage_workspace_id}/${row.epoch}/${row.id}`;
}

async function authorizeMember(db, req, workspaceId, mode, defaultWorkspaceBytes) {
    requireInput(uuid.test(workspaceId), "工作区标识无效。");
    const session = await authenticateSession(db, req);
    const lock = mode === "write" || mode === "owner" ? "FOR UPDATE OF w" : "FOR SHARE OF w";
    const { rows } = await db.query(
        `SELECT w.id, w.kind, w.name, w.owner_id, w.epoch, w.reset_generation, w.bytes, w.updated_at, m.role,
                COALESCE(owner.workspace_bytes_override, $3::bigint) AS quota_bytes
         FROM cloud_workspaces w
         JOIN cloud_accounts owner ON owner.id = w.owner_id
         JOIN cloud_workspace_members m ON m.workspace_id = w.id AND m.account_id = $2
         WHERE w.id = $1 ${lock}`,
        [workspaceId, session.account_id, defaultWorkspaceBytes],
    );
    const workspace = rows[0];
    if (!workspace) throw new SyncError(403, "您不是该工作区的有效成员或工作区已移除。");
    if (mode === "owner" && workspace.role !== "owner") {
        throw new SyncError(403, "仅工作区所有者可以执行此操作。");
    }
    const generation = req.get("x-canvas-reset-generation");
    if ((mode === "write" || generation !== undefined) && (generation ?? "0") !== String(workspace.reset_generation)) {
        const error = new SyncError(409, "云副本已清空，自动同步已暂停。请确认后重新连接。", "WORKSPACE_RESET");
        error.resetGeneration = workspace.reset_generation;
        throw error;
    }
    if (mode === "write") {
        if (req.get("x-canvas-epoch") !== String(workspace.epoch)) {
            throw new SyncError(409, "工作区密钥已轮换，请刷新工作区密钥后继续同步。", "KEY_EPOCH_CHANGED");
        }
    }
    return { session, workspace };
}

async function readWorkspaceDetail(db, workspace, accountId) {
    const [membersResult, keysResult, invitesResult] = await Promise.all([
        db.query(
            `SELECT m.account_id, a.display_name AS username, a.public_key, m.role, m.joined_at
             FROM cloud_workspace_members m
             JOIN cloud_accounts a ON a.id = m.account_id
             WHERE m.workspace_id = $1
             ORDER BY CASE WHEN m.role = 'owner' THEN 0 ELSE 1 END, m.joined_at`,
            [workspace.id],
        ),
        db.query(
            `SELECT epoch, wrapped_key
             FROM cloud_workspace_member_keys
             WHERE workspace_id = $1 AND account_id = $2
             ORDER BY epoch`,
            [workspace.id, accountId],
        ),
        workspace.role === "owner" && workspace.kind === "shared"
            ? db.query(
                `SELECT i.id, i.expires_at, i.created_at, a.display_name AS claimed_by
                 FROM cloud_workspace_invites i
                 LEFT JOIN cloud_accounts a ON a.id = i.claimed_by
                 WHERE i.workspace_id = $1
                   AND i.redeemed_at IS NULL
                   AND i.revoked_at IS NULL
                   AND i.expires_at > clock_timestamp()
                 ORDER BY i.created_at DESC`,
                [workspace.id],
            )
            : Promise.resolve({ rows: [] }),
    ]);
    return {
        id: workspace.id,
        kind: workspace.kind,
        name: workspace.name,
        role: workspace.role,
        epoch: workspace.epoch,
        resetGeneration: workspace.reset_generation,
        bytes: Number(workspace.bytes),
        quotaBytes: workspace.quota_bytes !== undefined ? Number(workspace.quota_bytes) : undefined,
        memberCount: membersResult.rows.length,
        updatedAt: workspace.updated_at instanceof Date ? workspace.updated_at.toISOString() : String(workspace.updated_at),
        members: membersResult.rows.map((row) => ({
            accountId: row.account_id,
            username: row.username,
            publicKey: row.public_key,
            role: row.role,
            joinedAt: row.joined_at instanceof Date ? row.joined_at.toISOString() : String(row.joined_at),
        })),
        invites: invitesResult.rows.map((row) => ({
            id: row.id,
            expiresAt: row.expires_at instanceof Date ? row.expires_at.toISOString() : String(row.expires_at),
            createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
            claimedBy: row.claimed_by ?? null,
        })),
        keys: keysResult.rows.map((row) => ({
            epoch: row.epoch,
            wrappedKey: row.wrapped_key,
        })),
    };
}

export async function readSyncStats(pool, hub) {
    const [totals, accounts, workspaces, members, assets] = await Promise.all([
        pool.query("SELECT bytes FROM cloud_sync_totals WHERE singleton = true"),
        pool.query("SELECT count(*)::int AS count FROM cloud_accounts"),
        pool.query("SELECT count(*)::int AS total, count(*) FILTER (WHERE kind = 'shared')::int AS shared FROM cloud_workspaces"),
        pool.query("SELECT count(*)::int AS count FROM cloud_workspace_members"),
        pool.query("SELECT count(*)::int AS count FROM cloud_workspace_assets WHERE ready AND NOT obsolete"),
    ]);
    return {
        totalBytes: Number(totals.rows[0]?.bytes ?? 0),
        accounts: accounts.rows[0]?.count ?? 0,
        workspaces: workspaces.rows[0]?.total ?? 0,
        sharedWorkspaces: workspaces.rows[0]?.shared ?? 0,
        members: members.rows[0]?.count ?? 0,
        assets: assets.rows[0]?.count ?? 0,
        sseConnections: hub.connectionCount(),
    };
}

export function serveSync(app, { pool, settings, storage, hub, secret, authProviders }) {
    storage.mountRoutes(app, { pool, settings, transact });

    const router = express.Router();
    app.use("/v1/sync", router);

    router.get("/availability", (_req, res) => {
        const cfg = settings.get();
        res.json({
            enabled: cfg.enabled,
            registrationEnabled: cfg.registrationEnabled,
            emailLoginEnabled: authProviders.emailEnabled,
            huaweiLoginEnabled: authProviders.huaweiEnabled,
            limits: {
                workspaceBytes: cfg.workspaceBytes,
                assetBytes: cfg.assetBytes,
                members: cfg.members,
                sharedWorkspaces: cfg.sharedWorkspaces,
                linkSeconds: cfg.linkSeconds,
            },
        });
    });

    const rateLimit = express.Router();
    rateLimit.use(async (req, res, next) => {
        // 已认证的工作区请求按稳定会话分桶，登录/无效凭据继续共享来源 IP 防护。
        // 不能信任客户端声明的设备或令牌：只有数据库中当前有效的会话才有独立额度。
        const ipBucket = createHmac("sha256", secret).update(`sync:${req.ip}`).digest("hex");
        const bearer = (req.baseUrl === "/v1/trial" || req.path.startsWith("/workspaces") || req.path.startsWith("/capture/")) && /^Bearer ([0-9a-f]{64})$/.exec(req.get("authorization") ?? "")?.[1];
        const limit = settings.get().requestsPerMinute;
        const { rows } = await pool.query(`
            WITH now_at AS (SELECT extract(epoch FROM statement_timestamp())::numeric AS ts),
            hit AS (
                INSERT INTO cloud_sync_sources (source, minute, count)
                SELECT COALESCE((
                    SELECT 'session:' || s.id::text FROM cloud_account_sessions s
                    JOIN cloud_accounts a ON a.id = s.account_id
                    WHERE s.access_token_hash = $3 AND NOT a.disabled
                      AND s.access_expires_at > statement_timestamp() AND s.absolute_expires_at > statement_timestamp()
                ), $1), floor(ts/60), 1 FROM now_at WHERE true
                ON CONFLICT (source) DO UPDATE SET minute = EXCLUDED.minute,
                    count = CASE WHEN cloud_sync_sources.minute < EXCLUDED.minute THEN 1 ELSE cloud_sync_sources.count + 1 END
                WHERE cloud_sync_sources.minute < EXCLUDED.minute OR cloud_sync_sources.count < $2
                RETURNING 1
            )
            SELECT EXISTS(SELECT 1 FROM hit) AS allowed, ceil(60 - mod(ts, 60))::int AS retry_after FROM now_at
        `, [ipBucket, limit, bearer ? digest(bearer) : null]);
        if (!rows[0].allowed) {
            res.locals.cloudRequestDetails = { reason: "超过单来源请求上限", limitPerMinute: limit };
            res.set("Retry-After", String(rows[0].retry_after));
            return void res.status(429).json({ code: "RATE_LIMITED", error: "请求过于频繁，请稍后重试。" });
        }
        next();
    });

    router.use(rateLimit);
    app.use("/v1/trial", rateLimit, trialRouter(pool, settings, secret, transact));
    mountAuthRoutes(router, { pool, settings, hub, secret, providers: authProviders, transact });

    const jsonBytes = 256 * 1024;
    const json = express.json({ limit: jsonBytes });
    mountCaptureRelay(router, pool, json, sseHeartbeatMs);

    // 仅云端工作区同步与协作区受「开启云端协同」开关控制，账号登录、注册、官方体验额度与手机采集不受其阻断。
    router.use((_req, res, next) => {
        if (!settings.get().enabled) {
            res.locals.cloudRequestDetails = { reason: "云端协同已暂停" };
            return void res.status(503).json({ error: "云端协同已暂停，修改已保存到本机。" });
        }
        next();
    });

    // 旧版无账号配对接口明确返回 410，引导客户端升级并通过账号从本机重建。
    router.post(["/devices", "/restore", "/devices/:id/revoke"], (_req, res) => {
        res.status(410).json({ error: "云端协同已升级为账号登录，请更新客户端并登录账号后从本机建立工作区。" });
    });

    router.get("/workspaces", async (req, res) => {
        const session = await authenticateSession(pool, req);
        const defaultQuota = settings.get().workspaceBytes;
        const { rows } = await pool.query(
            `SELECT w.id, w.kind, w.name, m.role, w.epoch, w.reset_generation, w.bytes, w.updated_at,
                    COALESCE(owner.workspace_bytes_override, $2::bigint) AS quota_bytes,
                    (SELECT count(*)::int FROM cloud_workspace_members mm WHERE mm.workspace_id = w.id) AS member_count
             FROM cloud_workspaces w
             JOIN cloud_accounts owner ON owner.id = w.owner_id
             JOIN cloud_workspace_members m ON m.workspace_id = w.id AND m.account_id = $1
             ORDER BY CASE WHEN w.kind = 'personal' THEN 0 ELSE 1 END, w.created_at ASC`,
            [session.account_id, defaultQuota],
        );
        res.json(rows.map((row) => ({
            id: row.id,
            kind: row.kind,
            name: row.name,
            role: row.role,
            epoch: row.epoch,
            resetGeneration: row.reset_generation,
            bytes: Number(row.bytes),
            quotaBytes: Number(row.quota_bytes),
            memberCount: row.member_count,
            updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
        })));
    });

    router.post("/workspaces", json, async (req, res) => {
        const kind = req.body?.kind;
        const wrappedKey = req.body?.wrappedKey;
        requireInput((kind === "personal" || kind === "shared") && typeof wrappedKey === "string" && wrappedKeyPattern.test(wrappedKey), "工作区参数或密钥封套格式有误。");
        const nameParsed = cloudWorkspaceNameSchema.safeParse(kind === "personal" ? (req.body?.name || "个人工作区") : req.body?.name);
        if (!nameParsed.success) throw new SyncError(400, nameParsed.error.issues[0]?.message || "工作区名称无效。");
        const limits = settings.get();

        const detail = await transact(pool, async (db) => {
            const session = await authenticateSession(db, req);
            // 同一账号的创建请求串行检查个人区唯一性和协作区名额，避免多端同时通过。
            const ownerQuota = await db.query(
                `SELECT COALESCE(workspace_bytes_override, $2::bigint) AS quota_bytes
                 FROM cloud_accounts WHERE id = $1 AND NOT disabled FOR NO KEY UPDATE`,
                [session.account_id, limits.workspaceBytes],
            );
            if (!ownerQuota.rows.length) throw new SyncError(403, "账号不存在或已被禁用。");
            if (kind === "personal") {
                const existing = await db.query(
                    "SELECT id FROM cloud_workspaces WHERE owner_id = $1 AND kind = 'personal'",
                    [session.account_id],
                );
                if (existing.rows.length) throw new SyncError(409, "此账号已开启个人工作区同步。");
            } else {
                const count = await db.query(
                    "SELECT count(*)::int AS count FROM cloud_workspaces WHERE owner_id = $1 AND kind = 'shared'",
                    [session.account_id],
                );
                if (count.rows[0].count >= limits.sharedWorkspaces) {
                    throw new SyncError(409, `每个账号最多创建 ${limits.sharedWorkspaces} 个协作工作区，请先清理旧工作区。`);
                }
            }
            const workspaceId = randomUUID();
            const { rows } = await db.query(
                `INSERT INTO cloud_workspaces (id, kind, name, owner_id, epoch, bytes)
                 VALUES ($1, $2, $3, $4, 1, 0)
                 RETURNING id, kind, name, owner_id, epoch, reset_generation, bytes, updated_at`,
                [workspaceId, kind, nameParsed.data, session.account_id],
            );
            await db.query(
                "INSERT INTO cloud_workspace_members (workspace_id, account_id, role) VALUES ($1, $2, 'owner')",
                [workspaceId, session.account_id],
            );
            await db.query(
                "INSERT INTO cloud_workspace_member_keys (workspace_id, account_id, epoch, wrapped_key) VALUES ($1, $2, 1, $3)",
                [workspaceId, session.account_id, wrappedKey],
            );
            return readWorkspaceDetail(db, { ...rows[0], role: "owner", quota_bytes: ownerQuota.rows[0]?.quota_bytes }, session.account_id);
        });
        res.status(201).json(detail);
    });

    const memberAccess = (db, req, workspaceId, mode) => authorizeMember(db, req, workspaceId, mode, settings.get().workspaceBytes);

    router.get("/workspaces/:workspaceId", async (req, res) => {
        const detail = await transact(pool, async (db) => {
            const { session, workspace } = await memberAccess(db, req, req.params.workspaceId, "read");
            return readWorkspaceDetail(db, workspace, session.account_id);
        });
        res.json(detail);
    });

    router.post("/workspaces/:workspaceId/clear", async (req, res) => {
        const limits = settings.get();
        const detail = await transact(pool, async (db) => {
            const { session, workspace } = await memberAccess(db, req, req.params.workspaceId, "owner");
            const deletedRecords = await db.query(
                "DELETE FROM cloud_workspace_records WHERE workspace_id = $1 RETURNING octet_length(cipher) AS bytes",
                [workspace.id],
            );
            const recordBytes = deletedRecords.rows.reduce((sum, row) => sum + Number(row.bytes), 0);
            if (recordBytes > 0) await adjust(db, limits, null, -recordBytes);
            await db.query(
                `UPDATE cloud_workspace_assets
                 SET obsolete = true,
                     counted_in_workspace = false,
                     lease_until = LEAST(lease_until, clock_timestamp())
                 WHERE workspace_id = $1 AND (NOT obsolete OR counted_in_workspace)`,
                [workspace.id],
            );
            const { rows } = await db.query(
                "UPDATE cloud_workspaces SET reset_generation = reset_generation + 1, bytes = 0, updated_at = clock_timestamp() WHERE id = $1 RETURNING *",
                [workspace.id],
            );
            return readWorkspaceDetail(db, { ...rows[0], role: workspace.role, quota_bytes: workspace.quota_bytes }, session.account_id);
        });
        hub.publish({ type: "cleared", workspace: req.params.workspaceId, resetGeneration: detail.resetGeneration });
        res.json(detail);
    });

    router.delete("/workspaces/:workspaceId", async (req, res) => {
        const limits = settings.get();
        await transact(pool, async (db) => {
            const { workspace } = await memberAccess(db, req, req.params.workspaceId, "owner");
            if (workspace.kind !== "shared") throw new SyncError(400, "个人工作区不能删除，如需释放空间请清理云副本。");
            const deletedRecords = await db.query(
                "DELETE FROM cloud_workspace_records WHERE workspace_id = $1 RETURNING octet_length(cipher) AS bytes",
                [workspace.id],
            );
            const recordBytes = deletedRecords.rows.reduce((sum, row) => sum + Number(row.bytes), 0);
            if (recordBytes > 0) await adjust(db, limits, null, -recordBytes);
            await db.query(
                `UPDATE cloud_workspace_assets
                 SET obsolete = true,
                     counted_in_workspace = false,
                     lease_until = LEAST(lease_until, clock_timestamp())
                 WHERE workspace_id = $1`,
                [workspace.id],
            );
            await db.query("DELETE FROM cloud_workspaces WHERE id = $1", [workspace.id]);
        });
        hub.publish({ type: "deleted", workspace: req.params.workspaceId });
        res.json({ ok: true });
    });

    router.post("/workspaces/:workspaceId/invites", json, async (req, res) => {
        const encryptedBundle = req.body?.encryptedBundle;
        requireInput(typeof encryptedBundle === "string" && wrappedKeyPattern.test(encryptedBundle), "协同码加密载荷无效。");
        const limits = settings.get();
        const invite = await transact(pool, async (db) => {
            const { session, workspace } = await memberAccess(db, req, req.params.workspaceId, "owner");
            if (workspace.kind !== "shared") throw new SyncError(400, "个人工作区不支持邀请他人，请先创建协作工作区。");
            const count = await db.query(
                "SELECT count(*)::int AS count FROM cloud_workspace_members WHERE workspace_id = $1",
                [workspace.id],
            );
            if (count.rows[0].count >= limits.members) {
                throw new SyncError(409, `该协作工作区已达到成员上限（${limits.members} 人），请先移除旧成员。`);
            }
            const id = randomUUID();
            const token = randomUrlToken();
            const { rows } = await db.query(
                `INSERT INTO cloud_workspace_invites (
                    id, workspace_id, created_by, token_hash, encrypted_bundle, expires_at
                ) VALUES (
                    $1, $2, $3, $4, $5, clock_timestamp() + ($6 * interval '1 second')
                ) RETURNING id, expires_at, created_at`,
                [id, workspace.id, session.account_id, digest(token), encryptedBundle, CLOUD_INVITE_TTL_SECONDS],
            );
            return {
                id: rows[0].id,
                token,
                expiresAt: rows[0].expires_at instanceof Date ? rows[0].expires_at.toISOString() : String(rows[0].expires_at),
                createdAt: rows[0].created_at instanceof Date ? rows[0].created_at.toISOString() : String(rows[0].created_at),
            };
        });
        hub.publish({ type: "status", workspace: req.params.workspaceId });
        res.status(201).json(invite);
    });

    router.delete("/workspaces/:workspaceId/invites/:inviteId", async (req, res) => {
        requireInput(uuid.test(req.params.inviteId), "邀请标识无效。");
        await transact(pool, async (db) => {
            const { workspace } = await memberAccess(db, req, req.params.workspaceId, "owner");
            const updated = await db.query(
                `UPDATE cloud_workspace_invites
                 SET revoked_at = clock_timestamp()
                 WHERE id = $1 AND workspace_id = $2 AND redeemed_at IS NULL AND revoked_at IS NULL`,
                [req.params.inviteId, workspace.id],
            );
            if (!updated.rowCount) throw new SyncError(404, "该协同码不存在、已兑换或已取消。");
        });
        hub.publish({ type: "status", workspace: req.params.workspaceId });
        res.json({ ok: true });
    });

    // 协同码兑换第一步：在事务中锁定领取账号（防并发抢兑），返回客户端待解密的密钥包。
    router.post("/invites/claim", json, async (req, res) => {
        const token = req.body?.token;
        requireInput(typeof token === "string" && inviteTokenPattern.test(token), "协同码格式无效。");
        const limits = settings.get();
        const claimed = await transact(pool, async (db) => {
            const session = await authenticateSession(db, req);
            const { rows } = await db.query(
                `SELECT i.*, w.name AS workspace_name, w.epoch AS workspace_epoch, w.kind AS workspace_kind
                 FROM cloud_workspace_invites i
                 JOIN cloud_workspaces w ON w.id = i.workspace_id
                 WHERE i.token_hash = $1
                 FOR UPDATE OF i, w`,
                [digest(token)],
            );
            const invite = rows[0];
            if (!invite || invite.workspace_kind !== "shared") throw new SyncError(404, "协同码无效或已失效。");
            if (invite.revoked_at) throw new SyncError(410, "该协同码已被所有者取消。");
            if (invite.redeemed_at) throw new SyncError(409, "该协同码已被兑换。");
            if (new Date(invite.expires_at).getTime() <= Date.now()) throw new SyncError(410, "该协同码已超过 24 小时有效期。");
            const existing = await db.query(
                "SELECT 1 FROM cloud_workspace_members WHERE workspace_id = $1 AND account_id = $2",
                [invite.workspace_id, session.account_id],
            );
            if (existing.rows.length) throw new SyncError(409, "您已经是该协作工作区的成员。");
            if (invite.claimed_by && invite.claimed_by !== session.account_id) {
                throw new SyncError(409, "该协同码正在被其他账号兑换或已被占用。");
            }
            const count = await db.query(
                "SELECT count(*)::int AS count FROM cloud_workspace_members WHERE workspace_id = $1",
                [invite.workspace_id],
            );
            if (count.rows[0].count >= limits.members) {
                throw new SyncError(409, `该协作工作区已达到成员上限（${limits.members} 人）。`);
            }
            if (!invite.claimed_by) {
                await db.query(
                    "UPDATE cloud_workspace_invites SET claimed_by = $2, claimed_at = clock_timestamp() WHERE id = $1",
                    [invite.id, session.account_id],
                );
            }
            return {
                inviteId: invite.id,
                workspace: { id: invite.workspace_id, name: invite.workspace_name, epoch: invite.workspace_epoch },
                encryptedBundle: invite.encrypted_bundle,
            };
        });
        res.json(claimed);
    });

    // 协同码兑换第二步：校验领取锁定归属后，保存成员自己的密钥封套并完成入会。
    router.post("/invites/:inviteId/complete", json, async (req, res) => {
        requireInput(uuid.test(req.params.inviteId), "邀请标识无效。");
        const { token, memberKeys } = req.body ?? {};
        requireInput(
            typeof token === "string" && inviteTokenPattern.test(token) &&
            Array.isArray(memberKeys) && memberKeys.length > 0 && memberKeys.length <= 256 &&
            memberKeys.every((item) => item && Number.isSafeInteger(item.epoch) && item.epoch >= 1 && typeof item.wrappedKey === "string" && wrappedKeyPattern.test(item.wrappedKey)),
            "成员密钥封套格式有误。",
        );
        const limits = settings.get();
        const detail = await transact(pool, async (db) => {
            const session = await authenticateSession(db, req);
            const { rows } = await db.query(
                `SELECT i.*, w.id AS w_id, w.kind, w.name, w.owner_id, w.epoch, w.reset_generation, w.bytes, w.updated_at,
                        COALESCE(owner.workspace_bytes_override, $3::bigint) AS quota_bytes
                 FROM cloud_workspace_invites i
                 JOIN cloud_workspaces w ON w.id = i.workspace_id
                 JOIN cloud_accounts owner ON owner.id = w.owner_id
                 WHERE i.id = $1 AND i.token_hash = $2
                 FOR UPDATE OF i, w`,
                [req.params.inviteId, digest(token), limits.workspaceBytes],
            );
            const row = rows[0];
            if (!row) throw new SyncError(404, "协同码无效或已失效。");
            if (row.revoked_at) throw new SyncError(410, "该协同码已被所有者取消。");
            if (row.redeemed_at) throw new SyncError(409, "该协同码已被兑换。");
            if (new Date(row.expires_at).getTime() <= Date.now()) throw new SyncError(410, "该协同码已过期。");
            if (row.claimed_by !== session.account_id) throw new SyncError(409, "此协同码已由其他账号锁定。");
            const epochs = new Set(memberKeys.map((item) => item.epoch));
            if (epochs.size !== memberKeys.length || !epochs.has(row.epoch)) {
                throw new SyncError(409, "工作区密钥已更新，请让所有者重新生成协同码。");
            }
            const count = await db.query(
                "SELECT count(*)::int AS count FROM cloud_workspace_members WHERE workspace_id = $1",
                [row.workspace_id],
            );
            if (count.rows[0].count >= limits.members) {
                throw new SyncError(409, `该协作工作区已达到成员上限（${limits.members} 人）。`);
            }
            await db.query(
                "INSERT INTO cloud_workspace_members (workspace_id, account_id, role) VALUES ($1, $2, 'editor')",
                [row.workspace_id, session.account_id],
            );
            for (const entry of memberKeys) {
                await db.query(
                    "INSERT INTO cloud_workspace_member_keys (workspace_id, account_id, epoch, wrapped_key) VALUES ($1, $2, $3, $4)",
                    [row.workspace_id, session.account_id, entry.epoch, entry.wrappedKey],
                );
            }
            await db.query("UPDATE cloud_workspace_invites SET redeemed_at = clock_timestamp() WHERE id = $1", [row.id]);
            return readWorkspaceDetail(db, {
                id: row.w_id,
                kind: row.kind,
                name: row.name,
                owner_id: row.owner_id,
                epoch: row.epoch,
                reset_generation: row.reset_generation,
                bytes: row.bytes,
                quota_bytes: row.quota_bytes,
                updated_at: row.updated_at,
                role: "editor",
            }, session.account_id);
        });
        hub.publish({ type: "status", workspace: detail.id });
        res.json(detail);
    });

    // 所有者撤销成员并轮换工作区密钥：新 epoch 密钥封套覆盖全部剩余成员，同时取消旧未兑换协同码。
    router.post("/workspaces/:workspaceId/members/:accountId/revoke", json, async (req, res) => {
        requireInput(uuid.test(req.params.accountId), "成员标识无效。");
        const { expectedEpoch, memberKeys } = req.body ?? {};
        requireInput(
            Number.isSafeInteger(expectedEpoch) && expectedEpoch >= 1 &&
            Array.isArray(memberKeys) && memberKeys.length > 0 &&
            memberKeys.every((item) => item && typeof item.accountId === "string" && uuid.test(item.accountId) &&
                typeof item.wrappedKey === "string" && wrappedKeyPattern.test(item.wrappedKey)),
            "轮换密钥参数有误。",
        );

        const outcome = await transact(pool, async (db) => {
            const { session, workspace } = await memberAccess(db, req, req.params.workspaceId, "owner");
            if (workspace.kind !== "shared") throw new SyncError(400, "个人工作区无协作成员可撤销。");
            if (req.params.accountId === session.account_id) throw new SyncError(400, "不能撤销工作区所有者自己。");
            if (workspace.epoch !== expectedEpoch) throw new SyncError(409, "工作区成员或密钥已发生变化，请刷新后重试。");

            const removed = await db.query(
                "DELETE FROM cloud_workspace_members WHERE workspace_id = $1 AND account_id = $2 RETURNING account_id",
                [workspace.id, req.params.accountId],
            );
            if (!removed.rowCount) throw new SyncError(404, "该成员已不在工作区中。");

            const remaining = await db.query(
                "SELECT account_id FROM cloud_workspace_members WHERE workspace_id = $1",
                [workspace.id],
            );
            const expectedIds = new Set(remaining.rows.map((row) => row.account_id));
            const providedIds = new Set(memberKeys.map((item) => item.accountId));
            if (expectedIds.size !== providedIds.size || [...expectedIds].some((id) => !providedIds.has(id))) {
                throw new SyncError(409, "成员列表已变更，请刷新后重试。");
            }

            const nextEpoch = workspace.epoch + 1;
            const { rows } = await db.query(
                "UPDATE cloud_workspaces SET epoch = $2, updated_at = clock_timestamp() WHERE id = $1 RETURNING *",
                [workspace.id, nextEpoch],
            );
            for (const entry of memberKeys) {
                await db.query(
                    "INSERT INTO cloud_workspace_member_keys (workspace_id, account_id, epoch, wrapped_key) VALUES ($1, $2, $3, $4)",
                    [workspace.id, entry.accountId, nextEpoch, entry.wrappedKey],
                );
            }
            // 密钥轮换后使未兑换的旧邀请自动作废，避免旧包不包含新 epoch 密钥。
            await db.query(
                "UPDATE cloud_workspace_invites SET revoked_at = clock_timestamp() WHERE workspace_id = $1 AND redeemed_at IS NULL AND revoked_at IS NULL",
                [workspace.id],
            );
            const detail = await readWorkspaceDetail(db, { ...rows[0], role: workspace.role, quota_bytes: workspace.quota_bytes }, session.account_id);
            return { detail, nextEpoch };
        });

        hub.publish({
            type: "member_revoked",
            workspace: req.params.workspaceId,
            accountId: req.params.accountId,
            epoch: outcome.nextEpoch,
        });
        res.json(outcome.detail);
    });

    router.post("/workspaces/:workspaceId/leave", async (req, res) => {
        const sessionInfo = await transact(pool, async (db) => {
            const { session, workspace } = await memberAccess(db, req, req.params.workspaceId, "read");
            if (workspace.role === "owner") throw new SyncError(400, "所有者不能退出自己的工作区，如需终止请解散工作区。");
            await db.query(
                "DELETE FROM cloud_workspace_members WHERE workspace_id = $1 AND account_id = $2",
                [workspace.id, session.account_id],
            );
            return { accountId: session.account_id, epoch: workspace.epoch };
        });
        hub.publish({
            type: "member_revoked",
            workspace: req.params.workspaceId,
            accountId: sessionInfo.accountId,
            epoch: sessionInfo.epoch,
        });
        res.json({ ok: true });
    });

    // SSE 实时事件流：支持工作区记录、素材、成员变更、密钥轮换、撤销与服务暂停推送。
    router.post("/workspaces/:workspaceId/peers", json, async (req, res) => {
        const result = await transact(pool, async db => {
            const { session, workspace } = await memberAccess(db, req, req.params.workspaceId, "read");
            requireInput(req.get("x-canvas-epoch") === String(workspace.epoch));
            requireInput(req.get("x-canvas-reset-generation") === String(workspace.reset_generation));
            return hub.direct(session, workspace, req.body);
        });
        res.locals.cloudRequestDetails = {
            action: result.peers ? "设备注册" : req.body.leave === true ? "设备离线" : "信令转发",
            peers: result.peers?.length,
        };
        res.set("Cache-Control", "no-store").json(result);
    });

    router.get("/workspaces/:workspaceId/events", async (req, res) => {
        const initial = await transact(pool, async (db) => {
            const { session, workspace } = await memberAccess(db, req, req.params.workspaceId, "read");
            const detail = await readWorkspaceDetail(db, workspace, session.account_id);
            return { session, workspace, detail };
        });
        // 鉴权期间已经断开的请求不计入实时连接数。
        if (res.destroyed) return;
        res.set({
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-store",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
        });
        const started = performance.now();
        const requestId = res.locals.cloudRequestId;
        res.locals.cloudEventStream = true;
        res.flushHeaders();
        const entry = {
            res,
            workspace: initial.workspace.id,
            accountId: initial.session.account_id,
            sessionId: initial.session.session_id,
            epoch: initial.workspace.epoch,
            generation: initial.workspace.reset_generation,
            device: randomUUID(),
            expires: new Date(initial.session.absolute_expires_at).getTime(),
            heartbeatsWritten: 0,
            heartbeatBackpressure: 0,
        };
        const detach = hub.attach(entry);
        const direct = { ...peerOptions(), id: entry.device, protocol: "canvas-peer-v1" };
        cloudLog("info", "云端同步 SSE 已连接", {
            pid: process.pid, protocol: direct.protocol, stunConfigured: !!direct.stun,
            requestId,
            connections: hub.connectionCount(),
            workspaceConnections: hub.connectionCount(entry.workspace),
        });
        res.once("close", () => {
            detach();
            const closedAt = performance.now();
            cloudLog("info", "云端同步 SSE 已断开", {
                requestId,
                durationMs: Math.round(closedAt - started),
                completed: res.writableFinished,
                closeReason: entry.closeReason ?? "transport_closed",
                heartbeatsWritten: entry.heartbeatsWritten,
                heartbeatBackpressure: entry.heartbeatBackpressure,
                lastHeartbeatAgeMs: entry.lastHeartbeatAt === undefined ? undefined : Math.round(closedAt - entry.lastHeartbeatAt),
                connections: hub.connectionCount(),
                workspaceConnections: hub.connectionCount(entry.workspace),
            });
        });
        res.write(`data: ${JSON.stringify({ type: "ready", workspace: initial.detail, direct })}\n\n`);
    });

    router.get("/workspaces/:workspaceId/records", async (req, res) => {
        const rows = await transact(pool, async (db) => {
            const { workspace } = await memberAccess(db, req, req.params.workspaceId, "read");
            const result = await db.query(
                "SELECT slot, revision, key_epoch FROM cloud_workspace_records WHERE workspace_id = $1",
                [workspace.id],
            );
            return result.rows.map((row) => ({ slot: row.slot, revision: row.revision, keyEpoch: row.key_epoch }));
        });
        res.json(rows);
    });

    // 清单的每页也是批读的合法输入。复用请求体和每分钟操作预算，无需新增管理员阈值。
    const manifestPageSize = () => Math.min(settings.get().requestsPerMinute, Math.floor((jsonBytes - 128) / 67));
    router.get("/workspaces/:workspaceId/records/page", async (req, res) => {
        const after = req.query.after;
        requireInput(after === undefined || typeof after === "string" && credential.test(after));
        const size = manifestPageSize();
        const page = await transact(pool, async (db) => {
            const { workspace } = await memberAccess(db, req, req.params.workspaceId, "read");
            const { rows } = await db.query(
                "SELECT slot, revision, key_epoch FROM cloud_workspace_records WHERE workspace_id = $1 AND slot > $2 ORDER BY slot LIMIT $3",
                [workspace.id, after ?? "", size + 1],
            );
            const records = rows.slice(0, size).map((row) => ({ slot: row.slot, revision: row.revision, keyEpoch: row.key_epoch }));
            return { records, nextCursor: rows.length > size ? records.at(-1).slot : null, resetGeneration: workspace.reset_generation };
        });
        res.json(page);
    });

    router.post("/workspaces/:workspaceId/records/batch", json, async (req, res) => {
        const { slots, after } = req.body ?? {};
        requireInput(Array.isArray(slots) && slots.length > 0 && slots.every((slot) => typeof slot === "string" && credential.test(slot))
            && (after === undefined || typeof after === "string" && credential.test(after)));
        const byteBudget = settings.get().recordBytes;
        const page = await transact(pool, async (db) => {
            const { workspace } = await memberAccess(db, req, req.params.workspaceId, "read");
            // 先用轻量元数据估算页，超预算的下一条留到游标之后，不把整批密文送入进程内存。
            const sizes = await db.query(
                "SELECT slot, octet_length(cipher) AS bytes FROM cloud_workspace_records WHERE workspace_id = $1 AND slot = ANY($2::text[]) AND slot > $3 ORDER BY slot",
                [workspace.id, slots, after ?? ""],
            );
            const selected = [];
            let bytes = 0;
            for (const row of sizes.rows) {
                if (selected.length && bytes + row.bytes > byteBudget) break;
                selected.push(row.slot);
                bytes += row.bytes;
            }
            const { rows } = selected.length ? await db.query(
                "SELECT slot, revision, key_epoch, cipher FROM cloud_workspace_records WHERE workspace_id = $1 AND slot = ANY($2::text[]) ORDER BY slot",
                [workspace.id, selected],
            ) : { rows: [] };
            const records = rows.map((row) => ({ slot: row.slot, revision: row.revision, keyEpoch: row.key_epoch, cipher: row.cipher.toString("base64url") }));
            return { records, nextCursor: selected.length < sizes.rows.length ? selected.at(-1) : null, resetGeneration: workspace.reset_generation };
        });
        res.json(page);
    });

    router.get("/workspaces/:workspaceId/records/:slot", async (req, res) => {
        requireInput(credential.test(req.params.slot));
        const record = await transact(pool, async (db) => {
            const { workspace } = await memberAccess(db, req, req.params.workspaceId, "read");
            const { rows } = await db.query(
                "SELECT revision, key_epoch, cipher FROM cloud_workspace_records WHERE workspace_id = $1 AND slot = $2",
                [workspace.id, req.params.slot],
            );
            if (!rows.length) throw new SyncError(404, "云端记录不存在。");
            return { revision: rows[0].revision, keyEpoch: rows[0].key_epoch, cipher: rows[0].cipher.toString("base64url") };
        });
        res.json(record);
    });

    router.put("/workspaces/:workspaceId/records/:slot", async (req, res, next) => {
        await memberAccess(pool, req, req.params.workspaceId, "read");
        const limit = Math.ceil(settings.get().recordBytes * 4 / 3) + 256;
        express.json({ limit })(req, res, next);
    }, async (req, res) => {
        const limits = settings.get();
        const { result, event } = await transact(pool, async (db) => {
            const { session, workspace } = await memberAccess(db, req, req.params.workspaceId, "write");
            const { revision, cipher } = req.body ?? {};
            const slot = req.params.slot;
            requireInput(
                credential.test(slot) &&
                (revision === null || (typeof revision === "string" && uuid.test(revision))) &&
                typeof cipher === "string" && /^[A-Za-z0-9_-]+$/.test(cipher),
            );
            const encoded = Buffer.from(cipher, "base64url");
            requireInput(encoded.byteLength >= 30);
            if (encoded.byteLength > limits.recordBytes) {
                throw new SyncError(413, "单条加密记录超过云端大小限制，修改已保存到本机。", "RECORD_TOO_LARGE");
            }
            const { rows } = await db.query(
                "SELECT revision, octet_length(cipher) AS bytes FROM cloud_workspace_records WHERE workspace_id = $1 AND slot = $2",
                [workspace.id, slot],
            );
            if ((rows[0]?.revision ?? null) !== revision) {
                throw new SyncError(409, "云端记录已更新，请重新读取后合并。", "RECORD_REVISION_CONFLICT");
            }
            await adjust(db, limits, workspace.id, encoded.byteLength - Number(rows[0]?.bytes ?? 0));
            const updated = randomUUID();
            await db.query(
                `INSERT INTO cloud_workspace_records (workspace_id, slot, key_epoch, revision, cipher, updated_at)
                 VALUES ($1, $2, $3, $4, $5, clock_timestamp())
                 ON CONFLICT (workspace_id, slot) DO UPDATE SET
                    key_epoch = EXCLUDED.key_epoch,
                    revision = EXCLUDED.revision,
                    cipher = EXCLUDED.cipher,
                    updated_at = clock_timestamp()`,
                [workspace.id, slot, workspace.epoch, updated, encoded],
            );
            await db.query("UPDATE cloud_workspaces SET updated_at = clock_timestamp() WHERE id = $1", [workspace.id]);
            const event = { type: "record", workspace: workspace.id, slot, revision: updated, sourceSession: session.session_id };
            await hub.notify(db, event);
            return { result: { revision: updated, keyEpoch: workspace.epoch }, event };
        });
        hub.publishLocal(event);
        res.json(result);
    });

    router.get("/workspaces/:workspaceId/assets/:slot", async (req, res) => {
        requireInput(credential.test(req.params.slot));
        const limits = settings.get();
        const asset = await transact(pool, async (db) => {
            const { workspace } = await memberAccess(db, req, req.params.workspaceId, "read");
            const { rows } = await db.query(
                `SELECT * FROM cloud_workspace_assets
                 WHERE workspace_id = $1 AND slot = $2 AND ready AND NOT obsolete
                 ORDER BY epoch DESC LIMIT 1`,
                [workspace.id, req.params.slot],
            );
            if (!rows.length) throw new SyncError(404, "云端素材不存在。");
            const row = rows[0];
            return {
                url: await storage.link(objectKey(row), "GET", limits.linkSeconds, undefined, req),
                bytes: Number(row.plaintext_bytes),
                mime: row.mime,
                keyEpoch: row.epoch,
            };
        });
        res.json(asset);
    });

    router.post("/workspaces/:workspaceId/assets/:slot", json, async (req, res) => {
        const limits = settings.get();
        const outcome = await transact(pool, async (db) => {
            const { workspace } = await memberAccess(db, req, req.params.workspaceId, "write");
            const { bytes, plaintextBytes, mime } = req.body ?? {};
            const slot = req.params.slot;
            requireInput(
                credential.test(slot) &&
                Number.isSafeInteger(bytes) &&
                Number.isSafeInteger(plaintextBytes) &&
                plaintextBytes >= 0 &&
                bytes === cloudCipherBytes(plaintextBytes) &&
                typeof mime === "string" && mime.length <= 255 &&
                /^[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+$/.test(mime),
            );
            const workspaceQuota = Number(workspace.quota_bytes ?? limits.workspaceBytes);
            if (plaintextBytes > limits.assetBytes || bytes > workspaceQuota) {
                throw new SyncError(413, "单个素材超过云端大小限制，修改已保存到本机，请清理或压缩素材后重试。", "ASSET_TOO_LARGE");
            }
            // 先查是否已有任意有效代际的就绪素材（所有现存成员均持有历史 epoch 密钥，无需重复上传同一内容）。
            const existingReady = await db.query(
                `SELECT bytes, mime FROM cloud_workspace_assets
                 WHERE workspace_id = $1 AND slot = $2 AND ready AND NOT obsolete
                 ORDER BY epoch DESC LIMIT 1`,
                [workspace.id, slot],
            );
            if (existingReady.rows.length) {
                if (existingReady.rows[0].bytes !== String(bytes) || existingReady.rows[0].mime !== mime) {
                    throw new SyncError(409, "云端已使用此素材标识保存了不同文件。", "ASSET_ID_CONFLICT");
                }
                return { ready: true };
            }
            const { rows } = await db.query(
                `SELECT * FROM cloud_workspace_assets
                 WHERE workspace_id = $1 AND epoch = $2 AND slot = $3 AND NOT obsolete`,
                [workspace.id, workspace.epoch, slot],
            );
            const asset = rows[0];
            if (asset) {
                if (asset.bytes !== String(bytes) || asset.mime !== mime) {
                    throw new SyncError(409, "云端已使用此素材标识保存了不同文件。", "ASSET_ID_CONFLICT");
                }
                if (asset.ready) return { ready: true };
                let remaining = Math.floor((new Date(asset.lease_until).getTime() - Date.now()) / 1000);
                if (remaining < 1) {
                    // 此处持工作区写锁，重新申请时续当前未完成租约，不重复扣除配额。
                    await db.query("UPDATE cloud_workspace_assets SET lease_until = clock_timestamp() + ($2 * interval '1 second') WHERE id = $1", [asset.id, limits.linkSeconds]);
                    remaining = limits.linkSeconds;
                }
                return { id: asset.id, url: await storage.link(objectKey(asset), "PUT", Math.min(remaining, limits.linkSeconds), bytes, req) };
            }
            await adjust(db, limits, workspace.id, bytes);
            const id = randomUUID();
            await db.query(
                `INSERT INTO cloud_workspace_assets (
                    id, workspace_id, storage_workspace_id, epoch, slot, bytes, plaintext_bytes, mime, lease_until
                ) VALUES (
                    $1, $2, $2, $3, $4, $5, $6, $7, clock_timestamp() + ($8 * interval '1 second')
                )`,
                [id, workspace.id, workspace.epoch, slot, bytes, plaintextBytes, mime, limits.linkSeconds],
            );
            return {
                id,
                url: await storage.link(objectKey({ storage_workspace_id: workspace.id, epoch: workspace.epoch, id }), "PUT", limits.linkSeconds, bytes, req),
            };
        });
        res.json(outcome);
    });

    router.post("/workspaces/:workspaceId/uploads/:id/commit", async (req, res) => {
        requireInput(uuid.test(req.params.id));
        const readLease = async (db) => {
            const { session, workspace } = await memberAccess(db, req, req.params.workspaceId, "write");
            const { rows } = await db.query(
                `SELECT * FROM cloud_workspace_assets
                 WHERE workspace_id = $1 AND epoch = $2 AND id = $3 AND NOT obsolete`,
                [workspace.id, workspace.epoch, req.params.id],
            );
            if (!rows.length) throw new SyncError(409, "上传凭证已失效，请重新申请。", "ASSET_LEASE_EXPIRED");
            if (!rows[0].ready && new Date(rows[0].lease_until).getTime() <= Date.now()) {
                throw new SyncError(409, "上传凭证已过期，请重新申请。", "ASSET_LEASE_EXPIRED");
            }
            return { asset: rows[0], session };
        };
        // 对象按上传 ID 唯一定位，大小检查不占用工作区锁。提交前重新检查权限和租约。
        const { asset } = await transact(pool, readLease);
        if (asset.ready) return res.json({ ready: true });
        const bytes = await storage.size(objectKey(asset));
        const event = await transact(pool, async (db) => {
            const { asset: current, session } = await readLease(db);
            if (current.ready) return;
            if (objectKey(current) !== objectKey(asset) || bytes !== String(current.bytes)) {
                throw new SyncError(409, "对象尚未上传完成或大小不符。", "ASSET_UPLOAD_INCOMPLETE");
            }
            await db.query("UPDATE cloud_workspace_assets SET ready = true WHERE id = $1", [req.params.id]);
            await db.query("UPDATE cloud_workspaces SET updated_at = clock_timestamp() WHERE id = $1", [current.workspace_id]);
            const notice = { type: "asset", workspace: current.workspace_id, slot: current.slot, sourceSession: session.session_id };
            await hub.notify(db, notice);
            return notice;
        });
        if (event) hub.publishLocal(event);
        res.json({ ready: true });
    });

    router.use((error, _req, res, next) => {
        if (error instanceof SyncError || error instanceof AuthError) {
            res.locals.cloudRequestDetails = cloudErrorFields(error);
            if (error.retryAfter) res.set("Retry-After", String(error.retryAfter));
            return void res.status(error.status).json({ error: error.message, code: error.code, resetGeneration: error.resetGeneration });
        }
        next(error);
    });
}

/** 定期清理过期认证挑战/会话、过期未兑换协同码及过期或已清理的素材对象（不再按 72 小时清理账号工作区）。 */
export async function sweepSync(pool, settings, storage) {
    const limits = settings.get();
    await pool.query("DELETE FROM cloud_sync_sources WHERE minute < floor(extract(epoch from clock_timestamp())/60)");
    await sweepAuth(pool);
    await pool.query("DELETE FROM cloud_workspace_invites WHERE expires_at <= clock_timestamp() AND redeemed_at IS NULL");

    let cursor = null;
    for (;;) {
        const { rows } = await pool.query(
            `SELECT id, workspace_id FROM cloud_workspace_assets
             WHERE lease_until <= clock_timestamp() AND (obsolete OR NOT ready)
               AND ($1::uuid IS NULL OR id > $1)
             ORDER BY id LIMIT 256`,
            [cursor],
        );
        if (!rows.length) break;
        for (const { id, workspace_id } of rows) {
            cursor = id;
            try {
                // 先让过期对象退出续租和提交路径。清理失败时保留占用，后续按同一对象 ID 重试。
                const asset = await transact(pool, async (db) => {
                    if (workspace_id) {
                        const locked = await db.query("SELECT id FROM cloud_workspaces WHERE id = $1 FOR UPDATE SKIP LOCKED", [workspace_id]);
                        if (!locked.rows.length) return;
                    }
                    const result = await db.query(
                        `UPDATE cloud_workspace_assets SET obsolete = true
                         WHERE id = $1 AND lease_until <= clock_timestamp() AND (obsolete OR NOT ready) RETURNING *`,
                        [id],
                    );
                    return result.rows[0];
                });
                if (!asset) continue;
                await storage.remove(objectKey(asset));
                await transact(pool, async (db) => {
                    if (workspace_id) await db.query("SELECT id FROM cloud_workspaces WHERE id = $1 FOR UPDATE", [workspace_id]);
                    // 清理期间可能已经清空工作区或被另一实例结算，只按实际删除的行扣减一次。
                    const result = await db.query("DELETE FROM cloud_workspace_assets WHERE id = $1 AND obsolete RETURNING *", [id]);
                    const removed = result.rows[0];
                    if (removed) await adjust(db, limits, removed.counted_in_workspace ? removed.workspace_id : null, -Number(removed.bytes));
                });
            } catch (error) {
                cloudLog("warn", "云端协同对象清理失败，将在后续重试", cloudErrorFields(error));
            }
        }
    }
}

/** 后台查询用户列表（支持用户名关键字筛选）、汇总统计及有效的一次性注册码列表。 */
export async function listAdminUsers(pool, settings, query = "") {
    const limits = settings.get();
    const keyword = typeof query === "string" ? query.trim().toLowerCase() : "";
    const [usersResult, invitesResult] = await Promise.all([
        pool.query(
            `SELECT a.id, a.display_name, a.email, a.huawei_union_id, a.disabled, a.workspace_bytes_override, a.created_at,
                    c.available,c.spent,c.frozen,c.token_balance,c.token_spent,
                    COALESCE((SELECT count(*)::int FROM cloud_workspaces w WHERE w.owner_id = a.id AND w.kind = 'personal'), 0) AS personal_workspaces,
                    COALESCE((SELECT count(*)::int FROM cloud_workspaces w WHERE w.owner_id = a.id AND w.kind = 'shared'), 0) AS owned_shared_workspaces,
                    COALESCE((SELECT count(*)::int FROM cloud_workspace_members m JOIN cloud_workspaces w ON w.id = m.workspace_id WHERE m.account_id = a.id AND w.kind = 'shared' AND m.role = 'editor'), 0) AS joined_shared_workspaces,
                    COALESCE((SELECT sum(w.bytes)::bigint FROM cloud_workspaces w WHERE w.owner_id = a.id), 0) AS used_bytes,
                    COALESCE((SELECT count(*)::int FROM cloud_account_sessions s WHERE s.account_id = a.id AND s.absolute_expires_at > clock_timestamp()), 0) AS active_sessions,
                    (SELECT max(s.last_used_at) FROM cloud_account_sessions s WHERE s.account_id = a.id) AS last_active_at
             FROM cloud_accounts a
             LEFT JOIN trial_accounts c ON c.account_id=a.id
             WHERE ($1 = '' OR a.username LIKE '%' || $1 || '%' OR lower(a.display_name) LIKE '%' || $1 || '%' OR coalesce(a.email, '') LIKE '%' || $1 || '%')
             ORDER BY a.created_at DESC`,
            [keyword],
        ),
        pool.query(
            `SELECT id, code_hint, note, expires_at, created_at
             FROM cloud_registration_invites
             WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > clock_timestamp()
             ORDER BY created_at DESC`,
        ),
    ]);
    const users = usersResult.rows.map((row) => {
        const override = row.workspace_bytes_override !== null && row.workspace_bytes_override !== undefined
            ? Number(row.workspace_bytes_override)
            : null;
        return {
            id: row.id,
            username: row.display_name,
            email: row.email ?? null,
            huaweiLinked: Boolean(row.huawei_union_id),
            disabled: Boolean(row.disabled),
            workspaceBytesOverride: override,
            credits: { available: Number(row.available), spent: Number(row.spent), tokenBalance: Number(row.token_balance), tokenSpent: Number(row.token_spent), frozen: Number(row.frozen) },
            effectiveWorkspaceBytes: override ?? limits.workspaceBytes,
            personalWorkspaces: Number(row.personal_workspaces),
            ownedSharedWorkspaces: Number(row.owned_shared_workspaces),
            joinedSharedWorkspaces: Number(row.joined_shared_workspaces),
            usedBytes: Number(row.used_bytes),
            activeSessions: Number(row.active_sessions),
            lastActiveAt: row.last_active_at ? (row.last_active_at instanceof Date ? row.last_active_at.toISOString() : String(row.last_active_at)) : null,
            createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
        };
    });
    return {
        defaultWorkspaceBytes: limits.workspaceBytes,
        totalBytes: limits.totalBytes,
        registrationEnabled: limits.registrationEnabled,
        summary: {
            totalUsers: users.length,
            disabledUsers: users.filter((user) => user.disabled).length,
            activeSessions: users.reduce((sum, user) => sum + user.activeSessions, 0),
            usedBytes: users.reduce((sum, user) => sum + user.usedBytes, 0),
        },
        users,
        registrationInvites: invitesResult.rows.map((row) => ({
            id: row.id,
            codeHint: row.code_hint,
            note: row.note,
            expiresAt: row.expires_at instanceof Date ? row.expires_at.toISOString() : String(row.expires_at),
            createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
        })),
    };
}

/** 调整单个用户的云空间上限（workspaceBytes 为 null 表示恢复全局默认配额）。 */
export async function updateAdminUserQuota(pool, settings, accountId, workspaceBytes) {
    requireInput(uuid.test(accountId), "用户标识无效。");
    const limits = settings.get();
    let value = null;
    if (workspaceBytes !== null && workspaceBytes !== undefined) {
        const parsed = Number(workspaceBytes);
        if (!Number.isSafeInteger(parsed) || parsed < 1024 * 1024 || parsed > limits.totalBytes) {
            throw new SyncError(400, "用户云空间上限必须介于 1 MB 与全站存储总上限之间。");
        }
        value = parsed;
    }
    const result = await pool.query(
        "UPDATE cloud_accounts SET workspace_bytes_override = $2, updated_at = clock_timestamp() WHERE id = $1 RETURNING id",
        [accountId, value],
    );
    if (!result.rowCount) throw new SyncError(404, "找不到该用户。");
}

/** 禁用或启用用户账号；禁用时立即清除该账号全部会话并踢断在线 SSE。 */
export async function setAdminUserDisabled(pool, hub, accountId, disabled) {
    requireInput(uuid.test(accountId) && typeof disabled === "boolean", "参数格式有误。");
    await transact(pool, async (db) => {
        const updated = await db.query(
            "UPDATE cloud_accounts SET disabled = $2, updated_at = clock_timestamp() WHERE id = $1 RETURNING id",
            [accountId, disabled],
        );
        if (!updated.rowCount) throw new SyncError(404, "找不到该用户。");
        if (disabled) {
            await db.query("DELETE FROM cloud_account_sessions WHERE account_id = $1", [accountId]);
        }
    });
    if (disabled) hub.disconnectAccount(accountId);
}

/** 强制踢出某用户的全部活跃登录会话并断开在线连接。 */
export async function forceLogoutAdminUser(pool, hub, accountId) {
    requireInput(uuid.test(accountId), "用户标识无效。");
    const exists = await pool.query("SELECT 1 FROM cloud_accounts WHERE id = $1", [accountId]);
    if (!exists.rows.length) throw new SyncError(404, "找不到该用户。");
    await pool.query("DELETE FROM cloud_account_sessions WHERE account_id = $1", [accountId]);
    hub.disconnectAccount(accountId);
}

/** 清空某用户作为所有者的全部工作区云端记录并标记其素材待回收，立即释放空间配额。 */
export async function clearAdminUserCloudData(pool, settings, hub, accountId) {
    requireInput(uuid.test(accountId), "用户标识无效。");
    const limits = settings.get();
    const clearedWorkspaces = await transact(pool, async (db) => {
        const exists = await db.query("SELECT 1 FROM cloud_accounts WHERE id = $1", [accountId]);
        if (!exists.rows.length) throw new SyncError(404, "找不到该用户。");
        const workspaces = await db.query("SELECT id FROM cloud_workspaces WHERE owner_id = $1 FOR UPDATE", [accountId]);
        const ids = workspaces.rows.map((row) => row.id);
        if (!ids.length) return [];
        const deletedRecords = await db.query(
            "DELETE FROM cloud_workspace_records WHERE workspace_id = ANY($1::uuid[]) RETURNING octet_length(cipher) AS bytes",
            [ids],
        );
        const recordBytes = deletedRecords.rows.reduce((sum, row) => sum + Number(row.bytes), 0);
        if (recordBytes > 0) await adjust(db, limits, null, -recordBytes);
        await db.query(
            `UPDATE cloud_workspace_assets
             SET obsolete = true,
                 counted_in_workspace = false,
                 lease_until = LEAST(lease_until, clock_timestamp())
             WHERE workspace_id = ANY($1::uuid[]) AND (NOT obsolete OR counted_in_workspace)`,
            [ids],
        );
        const cleared = await db.query(
            "UPDATE cloud_workspaces SET reset_generation = reset_generation + 1, bytes = 0, updated_at = clock_timestamp() WHERE id = ANY($1::uuid[]) RETURNING id, reset_generation",
            [ids],
        );
        return cleared.rows;
    });
    for (const row of clearedWorkspaces) {
        hub.publish({ type: "cleared", workspace: row.id, resetGeneration: row.reset_generation });
    }
}

/** 删除用户账号，清理其自有工作区记录并标记素材待回收，通知受影响的协作区并踢断连接。 */
export async function deleteAdminUser(pool, settings, hub, accountId) {
    requireInput(uuid.test(accountId), "用户标识无效。");
    const limits = settings.get();
    const affected = await transact(pool, async (db) => {
        const exists = await db.query("SELECT 1 FROM cloud_accounts WHERE id = $1 FOR UPDATE", [accountId]);
        if (!exists.rows.length) throw new SyncError(404, "找不到该用户。");
        const owned = await db.query("SELECT id FROM cloud_workspaces WHERE owner_id = $1 FOR UPDATE", [accountId]);
        const ownedIds = owned.rows.map((row) => row.id);
        const joined = await db.query(
            `SELECT m.workspace_id, w.epoch
             FROM cloud_workspace_members m
             JOIN cloud_workspaces w ON w.id = m.workspace_id
             WHERE m.account_id = $1 AND w.owner_id <> $1`,
            [accountId],
        );
        if (ownedIds.length) {
            const deletedRecords = await db.query(
                "DELETE FROM cloud_workspace_records WHERE workspace_id = ANY($1::uuid[]) RETURNING octet_length(cipher) AS bytes",
                [ownedIds],
            );
            const recordBytes = deletedRecords.rows.reduce((sum, row) => sum + Number(row.bytes), 0);
            if (recordBytes > 0) await adjust(db, limits, null, -recordBytes);
            await db.query(
                `UPDATE cloud_workspace_assets
                 SET obsolete = true,
                     counted_in_workspace = false,
                     lease_until = LEAST(lease_until, clock_timestamp())
                 WHERE workspace_id = ANY($1::uuid[])`,
                [ownedIds],
            );
        }
        await db.query("DELETE FROM cloud_accounts WHERE id = $1", [accountId]);
        return { ownedIds, joined: joined.rows };
    });
    hub.disconnectAccount(accountId);
    for (const workspaceId of affected.ownedIds) {
        hub.publish({ type: "deleted", workspace: workspaceId });
    }
    for (const row of affected.joined) {
        hub.publish({ type: "member_revoked", workspace: row.workspace_id, accountId, epoch: row.epoch });
    }
}

/** 生成 24 小时有效的一次性注册码（用于在关闭公开注册时定向发放给新用户）。 */
export async function createRegistrationInvite(pool, note = "") {
    const cleanNote = typeof note === "string" ? note.trim().slice(0, 80) : "";
    const id = randomUUID();
    const raw = randomUrlToken();
    const code = `${CLOUD_REGISTRATION_INVITE_PREFIX}${raw}`;
    const hint = `${code.slice(0, 9)}…${code.slice(-4)}`;
    const { rows } = await pool.query(
        `INSERT INTO cloud_registration_invites (id, code_hash, code_hint, note, expires_at)
         VALUES ($1, $2, $3, $4, clock_timestamp() + ($5 * interval '1 second'))
         RETURNING id, code_hint, note, expires_at, created_at`,
        [id, digest(code), hint, cleanNote, CLOUD_REGISTRATION_INVITE_TTL_SECONDS],
    );
    return {
        id: rows[0].id,
        code,
        codeHint: rows[0].code_hint,
        note: rows[0].note,
        expiresAt: rows[0].expires_at instanceof Date ? rows[0].expires_at.toISOString() : String(rows[0].expires_at),
        createdAt: rows[0].created_at instanceof Date ? rows[0].created_at.toISOString() : String(rows[0].created_at),
    };
}

/** 取消尚未使用的后台一次性注册码。 */
export async function cancelRegistrationInvite(pool, inviteId) {
    requireInput(uuid.test(inviteId), "注册码标识无效。");
    const updated = await pool.query(
        `UPDATE cloud_registration_invites
         SET revoked_at = clock_timestamp()
         WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL`,
        [inviteId],
    );
    if (!updated.rowCount) throw new SyncError(404, "该注册码不存在、已使用或已取消。");
}
