import { ModelTasks } from "./models/tasks.js";
import { PluginManager } from "./plugins/manager.js";
import { access } from "node:fs/promises";
import { release as osRelease } from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { RequestHandler } from "express";
import { FsStorage } from "./storage/fs-storage.js";
import { CanvasSession } from "./canvas/session.js";
import { createCanvasHttpApp, mountEventSockets } from "./server/http.js";
import { createStaticWeb } from "./server/web.js";
import type { ServerConfig } from "./config.js";
import { logger } from "./utils/logger.js";
import { captureAdmin, CaptureHost } from "./server/capture.js";
import { LanAccess, lanAddresses, lanCertificate, lanInterfaces } from "./server/lan.js";
import { LanSyncClient } from "./server/lan-client.js";
import { CloudSyncClient, CloudSyncError } from "./server/cloud-client.js";
import { WorkspaceRuns } from "./server/workspace-runs.js";
import { createLanSyncApp } from "./server/lan-sync.js";

export type WebHost = { middleware: RequestHandler; close: () => Promise<void> };
export type LocalWeb = { directory: string } | { create: (http: Server) => Promise<WebHost> };

export async function startLocalServer(options: { dataDirectory: string; web: LocalWeb; port: number; skipThirdPartyPlugins?: boolean; mcp?: ServerConfig["mcp"]; cloudServiceUrl?: string; cloudReleaseChannel?: string; platform?: "cli" | "desktop" }) {
    if ("directory" in options.web) await access(path.join(options.web.directory, "index.html"));
    const storage = await FsStorage.open(options.dataDirectory);
    await storage.reclaimOnStartup().catch((error) => logger.warn("跳过本次未使用文件自动回收", { error }));
    const cloudServiceUrl = options.cloudServiceUrl || process.env.CLOUD_SERVICE_URL || process.env.VITE_CLOUD_SERVICE_URL;
    const cloudReleaseChannel = options.cloudReleaseChannel || process.env.CLOUD_RELEASE_CHANNEL || process.env.VITE_CLOUD_RELEASE_CHANNEL || "stable";
    const platform = options.platform ?? "cli";
    const plugins = new PluginManager(storage, options.skipThirdPartyPlugins, cloudServiceUrl);
    const runs = new WorkspaceRuns(storage);
    const lanClient = new LanSyncClient(storage);
    const cloudClient = new CloudSyncClient(storage, cloudServiceUrl);
    const lanStateListeners = new Set<(state: unknown) => void>();
    let tasks: ModelTasks | undefined;
    const config: ServerConfig = { url: `http://127.0.0.1:${options.port}`, mcp: options.mcp };
    const http = createServer();
    let web: WebHost | undefined;
    let sharing = false;
    let capturing = false;
    let lan: { access: LanAccess; capture: CaptureHost; close: () => Promise<void> } | undefined;
    let changeLan = Promise.resolve();
    let closeSockets: (() => void) | undefined;
    let stopping: Promise<void> | undefined;
    const hostSystem = {
        osName: process.platform,
        osVersion: osRelease(),
        osArch: process.arch,
        nodeVersion: process.versions.node,
        ...(process.env.INFINITE_CANVAS_ELECTRON_VERSION || process.versions.electron
            ? { electronVersion: process.env.INFINITE_CANVAS_ELECTRON_VERSION || process.versions.electron }
            : {}),
    };
    const lanSnapshot = () => ({ sharing, hostAddress: sharing ? lan?.access.origin : undefined, platform, hostSystem, cloudReleaseChannel, client: lanClient.status(), cloud: cloudClient.status() });
    const notifyLanState = () => {
        const snapshot = lanSnapshot();
        for (const listener of lanStateListeners) listener(snapshot);
    };
    const unsubscribeLanClient = lanClient.subscribe(notifyLanState);
    const unsubscribeCloudClient = cloudClient.subscribe(notifyLanState);
    const close = () => stopping ??= (async () => {
        const closed = new Promise<void>((resolve) => http.close(() => resolve()));
        try {
            unsubscribeLanClient();
            unsubscribeCloudClient();
            await changeLan;
            await lan?.close();
            await lanClient.close();
            await cloudClient.close();
            closeSockets?.();
            runs.close();
            try {
                await tasks?.close();
            } finally {
                try {
                    await plugins.close();
                } finally {
                    const results = await Promise.allSettled([storage.close(), web?.close()]);
                    for (const result of results) if (result.status === "rejected") throw result.reason;
                }
            }
        } finally {
            http.closeAllConnections();
            await closed;
        }
    })();
    try {
        tasks = new ModelTasks(storage, cloudClient.trial.bind(cloudClient));
        await tasks.ready;
        const middleware = "directory" in options.web ? createStaticWeb(options.web.directory) : (web = await options.web.create(http)).middleware;
        const session = new CanvasSession();
        const cleanupBusy = () => sharing || capturing || lanClient.isSyncing() || cloudClient.isSyncing();
        const host = { storage, web: middleware, plugins, tasks, runs, cleanupBusy, sharing: () => sharing, syncing: () => sharing || lanClient.active() || cloudClient.active() };
        const status = () => {
            const interfaces = lanInterfaces();
            return { addresses: interfaces.map(({ address }) => address), interfaces, address: sharing ? lan?.access.origin : undefined, devices: sharing ? lan?.access.list() ?? [] : [], client: lanClient.status(), cloud: cloudClient.status() };
        };
        const queueLan = <T>(action: () => Promise<T>) => {
            const task = changeLan.then(action);
            changeLan = task.then(() => {}, () => {});
            return task;
        };
        class LanConflictError extends Error {}
        async function applyLan(address: string | null, captureMode = false) {
            const other = captureMode ? sharing : capturing;
            if (other && address && lan && new URL(lan.access.origin).hostname !== address) throw new LanConflictError("请使用正在监听的网卡。");
            if (captureMode) capturing = Boolean(address);
            else sharing = Boolean(address);
            if (!address && other) {
                if (captureMode) lan?.capture.close();
                else lan?.access.close();
                notifyLanState();
                return;
            }
            if (lan?.access.origin === `https://${address}:${(http.address() as { port: number }).port}`) { notifyLanState(); return; }
            await lan?.close();
            lan = undefined;
            if (address === null) {
                notifyLanState();
                return;
            }
            try {
                await startLan(address);
            } catch (error) {
                sharing = capturing = false;
                notifyLanState();
                throw error;
            }
        }
        async function startLan(address: string) {
            const tls = await lanCertificate(storage.directory, address);
            const port = (http.address() as { port: number }).port;
            const access = new LanAccess(`https://${address}:${port}`, tls.cert, storage);
            await access.restoreDevices();
            const capture = new CaptureHost(new LanAccess(access.origin, tls.cert, storage, "capture"), storage);
            await capture.access.restoreDevices();
            const remote = createLanSyncApp(storage, access, runs, capture, () => sharing);
            const https = createHttpsServer(tls, (req, res) => {
                if (!capturing && req.url?.startsWith("/api/lan/capture/")) { res.writeHead(403).end(); return; }
                remote(req, res);
            });
            const close = () => new Promise<void>((resolve) => {
                capture.close();
                access.close();
                https.close(() => resolve());
                https.closeAllConnections();
            });
            try {
                await new Promise<void>((resolve, reject) => {
                    https.once("error", reject);
                    https.listen(port, address, () => { https.off("error", reject); resolve(); });
                });
                lan = { access, capture, close };
                notifyLanState();
            } catch (error) {
                await close();
                capturing = sharing = false;
                notifyLanState();
                throw error;
            }
        }
        http.on("request", createCanvasHttpApp(config, session, { ...host, admin: (app) => {
            // 仅本机管理端可用，配对凭据留在工作区私有配置中。
            app.get("/api/lan/admin/trial/:action", async (req, res) => {
                const action = req.params.action;
                if (!["models", "balance", "transactions", "referral"].includes(action)) return void res.sendStatus(404);
                try {
                    const query = typeof req.query.request === "string" ? "?request=" + encodeURIComponent(req.query.request) : "";
                    const response = await cloudClient.trial(req.get("x-trial-account") ?? "", "/v1/trial/" + action + query, {});
                    res.status(response.status).set("Cache-Control", "no-store").type("json").send(await response.text());
                } catch {
                    res.status(502).json({ error: "无法获取官方体验信息，请检查账号和网络。" });
                }
            });
            app.post("/api/lan/admin/trial/referral/redeem", async (req, res) => {
                try {
                    const response = await cloudClient.trial(req.get("x-trial-account") ?? "", "/v1/trial/referral/redeem", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ code: typeof req.body?.code === "string" ? req.body.code : "" }),
                    });
                    res.status(response.status).set("Cache-Control", "no-store").type("json").send(await response.text());
                } catch {
                    res.status(502).json({ error: "无法提交邀请码，请检查账号和网络。" });
                }
            });
            app.post("/api/lan/admin/cloud-capture/state", async (req, res) => {
                const { key, value } = req.body ?? {};
                if (typeof key !== "string" || !key.startsWith("capture:")) return void res.sendStatus(400);
                if (value === undefined) return void res.json((await storage.read("privateConfig", key))?.value ?? null);
                await storage.save("privateConfig", key, value, "capture");
                res.sendStatus(204);
            });
            app.all("/api/lan/admin/cloud-capture/:room/:action", async (req, res) => {
                if (req.method !== (req.params.action === "events" ? "GET" : "POST")) return void res.sendStatus(405);
                const controller = new AbortController();
                res.once("close", () => controller.abort());
                try {
                    const upstream = await cloudClient.capture(req.get("x-capture-account") ?? "", req.params.room, req.params.action, req.body, controller.signal);
                    res.status(upstream.status).set("Cache-Control", "no-store");
                    const retry = upstream.headers.get("retry-after");
                    if (retry) res.set("Retry-After", retry);
                    if (!upstream.ok || req.params.action !== "events") return void res.type("json").send(await upstream.text());
                    if (!upstream.body || !upstream.headers.get("content-type")?.includes("text/event-stream")) return void res.sendStatus(502);
                    res.set("Content-Type", "text/event-stream");
                    res.flushHeaders();
                    for await (const chunk of upstream.body) res.write(chunk);
                    res.end();
                } catch {
                    if (res.headersSent) res.end();
                    else if (!res.destroyed) res.status(502).json({ error: "云端采集连接失败，请检查登录状态和网络。" });
                }
            });
            app.get(captureAdmin, (_req, res) => res.json({ addresses: lan ? [new URL(lan.access.origin).hostname] : lanAddresses(), capturing }));
            app.put(captureAdmin, async (req, res) => {
                const address = req.body?.address;
                if (address !== null && !lanAddresses().includes(address)) return void res.sendStatus(400);
                await queueLan(() => applyLan(address, true));
                res.json({ capturing });
            });
            app.use(captureAdmin, (req, res, next) => {
                if (!capturing || !lan) return void res.sendStatus(409);
                lan.capture.local(req, res, next);
            });
            app.get("/api/lan/admin", (_req, res) => res.json(status()));
            app.put("/api/lan/admin", async (req, res) => {
                const address = req.body?.address;
                if (address !== null && !lanAddresses().includes(address)) return void res.status(400).json({ message: "请选择本机的局域网地址。" });
                try {
                    await queueLan(async () => {
                        if (address !== null && lanClient.active()) {
                            throw new LanConflictError("当前正在同步其他局域网主机，请先断开同步后再开启本机共享。");
                        }
                        if (address !== null && cloudClient.active()) {
                            throw new LanConflictError("当前正在使用云端同步，请先暂停云端同步后再开启本机共享。");
                        }
                        await applyLan(address);
                        await storage.save("privateConfig", "lan-sharing", { address }, "lan");
                    });
                    res.json(status());
                } catch (error) {
                    if (error instanceof LanConflictError) return void res.status(409).json({ message: error.message });
                    throw error;
                }
            });
            app.post("/api/lan/admin/pairing", async (_req, res) => {
                if (!sharing || !lan) return void res.sendStatus(409);
                res.json(await lan.access.pairing());
            });
            app.delete("/api/lan/admin/devices/:id", async (req, res) => {
                await queueLan(async () => { await lan?.access.revoke(req.params.id); });
                res.json(status());
            });
            app.get("/api/lan/client", (_req, res) => res.json(lanSnapshot()));
            app.post("/api/lan/client/pair", async (req, res) => {
                const { address, code, fingerprint } = req.body ?? {};
                if (typeof address !== "string" || typeof code !== "string" || typeof fingerprint !== "string") {
                    return void res.status(400).json({ message: "请填写完整的主机地址、配对码和证书指纹。" });
                }
                try {
                    await queueLan(async () => {
                        if (sharing) throw new LanConflictError("本机已开启局域网共享，请先关闭共享后再连接其他主机。");
                        if (cloudClient.active()) await cloudClient.disconnect();
                        await lanClient.pair(address, code, fingerprint);
                    });
                    res.json(lanSnapshot());
                } catch (error) {
                    if (error instanceof LanConflictError) return void res.status(409).json({ message: error.message });
                    res.status(400).json({ message: error instanceof Error ? error.message : "连接失败，请重试。" });
                }
            });
            app.post("/api/lan/client/reconnect", async (_req, res) => {
                try {
                    await queueLan(async () => {
                        if (sharing) throw new LanConflictError("本机已开启局域网共享，请先关闭共享后再连接其他主机。");
                        if (cloudClient.active()) await cloudClient.disconnect();
                        await lanClient.reconnectSaved();
                    });
                    res.json(lanSnapshot());
                } catch (error) {
                    if (error instanceof LanConflictError) return void res.status(409).json({ message: error.message });
                    res.status(400).json({ message: error instanceof Error ? error.message : "无法连接已配对的主机。" });
                }
            });
            app.delete("/api/lan/client", async (_req, res) => {
                await queueLan(() => lanClient.disconnect());
                res.json(lanSnapshot());
            });
            app.get("/api/lan/cloud", (_req, res) => res.json(lanSnapshot()));
            app.get("/api/lan/cloud/availability", async (_req, res) => {
                try {
                    res.json(await cloudClient.availability());
                } catch (error) {
                    res.status(400).json({ message: error instanceof Error ? error.message : "无法连接云服务，请检查网络后重新打开。" });
                }
            });
            const sendCloudError = (res: import("express").Response, error: unknown, fallback: string) => {
                if (error instanceof CloudSyncError) {
                    return void res.status(error.status).json({
                        message: error.message || fallback,
                        code: error.code,
                        retryAfterMs: error.retryAfterMs,
                    });
                }
                res.status(400).json({ message: error instanceof Error ? error.message : fallback });
            };
            app.post("/api/lan/cloud/email/send", async (req, res) => {
                const { email, purpose, inviteCode } = req.body ?? {};
                if (typeof email !== "string" || (purpose !== "register" && purpose !== "reset") || (inviteCode !== undefined && typeof inviteCode !== "string")) {
                    return void res.status(400).json({ message: "请输入有效的邮箱地址。" });
                }
                try {
                    const result = await cloudClient.sendEmailCode(email, purpose, inviteCode);
                    res.json(result);
                } catch (error) {
                    sendCloudError(res, error, "发送验证码失败。");
                }
            });
            app.post("/api/lan/cloud/register", async (req, res) => {
                const { email, code, password, inviteCode } = req.body ?? {};
                if (typeof email !== "string" || typeof code !== "string" || typeof password !== "string" || (inviteCode !== undefined && typeof inviteCode !== "string")) {
                    return void res.status(400).json({ message: "请完整填写邮箱、验证码和密码。" });
                }
                try {
                    await queueLan(() => cloudClient.register(email, code, password, inviteCode));
                    res.json(lanSnapshot());
                } catch (error) {
                    sendCloudError(res, error, "注册账号失败。");
                }
            });
            app.post("/api/lan/cloud/login", async (req, res) => {
                const { email, password } = req.body ?? {};
                if (typeof email !== "string" || typeof password !== "string") {
                    return void res.status(400).json({ message: "请输入邮箱和密码。" });
                }
                try {
                    await queueLan(async () => {
                        const autoConnect = !sharing && !lanClient.active();
                        await cloudClient.login(email, password, autoConnect);
                    });
                    res.json(lanSnapshot());
                } catch (error) {
                    sendCloudError(res, error, "登录失败。");
                }
            });
            app.post("/api/lan/cloud/password/reset", async (req, res) => {
                const { email, code, newPassword } = req.body ?? {};
                if (typeof email !== "string" || typeof code !== "string" || typeof newPassword !== "string") {
                    return void res.status(400).json({ message: "请完整填写邮箱、验证码和新密码。" });
                }
                try {
                    await queueLan(async () => {
                        const autoConnect = !sharing && !lanClient.active();
                        await cloudClient.resetPassword(email, code, newPassword, autoConnect);
                    });
                    res.json(lanSnapshot());
                } catch (error) {
                    sendCloudError(res, error, "重置密码失败。");
                }
            });
            app.post("/api/lan/cloud/email/bind/send", async (req, res) => {
                const { email } = req.body ?? {};
                if (typeof email !== "string") {
                    return void res.status(400).json({ message: "请输入有效的邮箱地址。" });
                }
                try {
                    const result = await cloudClient.sendBindEmailCode(email);
                    res.json(result);
                } catch (error) {
                    sendCloudError(res, error, "发送绑定验证码失败。");
                }
            });
            app.post("/api/lan/cloud/email/bind/verify", async (req, res) => {
                const { email, code, password } = req.body ?? {};
                if (typeof email !== "string" || typeof code !== "string" || typeof password !== "string") {
                    return void res.status(400).json({ message: "请完整填写邮箱、验证码和登录密码。" });
                }
                try {
                    await queueLan(() => cloudClient.verifyBindEmailCode(email, code, password));
                    res.json(lanSnapshot());
                } catch (error) {
                    sendCloudError(res, error, "绑定邮箱失败。");
                }
            });
            app.post("/api/lan/cloud/logout", async (_req, res) => {
                await queueLan(() => cloudClient.logout());
                res.json(lanSnapshot());
            });
            app.post("/api/lan/cloud/refresh", async (_req, res) => {
                try {
                    await queueLan(() => cloudClient.refreshWorkspaces());
                    res.json(lanSnapshot());
                } catch (error) {
                    res.status(400).json({ message: error instanceof Error ? error.message : "刷新工作区列表失败。" });
                }
            });
            app.post("/api/lan/cloud/legacy/dismiss", async (_req, res) => {
                await queueLan(() => cloudClient.dismissLegacyPairing());
                res.json(lanSnapshot());
            });
            app.post("/api/lan/cloud/workspaces", async (req, res) => {
                const { kind, name } = req.body ?? {};
                if ((kind !== "personal" && kind !== "shared") || (name !== undefined && typeof name !== "string")) {
                    return void res.status(400).json({ message: "工作区参数有误。" });
                }
                try {
                    await queueLan(async () => {
                        if (sharing) throw new LanConflictError("本机已开启局域网共享，请先关闭共享后再开启云端同步。");
                        if (lanClient.active()) await lanClient.disconnect();
                        await cloudClient.createWorkspace(kind, name);
                    });
                    res.json(lanSnapshot());
                } catch (error) {
                    if (error instanceof LanConflictError) return void res.status(409).json({ message: error.message });
                    res.status(400).json({ message: error instanceof Error ? error.message : "创建云端工作区失败。" });
                }
            });
            app.post("/api/lan/cloud/workspaces/:id/connect", async (req, res) => {
                try {
                    await queueLan(async () => {
                        if (sharing) throw new LanConflictError("本机已开启局域网共享，请先关闭共享后再开启云端同步。");
                        if (lanClient.active()) await lanClient.disconnect();
                        const expected = req.body?.resetGeneration;
                        if (expected !== undefined && (!Number.isSafeInteger(expected) || expected < 0)) {
                            throw new Error("清理代际无效，请刷新工作区列表后重试。");
                        }
                        await cloudClient.connectWorkspace(req.params.id, expected);
                    });
                    res.json(lanSnapshot());
                } catch (error) {
                    if (error instanceof LanConflictError) return void res.status(409).json({ message: error.message });
                    res.status(400).json({ message: error instanceof Error ? error.message : "连接云端工作区失败。" });
                }
            });
            app.post("/api/lan/cloud/workspaces/:id/clear", async (req, res) => {
                try {
                    await queueLan(() => cloudClient.clearWorkspace(req.params.id));
                    res.json(lanSnapshot());
                } catch (error) {
                    res.status(400).json({ message: error instanceof Error ? error.message : "清理云副本失败。" });
                }
            });
            app.delete("/api/lan/cloud/workspaces/:id", async (req, res) => {
                try {
                    await queueLan(() => cloudClient.deleteWorkspace(req.params.id));
                    res.json(lanSnapshot());
                } catch (error) {
                    res.status(400).json({ message: error instanceof Error ? error.message : "解散协作工作区失败。" });
                }
            });
            app.post("/api/lan/cloud/workspaces/:id/invites", async (req, res) => {
                try {
                    const result = await queueLan(() => cloudClient.createInvite(req.params.id));
                    res.json({ id: result.id, code: result.code, expiresAt: result.expiresAt, state: lanSnapshot() });
                } catch (error) {
                    res.status(400).json({ message: error instanceof Error ? error.message : "生成协同码失败。" });
                }
            });
            app.delete("/api/lan/cloud/workspaces/:id/invites/:inviteId", async (req, res) => {
                try {
                    await queueLan(() => cloudClient.cancelInvite(req.params.id, req.params.inviteId));
                    res.json(lanSnapshot());
                } catch (error) {
                    res.status(400).json({ message: error instanceof Error ? error.message : "取消协同码失败。" });
                }
            });
            app.post("/api/lan/cloud/invites/redeem", async (req, res) => {
                const { code } = req.body ?? {};
                if (typeof code !== "string") return void res.status(400).json({ message: "请输入协同码。" });
                try {
                    await queueLan(async () => {
                        if (sharing) throw new LanConflictError("本机已开启局域网共享，请先关闭共享后再加入协作工作区。");
                        if (lanClient.active()) await lanClient.disconnect();
                        await cloudClient.redeemInvite(code);
                    });
                    res.json(lanSnapshot());
                } catch (error) {
                    if (error instanceof LanConflictError) return void res.status(409).json({ message: error.message });
                    res.status(400).json({ message: error instanceof Error ? error.message : "兑换协同码失败。" });
                }
            });
            app.post("/api/lan/cloud/workspaces/:id/members/:accountId/revoke", async (req, res) => {
                try {
                    await queueLan(() => cloudClient.revokeMember(req.params.id, req.params.accountId));
                    res.json(lanSnapshot());
                } catch (error) {
                    res.status(400).json({ message: error instanceof Error ? error.message : "撤销成员失败。" });
                }
            });
            app.post("/api/lan/cloud/workspaces/:id/leave", async (req, res) => {
                try {
                    await queueLan(() => cloudClient.leaveWorkspace(req.params.id));
                    res.json(lanSnapshot());
                } catch (error) {
                    res.status(400).json({ message: error instanceof Error ? error.message : "退出协作工作区失败。" });
                }
            });
            app.post("/api/lan/cloud/workspaces/:id/copy-project", async (req, res) => {
                const { projectId } = req.body ?? {};
                if (typeof projectId !== "string" || !projectId) return void res.status(400).json({ message: "请选择要复制的画布。" });
                try {
                    const result = await queueLan(() => cloudClient.copyProjectToWorkspace(projectId, req.params.id));
                    res.json({ projectId: result.projectId, state: lanSnapshot() });
                } catch (error) {
                    res.status(400).json({ message: error instanceof Error ? error.message : "复制画布到协作工作区失败。" });
                }
            });
            app.delete("/api/lan/cloud", async (_req, res) => {
                await queueLan(() => cloudClient.disconnect());
                res.json(lanSnapshot());
            });
        } }));
        closeSockets = mountEventSockets(http, session, storage, runs, {
            snapshot: lanSnapshot,
            peers: send => cloudClient.peerPort(send),
            subscribe: (listener) => {
                lanStateListeners.add(listener);
                return () => { lanStateListeners.delete(listener); };
            },
        });
        await new Promise<void>((resolve, reject) => {
            http.once("error", reject);
            http.listen(options.port, "127.0.0.1", () => { http.off("error", reject); resolve(); });
        });
        config.url = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
        const savedAddress = (await storage.read<{ address: string | null }>("privateConfig", "lan-sharing"))?.value?.address;
        if (savedAddress && lanAddresses().includes(savedAddress)) {
            const restore = changeLan.then(() => applyLan(savedAddress));
            changeLan = restore.catch((error) => logger.error("恢复局域网同步失败", { error }));
            await changeLan;
        }
        // 主机共享、局域网同步客户端与云端协同三者互斥：启动时仅恢复其中一种激活态。
        await lanClient.restore(!lan).catch((error) => logger.error("恢复局域网客户端同步失败", { error }));
        await cloudClient.restore(!lan && !lanClient.active()).catch((error) => logger.error("恢复云端协同同步失败", { error }));
    } catch (error) {
        try { await close(); } finally { throw error; }
    }
    return { url: config.url, close };
}
