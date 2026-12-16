import { peerFailure, type PeerCapability, type TransferRoute } from "@infinite-canvas/shared/peer";
import { CaptureDirect, captureQr } from "./capture-direct";
import { createParser } from "eventsource-parser";
import type { CaptureDevice, CaptureReceipt, CaptureResult, CaptureSelection, CaptureTarget, CaptureTransfer } from "@infinite-canvas/shared/capture";
import { fromBase64Url, randomBytesWeb, toBase64Url, toHex } from "./cloud-crypto";
import { captureAddress, captureCall, captureEvents, captureMediaSlice, getLanSyncStatus } from "./storage/lan-sync";
import { storage } from "./storage/runtime";
import { saveImageBlob, imageBlobDimensions } from "./image-storage";
import { partBytes, seal, unseal, type CapturePacket, type Envelope } from "./capture-wire";

type Peer = CaptureDevice & { token: string; login?: string };
type Row = { devices: string[]; result: CaptureResult };
type Upload = { parts: Uint8Array<ArrayBuffer>[]; size: number; key?: string; last?: { offset: number; part: string; saved: Promise<void> } };
type Transfer = CaptureTransfer & { key: string; type: "transfer" };
export type CaptureTraffic = { direction: "receive" | "return"; route: TransferRoute };
type Hooks = {
    receive: (message: Transfer) => Promise<string[]>;
    select: (nodeId: string, image: CaptureResult["images"][number]) => void;
    paired: () => void;
    changed: () => void;
    traffic: (device: string, activity: CaptureTraffic) => void;
    ready: () => void;
};
const invalid = "接收目标已改变，请刷新画布。";

/** 当前画布窗口独占接收会话。云服务无法读取二维码密钥、原件及画布坐标。 */
export class BrowserCapture {
    private room = "";
    private peers: Peer[] = [];
    private code?: Peer;
    private links = new Map<string, CaptureDirect>();
    private capability?: PeerCapability;
    private binding?: { target: CaptureTarget; hooks: Hooks; signal: AbortSignal };
    private online = false;
    private uploads = new Map<string, Upload>();
    private applying = new Map<string, Promise<CaptureReceipt>>();
    private writing = Promise.resolve();
    private readonly prefix: string;
    private readonly address = captureAddress();
    constructor(private account: string, projectId: string) {
        this.prefix = "capture:" + JSON.stringify([this.address, account, projectId]) + ":";
    }

    private check() {
        if (!this.address || this.address !== captureAddress()) throw new Error("请检查云服务地址，重新开启接收。");
        if (!this.account || getLanSyncStatus().cloudAccount?.id !== this.account) throw new Error("请先登录云端账号。");
    }

    async prepare(offline = false) {
        if (!offline) this.check();
        if (!this.room) {
            const key = this.prefix + "room";
            this.room = await storage.state.getItem<string>(key) ?? await storage.state.setItem(key, crypto.randomUUID());
        }
        this.peers = await storage.state.getItem<Peer[]>(this.prefix + "devices") ?? [];
        return this.devices(offline ? "direct" : "cloud");
    }

    devices(mode: "cloud" | "direct" = "cloud") {
        if (mode === "direct") {
            return Array.from(this.links.entries())
                .filter(([, link]) => link.open)
                .map(([id]) => ({ id, name: "直连手机 " + id.slice(0, 6) }));
        }
        return this.peers.map(({ id, name }) => ({ id, name }));
    }
    route(id: string) {
        return this.links.get(id)?.route ?? "cloud";
    }
    cancel() {
        const id = this.code?.id;
        this.code = undefined;
        if (id && !this.links.get(id)?.open) this.links.get(id)?.close();
    }
    bind(target: CaptureTarget, hooks: Hooks, signal: AbortSignal) {
        this.binding = { target, hooks, signal };
        signal.addEventListener("abort", () => {
            this.binding = undefined;
            this.online = false;
            this.cancel();
            for (const link of this.links.values()) link.close();
            this.uploads.clear();
        }, { once: true });
    }
    async acceptAnswer(raw: string) {
        const { type, id, answer } = JSON.parse(raw);
        const link = this.links.get(id);
        if (!link || this.code?.id !== id || type !== "capture-answer" || typeof answer !== "string") throw new Error("请扫描本次手机显示的回执码");
        await link.accept(answer);
        this.code = undefined;
    }
    async pairing(options: { direct?: boolean; platform: "桌面" | "平板" | "网页"; lan?: object; id?: string }) {
        const { direct = false, platform, lan, id = crypto.randomUUID() } = options;
        if (this.online) this.check();
        this.cancel();
        const code = toHex(randomBytesWeb(32));
        this.code = { id, token: code, name: "手机 " + id.slice(0, 6) };
        const binding = this.binding;
        if (!binding || binding.signal.aborted) throw new Error("请重新开启接收");
        let offer: string | undefined;
        if (direct && typeof RTCPeerConnection !== "undefined") {
            const connect = () => new CaptureDirect(id, (open) => {
                if (!open) this.links.delete(id);
                if (binding.signal.aborted) return;
                if (open) {
                    if (this.code?.id === id) this.code = undefined;
                    binding.hooks.paired();
                } else binding.hooks.changed();
            }, packet => this.handle(packet, id, binding.target, binding.hooks, binding.signal, "lan"));
            try {
                const link = connect();
                this.links.set(id, link);
                offer = await link.describe();
            } catch (error) {
                this.links.get(id)?.close();
                if (!this.online) throw error;
            }
        }
        binding.signal.throwIfAborted();
        if (!offer && !this.online && !lan) throw new Error("当前系统不支持局域网直连，请更新系统网页组件或登录云端。");
        return captureQr({
            type: "web-capture", room: this.room, id, code, offer, lan,
            title: binding.target.title, platform,
            ...(this.online && { account: this.account, address: this.address }),
        });
    }

    async revoke(id: string, mode: "cloud" | "direct" = "cloud") {
        if (mode === "direct") {
            this.links.get(id)?.close();
            for (const key of this.uploads.keys()) if (key.startsWith(id + ":")) this.uploads.delete(key);
            return this.devices("direct");
        }
        this.links.get(id)?.close();
        this.peers = this.peers.filter(d => d.id !== id);
        await storage.state.setItem(this.prefix + "devices", this.peers);
        for (const key of this.uploads.keys()) if (key.startsWith(id + ":")) this.uploads.delete(key);
        await this.notify();
        return this.devices("cloud");
    }

    private async notify() {
        for (const link of this.links.values()) link.changed();
        if (this.online) await captureCall(this.room, "change", {});
    }
    private async rows() { return await storage.state.getItem<Row[]>(this.prefix + "results") ?? []; }
    async publish(row?: Row) {
        if (this.online) this.check();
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
            if (signal.aborted) return;
            if (event.type === "ready") {
                this.capability = event.direct;
                console.info("[P2P][手机采集] 接收端已上线", {
                    direct: !!event.direct, stunConfigured: !!event.direct?.stun, webRTC: typeof RTCPeerConnection !== "undefined",
                });
                this.online = true;
                hooks.ready();
            }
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
            if (this.binding?.signal === signal) {
                this.online = false;
                this.capability = undefined;
                for (const link of this.links.values()) link.close();
            }
        }
    }

    private async respond(event: Envelope, target: CaptureTarget, hooks: Hooks, signal: AbortSignal) {
        const { id, device, payload, login } = event;
        const peer = this.peers.find(d => d.id === device) ?? (this.code?.id === device ? this.code : undefined);
        const context = this.room + ":" + device + ":" + id;
        let encrypted: string | undefined;
        let negotiating = false;
        if (peer) {
            try {
                const packet = await unseal<CapturePacket>(peer.token, context, payload);
                signal.throwIfAborted();
                this.check();
                let answer;
                if (packet.path === "pair" && this.code === peer) {
                    this.code = undefined;
                    if (packet.answer) await this.links.get(device)?.accept(packet.answer).catch(() => this.links.get(device)?.close());
                    else this.links.get(device)?.close();
                    signal.throwIfAborted();
                    const token = toHex(randomBytesWeb(32));
                    this.peers = [...this.peers, { ...peer, token, login }];
                    await storage.state.setItem(this.prefix + "devices", this.peers);
                    hooks.paired();
                    answer = { value: token };
                } else {
                    const allowed = () => this.peers.some(p => p.id === peer.id && p.token === peer.token && (!p.login || p.login === login));
                    if (!allowed()) throw new Error("配对码已失效");
                    if (packet.path === "direct") {
                        negotiating = true;
                        const options = this.capability;
                        if (!options || !login || !packet.offer || packet.session !== options.id || !this.online) throw new Error(invalid);
                        this.links.get(device)?.close();
                        const link: CaptureDirect = new CaptureDirect(device, open => {
                            if (!open && this.links.get(device) === link) this.links.delete(device);
                        }, async request => {
                            this.check();
                            if (!allowed() || !this.online || this.links.get(device) !== link) throw new Error(invalid);
                            return this.handle(request, device, target, hooks, signal, link.route === "lan" ? "lan" : "direct");
                        }, options, () => { if (!signal.aborted) hooks.changed(); });
                        this.links.set(device, link);
                        hooks.changed();
                        try {
                            const sdp = await link.describe(packet.offer);
                            signal.throwIfAborted();
                            if (!allowed() || this.links.get(device) !== link) throw new Error(invalid);
                            answer = { value: sdp };
                        } catch (error) {
                            link.close();
                            throw error;
                        }
                    } else {
                        answer = await this.handle(packet, device, target, hooks, signal, "cloud");
                        if (packet.path === "results" && login && typeof RTCPeerConnection !== "undefined") {
                            answer = { ...answer, direct: this.capability };
                        }
                    }
                }
                encrypted = await seal(peer.token, context + ":reply", answer);
            } catch (error) {
                if (negotiating) console.warn("[P2P][手机采集] 处理 offer 失败", peerFailure(error));
                encrypted = await seal(peer.token, context + ":reply", { error: "接收失败，请核对原画布、设备授权及素材是否仍然可用。" });
            }
        }
        await captureCall(this.room, "reply", { id, payload: encrypted }, signal);
        if (negotiating) console.info("[P2P][手机采集] 已提交加密协商回复");
    }

    private async handle(packet: CapturePacket, device: string, target: CaptureTarget, hooks: Hooks, signal: AbortSignal, route: TransferRoute) {
        signal.throwIfAborted();
        // 只记实际的内容分片，不让配对、轮询、保存回执或随后建好的直连改写路径。
        const record = (direction: CaptureTraffic["direction"]) => {
            if (signal.aborted) return;
            if (!this.peers.some(p => p.id === device) && !this.links.get(device)?.open) return;
            hooks.traffic(device, { direction, route });
        };
        const { path, offset = 0 } = packet;
        if (path === "target") return { value: target };
        const valid = (id: string) => /^[a-f0-9-]{36}$/.test(id);
        if (path.startsWith("media/")) {
            const id = path.slice(6);
            if (!valid(id) || packet.session !== target.captureSessionId || !packet.part || !packet.mime?.startsWith("image/")) throw new Error(invalid);
            const name = device + ":" + id;
            // 直连已写入、回执尚未到达时，云端重发同一分片，不能再次追加或落盘。
            const last = this.uploads.get(name)?.last;
            if (last && last.offset === offset && last.part === packet.part) {
                await last.saved;
                record("receive");
                return { value: { key: id } };
            }
            if (!offset) this.uploads.set(name, { parts: [], size: 0 });
            const upload = this.uploads.get(name);
            if (!upload || upload.size !== offset) throw new Error(invalid);
            const bytes = fromBase64Url(packet.part);
            record("receive");
            upload.parts.push(bytes);
            upload.size += bytes.length;
            const save = async () => {
                if (!packet.last) return;
                const blob = new Blob(upload.parts, { type: packet.mime });
                await imageBlobDimensions(blob, signal);
                signal.throwIfAborted();
                if (this.uploads.get(name) !== upload) throw new Error(invalid);
                upload.key = await saveImageBlob(blob);
                upload.parts = [];
            };
            upload.last = { offset, part: packet.part, saved: save() };
            try { await upload.last.saved; }
            catch (error) {
                if (this.uploads.get(name) === upload) this.uploads.delete(name);
                throw error;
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
            if (!this.peers.some(p => p.id === device) && !this.links.get(device)?.open) throw new Error(invalid);
            if (!keys.length) record("receive");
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
        if (!key || !Number.isSafeInteger(offset) || offset < 0) throw new Error(invalid);
        const collection = slot === "video" ? "media" : "images";
        const slice = await captureMediaSlice(collection, key, offset, partBytes, signal);
        if (slice) {
            record("return");
            return { part: toBase64Url(slice.block), last: offset + slice.block.length >= slice.size, mime: slice.mime };
        }
        const file = await storage[collection].getItem<Blob>(key);
        if (!file || offset >= file.size) throw new Error(invalid);
        const part = toBase64Url(await file.slice(offset, offset + partBytes).arrayBuffer());
        record("return");
        return { part, last: offset + partBytes >= file.size, mime: file.type };
    }
}
