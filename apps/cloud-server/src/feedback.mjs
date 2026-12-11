import { createHmac, randomUUID } from "node:crypto";
import { mkdir, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import express from "express";
import {
    CLOUD_FEEDBACK_MAX_IMAGE_BYTES,
    CLOUD_FEEDBACK_PATH,
    cloudFeedbackAdminUpdateSchema,
    cloudFeedbackStatusSchema,
    cloudFeedbackSubmitSchema,
    cloudPlatformSchema,
} from "@infinite-canvas/shared/cloud-service";

const imageKeyPattern = /^[0-9a-f-]{36}\.(png|jpg|gif|webp|avif)$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const imageMime = {
    png: "image/png",
    jpg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    avif: "image/avif",
};

class FeedbackError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}

/** 按文件魔数校验图片真实格式，避免伪造 MIME 类型。 */
function detectImageExtension(bytes) {
    if (!Buffer.isBuffer(bytes) || !bytes.length) throw new FeedbackError("图片内容为空。");
    if (bytes.length > CLOUD_FEEDBACK_MAX_IMAGE_BYTES) {
        throw new FeedbackError("单张图片大小不能超过 5 MB。", 413);
    }
    const head = bytes.toString("ascii", 0, 6);
    if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "png";
    if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return "jpg";
    if (head === "GIF87a" || head === "GIF89a") return "gif";
    if (head.startsWith("RIFF") && bytes.toString("ascii", 8, 12) === "WEBP") return "webp";
    if (bytes.toString("ascii", 4, 8) === "ftyp" && ["avif", "avis"].includes(bytes.toString("ascii", 8, 12))) return "avif";
    throw new FeedbackError("图片格式无效，仅支持 PNG、JPEG、GIF、WebP 或 AVIF。");
}

function decodeBase64Image(input) {
    const clean = input.dataBase64.replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(clean) || clean.length % 4 !== 0) {
        throw new FeedbackError("图片编码无效，请重新选择图片后重试。");
    }
    const bytes = Buffer.from(clean, "base64");
    const ext = detectImageExtension(bytes);
    return {
        bytes,
        ext,
        mimeType: imageMime[ext],
        name: (input.name || "").slice(0, 120),
    };
}

function serializeFeedbackRow(row) {
    return {
        id: row.id,
        category: row.category,
        content: row.content,
        contact: row.contact,
        accountUsername: row.account_username,
        platform: row.platform,
        appVersion: row.app_version,
        deviceInfo: row.device_info,
        images: Array.isArray(row.images) ? row.images : [],
        status: row.status,
        adminNote: row.admin_note,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
}

export async function createFeedbackService(pool, env) {
    const root = path.resolve(env.CLOUD_FEEDBACK_MEDIA_DIR || "data/feedback", "objects");
    const imageBudget = Number(env.CLOUD_FEEDBACK_MEDIA_MAX_BYTES || 1024 ** 3);
    const rateLimit = Number(env.CLOUD_FEEDBACK_REQUESTS_PER_MINUTE || 5);
    if (!Number.isSafeInteger(imageBudget) || imageBudget <= 0) {
        throw new Error("CLOUD_FEEDBACK_MEDIA_MAX_BYTES 必须为正整数。");
    }
    if (!Number.isSafeInteger(rateLimit) || rateLimit < 1) {
        throw new Error("CLOUD_FEEDBACK_REQUESTS_PER_MINUTE 必须为正整数。");
    }

    await mkdir(root, { recursive: true });
    await pool.query(`
        CREATE TABLE IF NOT EXISTS cloud_feedback (
            id uuid PRIMARY KEY,
            category text NOT NULL,
            content text NOT NULL,
            contact text NOT NULL DEFAULT '',
            account_username text NOT NULL DEFAULT '',
            platform text NOT NULL,
            app_version text NOT NULL,
            device_info jsonb NOT NULL,
            images jsonb NOT NULL DEFAULT '[]',
            status text NOT NULL DEFAULT 'open',
            admin_note text NOT NULL DEFAULT '',
            created_at timestamptz NOT NULL DEFAULT now(),
            updated_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS idx_cloud_feedback_created_at ON cloud_feedback (created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_cloud_feedback_status ON cloud_feedback (status);
    `);

    async function diskObjects() {
        const names = await readdir(root);
        return names.filter((name) => imageKeyPattern.test(name));
    }

    async function removeFiles(keys) {
        for (const key of keys) {
            if (!imageKeyPattern.test(key)) continue;
            try {
                await unlink(path.join(root, key));
            } catch (error) {
                if (error?.code !== "ENOENT") console.warn("清理反馈图片失败", key, error.code ?? error.name);
            }
        }
    }

    async function withMediaLock(action) {
        const db = await pool.connect();
        let unlockError;
        try {
            await db.query("SELECT pg_advisory_lock(hashtext('infinite-canvas.feedback.media'))");
            try {
                return await action(db);
            } finally {
                try {
                    await db.query("SELECT pg_advisory_unlock(hashtext('infinite-canvas.feedback.media'))");
                } catch (error) {
                    unlockError = error;
                    console.warn("释放反馈媒体锁失败", error.code ?? error.name);
                }
            }
        } finally {
            db.release(unlockError);
        }
    }

    async function storeFeedbackImages(decodedImages) {
        if (!decodedImages.length) return [];
        const totalIncoming = decodedImages.reduce((sum, item) => sum + item.bytes.length, 0);
        let used = 0;
        for (const file of await diskObjects()) {
            const info = await stat(path.join(root, file)).catch(() => null);
            if (info) used += info.size;
        }
        if (used + totalIncoming > imageBudget) {
            throw new FeedbackError("服务端附件存储空间已满，请稍后重试或移除图片后提交。", 507);
        }

        const stored = [];
        try {
            for (const item of decodedImages) {
                const key = `${randomUUID()}.${item.ext}`;
                const finalPath = path.join(root, key);
                const tempPath = path.join(root, `.upload-${randomUUID()}.tmp`);
                await writeFile(tempPath, item.bytes, { flag: "wx" });
                await rename(tempPath, finalPath);
                stored.push({
                    key,
                    name: item.name,
                    mimeType: item.mimeType,
                    bytes: item.bytes.length,
                });
            }
            return stored;
        } catch (error) {
            await removeFiles(stored.map((item) => item.key));
            throw error;
        }
    }

    function publicRoutes(app, { secret }) {
        let minute = 0;
        const sources = new Map();

        const limiter = (req, res, next) => {
            const current = Math.floor(Date.now() / 60_000);
            if (minute !== current) {
                minute = current;
                sources.clear();
            }
            const source = createHmac("sha256", secret).update(`feedback:${req.ip}`).digest("hex");
            const count = sources.get(source) ?? 0;
            if (count >= rateLimit) {
                res.set("Retry-After", String(60 - Math.floor((Date.now() % 60_000) / 1000)));
                return void res.status(429).json({ error: "提交过于频繁，请稍后再试。" });
            }
            sources.set(source, count + 1);
            next();
        };

        const jsonParser = express.json({ limit: "32mb" });

        app.post(CLOUD_FEEDBACK_PATH, limiter, (req, res, next) => {
            jsonParser(req, res, (error) => {
                if (!error) return void next();
                if (error.status === 413) {
                    return void res.status(413).json({ error: "上传内容超过允许大小，请精简图片后重试。" });
                }
                return void res.status(400).json({ error: "请求体格式无效。" });
            });
        }, async (req, res, next) => {
            try {
                const parsed = cloudFeedbackSubmitSchema.safeParse(req.body);
                if (!parsed.success) {
                    return void res.status(400).json({ error: "反馈内容、设备信息或附件格式有误，请检查后重试。" });
                }
                const data = parsed.data;
                const decodedImages = data.images.map(decodeBase64Image);
                const id = randomUUID();

                const created = await withMediaLock(async (db) => {
                    const savedImages = await storeFeedbackImages(decodedImages);
                    try {
                        const { rows: [row] } = await db.query(`
                            INSERT INTO cloud_feedback (
                                id, category, content, contact, account_username,
                                platform, app_version, device_info, images
                            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
                            RETURNING id, created_at AS "createdAt"
                        `, [
                            id,
                            data.category,
                            data.content,
                            data.contact ?? "",
                            data.accountUsername ?? "",
                            data.platform,
                            data.appVersion,
                            data.deviceInfo,
                            JSON.stringify(savedImages),
                        ]);
                        return row;
                    } catch (error) {
                        await removeFiles(savedImages.map((item) => item.key));
                        throw error;
                    }
                });

                res.status(201).json(created);
            } catch (error) {
                if (error instanceof FeedbackError) {
                    return void res.status(error.status).json({ error: error.message });
                }
                next(error);
            }
        });
    }

    function adminRoutes(admin) {
        const router = express.Router();
        const json = express.json();

        router.get("/", async (req, res) => {
            const rawStatus = typeof req.query.status === "string" ? req.query.status.trim() : "";
            const rawPlatform = typeof req.query.platform === "string" ? req.query.platform.trim() : "";
            const q = typeof req.query.q === "string" ? req.query.q.trim() : "";

            const conditions = [];
            const params = [];
            if (rawStatus && rawStatus !== "all") {
                if (!cloudFeedbackStatusSchema.safeParse(rawStatus).success) {
                    return void res.status(400).json({ error: "无效的反馈状态筛选。" });
                }
                params.push(rawStatus);
                conditions.push(`status = $${params.length}`);
            }
            if (rawPlatform && rawPlatform !== "all") {
                if (!cloudPlatformSchema.safeParse(rawPlatform).success) {
                    return void res.status(400).json({ error: "无效的平台筛选。" });
                }
                params.push(rawPlatform);
                conditions.push(`platform = $${params.length}`);
            }
            if (q) {
                params.push(`%${q}%`);
                const idx = params.length;
                conditions.push(`(
                    content ILIKE $${idx}
                    OR contact ILIKE $${idx}
                    OR account_username ILIKE $${idx}
                    OR app_version ILIKE $${idx}
                    OR admin_note ILIKE $${idx}
                    OR device_info::text ILIKE $${idx}
                )`);
            }

            const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
            const [{ rows: summaryRows }, { rows: itemRows }] = await Promise.all([
                pool.query(`
                    SELECT
                        count(*)::int AS total,
                        count(*) FILTER (WHERE status = 'open')::int AS open,
                        count(*) FILTER (WHERE status = 'in_progress')::int AS "inProgress",
                        count(*) FILTER (WHERE status = 'resolved')::int AS resolved,
                        count(*) FILTER (WHERE status = 'closed')::int AS closed
                    FROM cloud_feedback
                `),
                pool.query(`
                    SELECT id, category, content, contact, account_username,
                           platform, app_version, device_info, images,
                           status, admin_note, created_at, updated_at
                    FROM cloud_feedback
                    ${where}
                    ORDER BY created_at DESC
                    LIMIT 200
                `, params),
            ]);

            const summary = summaryRows[0] ?? { total: 0, open: 0, inProgress: 0, resolved: 0, closed: 0 };
            res.json({ summary, items: itemRows.map(serializeFeedbackRow) });
        });

        router.get("/:id/images/:key", async (req, res, next) => {
            const { id, key } = req.params;
            if (!uuidPattern.test(id)) return void res.status(404).json({ error: "找不到该反馈。" });
            const matched = imageKeyPattern.exec(key);
            if (!matched) return void res.status(404).json({ error: "找不到该图片。" });

            const { rows: [row] } = await pool.query("SELECT images FROM cloud_feedback WHERE id = $1", [id]);
            const images = Array.isArray(row?.images) ? row.images : [];
            if (!images.some((item) => item && item.key === key)) {
                return void res.status(404).json({ error: "找不到该图片。" });
            }

            res.set({
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
                "Content-Security-Policy": "sandbox; default-src 'none'",
            });
            res.type(imageMime[matched[1]]);
            res.sendFile(key, { root, cacheControl: false }, (error) => {
                if (error?.status === 404) {
                    res.removeHeader("Content-Type");
                    res.status(404).json({ error: "图片文件不存在或已被清理。" });
                } else if (error) {
                    next(error);
                }
            });
        });

        router.put("/:id", json, async (req, res) => {
            const { id } = req.params;
            if (!uuidPattern.test(id)) return void res.status(404).json({ error: "找不到该反馈。" });
            const parsed = cloudFeedbackAdminUpdateSchema.safeParse(req.body);
            if (!parsed.success) return void res.status(400).json({ error: "状态或备注格式有误。" });

            const { rows: [row] } = await pool.query(`
                UPDATE cloud_feedback
                SET status = $2, admin_note = $3, updated_at = now()
                WHERE id = $1
                RETURNING id, category, content, contact, account_username,
                          platform, app_version, device_info, images,
                          status, admin_note, created_at, updated_at
            `, [id, parsed.data.status, parsed.data.adminNote ?? ""]);
            if (!row) return void res.status(404).json({ error: "找不到该反馈。" });
            res.json(serializeFeedbackRow(row));
        });

        router.delete("/:id", async (req, res) => {
            const { id } = req.params;
            if (!uuidPattern.test(id)) return void res.status(404).json({ error: "找不到该反馈。" });

            const removedKeys = await withMediaLock(async (db) => {
                const { rows: [row] } = await db.query(
                    "DELETE FROM cloud_feedback WHERE id = $1 RETURNING images",
                    [id],
                );
                if (!row) return null;
                const keys = Array.isArray(row.images) ? row.images.map((item) => item?.key).filter(Boolean) : [];
                await removeFiles(keys);
                return keys;
            });

            if (removedKeys === null) return void res.status(404).json({ error: "找不到该反馈。" });
            res.json({ ok: true });
        });

        admin.use("/feedback", router);
    }

    return { publicRoutes, adminRoutes };
}
