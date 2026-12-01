/** 云端协同的默认配置（字节、台数、秒数），可在管理后台热更新并持久化到 PostgreSQL。 */
export const defaultSyncSettings = {
    enabled: false,
    workspaceBytes: 1024 * 1024 * 1024, // 1 GiB
    totalBytes: 20 * 1024 * 1024 * 1024, // 20 GiB
    assetBytes: 200 * 1024 * 1024, // 200 MiB
    recordBytes: 16 * 1024 * 1024, // 16 MiB
    devices: 5,
    linkSeconds: 15 * 60, // 15 分钟
    requestsPerMinute: 120,
    sweepSeconds: 300, // 5 分钟
};

function envPositive(env, name, fallback) {
    const raw = env[name];
    if (raw === undefined || raw === "") return fallback;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`请为 ${name} 配置正整数。`);
    return value;
}

export function seedSyncSettings(env) {
    const settings = {
        enabled: env.CLOUD_SYNC_ENABLED === "true",
        workspaceBytes: envPositive(env, "CLOUD_SYNC_WORKSPACE_BYTES", defaultSyncSettings.workspaceBytes),
        totalBytes: envPositive(env, "CLOUD_SYNC_TOTAL_BYTES", defaultSyncSettings.totalBytes),
        assetBytes: envPositive(env, "CLOUD_SYNC_ASSET_BYTES", defaultSyncSettings.assetBytes),
        recordBytes: envPositive(env, "CLOUD_SYNC_RECORD_BYTES", defaultSyncSettings.recordBytes),
        devices: envPositive(env, "CLOUD_SYNC_DEVICES", defaultSyncSettings.devices),
        linkSeconds: envPositive(env, "CLOUD_SYNC_LINK_SECONDS", defaultSyncSettings.linkSeconds),
        requestsPerMinute: envPositive(env, "CLOUD_SYNC_REQUESTS_PER_MINUTE", defaultSyncSettings.requestsPerMinute),
        sweepSeconds: envPositive(env, "CLOUD_SYNC_SWEEP_SECONDS", defaultSyncSettings.sweepSeconds),
    };
    return validateSyncSettings(settings);
}

/** 校验后台提交或初始化的云端协同配置，返回规范化后的配置对象。 */
export function validateSyncSettings(input) {
    if (!input || typeof input !== "object") throw new Error("配置内容格式有误。");
    const enabled = input.enabled;
    if (typeof enabled !== "boolean") throw new Error("云端协同开关必须为布尔值。");
    const int = (name, label, min, max) => {
        const value = Number(input[name]);
        if (!Number.isSafeInteger(value) || value < min || (max !== undefined && value > max)) {
            throw new Error(`${label}必须为合法正整数。`);
        }
        return value;
    };
    const workspaceBytes = int("workspaceBytes", "单工作区存储上限", 1024 * 1024);
    const totalBytes = int("totalBytes", "全站存储总上限", 1024 * 1024);
    const assetBytes = int("assetBytes", "单素材大小上限", 1024 * 1024);
    const recordBytes = int("recordBytes", "单条加密记录上限", 64 * 1024, 128 * 1024 * 1024);
    const devices = int("devices", "单工作区设备上限", 1, 100);
    const linkSeconds = int("linkSeconds", "限时链接有效期", 60, 604800);
    const requestsPerMinute = int("requestsPerMinute", "单来源每分钟请求上限", 10, 100000);
    const sweepSeconds = int("sweepSeconds", "过期清理巡检间隔", 10, 86400);
    if (assetBytes > workspaceBytes) throw new Error("单素材大小上限不能大于单工作区存储上限。");
    if (workspaceBytes > totalBytes) throw new Error("单工作区存储上限不能大于全站存储总上限。");
    return { enabled, workspaceBytes, totalBytes, assetBytes, recordBytes, devices, linkSeconds, requestsPerMinute, sweepSeconds };
}

function rowToSettings(row) {
    return {
        enabled: Boolean(row.enabled),
        workspaceBytes: Number(row.workspace_bytes),
        totalBytes: Number(row.total_bytes),
        assetBytes: Number(row.asset_bytes),
        recordBytes: Number(row.record_bytes),
        devices: Number(row.devices),
        linkSeconds: Number(row.link_seconds),
        requestsPerMinute: Number(row.requests_per_minute),
        sweepSeconds: Number(row.sweep_seconds),
        updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
    };
}

/** 管理后台可动态读写的云端协同配置存储，支持内存缓存与订阅热更新。 */
export class SyncSettingsStore {
    #pool;
    #current;
    #listeners = new Set();

    constructor(pool, initial) {
        this.#pool = pool;
        this.#current = { ...initial, updatedAt: new Date().toISOString() };
    }

    async initialize() {
        await this.#pool.query(`
            CREATE TABLE IF NOT EXISTS cloud_sync_settings (
                singleton boolean PRIMARY KEY CHECK (singleton),
                enabled boolean NOT NULL,
                workspace_bytes bigint NOT NULL CHECK (workspace_bytes > 0),
                total_bytes bigint NOT NULL CHECK (total_bytes > 0),
                asset_bytes bigint NOT NULL CHECK (asset_bytes > 0),
                record_bytes bigint NOT NULL CHECK (record_bytes > 0),
                devices integer NOT NULL CHECK (devices > 0),
                link_seconds integer NOT NULL CHECK (link_seconds > 0),
                requests_per_minute integer NOT NULL CHECK (requests_per_minute > 0),
                sweep_seconds integer NOT NULL CHECK (sweep_seconds > 0),
                updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
            );
        `);
        const s = this.#current;
        await this.#pool.query(
            `INSERT INTO cloud_sync_settings (
                singleton, enabled, workspace_bytes, total_bytes, asset_bytes, record_bytes,
                devices, link_seconds, requests_per_minute, sweep_seconds
            ) VALUES (true, $1, $2, $3, $4, $5, $6, $7, $8, $9)
            ON CONFLICT (singleton) DO NOTHING`,
            [s.enabled, s.workspaceBytes, s.totalBytes, s.assetBytes, s.recordBytes, s.devices, s.linkSeconds, s.requestsPerMinute, s.sweepSeconds],
        );
        await this.reload(false);
    }

    get() {
        return this.#current;
    }

    subscribe(listener) {
        this.#listeners.add(listener);
        return () => { this.#listeners.delete(listener); };
    }

    async reload(notify = true) {
        const { rows } = await this.#pool.query("SELECT * FROM cloud_sync_settings WHERE singleton = true");
        if (!rows.length) return this.#current;
        const previous = this.#current;
        this.#current = rowToSettings(rows[0]);
        if (notify) {
            for (const listener of this.#listeners) listener(this.#current, previous);
        }
        return this.#current;
    }

    async update(input) {
        const next = validateSyncSettings(input);
        const previous = this.#current;
        const { rows } = await this.#pool.query(
            `UPDATE cloud_sync_settings
            SET enabled = $1, workspace_bytes = $2, total_bytes = $3, asset_bytes = $4, record_bytes = $5,
                devices = $6, link_seconds = $7, requests_per_minute = $8, sweep_seconds = $9, updated_at = clock_timestamp()
            WHERE singleton = true
            RETURNING *`,
            [next.enabled, next.workspaceBytes, next.totalBytes, next.assetBytes, next.recordBytes, next.devices, next.linkSeconds, next.requestsPerMinute, next.sweepSeconds],
        );
        this.#current = rowToSettings(rows[0]);
        await this.#pool.query("SELECT pg_notify('cloud_sync_events', $1)", [JSON.stringify({ type: "settings" })]).catch(() => {});
        for (const listener of this.#listeners) listener(this.#current, previous);
        return this.#current;
    }
}
