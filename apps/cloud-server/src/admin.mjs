import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import express from "express";
import { mountCreditsAdmin, TrialError } from "./credits.mjs";
import { mountReferralAdmin } from "./referral.mjs";
import { mountPoolAdmin } from "./trial.mjs";
import { cloudAnnouncementSchema, cloudPlatformSchema, cloudReleaseSchema, cloudUsageDay, releaseChannelSchema } from "@infinite-canvas/shared/cloud-service";
import { PLUGIN_PACKAGE_MAX_BYTES, PluginError, pluginClientsSchema } from "@infinite-canvas/shared/plugins";
import { publishAnnouncement, readAnnouncement, withdrawAnnouncement } from "./announcement.mjs";
import { PluginUploadError } from "./plugin-registry.mjs";
import { publishRelease, readReleases, withdrawRelease } from "./releases.mjs";
import {
    cancelRegistrationInvite,
    transact,
    clearAdminUserCloudData,
    createRegistrationInvite,
    deleteAdminUser,
    forceLogoutAdminUser,
    listAdminUsers,
    readSyncStats,
    setAdminUserDisabled,
    updateAdminUserQuota,
} from "./sync.mjs";
import { readObservedBuilds, readUsage, readUsageSummary } from "./usage.mjs";

const directory = fileURLToPath(new URL("../admin/", import.meta.url));
const assetsDirectory = fileURLToPath(new URL("../assets/", import.meta.url));

function validDay(value) {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(`${value}T00:00:00Z`);
    return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

export function serveAdmin(app, { pool, token, secret, releasesFile, syncSettings, syncStorage, syncHub, plugins, callScripts, prompts, feedback }) {
    app.get("/", (_req, res) => res.redirect("/admin/"));
    app.use("/admin", (_req, res, next) => {
        res.set({
            "Cache-Control": "no-store",
            "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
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
    admin.get("/usage/summary", async (_req, res) => {
        res.json(await readUsageSummary(pool));
    });
    admin.get("/releases", async (_req, res) => res.json([...((await readReleases(pool, releasesFile)).values())]));
    admin.get("/observed-builds", async (_req, res) => res.json(await readObservedBuilds(pool)));
    admin.post("/releases", express.json(), async (req, res) => {
        const input = cloudReleaseSchema.safeParse(req.body);
        if (!input.success) return void res.status(400).json({ error: "发布信息有误，请检查版本号、构建标识、下载地址和 SHA-256。" });
        if (!await publishRelease(pool, releasesFile, input.data)) return void res.status(409).json({ error: "版本号低于当前发布，或替换 APK 时未提高版本代码。" });
        res.json(input.data);
    });
    admin.delete("/releases/:platform/:channel", async (req, res) => {
        const { platform, channel } = req.params;
        if (!cloudPlatformSchema.safeParse(platform).success || !releaseChannelSchema.safeParse(channel).success) {
            return void res.status(400).json({ error: "无效的平台或渠道参数。" });
        }
        const result = await withdrawRelease(pool, releasesFile, platform, channel);
        if (!result.deleted) {
            return void res.status(404).json({
                error: result.fallback
                    ? "该记录来自静态默认清单文件，无法在后台撤回。"
                    : "当前平台与渠道暂无已发布记录。",
            });
        }
        res.json({ ok: true, fallback: result.fallback });
    });
    admin.get("/announcement", async (_req, res) => res.json(await readAnnouncement(pool)));
    admin.put("/announcement", express.json(), async (req, res) => {
        const input = cloudAnnouncementSchema.safeParse(req.body);
        if (!input.success) return void res.status(400).json({ error: "请填写公告标题和正文。" });
        res.json(await publishAnnouncement(pool, input.data));
    });
    admin.post("/announcement/:id/withdraw", async (req, res) => {
        const announcement = await withdrawAnnouncement(pool, req.params.id);
        if (!announcement) return void res.status(409).json({ error: "当前公告已更新，请刷新后再操作。" });
        res.json(announcement);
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
    const adminSyncError = (res, error, fallback) => {
        const status = error && typeof error.status === "number" ? error.status : 400;
        res.status(status).json({ error: error instanceof Error ? error.message : fallback });
    };
    admin.get("/users", async (req, res) => {
        const q = typeof req.query.q === "string" ? req.query.q : "";
        res.json(await listAdminUsers(pool, syncSettings, q));
    });
    admin.put("/users/registration", express.json(), async (req, res) => {
        try {
            await syncSettings.updateRegistration(req.body?.registrationEnabled);
            res.json(await listAdminUsers(pool, syncSettings));
        } catch (error) {
            adminSyncError(res, error, "更新账号注册开关失败。");
        }
    });
    admin.put("/users/:id/quota", express.json(), async (req, res) => {
        try {
            await updateAdminUserQuota(pool, syncSettings, req.params.id, req.body?.workspaceBytes ?? null);
            res.json(await listAdminUsers(pool, syncSettings));
        } catch (error) {
            adminSyncError(res, error, "调整用户云空间上限失败。");
        }
    });
    admin.put("/users/:id/status", express.json(), async (req, res) => {
        try {
            await setAdminUserDisabled(pool, syncHub, req.params.id, req.body?.disabled);
            res.json(await listAdminUsers(pool, syncSettings));
        } catch (error) {
            adminSyncError(res, error, "更新用户状态失败。");
        }
    });
    admin.post("/users/:id/logout", async (req, res) => {
        try {
            await forceLogoutAdminUser(pool, syncHub, req.params.id);
            res.json(await listAdminUsers(pool, syncSettings));
        } catch (error) {
            adminSyncError(res, error, "强制下线失败。");
        }
    });
    admin.post("/users/:id/clear", async (req, res) => {
        try {
            await clearAdminUserCloudData(pool, syncSettings, syncHub, req.params.id);
            res.json(await listAdminUsers(pool, syncSettings));
        } catch (error) {
            adminSyncError(res, error, "清理用户云副本失败。");
        }
    });
    admin.delete("/users/:id", async (req, res) => {
        try {
            await deleteAdminUser(pool, syncSettings, syncHub, req.params.id);
            res.json(await listAdminUsers(pool, syncSettings));
        } catch (error) {
            adminSyncError(res, error, "删除用户失败。");
        }
    });
    admin.post("/registration-invites", express.json(), async (req, res) => {
        try {
            const invite = await createRegistrationInvite(pool, req.body?.note);
            const data = await listAdminUsers(pool, syncSettings);
            res.status(201).json({ invite, ...data });
        } catch (error) {
            adminSyncError(res, error, "生成一次性注册码失败。");
        }
    });
    admin.delete("/registration-invites/:id", async (req, res) => {
        try {
            await cancelRegistrationInvite(pool, req.params.id);
            res.json(await listAdminUsers(pool, syncSettings));
        } catch (error) {
            adminSyncError(res, error, "取消注册码失败。");
        }
    });
    admin.get("/plugins", (_req, res) => res.json(plugins.snapshot()));
    admin.put("/plugins/clients", express.json(), async (req, res) => {
        const { name, supportedClients } = req.body ?? {};
        const clients = pluginClientsSchema.safeParse(supportedClients);
        if (typeof name !== "string" || !name || !clients.success) {
            return void res.status(400).json({ error: "请提供插件名称并至少选择一种有效的客户端。" });
        }
        if (!await plugins.setClients(name, clients.data)) return void res.status(404).json({ error: "找不到该插件。" });
        res.json(plugins.snapshot());
    });
    admin.put("/plugins/visibility", express.json(), async (req, res) => {
        const { name, enabled } = req.body ?? {};
        if (typeof name !== "string" || !name || typeof enabled !== "boolean") {
            return void res.status(400).json({ error: "请提供插件名称和有效的启用状态。" });
        }
        if (!await plugins.setEnabled(name, enabled)) return void res.status(404).json({ error: "找不到该插件。" });
        res.json(plugins.snapshot());
    });
    admin.put("/plugins/version", express.json(), async (req, res) => {
        const { name, version } = req.body ?? {};
        if (typeof name !== "string" || !name || typeof version !== "string" || !version) {
            return void res.status(400).json({ error: "请提供插件名称和目标版本号。" });
        }
        if (!await plugins.activateVersion(name, version)) return void res.status(404).json({ error: "找不到对应的插件版本。" });
        res.json(plugins.snapshot());
    });
    admin.post("/plugins/sync", (_req, res) => {
        void plugins.sync();
        res.status(202).json(plugins.snapshot());
    });
    admin.post("/plugins", express.raw({ type: "application/octet-stream", limit: PLUGIN_PACKAGE_MAX_BYTES, inflate: false }), async (req, res) => {
        try {
            const host = typeof req.query.host === "string" && req.query.host.trim() ? req.query.host.trim() : "*";
            await plugins.upload(req.body, host);
            res.status(201).json(plugins.snapshot());
        } catch (error) {
            if (!(error instanceof PluginError || error instanceof PluginUploadError)) throw error;
            res.status(400).json({ error: error.message });
        }
    });
    callScripts.adminRoutes(admin);
    const trial = express.Router();
    trial.use(["/trial", "/users/:id/credits"], express.json());
    mountCreditsAdmin(trial, pool, transact);
    mountReferralAdmin(trial, pool);
    mountPoolAdmin(trial, pool, transact, secret);
    trial.use((error, _req, res, next) => {
        if (error instanceof TrialError) return res.status(error.status).json({ error: error.message });
        next(error);
    });
    admin.use(trial);
    prompts.adminRoutes(admin);
    feedback.adminRoutes(admin);
    app.use("/v1/admin", admin);
}
