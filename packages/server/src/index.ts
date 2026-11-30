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
import { WorkspaceRuns } from "./server/workspace-runs.js";
import { createLanSyncApp } from "./server/lan-sync.js";

export type WebHost = { middleware: RequestHandler; close: () => Promise<void> };
export type LocalWeb = { directory: string } | { create: (http: Server) => Promise<WebHost> };

export async function startLocalServer(options: { dataDirectory: string; web: LocalWeb; port: number; skipThirdPartyPlugins?: boolean; mcp?: ServerConfig["mcp"] }) {
    if ("directory" in options.web) await access(path.join(options.web.directory, "index.html"));
    const storage = await FsStorage.open(options.dataDirectory);
    const plugins = new PluginManager(storage, options.skipThirdPartyPlugins);
    const runs = new WorkspaceRuns(storage);
    let tasks: ModelTasks | undefined;
    const config: ServerConfig = { url: `http://127.0.0.1:${options.port}`, mcp: options.mcp };
    const http = createServer();
    let web: WebHost | undefined;
    let lan: { access: LanAccess; close: () => Promise<void> } | undefined;
    let changeLan = Promise.resolve();
    let closeSockets: (() => void) | undefined;
    let stopping: Promise<void> | undefined;
    const close = () => stopping ??= (async () => {
        const closed = new Promise<void>((resolve) => http.close(() => resolve()));
        try {
            await changeLan;
            await lan?.close();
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
        const host = { storage, web: middleware, plugins, tasks, runs, sharing: () => Boolean(lan) };
        const status = () => ({ addresses: lanAddresses(), address: lan?.access.origin, devices: lan?.access.list() ?? [] });
        async function applyLan(address: string | null) {
            if (lan?.access.origin === `https://${address}:${(http.address() as { port: number }).port}`) return;
            await lan?.close();
            lan = undefined;
            if (address === null) return;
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
            } catch (error) {
                await close();
                throw error;
            }
        }
        http.on("request", createCanvasHttpApp(config, session, { ...host, admin: (app) => {
            app.get("/api/lan/admin", (_req, res) => res.json(status()));
            app.put("/api/lan/admin", async (req, res) => {
                const address = req.body?.address;
                if (address !== null && !lanAddresses().includes(address)) return void res.status(400).json({ message: "请选择本机的局域网地址。" });
                const apply = changeLan.then(async () => {
                    await applyLan(address);
                    await storage.save("privateConfig", "lan-sharing", { address }, "lan");
                });
                changeLan = apply.catch(() => {});
                await apply;
                res.json(status());
            });
            app.post("/api/lan/admin/pairing", async (_req, res) => {
                if (!lan) return void res.sendStatus(409);
                res.json(await lan.access.pairing());
            });
            app.delete("/api/lan/admin/devices/:id", async (req, res) => {
                const revoke = changeLan.then(() => lan?.access.revoke(req.params.id));
                changeLan = revoke.catch(() => {});
                await revoke;
                res.json(status());
            });
        } }));
        closeSockets = mountEventSockets(http, session, storage, runs);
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
    } catch (error) {
        try { await close(); } finally { throw error; }
    }
    return { url: config.url, close };
}
