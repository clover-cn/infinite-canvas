import { ModelTasks } from "../models/tasks.js";
import type { PluginManager } from "../plugins/manager.js";
import { mountPlugins } from "./plugins.js";
import express, { type NextFunction, type Request, type RequestHandler, type Response } from "express";
import type { Server } from "node:http";
import type { PeerFeedback, PeerPort } from "@infinite-canvas/shared/peer";
import { WebSocketServer } from "ws";
import { StorageError } from "@infinite-canvas/shared/storage-data";
import type { FsStorage } from "../storage/fs-storage.js";
import { mountStorage, watchStorage } from "./storage.js";
import { mountModels } from "./models.js";
import { requestSignal } from "./request-signal.js";
import { mountNetwork } from "./network.js";
import { mountWorkspaceConfig } from "./workspace-config.js";
import { mountVideoEditor } from "./video-editor.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import { AGENT_PROTOCOL_VERSION, CanvasSession } from "../canvas/session.js";
import { type ServerConfig } from "../config.js";
import { logger } from "../utils/logger.js";
import { createCanvasMcpServer } from "./mcp.js";
import { canvasToolError } from "@infinite-canvas/shared/canvas/tools/errors";
import type { WorkspaceRuns } from "./workspace-runs.js";

type HostOptions = { storage: FsStorage; tasks?: ModelTasks; web?: RequestHandler; plugins?: PluginManager; runs?: WorkspaceRuns; sharing?: () => boolean; syncing?: () => boolean; cleanupBusy?: () => boolean; admin?: (app: express.Express) => void };
type LanStateSource = { peers?: (send: PeerPort) => { receive: (message: PeerFeedback) => void; close: () => void }; snapshot: () => unknown; subscribe: (listener: (state: unknown) => void) => () => void };

export function createCanvasHttpApp(config: ServerConfig, session: CanvasSession, options?: HostOptions) {
    const app = express();
    app.disable("x-powered-by");
    app.use((req, res, next) => {
        if (!["127.0.0.1", "localhost", "[::1]"].includes(req.hostname)) return void res.sendStatus(403);
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Content-Type-Options", "nosniff");
        const origin = req.headers.origin;
        const sameOrigin = !origin || origin === `http://${req.headers.host}`;
        const storageRequest = /^\/api\/(?:archive|storage|storage-inspection|assets|models|channels|network|workspace-config|plugins|lan|video-editor)(?:\/|$)/i.test(req.path);
        if (storageRequest && !sameOrigin) return void res.sendStatus(403);
        res.setHeader("Vary", "Origin");
        res.setHeader("Access-Control-Allow-Headers", "content-type,x-canvas-client-id,x-canvas-project-id,mcp-protocol-version,mcp-session-id");
        res.setHeader("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
        res.setHeader("Access-Control-Allow-Private-Network", "true");
        if (origin && !storageRequest) res.setHeader("Access-Control-Allow-Origin", origin);
        if (req.method === "OPTIONS" && (req.headers["access-control-request-method"] || !/^\/api\/network\/sync\/?$/i.test(req.path))) return void res.sendStatus(204);
        const protectedRoute = storageRequest || /^\/(?:mcp|api\/tools(?:\/list)?)\/?$/i.test(req.path) || ["/canvas/state", "/canvas/activate", "/canvas/result"].includes(req.path) && req.method === "POST";
        if (protectedRoute && !sameOrigin) return void res.sendStatus(403);
        if (/^\/api\/lan\/(?:admin|client|cloud)(?:\/|$)/.test(req.path) && !["GET", "HEAD"].includes(req.method) && !origin) return void res.sendStatus(403);
        next();
    });
    if (options) mountStorage(app, options.storage, options.syncing ?? options.sharing, options.cleanupBusy);
    if (options) mountNetwork(app);
    app.get("/api/lan/session", (_req, res) => res.json({ remote: false, enabled: Boolean(options?.sharing?.()) }));
    app.use(["/api/models", "/api/channels", "/api/workspace-config"], express.json({ limit: Infinity }));
    app.use(express.json({ limit: "30mb" }));
    if (options?.runs) {
        const runs = options.runs;
        const owner = (req: Request) => workspaceOwner(req.headers["x-canvas-client-id"]);
        app.post("/api/lan/turn", (req, res) => {
            if (!options.sharing?.()) return void res.json(null);
            const key = owner(req);
            if (!key || typeof req.body?.id !== "string" || !req.body.id) return void res.sendStatus(400);
            if (!runs.hasConnection(key)) return void res.sendStatus(503);
            const token = runs.start(req.body.id, key);
            if (token) res.json(token);
            else res.sendStatus(409);
        });
        app.post("/api/lan/turn/finish", (req, res) => {
            const key = owner(req);
            const { id, token, status } = req.body ?? {};
            if (!key || typeof id !== "string" || typeof token !== "string" || !["completed", "failed", "cancelled"].includes(status)) return void res.sendStatus(400);
            if (!runs.finish(id, token, key, status)) return void res.sendStatus(409);
            res.sendStatus(204);
        });
    }
    if (options?.plugins) mountPlugins(app, options.plugins);
    if (options) mountModels(app, options.storage, options.tasks ?? new ModelTasks(options.storage), {
        remote: false, runs: options.runs, owner: (req) => workspaceOwner(req.headers["x-canvas-client-id"]),
    });
    if (options) mountWorkspaceConfig(app, options.storage);
    if (options) mountVideoEditor(app, options.storage);
    options?.admin?.(app);
    app.get("/health", (_req, res) => res.json(session.health()));
    app.get("/config", (_req, res) => res.json({ ok: true, protocolVersion: AGENT_PROTOCOL_VERSION, url: config.url, mcp: config.mcp }));
    app.post("/canvas/state", (req, res) => {
        session.updateState(req.query.clientId as string, req.body.snapshot, req.body.pluginTools === true);
        res.json({ ok: true });
    });
    app.post("/canvas/activate", (req, res) => {
        session.activateClient(req.query.clientId as string);
        res.json({ ok: true });
    });
    app.post("/canvas/result", (req, res) => {
        const ok = session.resolveResult(req.query.clientId as string, req.body);
        res.status(ok ? 200 : 409).json({ ok });
    });
    app.post("/api/tools/list", async (req, res) => {
        res.json({ ok: true, result: await session.listPluginTools(req.body.clientId, req.body.projectId, requestSignal(res)) });
    });
    app.post("/api/tools", async (req, res) => {
        res.json({ ok: true, result: await session.callTool(req.body.name, req.body.input, req.body.clientId, req.body.projectId, requestSignal(res)) });
    });
    app.post("/mcp", async (req, res) => {
        const targetClientId = req.headers["x-canvas-client-id"] as string | undefined;
        const projectId = req.headers["x-canvas-project-id"] as string | undefined;
        const connection = requestSignal(res);
        const server = createCanvasMcpServer(
            (name, input, clientId, requestedProjectId, signal) => session.callTool(name, input, targetClientId ?? clientId, projectId ?? requestedProjectId, signal ? AbortSignal.any([connection, signal]) : connection),
            signal => session.listPluginTools(targetClientId, projectId, AbortSignal.any([connection, signal])),
        );
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.on("close", () => { void transport.close(); void server.close(); });
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
    });
    app.get("/mcp", (_req, res) => res.sendStatus(405));
    app.delete("/mcp", (_req, res) => res.sendStatus(405));
    if (options?.web) {
        const web = options.web;
        app.use((req, res, next) => req.path === "/api" || req.path.startsWith("/api/") ? next() : web(req, res, next));
    }
    app.use((_req, res) => res.status(404).json({ ok: false, error: "该操作不存在。" }));
    app.use((error: Error, req: Request, res: Response, _next: NextFunction) => {
        if (error instanceof StorageError) return void res.status(error.code === "STORAGE_CONFLICT" ? 409 : 400).json({ ok: false, error: { code: error.code, message: error.message } });
        logger.error("Canvas MCP request failed", { path: req.path, name: req.body?.name, clientId: req.body?.clientId, error });
        res.status(500).json({ ok: false, error: /^\/api\/(?:archive|storage|storage-inspection|assets)(?:\/|$)/i.test(req.path) ? { code: "STORAGE_UNAVAILABLE", message: new StorageError("STORAGE_UNAVAILABLE").message } : canvasToolError(error) });
    });
    return app;
}

function workspaceOwner(clientId: unknown) {
    return typeof clientId === "string" && /^[0-9a-f-]{36}$/.test(clientId) ? `local:${clientId}` : undefined;
}

// 推送改用 WebSocket：浏览器对同一地址最多 6 个普通连接，长连接会让多开的页面卡住，WebSocket 不占这部分名额。
export function mountEventSockets(http: Server, session: CanvasSession, storage: FsStorage, runs?: WorkspaceRuns, lanState?: LanStateSource) {
    const sockets = new WebSocketServer({ noServer: true });
    http.on("upgrade", (req, socket, head) => {
        const url = new URL(req.url!, "http://127.0.0.1");
        if (url.pathname !== "/events" && url.pathname !== "/api/storage/events") return;
        // WebSocket 不受浏览器跨域限制，必须只接受本机地址和同源页面。
        if (!["127.0.0.1", "localhost", "[::1]"].includes(req.headers.host?.replace(/:\d+$/, "") ?? "") || req.headers.origin !== `http://${req.headers.host}`) return void socket.destroy();
        sockets.handleUpgrade(req, socket, head, (client) => {
            if (url.pathname === "/api/storage/events") {
                const owner = workspaceOwner(url.searchParams.get("clientId"));
                const disconnect = owner ? runs?.connect(owner) : undefined;
                const unsubscribe = runs?.subscribe((run) => {
                    if (client.readyState === 1) client.send(JSON.stringify({ type: "run", data: run }));
                });
                const unsubscribeLan = lanState?.subscribe((state) => {
                    if (client.readyState === 1) client.send(JSON.stringify({ type: "lan", data: state }));
                });
                // 仅复用已经过 loopback Host + 同源检查的本机工作台连接，不开放 LAN 路由。
                let bridge: ReturnType<NonNullable<LanStateSource["peers"]>> | undefined;
                if (owner && lanState?.peers) client.on("message", raw => {
                    try {
                        const envelope = JSON.parse(raw.toString());
                        if (envelope?.type === "peer-ready" && envelope.protocol === "canvas-peer-v1" && !bridge) {
                            bridge = lanState.peers?.(command => {
                                if (client.readyState === 1) client.send(JSON.stringify({ type: "peer", data: command }));
                            });
                        } else if (envelope?.type === "peer" && envelope.message) bridge?.receive(envelope.message);
                    } catch { /* 无效帧不影响原存储通知。 */ }
                });
                client.on("close", () => {
                    bridge?.close();
                    unsubscribe?.();
                    unsubscribeLan?.();
                    disconnect?.();
                });
                return watchStorage(client, storage, undefined, runs?.snapshot(), lanState?.snapshot());
            }
            const clientId = url.searchParams.get("clientId");
            if (!clientId) return void client.close(1008);
            session.openEvents(clientId, client);
        });
    });
    return () => { for (const socket of sockets.clients) socket.terminate(); sockets.close(); };
}
