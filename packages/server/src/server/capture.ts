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

    constructor(readonly access: LanAccess, readonly storage: FsStorage) {
        const remote = this.remote;
        remote.use((req, res, next) => {
            if (!req.path.startsWith(root + "/")) return next("router");
            access.guard(req, res, next);
        });
        remote.post(root + "/pair", express.json({ limit: "30mb" }), access.syncPair);
        remote.get(root + "/target", (_req, res) => res.json(this.target ?? null));
        const local = this.local;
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
        this.access.cancelPairing();
    }

    close() {
        this.pause();
        this.access.close();
    }
}
