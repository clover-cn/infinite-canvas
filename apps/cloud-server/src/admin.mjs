import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import express from "express";
import { cloudReleaseSchema, cloudUsageDay } from "@infinite-canvas/shared/cloud-service";
import { publishRelease, readReleases } from "./releases.mjs";
import { readSyncStats } from "./sync.mjs";
import { readUsage } from "./usage.mjs";

const directory = fileURLToPath(new URL("../admin/", import.meta.url));
const assetsDirectory = fileURLToPath(new URL("../assets/", import.meta.url));

function validDay(value) {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(`${value}T00:00:00Z`);
    return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

export function serveAdmin(app, { pool, token, releasesFile, syncSettings, syncStorage, syncHub }) {
    app.get("/", (_req, res) => res.redirect("/admin/"));
    app.use("/admin", (_req, res, next) => {
        res.set({
            "Cache-Control": "no-store",
            "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
            "Referrer-Policy": "no-referrer",
            "X-Content-Type-Options": "nosniff",
        });
        next();
    });
    app.use("/admin/assets", express.static(assetsDirectory, { cacheControl: false, dotfiles: "deny", index: false, redirect: false }));
    app.use("/admin", express.static(directory, { cacheControl: false, dotfiles: "deny" }));

    const admin = express.Router();
    const expected = Buffer.from(`Bearer ${token}`);
    admin.use((req, res, next) => {
        res.set("Cache-Control", "no-store");
        const value = Buffer.from(req.get("authorization") ?? "");
        if (value.length !== expected.length || !timingSafeEqual(value, expected)) return void res.sendStatus(401);
        next();
    });
    admin.get("/usage", async (req, res) => {
        const today = cloudUsageDay();
        const { from = today, through = today } = req.query;
        if (!validDay(from) || !validDay(through) || from > through) return void res.sendStatus(400);
        res.json(await readUsage(pool, from, through));
    });
    admin.get("/releases", async (_req, res) => res.json([...((await readReleases(pool, releasesFile)).values())]));
    admin.post("/releases", express.json(), async (req, res) => {
        const input = cloudReleaseSchema.safeParse(req.body);
        if (!input.success) return void res.status(400).json({ error: "发布信息有误，请检查版本号、构建标识、下载地址和 SHA-256。" });
        if (!await publishRelease(pool, releasesFile, input.data)) return void res.status(409).json({ error: "版本号低于当前发布，或替换 APK 时未提高版本代码。" });
        res.json(input.data);
    });
    const syncPayload = async () => ({
        config: syncSettings.get(),
        storage: { type: syncStorage.type, location: syncStorage.location },
        usage: await readSyncStats(pool, syncHub),
    });
    admin.get("/sync", async (_req, res) => {
        res.json(await syncPayload());
    });
    admin.put("/sync", express.json(), async (req, res) => {
        try {
            await syncSettings.update(req.body);
            res.json(await syncPayload());
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : "保存云端协同配置失败。" });
        }
    });
    app.use("/v1/admin", admin);
}
