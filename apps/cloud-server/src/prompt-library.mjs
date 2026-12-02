import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import express from "express";
import { CLOUD_PROMPT_INDEX_PATH, DEFAULT_PROMPT_SOURCES, parseJsonSource } from "@infinite-canvas/shared/prompts";
import { downloadPromptResource, PromptError, publicPromptUrl } from "./prompt-download.mjs";

const sourceLimit = 16 * 1024 ** 2;
const imageLimit = 30 * 1024 ** 2;
const imagePrefix = "/v1/prompts/images/";
const imageKey = /^[a-f0-9]{64}\.(png|jpg|gif|webp|avif)$/;
const imageMime = { png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif" };
const text = (value) => typeof value === "string" ? value.trim() : "";

function attribution(value) {
    if (!value) return "";
    try { return publicPromptUrl(value).href; } catch { return ""; }
}

function imageLinks(prompt) {
    return [prompt.coverUrl, ...prompt.referenceImageUrls].filter(Boolean);
}

function storedImage(url) {
    if (!url?.startsWith(imagePrefix)) return undefined;
    const key = url.slice(imagePrefix.length);
    return imageKey.test(key) ? key : undefined;
}

function imageExtension(bytes) {
    const kind = bytes.toString("ascii", 0, 6);
    if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "png";
    if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return "jpg";
    if (kind === "GIF87a" || kind === "GIF89a") return "gif";
    if (kind.startsWith("RIFF") && bytes.toString("ascii", 8, 12) === "WEBP") return "webp";
    if (bytes.toString("ascii", 4, 8) === "ftyp" && ["avif", "avis"].includes(bytes.toString("ascii", 8, 12))) return "avif";
    throw new PromptError("图片格式无效，请使用 PNG、JPEG、GIF、WebP 或 AVIF。");
}

export async function createPromptLibrary(pool, env) {
    const root = path.resolve(env.CLOUD_PROMPT_MEDIA_DIR || "data/prompt-library", "objects");
    const imageBudget = Number(env.CLOUD_PROMPT_MEDIA_MAX_BYTES || 1024 ** 3);
    if (!Number.isSafeInteger(imageBudget) || imageBudget <= 0) throw new Error("CLOUD_PROMPT_MEDIA_MAX_BYTES 必须为正整数。");
    await mkdir(root, { recursive: true });
    await pool.query(`
        CREATE TABLE IF NOT EXISTS cloud_prompt_sources (
            id text PRIMARY KEY, source jsonb NOT NULL, candidates jsonb NOT NULL DEFAULT '[]', fetched_at timestamptz
        );
        CREATE TABLE IF NOT EXISTS cloud_prompt_entries (
            id text PRIMARY KEY, source_id text REFERENCES cloud_prompt_sources(id), candidate_id text,
            draft jsonb NOT NULL, published jsonb, revision integer NOT NULL DEFAULT 1,
            UNIQUE (source_id, candidate_id)
        );
    `);
    for (const source of DEFAULT_PROMPT_SOURCES) {
        await pool.query("INSERT INTO cloud_prompt_sources (id, source) VALUES ($1, $2) ON CONFLICT DO NOTHING", [source.id, source]);
    }

    async function diskObjects() {
        const names = await readdir(root);
        return names.filter((name) => imageKey.test(name) || /^\.upload-[0-9a-f-]+\.tmp$/.test(name));
    }

    async function prune(db) {
        const { rows } = await db.query("SELECT draft, published FROM cloud_prompt_entries");
        const referenced = new Set(rows.flatMap(({ draft, published }) => [draft, published].filter(Boolean).flatMap(imageLinks).map(storedImage)));
        for (const name of await diskObjects()) {
            if (!referenced.has(name)) await unlink(path.join(root, name));
        }
    }

    async function withMediaLock(action) {
        const db = await pool.connect();
        let unlockError;
        try {
            await db.query("SELECT pg_advisory_lock(hashtext('infinite-canvas.prompt-library.media'))");
            try {
                await prune(db);
                return await action(db);
            } finally {
                try { await prune(db); } catch (error) { console.warn("清理提示词图片失败", error.code ?? error.name); }
                try { await db.query("SELECT pg_advisory_unlock(hashtext('infinite-canvas.prompt-library.media'))"); }
                catch (error) { unlockError = error; console.warn("释放提示词媒体锁失败", error.code ?? error.name); }
            }
        } finally { db.release(unlockError); }
    }

    async function storeImage(bytes) {
        if (!Buffer.isBuffer(bytes) || !bytes.length) throw new PromptError("请选择有效的图片文件。");
        const extension = imageExtension(bytes);
        const key = `${createHash("sha256").update(bytes).digest("hex")}.${extension}`;
        const final = path.join(root, key);
        const exists = await stat(final).then(() => true, (error) => { if (error.code !== "ENOENT") throw error; return false; });
        if (!exists) {
            let used = 0;
            for (const file of await diskObjects()) used += (await stat(path.join(root, file))).size;
            if (used + bytes.length > imageBudget) throw new PromptError("公共库图片空间不足，请移除不再使用的图片后重试。", 409);
            const temporary = path.join(root, `.upload-${randomUUID()}.tmp`);
            await writeFile(temporary, bytes, { flag: "wx" });
            await rename(temporary, final);
        }
        return imagePrefix + key;
    }

    async function sourceById(id) {
        const { rows: [row] } = await pool.query("SELECT source, candidates, fetched_at FROM cloud_prompt_sources WHERE id = $1", [id]);
        if (!row) throw new PromptError("找不到该提示词来源。", 404);
        return row;
    }

    async function entryById(db, id, revision) {
        const { rows: [row] } = await db.query("SELECT id, draft, published, revision FROM cloud_prompt_entries WHERE id = $1", [id]);
        if (!row) throw new PromptError("找不到该提示词。", 404);
        if (row.revision !== revision) throw new PromptError("条目已有更新，请重新打开后再操作。", 409);
        return row;
    }

    async function writeEntry(db, id, draft, published, revision) {
        const { rows: [row] } = await db.query(`
            UPDATE cloud_prompt_entries SET draft = $2, published = $3, revision = revision + 1
            WHERE id = $1 AND revision = $4 RETURNING id, draft, published, revision
        `, [id, draft, published, revision]);
        if (!row) throw new PromptError("条目已有更新，请重新打开后再操作。", 409);
        return row;
    }

    function draftData(input, previous) {
        const { title, prompt, description, tags, coverUrl, referenceImageUrls } = input ?? {};
        if (!text(title) || !text(prompt)) throw new PromptError("请填写标题和提示词正文。");
        if (!Array.isArray(tags) || !Array.isArray(referenceImageUrls)) throw new PromptError("标签和参考图格式有误。");
        const oldImages = new Set(previous ? imageLinks(previous) : []);
        const validateImage = (value) => {
            if (!text(value)) return "";
            if (storedImage(value) && oldImages.has(value)) return value;
            return publicPromptUrl(value).href;
        };
        const now = new Date().toISOString();
        return {
            ...previous, title: text(title), prompt: text(prompt), description: text(description),
            tags: [...new Set(tags.map(text).filter(Boolean))],
            coverUrl: validateImage(coverUrl),
            referenceImageUrls: [...new Set(referenceImageUrls.map(validateImage).filter(Boolean))],
            preview: "", createdAt: previous?.createdAt || now, updatedAt: now,
        };
    }

    function adminRoutes(admin) {
        const router = express.Router();
        const json = express.json();
        router.post("/image-preview", json, async (req, res, next) => {
            const address = text(req.body?.url);
            if (!address) throw new PromptError("请填写图片地址。");
            res.set({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox; default-src 'none'" });
            const key = storedImage(address);
            if (key) {
                res.type(imageMime[imageKey.exec(key)[1]]);
                return res.sendFile(key, { root, cacheControl: false }, (error) => {
                    if (error?.status === 404) {
                        res.removeHeader("Content-Type");
                        next(new PromptError("找不到该图片。", 404));
                    }
                    else if (error) next(error);
                });
            }
            const controller = new AbortController();
            const cancel = () => controller.abort();
            res.once("close", cancel);
            try {
                const { bytes } = await downloadPromptResource(address, imageLimit, true, controller.signal);
                if (!controller.signal.aborted) res.type(imageMime[imageExtension(bytes)]).send(bytes);
            } catch (error) {
                if (!controller.signal.aborted) throw error;
            } finally {
                res.off("close", cancel);
            }
        });
        router.get("/sources", async (_req, res) => {
            const { rows } = await pool.query("SELECT source, fetched_at, jsonb_array_length(candidates) AS count FROM cloud_prompt_sources ORDER BY source->>'name'");
            res.json(rows);
        });
        router.post("/sources", json, async (req, res) => {
            const { name, url, homepage } = req.body ?? {};
            if (!text(name)) throw new PromptError("请填写来源名称。");
            const source = { id: randomUUID(), name: text(name), url: publicPromptUrl(url).href, homepage: attribution(text(homepage)), enabled: true, builtIn: false };
            await pool.query("INSERT INTO cloud_prompt_sources (id, source) VALUES ($1, $2)", [source.id, source]);
            res.status(201).json(source);
        });
        router.get("/sources/:id", async (req, res) => res.json(await sourceById(req.params.id)));
        router.put("/sources/:id", json, async (req, res) => {
            const { source } = await sourceById(req.params.id);
            const { name, url, homepage, enabled } = req.body ?? {};
            if (!text(name) || typeof enabled !== "boolean") throw new PromptError("请填写来源名称和启用状态。");
            const updated = { ...source, name: text(name), url: publicPromptUrl(url).href, homepage: attribution(text(homepage)), enabled };
            const result = await pool.query(`
                UPDATE cloud_prompt_sources SET source = $2,
                    candidates = CASE WHEN source->>'url' = $3 THEN candidates ELSE '[]'::jsonb END,
                    fetched_at = CASE WHEN source->>'url' = $3 THEN fetched_at END
                WHERE id = $1 AND source = $4
            `, [source.id, updated, updated.url, source]);
            if (!result.rowCount) throw new PromptError("来源已更改，请刷新后再操作。", 409);
            res.json(updated);
        });
        router.post("/sources/:id/refresh", async (req, res) => {
            const { source } = await sourceById(req.params.id);
            if (!source.enabled) throw new PromptError("请先启用此来源。", 409);
            const { bytes, url } = await downloadPromptResource(source.url, sourceLimit);
            let candidates;
            try {
                candidates = parseJsonSource(JSON.parse(bytes.toString("utf8")), { ...source, url });
                if (source.builtIn && !candidates.length) throw new Error("空来源");
            } catch { throw new PromptError("未能解析提示词来源，请检查 JSON 格式和内容。"); }
            const result = await pool.query(`
                UPDATE cloud_prompt_sources SET candidates = $2, fetched_at = now()
                WHERE id = $1 AND source = $3 RETURNING source, candidates, fetched_at
            `, [source.id, JSON.stringify(candidates), source]);
            if (!result.rowCount) throw new PromptError("来源已更改，请重新拉取。", 409);
            res.json(result.rows[0]);
        });
        router.post("/sources/:id/import", json, async (req, res) => {
            const { source, candidates } = await sourceById(req.params.id);
            if (!source.enabled) throw new PromptError("请先启用此来源。", 409);
            const { ids } = req.body ?? {};
            if (!Array.isArray(ids) || !ids.length || !ids.every((id) => typeof id === "string")) throw new PromptError("请选择有效的候选提示词。");
            const indexed = new Map(candidates.map((candidate) => [candidate.id, candidate]));
            const selected = [...new Set(ids)].map((id) => indexed.get(id));
            if (selected.some((candidate) => !candidate)) throw new PromptError("候选已更新，请刷新后重新选择。", 409);
            const drafts = selected.map((candidate) => {
                const id = randomUUID();
                return { id, candidate_id: candidate.id, draft: { ...candidate, id, preview: "", sourceUrl: attribution(candidate.sourceUrl) || source.homepage } };
            });
            const { rows } = await pool.query(`
                INSERT INTO cloud_prompt_entries (id, source_id, candidate_id, draft)
                SELECT id, $1, candidate_id, draft FROM jsonb_to_recordset($2) AS item(id text, candidate_id text, draft jsonb)
                ON CONFLICT (source_id, candidate_id) DO UPDATE SET id = cloud_prompt_entries.id
                RETURNING id
            `, [source.id, JSON.stringify(drafts)]);
            res.json(rows.map(({ id }) => id));
        });
        router.get("/entries", async (_req, res) => {
            const { rows } = await pool.query("SELECT id, draft, published, revision FROM cloud_prompt_entries ORDER BY draft->>'updatedAt' DESC, id");
            res.json(rows);
        });
        router.post("/entries", json, async (req, res) => {
            const id = randomUUID();
            const draft = { ...draftData(req.body), id };
            const { rows: [row] } = await pool.query("INSERT INTO cloud_prompt_entries (id, draft) VALUES ($1, $2) RETURNING id, draft, published, revision", [id, draft]);
            res.status(201).json(row);
        });
        router.put("/entries/:id", json, async (req, res) => {
            const updated = await withMediaLock(async (db) => {
                const row = await entryById(db, req.params.id, req.body?.revision);
                return writeEntry(db, row.id, draftData(req.body, row.draft), row.published, row.revision);
            });
            res.json(updated);
        });
        router.post("/entries/:id/images", express.raw({ type: "application/octet-stream", limit: imageLimit, inflate: false }), async (req, res) => {
            const { role, revision } = req.query;
            if (role !== "cover" && role !== "reference") throw new PromptError("请选择封面或参考图。");
            const updated = await withMediaLock(async (db) => {
                const row = await entryById(db, req.params.id, Number(revision));
                const image = await storeImage(req.body);
                const draft = { ...row.draft, updatedAt: new Date().toISOString() };
                if (role === "cover") draft.coverUrl = image;
                else draft.referenceImageUrls = [...new Set([...draft.referenceImageUrls, image])];
                return writeEntry(db, row.id, draft, row.published, row.revision);
            });
            res.status(201).json(updated);
        });
        router.post("/entries/:id/publish", json, async (req, res) => {
            const updated = await withMediaLock(async (db) => {
                const row = await entryById(db, req.params.id, req.body?.revision);
                const imageUrls = new Map();
                for (const image of new Set(imageLinks(row.draft))) {
                    try {
                        if (storedImage(image)) {
                            await stat(path.join(root, storedImage(image)));
                            imageUrls.set(image, image);
                        } else {
                            const { bytes } = await downloadPromptResource(image, imageLimit, true);
                            imageUrls.set(image, await storeImage(bytes));
                        }
                    } catch (error) {
                        throw new PromptError(`图片发布失败（${image}）：${error instanceof PromptError ? error.message : "无法读取图片。"}`, error instanceof PromptError ? error.status : 409);
                    }
                }
                const draft = { ...row.draft, coverUrl: imageUrls.get(row.draft.coverUrl) || "", referenceImageUrls: row.draft.referenceImageUrls.map((url) => imageUrls.get(url)), preview: "" };
                return writeEntry(db, row.id, draft, draft, row.revision);
            });
            res.json(updated);
        });
        router.post("/entries/:id/unpublish", json, async (req, res) => {
            const updated = await withMediaLock(async (db) => {
                const row = await entryById(db, req.params.id, req.body?.revision);
                return writeEntry(db, row.id, row.draft, null, row.revision);
            });
            res.json(updated);
        });
        router.use((error, _req, res, next) => {
            if (error instanceof PromptError) return void res.status(error.status).json({ error: error.message });
            if (error.status === 413) return void res.status(413).json({ error: "上传内容超过允许大小。" });
            next(error);
        });
        admin.use("/prompts", router);
    }

    function publicRoutes(app) {
        const router = express.Router();
        router.use((_req, res, next) => {
            res.set({ "Access-Control-Allow-Origin": "*", "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" });
            next();
        });
        router.get("/index.json", async (_req, res) => {
            const { rows } = await pool.query("SELECT published FROM cloud_prompt_entries WHERE published IS NOT NULL ORDER BY published->>'updatedAt' DESC, id");
            res.json(rows.map(({ published }) => published));
        });
        router.get("/images/:key", async (req, res, next) => {
            const { key } = req.params;
            const extension = imageKey.exec(key)?.[1];
            if (!extension) return void res.sendStatus(404);
            const address = imagePrefix + key;
            const { rowCount } = await pool.query(`
                SELECT 1 FROM cloud_prompt_entries WHERE published IS NOT NULL
                    AND (published->>'coverUrl' = $1 OR (published->'referenceImageUrls') ? $1) LIMIT 1
            `, [address]);
            if (!rowCount) return void res.sendStatus(404);
            res.type(imageMime[extension]).set("Content-Security-Policy", "sandbox; default-src 'none'");
            res.sendFile(key, { root, cacheControl: false }, (error) => {
                if (error?.status === 404) res.sendStatus(404);
                else if (error) next(error);
            });
        });
        app.use(path.posix.dirname(CLOUD_PROMPT_INDEX_PATH), router);
    }

    return { adminRoutes, publicRoutes };
}
