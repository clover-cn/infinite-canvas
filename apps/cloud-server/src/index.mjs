import { createHmac } from "node:crypto";
import express from "express";
import pg from "pg";
import { CLOUD_ANNOUNCEMENT_PATH, cloudPlatformSchema, cloudUsageDay, cloudUsageSchema, releaseChannelSchema } from "@infinite-canvas/shared/cloud-service";
import { serveAdmin } from "./admin.mjs";
import { createAuthProviders } from "./auth.mjs";
import { initializeCredits, recoverCredits } from "./credits.mjs";
import { initializeReferral, sweepReferralFailures } from "./referral.mjs";
import { initializeAnnouncement, readAnnouncement } from "./announcement.mjs";
import { createCallScriptsService } from "./call-scripts.mjs";
import { createFeedbackService } from "./feedback.mjs";
import { createCloudPluginRegistry } from "./plugin-registry.mjs";
import { cloudErrorFields, cloudLog, logCloudSyncRequest } from "./logger.mjs";
import { createPromptLibrary } from "./prompt-library.mjs";
import { initializeReleases, readRelease } from "./releases.mjs";
import { initializeSync, serveSync, sweepSync, SyncEventHub, transact } from "./sync.mjs";
import { seedSyncSettings, SyncSettingsStore } from "./sync-config.mjs";
import { createSyncStorage } from "./sync-storage.mjs";
import { archiveUsage, initializeUsage, recordUsage } from "./usage.mjs";

const { DATABASE_URL, CLOUD_USAGE_SECRET, CLOUD_ADMIN_TOKEN, CLOUD_RELEASES_FILE, CLOUD_WEB_ORIGINS, CLOUD_TRUST_PROXY } = process.env;
const limit = Number(process.env.CLOUD_USAGE_REQUESTS_PER_MINUTE);
if (!DATABASE_URL || !CLOUD_USAGE_SECRET || !CLOUD_ADMIN_TOKEN || !CLOUD_RELEASES_FILE || !Number.isSafeInteger(limit) || limit < 1) {
    throw new Error("缺少数据库、统计密钥、管理令牌、发布清单或统计限流配置。");
}

const pool = new pg.Pool({ connectionString: DATABASE_URL });
pool.on("error", (error) => cloudLog("error", "云服务数据库连接中断", cloudErrorFields(error)));
const syncStorage = createSyncStorage(process.env, CLOUD_USAGE_SECRET);
const syncSettings = new SyncSettingsStore(pool, seedSyncSettings(process.env));
const syncHub = new SyncEventHub(pool, () => syncSettings.reload(true));
const authProviders = createAuthProviders(process.env);

await Promise.all([
    initializeUsage(pool),
    initializeReleases(pool, CLOUD_RELEASES_FILE),
    initializeSync(pool),
    syncStorage.initialize(),
    initializeAnnouncement(pool),
]);
await syncSettings.initialize();
await initializeCredits(pool);
await initializeReferral(pool);
await recoverCredits(pool, transact);
await syncHub.start();
await archiveUsage(pool);

function scheduleArchive() {
    const midnight = Date.parse(`${cloudUsageDay()}T00:00:00+08:00`) + 86_400_000;
    return setTimeout(async () => {
        try { await archiveUsage(pool); }
        catch (error) { cloudLog("error", "使用统计归档失败", cloudErrorFields(error)); }
        if (!stopping) archiveTimer = scheduleArchive();
    }, Math.max(0, midnight - Date.now()));
}

const app = express();
app.disable("x-powered-by");
const plugins = await createCloudPluginRegistry(process.env.CLOUD_PLUGINS_DIR || undefined);
const callScripts = await createCallScriptsService(pool);
const prompts = await createPromptLibrary(pool, process.env);
const feedback = await createFeedbackService(pool, process.env);
plugins.mount(app);
callScripts.publicRoutes(app);
prompts.publicRoutes(app);
const origins = new Set((CLOUD_WEB_ORIGINS ?? "").split(",").map((origin) => origin.trim()).filter(Boolean));
if (CLOUD_TRUST_PROXY) app.set("trust proxy", CLOUD_TRUST_PROXY);
app.use("/v1/sync", logCloudSyncRequest);
serveAdmin(app, {
    pool,
    token: CLOUD_ADMIN_TOKEN,
    secret: CLOUD_USAGE_SECRET,
    releasesFile: CLOUD_RELEASES_FILE,
    syncSettings,
    syncStorage,
    syncHub,
    plugins,
    callScripts,
    prompts,
    feedback,
});

app.use("/v1", (req, res, next) => {
    const origin = req.get("origin");
    res.vary("Origin");
    res.set("Cache-Control", "no-store");
    if (origin && !origins.has(origin)) {
        res.locals.cloudRequestDetails = { reason: "来源不在跨域白名单" };
        return void res.sendStatus(403);
    }
    if (origin) {
        res.set({
            "Access-Control-Allow-Origin": origin,
            "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Canvas-Epoch, X-Canvas-Reset-Generation, X-Canvas-Request-Id, If-None-Match",
            "Access-Control-Expose-Headers": "Retry-After, X-Canvas-Audio-Tokens, X-Canvas-Tokens-Paid",
        });
    }
    if (req.method === "OPTIONS") return void res.sendStatus(204);
    next();
});
serveSync(app, {
    pool,
    settings: syncSettings,
    storage: syncStorage,
    hub: syncHub,
    secret: CLOUD_USAGE_SECRET,
    authProviders,
});

let minute = 0;
const sources = new Map();
app.post("/v1/usage", (req, res, next) => {
    const current = Math.floor(Date.now() / 60_000);
    if (minute !== current) { minute = current; sources.clear(); }
    const source = createHmac("sha256", CLOUD_USAGE_SECRET).update(`source:${req.ip}`).digest("hex");
    const count = sources.get(source) ?? 0;
    if (count >= limit) return void res.sendStatus(429);
    sources.set(source, count + 1);
    next();
}, express.json(), async (req, res) => {
    const input = cloudUsageSchema.safeParse(req.body);
    if (!input.success) return void res.sendStatus(400);
    await recordUsage(pool, CLOUD_USAGE_SECRET, input.data);
    res.sendStatus(204);
});

app.get("/v1/releases/:platform/:channel", async (req, res) => {
    const { platform, channel } = req.params;
    if (!cloudPlatformSchema.safeParse(platform).success || !releaseChannelSchema.safeParse(channel).success) return void res.sendStatus(404);
    const release = await readRelease(pool, CLOUD_RELEASES_FILE, platform, channel);
    if (!release) return void res.set("Cache-Control", "public, no-cache").sendStatus(204);
    res.set("Cache-Control", "public, no-cache").json(release);
});

app.get(CLOUD_ANNOUNCEMENT_PATH, async (_req, res) => {
    const announcement = await readAnnouncement(pool);
    if (!announcement?.publishedAt) return void res.sendStatus(204);
    res.json({ title: announcement.title, content: announcement.content });
});

feedback.publicRoutes(app, { secret: CLOUD_USAGE_SECRET });

app.get("/health", async (_req, res) => {
    await pool.query("SELECT 1");
    res.json({ ok: true });
});
app.use((error, _req, res, _next) => {
    const status = error.status === 400 || error.status === 413 ? error.status : 503;
    const details = cloudErrorFields(error);
    if (res.locals.cloudRequestId && !res.headersSent && !res.destroyed) res.locals.cloudRequestDetails = details;
    else if (status >= 500 || res.headersSent) {
        cloudLog("error", "云服务请求失败", { requestId: res.locals.cloudRequestId, status, ...details });
    }
    if (res.headersSent || res.destroyed) return void res.destroy();
    res.sendStatus(status);
});

let stopping = false;
let archiveTimer = scheduleArchive();
let sweepTimer;
let sweeping = false;

function scheduleSweep() {
    clearTimeout(sweepTimer);
    if (stopping) return;
    sweepTimer = setTimeout(runSweep, syncSettings.get().sweepSeconds * 1000);
}

async function runSweep() {
    if (sweeping || stopping) return;
    sweeping = true;
    try {
        await recoverCredits(pool, transact);
        await sweepReferralFailures(pool);
        await sweepSync(pool, syncSettings, syncStorage);
    }
    catch (error) { cloudLog("error", "云端协同过期清理失败，将在后续重试", cloudErrorFields(error)); }
    finally {
        sweeping = false;
        scheduleSweep();
    }
}

syncSettings.subscribe((current, previous) => {
    if (previous.enabled && !current.enabled) syncHub.notifyDisabled();
    if (previous.sweepSeconds !== current.sweepSeconds && !sweeping) scheduleSweep();
});

void runSweep();
const server = app.listen(Number(process.env.PORT ?? 8180), process.env.HOST ?? "127.0.0.1");
server.once("listening", () => {
    plugins.start();
    const { address, port } = server.address();
    cloudLog("info", "云服务已启动", {
        address, port, adminUrl: `http://localhost:${port}/admin/`,
        syncEnabled: syncSettings.get().enabled,
        emailLoginEnabled: authProviders.emailEnabled,
        huaweiLoginEnabled: authProviders.huaweiEnabled,
        syncStorage: syncStorage.type,
        syncRequestsPerMinute: syncSettings.get().requestsPerMinute,
    });
});
function stop() {
    if (stopping) return;
    stopping = true;
    cloudLog("info", "云服务正在停止");
    clearTimeout(archiveTimer);
    clearTimeout(sweepTimer);
    plugins.stop();
    syncHub.close();
    server.close(() => { void pool.end(); });
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
