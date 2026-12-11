import { readFile } from "node:fs/promises";
import { cloudReleaseSchema } from "@infinite-canvas/shared/cloud-service";

const releaseKey = ({ platform, channel }) => `${platform}:${channel}`;

export async function initializeReleases(pool, file) {
    await readManifest(file);
    await pool.query(`
        CREATE TABLE IF NOT EXISTS cloud_releases (
            platform text NOT NULL,
            channel text NOT NULL,
            release jsonb NOT NULL,
            PRIMARY KEY (platform, channel)
        );
    `);
}

async function readManifest(file) {
    const data = JSON.parse(await readFile(file, "utf8"));
    const entries = cloudReleaseSchema.array().parse(data);
    const defaults = new Map(entries.map((entry) => [releaseKey(entry), entry]));
    if (entries.length !== defaults.size) throw new Error("发布清单包含重复的平台和渠道。");
    return defaults;
}

export async function readReleases(pool, file) {
    const [records, { rows }] = await Promise.all([readManifest(file), pool.query("SELECT release FROM cloud_releases")]);
    for (const { release } of rows) records.set(releaseKey(release), release);
    return records;
}

export async function readRelease(pool, file, platform, channel) {
    const { rows } = await pool.query("SELECT release FROM cloud_releases WHERE platform = $1 AND channel = $2", [platform, channel]);
    return rows[0]?.release ?? (await readManifest(file)).get(releaseKey({ platform, channel }));
}

export async function publishRelease(pool, file, release) {
    const { platform, channel, versionCode } = release;
    const fallback = (await readManifest(file)).get(releaseKey(release));
    if (fallback?.versionCode > versionCode) return false;
    if (platform === "android" && fallback?.versionCode === versionCode && fallback.sha256 !== release.sha256) {
        // 首次发布也要保护清单中已分发的 APK；若已有数据库发布，下面的原子更新以它为准。
        const stored = await pool.query("SELECT 1 FROM cloud_releases WHERE platform = $1 AND channel = $2", [platform, channel]);
        if (!stored.rowCount) return false;
    }
    const { rowCount } = await pool.query(`
        INSERT INTO cloud_releases (platform, channel, release) VALUES ($1, $2, $3)
        ON CONFLICT (platform, channel) DO UPDATE SET release = EXCLUDED.release
        WHERE cloud_releases.release->'versionCode' IS NULL
           OR (cloud_releases.release->>'versionCode')::bigint < (EXCLUDED.release->>'versionCode')::bigint
           OR ((cloud_releases.release->>'versionCode')::bigint = (EXCLUDED.release->>'versionCode')::bigint
               AND cloud_releases.release->'sha256' IS NOT DISTINCT FROM EXCLUDED.release->'sha256')
    `, [platform, channel, release]);
    return rowCount === 1;
}

/** 撤回后台已发布的版本记录；若静态默认清单仍有对应条目则会回退到默认清单。 */
export async function withdrawRelease(pool, file, platform, channel) {
    const { rowCount } = await pool.query(
        "DELETE FROM cloud_releases WHERE platform = $1 AND channel = $2",
        [platform, channel],
    );
    const fallback = (await readManifest(file)).get(releaseKey({ platform, channel })) ?? null;
    return { deleted: rowCount > 0, fallback };
}
