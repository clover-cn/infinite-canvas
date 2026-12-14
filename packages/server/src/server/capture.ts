import express, { type Response } from "express";
import type { CaptureTarget } from "@infinite-canvas/shared/capture";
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
        remote.post(root + "/pair", express.json({ limit: "30mb" }), access.syncPair);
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
        local.get("/devices", (_req, res) => res.json(access.list()));
        local.delete("/devices/:id", async (req, res) => {
            await access.revoke(req.params.id);
            res.json(access.list());
        });
        local.post("/pairing", async (_req, res) => res.json(await access.pairing()));
        local.delete("/pairing", (_req, res) => { access.cancelPairing(); res.sendStatus(204); });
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
