import express, { type Response } from "express";
import { sendAsset } from "./storage.js";
import type { CaptureResult, CaptureTarget } from "@infinite-canvas/shared/capture";
import type { FsStorage } from "../storage/fs-storage.js";
import type { LanAccess } from "./lan.js";

const root = "/api/lan/capture";
export const captureAdmin = "/api/lan/admin/capture";

/** 采集和工作区共享证书，设备授权和接收窗口各自独立。 */
export class CaptureHost {
    readonly remote = express.Router();
    readonly local = express.Router();
    private target?: CaptureTarget;
    private stream?: Response;
    private pending = new Map<string, Response[]>();

    constructor(readonly access: LanAccess, readonly storage: FsStorage) {
        const remote = this.remote;
        remote.use((req, res, next) => {
            if (!req.path.startsWith(root + "/")) return next("router");
            access.guard(req, res, next);
        });
        remote.post(root + "/pair", express.json({ limit: "30mb" }), (req, res, next) => {
            if (!this.target) return void res.sendStatus(409);
            res.once("finish", () => {
                if (res.statusCode === 200) this.stream?.write('data: {"type":"paired"}\n\n');
            });
            return access.syncPair(req, res, next);
        });
        remote.get(root + "/target", (_req, res) => res.json(this.target ?? null));
        const local = this.local;
        const json = express.json({ limit: "30mb" });
        const uuid = /^[0-9a-f-]{36}$/;
        remote.put(root + "/media/:id", async (req, res) => {
            const device = access.syncDevice(req)!;
            if (!this.target || req.get("x-canvas-client-id") !== this.target.captureSessionId) return void res.sendStatus(409);
            if (!uuid.test(req.params.id) || !req.is("image/*")) return void res.sendStatus(400);
            const key = "image:" + device.id + "-" + req.params.id;
            await storage.saveLanAsset("images", key, req, req.get("content-type")!, device.id);
            res.json({ key });
        });
        remote.get(root + "/transfers/:id", async (req, res) => {
            if (!uuid.test(req.params.id)) return void res.sendStatus(400);
            const key = access.syncDevice(req)!.id + "-" + req.params.id;
            res.json((await storage.read("privateConfig", "capture-" + key))?.value ?? null);
        });
        remote.post(root + "/transfers", json, async (req, res) => {
            const device = access.syncDevice(req)!;
            const { transferId, captureSessionId, keys, text } = req.body ?? {};
            if (typeof transferId !== "string" || !uuid.test(transferId) || typeof text !== "string" || !Array.isArray(keys) ||
                (!keys.length && !text.trim()) || keys.some(k => typeof k !== "string" || !k.startsWith("image:" + device.id + "-") || !uuid.test(k.slice(39)))) return void res.sendStatus(400);
            const key = device.id + "-" + transferId;
            const saved = await storage.read("privateConfig", "capture-" + key);
            if (saved?.value) return void res.json(saved.value);
            if (!this.stream || this.target?.captureSessionId !== captureSessionId || !access.syncDevice(req)) return void res.sendStatus(409);
            const current = this.pending.get(key);
            if (current) {
                current.push(res);
                return;
            }
            this.pending.set(key, [res]);
            this.stream.write("data: " + JSON.stringify({ type: "transfer", key, transferId, captureSessionId, keys, text }) + "\n\n");
        });
        local.post("/receipt", async (req, res) => {
            const { key, captureSessionId, nodeIds } = req.body ?? {};
            const requests = this.pending.get(key);
            if (!requests || !this.target || captureSessionId !== this.target.captureSessionId) return void res.sendStatus(409);
            const receipt = { transferId: key.slice(33), nodeIds };
            try {
                if (nodeIds) await storage.save("privateConfig", "capture-" + key, receipt, "capture");
                for (const response of requests) nodeIds ? response.json(receipt) : response.sendStatus(409);
                res.sendStatus(204);
            } finally {
                if (this.pending.get(key) === requests) this.pending.delete(key);
                for (const response of requests) if (!response.headersSent) response.sendStatus(500);
            }
        });
        type Entry = { result: CaptureResult; devices: string[] };
        const indexKey = "capture-results-" + access.fingerprint;
        const read = async () => (await storage.read<Entry[]>("privateConfig", indexKey))?.value ?? [];
        let writing = Promise.resolve();
        const update = (change: (rows: Entry[]) => Entry[]) => {
            const next = writing.then(async () => {
                await storage.save("privateConfig", indexKey, change(await read()), "capture");
            });
            writing = next.catch(() => {});
            return next;
        };
        const streams = new Map<Response, string>();
        const waiting = new Map<Response, string>();
        const wake = (ids?: string[]) => {
            for (const [res, id] of waiting) if (!ids || ids.includes(id)) {
                waiting.delete(res);
                res.sendStatus(204);
            }
        };
        // 不支持事件流的移动端只等待变化信号，实际结果仍按设备权限读取。
        remote.get(root + "/changes/:last", async (req, res) => {
            const device = access.syncDevice(req)!;
            waiting.set(res, device.id);
            device.streams.add(res);
            res.once("close", () => { waiting.delete(res); device.streams.delete(res); });
            const latest = (await read()).find(e => e.devices.includes(device.id));
            if (waiting.has(res) && (latest?.result.id ?? "empty") !== req.params.last) {
                waiting.delete(res);
                res.sendStatus(204);
            }
        });
        remote.get(root + "/events", (req, res) => {
            const device = access.syncDevice(req)!;
            device.streams.add(res);
            streams.set(res, device.id);
            res.set("Content-Type", "text/event-stream");
            res.write('data: {"type":"ready"}\n\n');
            res.once("close", () => { streams.delete(res); device.streams.delete(res); });
        });
        local.delete("/results", async (_req, res) => {
            await update(() => []);
            wake();
            for (const stream of streams.keys()) stream.write('data: {"type":"clear"}\n\n');
            res.sendStatus(204);
        });
        local.post("/results", async (req, res) => {
            const { captureSessionId, devices, result } = req.body;
            if (!this.target || this.target.captureSessionId !== captureSessionId || result.projectId !== this.target.projectId) return void res.sendStatus(409);
            const ids = access.list().map(d => d.id).filter(id => devices.includes(id));
            if (!ids.length) return void res.sendStatus(409);
            await update(rows => [{ devices: ids, result }, ...rows.filter(r => r.result.id !== result.id)]);
            wake(ids);
            for (const [stream, id] of streams) if (ids.includes(id)) stream.write("data: " + JSON.stringify({ type: "result", result }) + "\n\n");
            res.sendStatus(204);
        });
        const list = async (deviceId: string) => (await read()).filter(e => e.devices.includes(deviceId)).map(e => e.result);
        remote.get(root + "/results", async (req, res) => res.json(await list(access.syncDevice(req)!.id)));
        remote.get(root + "/results/:id/:slot", async (req, res) => {
            const result = (await list(access.syncDevice(req)!.id)).find(item => item.id === req.params.id);
            const video = req.params.slot === "video";
            const key = video ? result?.video : result?.images.find(i => i.id === req.params.slot)?.storageKey;
            const asset = key && await storage.openAsset(video ? "media" : "images", key);
            if (!asset) return void res.sendStatus(404);
            await sendAsset(req, res, asset);
        });
        remote.post(root + "/selections", json, async (req, res) => {
            const { resultId, imageId } = req.body;
            const result = (await list(access.syncDevice(req)!.id)).find(item => item.id === resultId);
            const image = result?.images.find(i => i.id === imageId);
            if (!image || !result || !this.stream || this.target?.projectId !== result.projectId) return void res.sendStatus(409);
            this.stream.write("data: " + JSON.stringify({ type: "selection", nodeId: result.nodeId, image }) + "\n\n");
            res.sendStatus(204);
        });
        local.get("/devices", (_req, res) => res.json(access.list()));
        local.delete("/devices/:id", async (req, res) => {
            for (const [stream, id] of streams) {
                if (id === req.params.id) stream.write('data: {"type":"revoked"}\n\n');
            }
            await access.revoke(req.params.id);
            res.json(access.list());
        });
        local.post("/pairing", async (req, res) => {
            if (!this.target || this.target.captureSessionId !== req.body?.id) return void res.sendStatus(409);
            res.json(await access.pairing());
        });
        local.delete("/pairing", (req, res) => {
            if (this.target?.captureSessionId === req.body?.id) access.cancelPairing();
            res.sendStatus(204);
        });
        local.get("/listen", (req, res) => {
            if (req.get("sec-fetch-site") !== "same-origin") return void res.sendStatus(403);
            const { clientId, projectId, captureSessionId, title } = req.query;
            if (typeof clientId !== "string" || typeof projectId !== "string" || typeof captureSessionId !== "string" || typeof title !== "string") return void res.sendStatus(400);
            this.pause();
            this.target = { clientId, projectId, captureSessionId, title };
            this.stream = res;
            res.set("Content-Type", "text/event-stream");
            res.write('data: {"type":"ready"}\n\n');
            res.once("close", () => { if (this.stream === res) this.pause(); });
        });
    }

    pause() {
        const stream = this.stream;
        this.stream = undefined;
        this.target = undefined;
        stream?.end();
        for (const requests of this.pending.values()) for (const response of requests) response.sendStatus(409);
        this.pending.clear();
        this.access.cancelPairing();
    }

    close() {
        this.pause();
        this.access.close();
    }
}
