import { createHash, randomUUID } from "node:crypto";
import { peerOptions } from "./peer.mjs";
import { authenticateSession } from "./auth.mjs";

/** 采集通道只转发同账号两个会话之间的密文，画布及设备密钥留在接收端。 */
export function mountCaptureRelay(router, pool, json, heartbeatMs) {
    const keyForPair = ({ captureKey, captureSession }) => captureKey + ":" + captureSession;
    const hosts = new Map();
    const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
    const offline = res => res.status(409).json({ error: "目标画布未开启接收或已断开，请重新打开原画布的手机采集。" });
    router.use("/capture/:room", async (req, res, next) => {
        if (!uuid.test(req.params.room)) return void res.sendStatus(400);
        const session = await authenticateSession(pool, req);
        res.locals.captureKey = session.account_id + ":" + req.params.room;
        res.locals.captureSession = session.session_id;
        next();
    });

    router.get("/capture/:room/events", (req, res) => {
        const key = res.locals.captureKey;
        if (hosts.has(key)) return void res.status(409).json({ error: "该画布已在其他窗口接收，请先暂停原窗口。" });
        if (res.destroyed) return;
        const host = { res, owner: res.locals.captureSession, pending: new Map(), waiting: new Set(), version: 0 };
        hosts.set(key, host);
        res.locals.cloudEventStream = true;
        res.set({ "Content-Type": "text/event-stream", "X-Accel-Buffering": "no", "Cache-Control": "no-store" });
        res.write("data: " + JSON.stringify({ type: "ready", direct: { ...peerOptions(), id: randomUUID(), protocol: "canvas-peer-v1" } }) + "\n\n");
        const timer = setInterval(async () => {
            try {
                await authenticateSession(pool, req);
                if (!res.destroyed) res.write(": ping\n\n");
            } catch { res.end(); }
        }, heartbeatMs);
        res.once("close", () => {
            clearInterval(timer);
            hosts.delete(key);
            for (const client of host.pending.values()) offline(client);
            for (const client of host.waiting) offline(client);
            host.waiting.clear();
        });
    });

    router.post("/capture/:room/send", json, (req, res) => {
        const host = hosts.get(res.locals.captureKey);
        if (!host) return void offline(res);
        const { id, device, payload } = req.body ?? {};
        if (!uuid.test(id) || !uuid.test(device) || typeof payload !== "string" || host.pending.has(id)) return void res.sendStatus(400);
        // 以请求进入时的版本等待后续更新，避免生成结果恰好出现在读取和回执之间。
        res.locals.captureVersion = host.version;
        host.pending.set(id, res);
        res.once("close", () => { if (host.pending.get(id) === res) host.pending.delete(id); });
        host.res.write("data: " + JSON.stringify({ id, device, payload, login: createHash("sha256").update(keyForPair(res.locals)).digest("hex") }) + "\n\n");
    });
    router.post("/capture/:room/reply", json, (req, res) => {
        const host = hosts.get(res.locals.captureKey);
        if (!host || host.owner !== res.locals.captureSession) return void offline(res);
        const { id, payload } = req.body ?? {};
        const client = host.pending.get(id);
        if (client) {
            host.pending.delete(id);
            if (typeof payload === "string") client.json({ payload, version: client.locals.captureVersion });
            else client.status(403).json({ code: "CAPTURE_REVOKED", error: "采集授权已失效，请重新扫码。" });
        }
        res.json({});
    });
    router.get("/capture/:room/wait/:version", (req, res) => {
        const host = hosts.get(res.locals.captureKey);
        if (!host) return void offline(res);
        if (req.params.version !== "live" && String(host.version) !== req.params.version) return void res.json({});
        host.waiting.add(res);
        const timer = setTimeout(() => { if (host.waiting.delete(res)) res.json({}); }, heartbeatMs);
        res.once("close", () => { host.waiting.delete(res); clearTimeout(timer); });
    });
    router.post("/capture/:room/change", (req, res) => {
        const host = hosts.get(res.locals.captureKey);
        if (!host || host.owner !== res.locals.captureSession) return void offline(res);
        host.version++;
        for (const client of host.waiting) {
            host.waiting.delete(client);
            client.json({});
        }
        res.json({});
    });
}
