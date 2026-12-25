import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 基于当前脚本位置推导目录，确保跨平台与任意工作目录均可直接运行。
const ADMIN_DIR = fileURLToPath(new URL("../admin/", import.meta.url));
const ASSETS_DIR = fileURLToPath(new URL("../assets/", import.meta.url));
const PORT = Number(process.env.PORT || 8181);
const HOST = process.env.HOST || "127.0.0.1";
const MiB = 1024 * 1024;
const GiB = 1024 * 1024 * 1024;

const today = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
}).format(new Date());
const dayOffset = (d) => new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
}).format(new Date(Date.now() + d * 86400000));

// 纯内存模拟数据，不读写 PostgreSQL 或真实业务目录。
const state = {
    sync: {
        config: {
            enabled: true,
            registrationEnabled: true,
            workspaceBytes: 1 * GiB,
            totalBytes: 20 * GiB,
            assetBytes: 200 * MiB,
            recordBytes: 16 * MiB,
            members: 10,
            sharedWorkspaces: 10,
            linkSeconds: 900,
            requestsPerMinute: 120,
            sweepSeconds: 300,
        },
        storage: { type: "local", location: "/www/wwwroot/canvasCloudServer/data/sync" },
        usage: {
            totalBytes: 14.8 * GiB,
            assets: 1284,
            accounts: 42,
            workspaces: 56,
            sharedWorkspaces: 7,
            members: 68,
            sseConnections: 19,
        },
    },
    trialSettings: { enabled: true, gifting: true, gift: 50, tokenGifting: true, tokenGift: 1000000 },
    referral: { enabled: true, points: 50, tokens: 500000, maxUses: 10, windowHours: 48, shareUrl: "", totalReferrals: 18, totalPointsGranted: 1800, totalTokensGranted: 18000000 },
    users: [
        {
            id: "u1", username: "clover@webpv.cn", email: "clover@webpv.cn", huaweiLinked: false, disabled: false,
            createdAt: "2026-12-19T08:12:00Z", lastActiveAt: "2026-12-25T01:45:00Z",
            personalWorkspaces: 2, ownedSharedWorkspaces: 1, joinedSharedWorkspaces: 1,
            usedBytes: 820 * MiB, effectiveWorkspaceBytes: 1 * GiB, workspaceBytesOverride: null,
            activeSessions: 3, credits: { available: 31, frozen: 2, spent: 39, tokenBalance: 1486104, tokenSpent: 13896 },
        },
        {
            id: "u2", username: "华为用户_105b3a", email: "", huaweiLinked: true, disabled: false,
            createdAt: "2026-12-19T08:56:00Z", lastActiveAt: "2026-12-24T13:15:00Z",
            personalWorkspaces: 1, ownedSharedWorkspaces: 0, joinedSharedWorkspaces: 1,
            usedBytes: 94 * MiB, effectiveWorkspaceBytes: 2 * GiB, workspaceBytesOverride: 2 * GiB,
            activeSessions: 1, credits: { available: 50, frozen: 0, spent: 0, tokenBalance: 999695, tokenSpent: 305 },
        },
        {
            id: "u3", username: "nice@webpv.cn", email: "nice@webpv.cn", huaweiLinked: false, disabled: false,
            createdAt: "2026-12-21T03:13:00Z", lastActiveAt: "2026-12-21T03:13:00Z",
            personalWorkspaces: 0, ownedSharedWorkspaces: 0, joinedSharedWorkspaces: 0,
            usedBytes: 0, effectiveWorkspaceBytes: 1 * GiB, workspaceBytesOverride: null,
            activeSessions: 0, credits: { available: 70, frozen: 0, spent: 0, tokenBalance: 1500000, tokenSpent: 0 },
        },
        {
            id: "u4", username: "studio@design.io", email: "studio@design.io", huaweiLinked: false, disabled: true,
            createdAt: "2026-12-10T06:00:00Z", lastActiveAt: "2026-12-18T11:20:00Z",
            personalWorkspaces: 3, ownedSharedWorkspaces: 1, joinedSharedWorkspaces: 0,
            usedBytes: 980 * MiB, effectiveWorkspaceBytes: 1 * GiB, workspaceBytesOverride: null,
            activeSessions: 0, credits: { available: 0, frozen: 0, spent: 120, tokenBalance: 0, tokenSpent: 1200000 },
        },
    ],
    invites: [
        { id: "inv1", codeHint: "XC-8F2K-****-91PQ", note: "发给设计师小王", expiresAt: new Date(Date.now() + 18 * 3600000).toISOString() },
        { id: "inv2", codeHint: "XC-3M7R-****-44AZ", note: "鸿蒙内测用户", expiresAt: new Date(Date.now() + 6 * 3600000).toISOString() },
    ],
    pools: [
        { id: "p1", name: "官方生图主力池", capability: "image", baseUrl: "https://api.example.com/v1", models: ["gpt-image-1", "flux-pro-1.1", "seedream-3.0", "ideogram-v3", "mj-fast"], defaultModel: "gpt-image-1", enabled: true },
        { id: "p2", name: "官方 Agent 文本池", capability: "text", baseUrl: "https://llm.example.com/v1", models: ["claude-sonnet-4", "gpt-5-mini"], defaultModel: "claude-sonnet-4", enabled: true, textModels: { "claude-sonnet-4": { scriptId: "anthropic-text", contextWindow: 258000, maxInput: 225232, maxOutput: 32768, vision: true, tools: true } } },
        { id: "p3", name: "备用语音合成池", capability: "audio", baseUrl: "https://tts.example.com/v1", models: ["mimo-tts-1"], defaultModel: "mimo-tts-1", enabled: false, voices: {} },
    ],
    releases: [
        { platform: "web", channel: "stable", version: "1.0.2", buildId: "20261224-a9f2c1", changelog: "优化画布导出体验与云同步重连提示。" },
        { platform: "android", channel: "stable", version: "1.0.2", versionCode: 102, apkUrl: "https://dl.example.com/app-1.0.2.apk", sha256: "a".repeat(64), changelog: "修复平板手写笔防误触。" },
        { platform: "harmony", channel: "stable", version: "1.0.1", versionCode: 101, changelog: "适配华为账号登录。" },
    ],
    observed: [
        { platform: "web", channel: "stable", version: "1.0.2", buildId: "20261225-b7e8d0", lastSeenAt: new Date().toISOString() },
        { platform: "android", channel: "stable", version: "1.0.2", versionCode: 102, lastSeenAt: new Date(Date.now() - 3600000).toISOString() },
    ],
    announcement: { id: "ann1", title: "云服务将于今晚 23:00 进行例行维护", content: "预计耗时约 10 分钟，期间云端协同会短暂重连，本地数据不受影响。感谢理解！", publishedAt: new Date().toISOString() },
    feedback: [
        {
            id: "fb1", category: "bug", platform: "harmony", appVersion: "1.0.1", status: "open",
            content: "在鸿蒙平板上导出长拼图时，底部标注文字偶尔会被裁掉一小半，希望排查一下。",
            accountUsername: "华为用户_105b3a", contact: "demo@example.com", adminNote: "", images: [],
            createdAt: new Date(Date.now() - 7200000).toISOString(), updatedAt: new Date(Date.now() - 7200000).toISOString(),
            deviceInfo: { platform: "harmony", appVersion: "1.0.1", formFactor: "tablet", osName: "HarmonyOS", osVersion: "5.0", model: "MatePad Pro", screen: "2880x1920", online: true },
        },
        {
            id: "fb2", category: "feature", platform: "web", appVersion: "1.0.2", status: "in_progress",
            content: "希望能支持把常用的画布颜色方案存成自定义预设，每次新建项目都重新选太麻烦了。",
            accountUsername: "clover@webpv.cn", contact: "", adminNote: "已列入下个迭代评估。", images: [],
            createdAt: new Date(Date.now() - 86400000).toISOString(), updatedAt: new Date(Date.now() - 18000000).toISOString(),
            deviceInfo: { platform: "web", appVersion: "1.0.2", formFactor: "web", syncMode: "cloud", language: "zh-CN", online: true },
        },
        {
            id: "fb3", category: "other", platform: "desktop", appVersion: "1.0.2", status: "resolved",
            content: "桌面版冷启动速度比以前快很多，点赞！",
            accountUsername: "", contact: "", adminNote: "感谢反馈", images: [],
            createdAt: new Date(Date.now() - 172800000).toISOString(), updatedAt: new Date(Date.now() - 100000000).toISOString(),
            deviceInfo: { platform: "desktop", appVersion: "1.0.2", osName: "Windows", electronVersion: "35.0.0", online: true },
        },
    ],
    plugins: {
        indexPath: "/v1/plugins/index.json",
        syncing: false,
        syncError: "",
        lastSync: new Date(Date.now() - 1200000).toISOString(),
        clientLabels: { web: "Web 端", desktop: "桌面端", tablet: "平板端", phone: "手机端" },
        plugins: [
            { name: "canvas-plugin-sticker-factory", title: "表情包工厂", activeVersion: "1.2.0", pluginApi: "3", source: "upload", enabled: true, supportedClients: ["web", "desktop", "tablet", "phone"], versions: [{ version: "1.2.0", active: true }, { version: "1.1.0", active: false }] },
            { name: "canvas-plugin-storyboard", title: "分镜脚本助手", activeVersion: "0.9.4", pluginApi: "3", source: "github", enabled: true, supportedClients: ["web", "desktop"], versions: [{ version: "0.9.4", active: true }] },
        ],
    },
    scripts: [
        { id: "sc-mimo-tts", name: "MiMo 语音合成", capability: "audio", audioReference: "optional", description: "POST /v1/audio/speech", logo: "", invertInDark: false, updatedAt: new Date().toISOString(), source: "async function main(params) {\n    const { model, prompt, options, utils } = params;\n    return await utils.request({\n        method: \"POST\",\n        path: \"/v1/audio/speech\",\n        body: { model, input: prompt, voice: options.voice },\n    });\n}" },
        { id: "sc-flux-edit", name: "Flux 多图编辑", capability: "image", audioReference: "none", description: "POST /v1/images/edits", logo: "", invertInDark: false, updatedAt: new Date(Date.now() - 86400000).toISOString(), source: "async function main(params) {\n    const { model, prompt, images, options } = params;\n    return { model, prompt, count: images.length, size: options.size };\n}" },
    ],
    sources: [
        { source: { id: "src1", name: "社区精选摄影提示词", url: "https://example.com/prompts.json", homepage: "https://example.com", enabled: true }, count: 128, fetched_at: new Date().toISOString() },
    ],
    entries: [
        { id: "ent1", revision: 1, published: true, draft: { title: "极简建筑光影摄影", prompt: "Architectural minimalism, concrete courtyard, crisp afternoon shadows, 35mm film grain", description: "适合建筑概念与氛围图", coverUrl: "", tags: ["建筑", "极简"], referenceImageUrls: [], author: "示例作者", sourceUrl: "" } },
        { id: "ent2", revision: 2, published: false, draft: { title: "温暖手绘绘本角色", prompt: "Warm watercolor illustration of a curious orange cat wearing a scarf, soft paper texture", description: "绘本风角色草稿", coverUrl: "", tags: ["插画", "猫咪"], referenceImageUrls: [], author: "", sourceUrl: "" } },
    ],
};

const mime = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".json": "application/json; charset=utf-8",
};

const sendJson = (res, data, status = 200) => {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(data));
};

const readBody = (req) => new Promise((resolve) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
        try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); }
    });
});

const usersResponse = (query = "") => {
    const q = query.trim().toLowerCase();
    const list = q ? state.users.filter((u) => `${u.username} ${u.email}`.toLowerCase().includes(q)) : state.users;
    return {
        summary: {
            totalUsers: state.users.length,
            disabledUsers: state.users.filter((u) => u.disabled).length,
            activeSessions: state.users.reduce((s, u) => s + u.activeSessions, 0),
            usedBytes: state.users.reduce((s, u) => s + u.usedBytes, 0),
        },
        defaultWorkspaceBytes: 1 * GiB,
        totalBytes: state.sync.config.totalBytes,
        registrationEnabled: state.sync.config.registrationEnabled,
        users: list,
        registrationInvites: state.invites,
    };
};

const usageRows = (from, through) => {
    const all = [
        { day: today, platform: "web", version: "1.0.2", cloudEnabled: true, installs: 24 },
        { day: today, platform: "android", version: "1.0.2", cloudEnabled: true, installs: 12 },
        { day: today, platform: "harmony", version: "1.0.1", cloudEnabled: false, installs: 9 },
        { day: today, platform: "desktop", version: "1.0.2", cloudEnabled: true, installs: 16 },
        { day: today, platform: "cli", version: "1.0.0", cloudEnabled: false, installs: 5 },
    ];
    const platforms = [
        ["web", "1.0.2", true, 16],
        ["desktop", "1.0.2", true, 11],
        ["android", "1.0.2", true, 8],
        ["harmony", "1.0.1", false, 6],
        ["cli", "1.0.0", false, 3],
    ];
    for (let i = 1; i <= 14; i++) {
        const d = dayOffset(-i);
        const wave = ((i * 7) % 5) - 1;
        for (const [platform, version, cloudEnabled, base] of platforms) {
            all.push({
                day: d,
                platform,
                version: i > 6 && platform === "web" ? "1.0.1" : version,
                cloudEnabled: platform === "harmony" ? i % 3 === 0 : cloudEnabled,
                installs: Math.max(1, base + wave),
            });
        }
    }
    return all.filter((row) => row.day >= from && row.day <= through);
};

const usageSummaryRows = () => [
    { platform: "web", total: "1286", days: 42 },
    { platform: "desktop", total: "742", days: 38 },
    { platform: "android", total: "518", days: 31 },
    { platform: "harmony", total: "394", days: 29 },
    { platform: "cli", total: "215", days: 27 },
];

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${HOST}:${PORT}`);
    const p = url.pathname;

    if (p === "/") {
        res.writeHead(302, { Location: "/admin/" });
        return res.end();
    }

    if (p.startsWith("/admin")) {
        // 与正式后台保持一致的严格 CSP，便于本地预览时同步验证兼容性。
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'");
        const rel = p.startsWith("/admin/assets/") ? p.slice("/admin/assets/".length) : (p === "/admin" || p === "/admin/" ? "index.html" : p.slice("/admin/".length));
        const base = p.startsWith("/admin/assets/") ? ASSETS_DIR : ADMIN_DIR;
        const filePath = path.join(base, rel);
        // 阻止路径穿越访问静态目录之外的文件。
        if (!path.resolve(filePath).startsWith(path.resolve(base))) {
            res.writeHead(403);
            return res.end("Forbidden");
        }
        try {
            const data = await readFile(filePath);
            res.writeHead(200, { "Content-Type": mime[path.extname(filePath)] || "application/octet-stream" });
            return res.end(data);
        } catch {
            res.writeHead(404);
            return res.end("Not found");
        }
    }

    if (p.startsWith("/v1/admin/")) {
        const sub = p.slice("/v1/admin/".length);
        const body = ["POST", "PUT"].includes(req.method) ? await readBody(req) : {};

        if (sub === "usage") return sendJson(res, usageRows(url.searchParams.get("from") || today, url.searchParams.get("through") || today));
        if (sub === "usage/summary") return sendJson(res, usageSummaryRows());
        if (sub === "releases" && req.method === "GET") return sendJson(res, state.releases);
        if (sub === "releases" && req.method === "POST") {
            state.releases = state.releases.filter((r) => !(r.platform === body.platform && r.channel === body.channel));
            state.releases.push(body);
            return sendJson(res, body);
        }
        if (sub === "observed-builds") return sendJson(res, state.observed);
        if (sub === "sync" && req.method === "GET") return sendJson(res, state.sync);
        if (sub === "sync" && req.method === "PUT") {
            Object.assign(state.sync.config, body);
            return sendJson(res, state.sync);
        }
        if (sub === "users" && req.method === "GET") return sendJson(res, usersResponse(url.searchParams.get("q") || ""));
        if (sub === "users/registration" && req.method === "PUT") {
            state.sync.config.registrationEnabled = Boolean(body.registrationEnabled);
            return sendJson(res, usersResponse());
        }
        if (sub.endsWith("/credits") && req.method === "GET") {
            return sendJson(res, [
                { time: new Date(Date.now() - 3600000).toISOString(), pool: "官方生图主力池", model: "gpt-image-1", state: "settled", unit: "point", delta: -1, reason: "生图扣费" },
                { time: new Date(Date.now() - 7200000).toISOString(), pool: "官方 Agent 文本池", model: "claude-sonnet-4", state: "settled", unit: "token", delta: -4200, reason: "画布对话", textUsage: { input: 12000, output: 4200 } },
                { time: new Date(Date.now() - 86400000).toISOString(), pool: "", model: "", state: "settled", unit: "point", delta: 50, reason: "注册赠送" },
            ]);
        }
        if (sub.endsWith("/credits") && req.method === "POST") return sendJson(res, { ok: true });
        if (sub.endsWith("/quota") && req.method === "PUT") {
            const id = sub.split("/")[1];
            const user = state.users.find((u) => u.id === id);
            if (user) {
                user.workspaceBytesOverride = body.workspaceBytes;
                user.effectiveWorkspaceBytes = body.workspaceBytes ?? 1 * GiB;
            }
            return sendJson(res, usersResponse());
        }
        if (sub === "registration-invites" && req.method === "POST") {
            const code = "XC-DEMO-9482-77AK";
            state.invites.unshift({ id: `inv-${Date.now()}`, codeHint: "XC-DEMO-****-77AK", note: body.note || "", expiresAt: new Date(Date.now() + 86400000).toISOString() });
            return sendJson(res, { ...usersResponse(), invite: { code } });
        }
        if (sub === "trial/settings" && req.method === "GET") return sendJson(res, state.trialSettings);
        if (sub === "trial/settings" && req.method === "PUT") {
            Object.assign(state.trialSettings, body);
            return sendJson(res, state.trialSettings);
        }
        if (sub === "trial/referral" && req.method === "GET") return sendJson(res, state.referral);
        if (sub === "trial/referral" && req.method === "PUT") {
            Object.assign(state.referral, body);
            return sendJson(res, state.referral);
        }
        if (sub === "trial/pools" && req.method === "GET") return sendJson(res, state.pools);
        if (sub === "trial/pools" && req.method === "PUT") {
            if (body.id) {
                const idx = state.pools.findIndex((x) => x.id === body.id);
                if (idx >= 0) state.pools[idx] = { ...state.pools[idx], ...body };
            } else {
                state.pools.push({ ...body, id: `p-${Date.now()}` });
            }
            return sendJson(res, { ok: true });
        }
        if (sub === "announcement" && req.method === "GET") return sendJson(res, state.announcement);
        if (sub === "announcement" && req.method === "PUT") {
            state.announcement = { id: `ann-${Date.now()}`, ...body, publishedAt: new Date().toISOString() };
            return sendJson(res, state.announcement);
        }
        if (sub.startsWith("announcement/") && sub.endsWith("/withdraw")) {
            state.announcement = { ...state.announcement, publishedAt: null };
            return sendJson(res, state.announcement);
        }
        if (sub === "feedback" && req.method === "GET") {
            const st = url.searchParams.get("status");
            const items = st ? state.feedback.filter((f) => f.status === st) : state.feedback;
            return sendJson(res, {
                summary: {
                    total: state.feedback.length,
                    open: state.feedback.filter((f) => f.status === "open").length,
                    inProgress: state.feedback.filter((f) => f.status === "in_progress").length,
                    resolved: state.feedback.filter((f) => f.status === "resolved").length,
                    closed: state.feedback.filter((f) => f.status === "closed").length,
                },
                items,
            });
        }
        if (sub === "plugins" && req.method === "GET") return sendJson(res, state.plugins);
        if (sub === "plugins/sync" && req.method === "POST") {
            state.plugins.lastSync = new Date().toISOString();
            return sendJson(res, state.plugins);
        }
        if (sub === "plugins/visibility" && req.method === "PUT") {
            const plugin = state.plugins.plugins.find((item) => item.name === body.name);
            if (plugin) plugin.enabled = Boolean(body.enabled);
            return sendJson(res, state.plugins);
        }
        if (sub === "plugins/clients" && req.method === "PUT") {
            const plugin = state.plugins.plugins.find((item) => item.name === body.name);
            if (plugin && Array.isArray(body.supportedClients)) plugin.supportedClients = body.supportedClients;
            return sendJson(res, state.plugins);
        }
        if (sub === "plugins/version" && req.method === "PUT") {
            const plugin = state.plugins.plugins.find((item) => item.name === body.name);
            if (plugin) {
                plugin.activeVersion = body.version;
                for (const v of plugin.versions) v.active = v.version === body.version;
            }
            return sendJson(res, state.plugins);
        }
        if (sub === "call-scripts" && req.method === "GET") return sendJson(res, state.scripts);
        if (sub === "prompts/sources" && req.method === "GET") return sendJson(res, state.sources);
        if (sub.startsWith("prompts/sources/") && req.method === "GET") {
            const id = decodeURIComponent(sub.slice("prompts/sources/".length));
            const found = state.sources.find((item) => item.source.id === id);
            return sendJson(res, {
                source: found?.source ?? state.sources[0].source,
                candidates: [
                    { id: "cand-1", title: "日系胶片海边街景", prompt: "Japanese film photography, seaside street at golden hour, Kodak Portra 400, soft grain, natural shadows", tags: ["摄影", "胶片", "街景"], coverUrl: "", referenceImageUrls: [] },
                    { id: "cand-2", title: "赛博朋克雨夜茶馆", prompt: "Cyberpunk neon teahouse in heavy rain, glowing Chinese signage, wet reflections, cinematic wide shot", tags: ["赛博朋克", "夜景"], coverUrl: "", referenceImageUrls: [] },
                    { id: "cand-3", title: "极简北欧陶瓷棚拍", prompt: "Minimalist ceramic vase on travertine plinth, soft diffused studio light, neutral warm beige background", tags: ["产品", "极简"], coverUrl: "", referenceImageUrls: [] },
                ],
            });
        }
        if (sub === "prompts/entries") return sendJson(res, state.entries);

        return sendJson(res, { ok: true });
    }

    res.writeHead(404);
    res.end("Not found");
});

server.listen(PORT, HOST, () => {
    console.log(`云服务后台本地预览已启动：http://${HOST}:${PORT}/admin/（任意令牌如 demo 即可进入，数据为内存模拟）`);
});
