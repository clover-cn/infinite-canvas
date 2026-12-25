import { createHmac } from "node:crypto";

const daySql = "(clock_timestamp() AT TIME ZONE 'Asia/Shanghai')::date";

export async function initializeUsage(pool) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS cloud_usage_seen (
            day date NOT NULL,
            platform text NOT NULL,
            visitor text NOT NULL,
            version text NOT NULL,
            cloud_enabled boolean NOT NULL,
            PRIMARY KEY (day, platform, visitor)
        );
        CREATE TABLE IF NOT EXISTS cloud_usage_daily (
            day date NOT NULL,
            platform text NOT NULL,
            version text NOT NULL,
            cloud_enabled boolean NOT NULL,
            installs bigint NOT NULL,
            PRIMARY KEY (day, platform, version, cloud_enabled)
        );
        CREATE TABLE IF NOT EXISTS cloud_observed_builds (
            platform text NOT NULL,
            channel text NOT NULL DEFAULT '',
            version text NOT NULL,
            build_id text NOT NULL DEFAULT '',
            version_code bigint NOT NULL DEFAULT 0,
            last_seen_at timestamptz NOT NULL DEFAULT now(),
            PRIMARY KEY (platform, channel, version, build_id, version_code)
        );
        CREATE INDEX IF NOT EXISTS idx_cloud_observed_builds_last_seen ON cloud_observed_builds (last_seen_at DESC);
    `);
}

export async function recordUsage(pool, secret, input) {
    const { rows } = await pool.query(`SELECT to_char(${daySql}, 'YYYY-MM-DD') AS day`);
    const { day } = rows[0];
    const visitor = createHmac("sha256", secret).update(`${day}:${input.dailyId}`).digest("hex");
    // 使用数据库时钟判断日界线，避免归档后重新写入前一天的去重记录。
    await pool.query(`
        INSERT INTO cloud_usage_seen (day, platform, visitor, version, cloud_enabled)
        SELECT $1::date, $2, $3, $4, $5 WHERE $1::date = ${daySql}
        ON CONFLICT (day, platform, visitor) DO UPDATE SET version = EXCLUDED.version, cloud_enabled = EXCLUDED.cloud_enabled
        WHERE (cloud_usage_seen.version, cloud_usage_seen.cloud_enabled) IS DISTINCT FROM (EXCLUDED.version, EXCLUDED.cloud_enabled)
    `, [day, input.platform, visitor, input.version, input.cloudEnabled]);
    await pool.query(`
        INSERT INTO cloud_observed_builds (platform, channel, version, build_id, version_code, last_seen_at)
        VALUES ($1, $2, $3, $4, $5, now())
        ON CONFLICT (platform, channel, version, build_id, version_code)
        DO UPDATE SET last_seen_at = now()
    `, [
        input.platform,
        input.channel ?? "",
        input.version,
        input.buildId ?? "",
        input.versionCode ?? 0,
    ]);
}

export async function archiveUsage(pool) {
    await pool.query(`
        WITH completed AS (
            DELETE FROM cloud_usage_seen WHERE day < ${daySql}
            RETURNING day, platform, version, cloud_enabled
        )
        INSERT INTO cloud_usage_daily (day, platform, version, cloud_enabled, installs)
        SELECT day, platform, version, cloud_enabled, count(*) FROM completed GROUP BY 1, 2, 3, 4
        ON CONFLICT (day, platform, version, cloud_enabled) DO UPDATE
        SET installs = cloud_usage_daily.installs + EXCLUDED.installs
    `);
}

export async function readUsage(pool, from, through) {
    const { rows } = await pool.query(`
        SELECT to_char(day, 'YYYY-MM-DD') AS day, platform, version, cloud_enabled AS "cloudEnabled", sum(installs)::text AS installs
        FROM (
            SELECT day, platform, version, cloud_enabled, installs FROM cloud_usage_daily WHERE day BETWEEN $1::date AND $2::date
            UNION ALL
            SELECT day, platform, version, cloud_enabled, count(*) AS installs FROM cloud_usage_seen
            WHERE day BETWEEN $1::date AND $2::date GROUP BY 1, 2, 3, 4
        ) AS usage
        GROUP BY 1, 2, 3, 4 ORDER BY 1 DESC, 2, 3, 4
    `, [from, through]);
    return rows;
}

/** 汇总历史全部日期各平台的累计活跃安装人次与覆盖天数（现有协议按日轮换标识，无法跨日去重）。 */
export async function readUsageSummary(pool) {
    const { rows } = await pool.query(`
        SELECT platform, sum(installs)::text AS total, count(DISTINCT day)::int AS days
        FROM (
            SELECT day, platform, installs FROM cloud_usage_daily
            UNION ALL
            SELECT day, platform, count(*) AS installs FROM cloud_usage_seen GROUP BY 1, 2
        ) AS usage
        GROUP BY 1
    `);
    return rows;
}

/** 读取后台最近收到的各端线上实测版本、构建标识与版本代码，便于发布软件更新时核对。 */
export async function readObservedBuilds(pool) {
    const { rows } = await pool.query(`
        SELECT platform, channel, version, build_id AS "buildId", version_code AS "versionCode", last_seen_at AS "lastSeenAt"
        FROM cloud_observed_builds
        ORDER BY last_seen_at DESC
        LIMIT 50
    `);
    return rows.map((row) => ({
        platform: row.platform,
        channel: row.channel || null,
        version: row.version,
        buildId: row.buildId || null,
        versionCode: Number(row.versionCode) > 0 ? Number(row.versionCode) : null,
        lastSeenAt: row.lastSeenAt,
    }));
}
