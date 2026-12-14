import type { CaptureHost } from "./capture.js";
import express, { type NextFunction, type Request, type Response } from "express";
import { createHash } from "node:crypto";
import { lanSingletonKeys, lanSyncCollections, lanSyncCollectionSchema, lanSyncWriteSchema, portableLanValue } from "@infinite-canvas/shared/lan-sync";
import { modelTaskTargetSchema } from "@infinite-canvas/shared/model-http";
import { StorageError, type StorageRecord } from "@infinite-canvas/shared/storage-data";
import { lanStorageCollection, type FsStorage } from "../storage/fs-storage.js";
import type { LanAccess } from "./lan.js";
import { sendAsset } from "./storage.js";
import type { WorkspaceRuns } from "./workspace-runs.js";
import { logger } from "../utils/logger.js";

function revision(row: StorageRecord) {
    return row.revision ?? createHash("sha256").update(JSON.stringify(row)).digest("hex");
}

function recordCollection(name: string, key: string) {
    const parsed = lanSyncCollectionSchema.safeParse(name);
    if (!parsed.success) return;
    const expected = lanSingletonKeys[parsed.data];
    if (!expected || expected === key) return parsed.data;
}

export function createLanSyncApp(storage: FsStorage, access: LanAccess, runs: WorkspaceRuns, capture?: CaptureHost, sharing = () => true) {
    const app = express();
    app.disable("x-powered-by");
    if (capture) app.use(capture.remote);
    app.use((req, res, next) => {
        if (!sharing()) return void res.sendStatus(403);
        access.guard(req, res, next);
    });
    const root = "/api/lan/sync";
    const json = express.json({ limit: "30mb" });
    const owner = (req: Request) => {
        const device = access.syncDevice(req), tab = req.get("x-canvas-client-id");
        return device && tab && /^[0-9a-zA-Z_-]+$/.test(tab) ? `${device.id}:${tab}` : undefined;
    };
    app.post(root + "/pair", json, access.syncPair);
    app.get(root + "/events", (req, res) => {
        const device = access.syncDevice(req), key = owner(req);
        if (!device || !key) return void res.sendStatus(400);
        device.streams.add(res);
        const disconnect = runs.connect(key);
        res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
        res.flushHeaders();
        const send = (payload: unknown) => {
            if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(payload)}\n\n`);
        };
        const stop = storage.subscribe(({ collection, key, clientId }) => {
            const domain = recordCollection(collection === "privateChannels" ? "channels" : collection, key);
            if (domain) send({ type: "record", collection: domain, key, clientId });
            else if (collection === "images" || collection === "media") send({ type: "asset" });
        });
        const stopRuns = runs.subscribe((run) => { if (run.target?.page !== "plugin") send({ type: "run", run }); });
        res.once("close", () => { stop(); stopRuns(); device.streams.delete(res); disconnect(); });
        send({ type: "ready", runs: runs.snapshot().filter((run) => run.target?.page !== "plugin") });
    });
    app.get(root + "/runs", (_req, res) => res.json(runs.snapshot().filter((run) => run.target?.page !== "plugin")));
    app.post(root + "/turn", json, (req, res) => {
        const key = owner(req), id = req.body?.id;
        if (!key || typeof id !== "string" || !id) return void res.sendStatus(400);
        if (!runs.hasConnection(key)) return void res.sendStatus(503);
        const token = runs.start(id, key);
        if (token) res.json(token);
        else res.sendStatus(409);
    });
    app.post(root + "/turn/finish", json, (req, res) => {
        const key = owner(req), { id, token, status } = req.body ?? {};
        if (!key || typeof id !== "string" || typeof token !== "string" || !["completed", "failed", "cancelled"].includes(status)) return void res.sendStatus(400);
        res.sendStatus(runs.finish(id, token, key, status) ? 204 : 409);
    });
    app.post(root + "/generation", json, (req, res) => {
        const key = owner(req), { action, target, sessionId } = req.body ?? {};
        const parsed = modelTaskTargetSchema.safeParse(target);
        if (!key || !["image", "video", "audio", "text"].includes(action) || !parsed.success || parsed.data.page === "plugin" ||
            (sessionId !== undefined && typeof sessionId !== "string")) return void res.sendStatus(400);
        if (!runs.hasConnection(key)) return void res.sendStatus(503);
        res.json(runs.startMedia(key, action, parsed.data, sessionId));
    });
    app.post(root + "/generation/finish", json, (req, res) => {
        const key = owner(req), id = req.body?.id;
        if (!key || typeof id !== "string") return void res.sendStatus(400);
        res.sendStatus(runs.finishMedia(key, id, "completed") ? 204 : 409);
    });
    app.get(root + "/records", async (_req, res) => {
        const rows = await Promise.all(lanSyncCollections.map(async (collection) => {
            const key = lanSingletonKeys[collection], name = lanStorageCollection(collection);
            const rows = key ? [await storage.read(name, key)] : await storage.list(name);
            return rows.flatMap((row) => row ? [{ collection, key: row.key, revision: revision(row) }] : []);
        }));
        res.json(rows.flat());
    });
    app.get(root + "/records/:collection/:key", async (req, res) => {
        const collection = recordCollection(req.params.collection, req.params.key);
        if (!collection) return void res.sendStatus(404);
        const row = await storage.read(lanStorageCollection(collection), req.params.key);
        if (!row) return void res.sendStatus(404);
        res.json({ collection, key: row.key, revision: revision(row), value: portableLanValue(collection, row.key, row.value) });
    });
    app.put(root + "/records/:collection/:key", json, async (req, res) => {
        const { key } = req.params;
        const collection = recordCollection(req.params.collection, key), change = lanSyncWriteSchema.safeParse(req.body);
        if (!collection || !change.success || collection === "channels" && change.data.value === null) return void res.sendStatus(400);
        const device = access.syncDevice(req)!;
        const row = await storage.mergeLanRecord(collection, key, change.data.base, change.data.value, device.id);
        res.json({ collection, key, revision: revision(row), value: portableLanValue(collection, key, row.value) });
    });
    app.get(root + "/media/:collection/:key", async (req, res) => {
        const { collection, key } = req.params;
        if (!["images", "media", "previews"].includes(collection)) return void res.sendStatus(404);
        const asset = await storage.openAsset(collection, key);
        if (!asset) return void res.sendStatus(404);
        await sendAsset(req, res, asset);
    });
    app.put(root + "/media/:collection/:key", async (req, res) => {
        const { collection, key } = req.params, clientId = req.get("x-canvas-client-id");
        if (!["images", "media", "previews"].includes(collection) || !clientId) throw new StorageError("STORAGE_INVALID");
        await storage.saveLanAsset(collection, key, req, req.get("content-type") ?? "application/octet-stream", clientId);
        res.sendStatus(204);
    });
    app.use((_req, res) => res.sendStatus(404));
    app.use((error: Error, req: Request, res: Response, next: NextFunction) => {
        if (res.headersSent) return next(error);
        if (error instanceof StorageError) return void res.status(400).json({ code: error.code });
        const status = (error as { status?: number }).status;
        if (status && status >= 400 && status < 500) return void res.sendStatus(status);
        logger.error("局域网同步请求失败", { path: req.path, error });
        res.sendStatus(500);
    });
    return app;
}
