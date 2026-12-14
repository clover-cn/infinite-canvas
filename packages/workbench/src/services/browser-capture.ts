import QRCode from "qrcode";
import { createParser } from "eventsource-parser";
import type { CaptureDevice, CaptureReceipt, CaptureResult, CaptureSelection, CaptureTarget, CaptureTransfer } from "@infinite-canvas/shared/capture";
import { fromBase64Url, randomBytesWeb, toBase64Url, toHex } from "./cloud-crypto";
import { cloudServerAddress } from "./cloud-runtime";
import { captureCall, captureEvents, getLanSyncStatus } from "./storage/lan-sync";
import { storage } from "./storage/runtime";
import { saveImageBlob, imageBlobDimensions } from "./image-storage";
import { partBytes, seal, unseal, type CapturePacket, type Envelope } from "./capture-wire";

type Peer = CaptureDevice & { token: string };
type Row = { devices: string[]; result: CaptureResult };
type Upload = { parts: Uint8Array<ArrayBuffer>[]; size: number; key?: string };
type Transfer = CaptureTransfer & { key: string; type: "transfer" };
type Hooks = {
    receive: (message: Transfer) => Promise<string[]>;
    select: (nodeId: string, image: CaptureResult["images"][number]) => void;
    paired: () => void;
    ready: () => void;
};
const invalid = "接收目标已改变，请刷新画布。";

/** 当前网页独占接收会话。云服务无法读取二维码密钥、原件及画布坐标。 */
export class BrowserCapture {
    private room = "";
    private peers: Peer[] = [];
    private code?: Peer;
    private uploads = new Map<string, Upload>();
    private applying = new Map<string, Promise<CaptureReceipt>>();
    private writing = Promise.resolve();
    private readonly prefix: string;
    private readonly address = cloudServerAddress();
    constructor(private account: string, projectId: string) {
        this.prefix = "capture:" + JSON.stringify([this.address, account, projectId]) + ":";
    }

    private check() {
        if (!this.address || this.address !== cloudServerAddress()) throw new Error("请检查云服务地址，重新开启接收。");
        if (!this.account || getLanSyncStatus().cloudAccount?.id !== this.account) throw new Error("请先登录云端账号。");
    }

    async prepare() {
        this.check();
        if (!this.room) {
            const key = this.prefix + "room";
            this.room = await storage.state.getItem<string>(key) ?? await storage.state.setItem(key, crypto.randomUUID());
        }
        this.peers = await storage.state.getItem<Peer[]>(this.prefix + "devices") ?? [];
        return this.devices();
    }

    devices() { return this.peers.map(({ id, name }) => ({ id, name })); }
    cancel() { this.code = undefined; }
    async pairing() {
        this.check();
        const id = crypto.randomUUID();
        const code = toHex(randomBytesWeb(32));
        this.code = { id, token: code, name: "手机 " + id.slice(0, 6) };
        return QRCode.toDataURL(JSON.stringify({ type: "web-capture", room: this.room, id, code, account: this.account, address: this.address }));
    }

    async revoke(id: string) {
        this.peers = this.peers.filter(d => d.id !== id);
        await storage.state.setItem(this.prefix + "devices", this.peers);
        for (const key of this.uploads.keys()) if (key.startsWith(id + ":")) this.uploads.delete(key);
        await this.notify();
        return this.devices();
    }

    private async notify() { await captureCall(this.room, "change", {}); }
    private async rows() { return await storage.state.getItem<Row[]>(this.prefix + "results") ?? []; }
    async publish(row?: Row) {
        this.check();
        const write = this.writing.then(async () => {
            const rows = row ? [row, ...(await this.rows()).filter(r => r.result.id !== row.result.id)] : [];
            await storage.state.setItem(this.prefix + "results", rows);
        });
        this.writing = write.catch(() => {});
        await write;
        await this.notify();
    }

    async listen(target: CaptureTarget, hooks: Hooks, signal: AbortSignal) {
        this.check();
        const stream = await captureEvents(this.room, signal);
        const reader = stream.getReader();
        const decoder = new TextDecoder();
        const parser = createParser({ onEvent: ({ data }) => {
            const event = JSON.parse(data);
            if (event.type === "ready") hooks.ready();
            // 回执发送失败时断开接收，让等待中的手机保留待发内容，而不是一直卡在发送中。
            else void this.respond(event, target, hooks, signal).catch(() => reader.cancel().catch(() => {}));
        } });
        try {
            while (!signal.aborted) {
                const chunk = await reader.read();
                if (chunk.done) break;
                parser.feed(decoder.decode(chunk.value, { stream: true }));
            }
        } finally {
            reader.releaseLock();
            this.cancel();
            this.uploads.clear();
        }
    }

    private async respond(event: Envelope, target: CaptureTarget, hooks: Hooks, signal: AbortSignal) {
        const { id, device, payload } = event;
        const peer = this.peers.find(d => d.id === device) ?? (this.code?.id === device ? this.code : undefined);
        const context = this.room + ":" + device + ":" + id;
        let encrypted: string | undefined;
        if (peer) {
            try {
                const packet = await unseal<CapturePacket>(peer.token, context, payload);
                signal.throwIfAborted();
                this.check();
                let answer;
                if (packet.path === "pair" && this.code === peer) {
                    this.cancel();
                    const token = toHex(randomBytesWeb(32));
                    this.peers = [...this.peers, { ...peer, token }];
                    await storage.state.setItem(this.prefix + "devices", this.peers);
                    hooks.paired();
                    answer = { value: token };
                } else {
                    if (!this.peers.includes(peer)) throw new Error("配对码已失效");
                    answer = await this.handle(packet, device, target, hooks, signal);
                }
                encrypted = await seal(peer.token, context + ":reply", answer);
            } catch {
                encrypted = await seal(peer.token, context + ":reply", { error: "接收失败，请核对原画布、设备授权及素材是否仍然可用。" });
            }
        }
        await captureCall(this.room, "reply", { id, payload: encrypted }, signal);
    }

    private async handle(packet: CapturePacket, device: string, target: CaptureTarget, hooks: Hooks, signal: AbortSignal) {
        const { path, offset = 0 } = packet;
        if (path === "target") return { value: target };
        const valid = (id: string) => /^[a-f0-9-]{36}$/.test(id);
        if (path.startsWith("media/")) {
            const id = path.slice(6);
            if (!valid(id) || packet.session !== target.captureSessionId || !packet.part || !packet.mime?.startsWith("image/")) throw new Error(invalid);
            const name = device + ":" + id;
            if (!offset) this.uploads.set(name, { parts: [], size: 0 });
            const upload = this.uploads.get(name);
            if (!upload || upload.size !== offset) throw new Error(invalid);
            const bytes = fromBase64Url(packet.part);
            upload.parts.push(bytes);
            upload.size += bytes.length;
            if (packet.last) {
                const blob = new Blob(upload.parts, { type: packet.mime });
                await imageBlobDimensions(blob, signal);
                signal.throwIfAborted();
                if (this.uploads.get(name) !== upload) throw new Error(invalid);
                upload.key = await saveImageBlob(blob);
                upload.parts = [];
            }
            return { value: { key: id } };
        }
        const transferId = path === "transfers" ? packet.data?.transferId : path.startsWith("transfers/") ? path.slice(10) : undefined;
        if (transferId && valid(transferId)) {
            const key = device + "-" + transferId;
            const receiptKey = this.prefix + key;
            const saved = await storage.state.getItem<CaptureReceipt>(receiptKey);
            if (saved || path !== "transfers") return { value: saved };
            const transfer = packet.data!;
            if (target.captureSessionId !== transfer.captureSessionId || typeof transfer.text !== "string" || !Array.isArray(transfer.keys)) throw new Error(invalid);
            const pending = this.applying.get(key);
            if (pending) return { value: await pending };
            const keys = transfer.keys.map(id => {
                const stored = this.uploads.get(device + ":" + id)?.key;
                if (!stored) throw new Error(invalid);
                return stored;
            });
            if (!keys.length && !transfer.text.trim()) throw new Error(invalid);
            signal.throwIfAborted();
            if (!this.peers.some(p => p.id === device)) throw new Error(invalid);
            const work = hooks.receive({ ...transfer, type: "transfer", key, keys }).then(async nodeIds => {
                const receipt = await storage.state.setItem(receiptKey, { transferId, nodeIds });
                for (const id of transfer.keys) this.uploads.delete(device + ":" + id);
                return receipt;
            }).finally(() => this.applying.delete(key));
            this.applying.set(key, work);
            return { value: await work };
        }
        const rows = (await this.rows()).filter(row => row.devices.includes(device)).map(row => row.result);
        if (path === "results") return { value: rows, target };
        if (path === "selections") {
            const selection = packet.data as unknown as CaptureSelection;
            const row = rows.find(r => r.id === selection.resultId);
            const image = row?.images.find(i => i.id === selection.imageId);
            if (!row || !image || row.projectId !== target.projectId) throw new Error(invalid);
            hooks.select(row.nodeId, image);
            return { value: true };
        }
        const [kind, resultId, slot] = path.split("/");
        const row = rows.find(r => r.id === resultId);
        if (kind !== "results" || !row || !slot) throw new Error(invalid);
        const key = slot === "video" ? row.video : row.images.find(i => i.id === decodeURIComponent(slot))?.storageKey;
        const file = key && await (slot === "video" ? storage.media : storage.images).getItem<Blob>(key);
        if (!file || offset >= file.size) throw new Error(invalid);
        return { part: toBase64Url(await file.slice(offset, offset + partBytes).arrayBuffer()), last: offset + partBytes >= file.size, mime: file.type };
    }
}
