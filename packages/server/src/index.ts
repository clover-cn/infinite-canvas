import { ModelTasks } from "./models/tasks.js";
import { PluginManager } from "./plugins/manager.js";
import { access } from "node:fs/promises";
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
import { LanAccess, lanAddresses, lanCertificate } from "./server/lan.js";
import { LanSyncClient } from "./server/lan-client.js";
import { WorkspaceRuns } from "./server/workspace-runs.js";
import { createLanSyncApp } from "./server/lan-sync.js";

export type WebHost = { middleware: RequestHandler; close: () => Promise<void> };
export type LocalWeb = { directory: string } | { create: (http: Server) => Promise<WebHost> };

export async function startLocalServer(options: { dataDirectory: string; web: LocalWeb; port: number; skipThirdPartyPlugins?: boolean; mcp?: ServerConfig["mcp"] }) {
    if ("directory" in options.web) await access(path.join(options.web.directory, "index.html"));
    const storage = await FsStorage.open(options.dataDirectory);
    const plugins = new PluginManager(storage, options.skipThirdPartyPlugins);
    const runs = new WorkspaceRuns(storage);
    const lanClient = new LanSyncClient(storage);
    const lanStateListeners = new Set<(state: unknown) => void>();
    let tasks: ModelTasks | undefined;
    const config: ServerConfig = { url: `http://127.0.0.1:${options.port}`, mcp: options.mcp };
    const http = createServer();
    let web: WebHost | undefined;
    let lan: { access: LanAccess; close: () => Promise<void> } | undefined;
    let changeLan = Promise.resolve();
    let closeSockets: (() => void) | undefined;
    let stopping: Promise<void> | undefined;
    const lanSnapshot = () => ({ sharing: Boolean(lan), hostAddress: lan?.access.origin, client: lanClient.status() });
    const notifyLanState = () => {
        const snapshot = lanSnapshot();
        for (const listener of lanStateListeners) listener(snapshot);
    };
    const unsubscribeLanClient = lanClient.subscribe(notifyLanState);
    const close = () => stopping ??= (async () => {
        const closed = new Promise<void>((resolve) => http.close(() => resolve()));
        try {
            unsubscribeLanClient();
            await changeLan;
            await lan?.close();
            await lanClient.close();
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
        tasks = new ModelTasks(storage);
        await tasks.ready;
        const middleware = "directory" in options.web ? createStaticWeb(options.web.directory) : (web = await options.web.create(http)).middleware;
        const session = new CanvasSession();
        const host = { storage, web: middleware, plugins, tasks, runs, sharing: () => Boolean(lan), syncing: () => Boolean(lan) || lanClient.active() };
        const status = () => ({ addresses: lanAddresses(), address: lan?.access.origin, devices: lan?.access.list() ?? [], client: lanClient.status() });
        const queueLan = <T>(action: () => Promise<T>) => {
            const task = changeLan.then(action);
            changeLan = task.then(() => {}, () => {});
            return task;
        };
        class LanConflictError extends Error {}
        async function applyLan(address: string | null) {
            if (lan?.access.origin === `https://${address}:${(http.address() as { port: number }).port}`) return;
            await lan?.close();
            lan = undefined;
            if (address === null) {
                notifyLanState();
                return;
            }
            const tls = await lanCertificate(storage.directory, address);
            const port = (http.address() as { port: number }).port;
            const access = new LanAccess(`https://${address}:${port}`, tls.cert, storage);
            await access.restoreDevices();
            const https = createHttpsServer(tls, createLanSyncApp(storage, access, runs));
            const close = () => new Promise<void>((resolve) => {
                access.close();
                https.close(() => resolve());
                https.closeAllConnections();
            });
            try {
                await new Promise<void>((resolve, reject) => {
                    https.once("error", reject);
                    https.listen(port, address, () => { https.off("error", reject); resolve(); });
                });
                lan = { access, close };
                notifyLanState();
            } catch (error) {
                await close();
                notifyLanState();
                throw error;
            }
        }
        http.on("request", createCanvasHttpApp(config, session, { ...host, admin: (app) => {
            app.get("/api/lan/admin", (_req, res) => res.json(status()));
            app.put("/api/lan/admin", async (req, res) => {
                const address = req.body?.address;
                if (address !== null && !lanAddresses().includes(address)) return void res.status(400).json({ message: "请选择本机的局域网地址。" });
                try {
                    await queueLan(async () => {
                        if (address !== null && lanClient.active()) {
                            throw new LanConflictError("当前正在同步其他局域网主机，请先断开同步后再开启本机共享。");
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
                if (!lan) return void res.sendStatus(409);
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
                        if (lan) throw new LanConflictError("本机已开启局域网共享，请先关闭共享后再连接其他主机。");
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
                        if (lan) throw new LanConflictError("本机已开启局域网共享，请先关闭共享后再连接其他主机。");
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
        } }));
        closeSockets = mountEventSockets(http, session, storage, runs, {
            snapshot: lanSnapshot,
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
        // 主机共享与客户端同步互斥：已恢复主机共享时不自动恢复对外同步。
        await lanClient.restore(!lan).catch((error) => logger.error("恢复局域网客户端同步失败", { error }));
    } catch (error) {
        try { await close(); } finally { throw error; }
    }
    return { url: config.url, close };
}
