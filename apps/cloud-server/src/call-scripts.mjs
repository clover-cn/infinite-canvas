import { randomUUID } from "node:crypto";
import express from "express";
import { CLOUD_CALL_SCRIPTS_PATH, cloudCallScriptInputSchema } from "@infinite-canvas/shared/cloud-service";

const selectColumns = `
    id,
    name,
    description,
    capability,
    audio_reference AS "audioReference",
    source,
    logo,
    invert_in_dark AS "invertInDark",
    updated_at AS "updatedAt"
`;

function toScript(row) {
    return {
        id: row.id,
        name: row.name,
        description: row.description ?? "",
        capability: row.capability,
        ...(row.capability === "audio" && row.audioReference ? { audioReference: row.audioReference } : {}),
        source: row.source,
        ...(row.logo ? { logo: row.logo } : {}),
        ...(row.invertInDark ? { invertInDark: true } : {}),
        updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : String(row.updatedAt),
    };
}

function normalizeInput(body) {
    const parsed = cloudCallScriptInputSchema.safeParse(body);
    if (!parsed.success) {
        const message = parsed.error.issues[0]?.message;
        return { error: message && !message.startsWith("Invalid") && !message.startsWith("Too small") ? message : "请完整填写脚本名称、适用类型与源码，并检查图标格式。" };
    }
    const data = parsed.data;
    return {
        data: {
            name: data.name,
            description: data.description,
            capability: data.capability,
            audioReference: data.capability === "audio" ? (data.audioReference ?? null) : null,
            source: data.source,
            logo: data.logo ?? null,
            invertInDark: Boolean(data.logo && data.invertInDark),
        },
    };
}

/** 创建云端调用脚本管理服务，提供后台增删改查与客户端公开下发接口。 */
export async function createCallScriptsService(pool) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS cloud_call_scripts (
            id text PRIMARY KEY,
            name text NOT NULL,
            description text NOT NULL DEFAULT '',
            capability text NOT NULL,
            audio_reference text,
            source text NOT NULL,
            logo text,
            invert_in_dark boolean NOT NULL DEFAULT false,
            created_at timestamptz NOT NULL DEFAULT now(),
            updated_at timestamptz NOT NULL DEFAULT now()
        )
    `);

    async function listAll() {
        const { rows } = await pool.query(`SELECT ${selectColumns} FROM cloud_call_scripts ORDER BY updated_at DESC, id`);
        return rows.map(toScript);
    }

    function publicRoutes(app) {
        app.get(CLOUD_CALL_SCRIPTS_PATH, async (_req, res) => {
            res.set({
                "Access-Control-Allow-Origin": "*",
                "Cache-Control": "no-cache",
                "X-Content-Type-Options": "nosniff",
            });
            res.json(await listAll());
        });
    }

    function adminRoutes(admin) {
        const router = express.Router();
        const json = express.json();

        router.get("/", async (_req, res) => {
            res.json(await listAll());
        });

        router.post("/", json, async (req, res) => {
            const parsed = normalizeInput(req.body);
            if (parsed.error) return void res.status(400).json({ error: parsed.error });
            const { name, description, capability, audioReference, source, logo, invertInDark } = parsed.data;
            const id = `cloud-${randomUUID()}`;
            const { rows: [row] } = await pool.query(`
                INSERT INTO cloud_call_scripts (id, name, description, capability, audio_reference, source, logo, invert_in_dark)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                RETURNING ${selectColumns}
            `, [id, name, description, capability, audioReference, source, logo, invertInDark]);
            res.status(201).json(toScript(row));
        });

        router.put("/:id", json, async (req, res) => {
            const parsed = normalizeInput(req.body);
            if (parsed.error) return void res.status(400).json({ error: parsed.error });
            const { name, description, capability, audioReference, source, logo, invertInDark } = parsed.data;
            const { rows: [row] } = await pool.query(`
                UPDATE cloud_call_scripts
                SET name = $2, description = $3, capability = $4, audio_reference = $5, source = $6, logo = $7, invert_in_dark = $8, updated_at = now()
                WHERE id = $1
                RETURNING ${selectColumns}
            `, [req.params.id, name, description, capability, audioReference, source, logo, invertInDark]);
            if (!row) return void res.status(404).json({ error: "找不到该脚本，可能已被删除。" });
            res.json(toScript(row));
        });

        router.delete("/:id", async (req, res) => {
            const { rowCount } = await pool.query("DELETE FROM cloud_call_scripts WHERE id = $1", [req.params.id]);
            if (!rowCount) return void res.status(404).json({ error: "找不到该脚本，可能已被删除。" });
            res.json({ ok: true, id: req.params.id });
        });

        router.use((error, _req, res, next) => {
            if (error?.status === 413) return void res.status(413).json({ error: "脚本或图标内容过大，请精简后重试。" });
            next(error);
        });

        admin.use("/call-scripts", router);
    }

    return { publicRoutes, adminRoutes };
}
