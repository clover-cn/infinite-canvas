import { cloudCipherBlockBytes } from "./cloud-sync.js";
import { peerFailure } from "./peer.js";
import type {
    DirectRoute, PeerAsset, PeerCapability, PeerFeedback, PeerFrame, PeerNotice, PeerPort, PeerRegistration, PeerRoute,
} from "./peer.js";

type Bytes = Uint8Array<ArrayBuffer>;
type Cancel = {
    throwIfAborted(): void;
    addEventListener(type: "abort", listener: () => void): void;
    removeEventListener(type: "abort", listener: () => void): void;
};
type Pending = { peer: string; done: (frame?: PeerFrame) => void };

export type PeerEffects = {
    log(message: string): void;
    uuid(): string;
    pack(value: unknown): Bytes;
    unpack(bytes: Bytes): unknown;
    seal(key: Bytes, bytes: Bytes, aad: string): Promise<string>;
    open(key: Bytes, encoded: string, aad: string): Promise<Bytes>;
    key(epoch: number): Bytes | undefined;
    signal(registration: PeerRegistration): Promise<{ peers?: string[] }>;
    read(query: PeerFrame, length: number): Promise<Bytes | undefined>;
    linksChanged?(): void;
};

/** 只负责一次 SSE 身份的协议状态，不持有全局状态，不与浏览器或磁盘直接交互。 */
export class PeerExchange {
    private readonly online = new Map<string, DirectRoute>();
    private readonly negotiating = new Set<string>();
    private readonly pending = new Map<string, Pending>();
    private readonly served = new Map<string, { peer: string; slot: string; offset: number; bytes: number; epoch: number }>();
    private readonly gone = new Set<string>();
    private readonly waiters = new Set<() => void>();
    private registering = false;
    private lastRoute?: PeerRoute;
    private current?: { id: string; send: PeerPort };
    constructor(private self: PeerCapability, private scope: [string, string, number, number], private io: PeerEffects) {}

    /** 桌面可能只有另一个工作台窗口承载直连，所有窗口都应看到可用的连接与协商状态。 */
    get availableRoute(): PeerRoute | undefined {
        if (this.online.size) return [...this.online.values()].includes("lan") ? "lan" : "direct";
        if (this.registering || this.negotiating.size) return "negotiating";
    }

    private notifyState() {
        for (const wake of [...this.waiters]) wake();
        const next = this.availableRoute;
        if (next !== this.lastRoute) {
            this.lastRoute = next;
            this.io.linksChanged?.();
        }
    }

    private waitForChange(stop: Cancel) {
        stop.throwIfAborted();
        return new Promise<void>((resolve) => {
            const done = () => {
                this.waiters.delete(done);
                stop.removeEventListener("abort", done);
                resolve();
            };
            this.waiters.add(done);
            stop.addEventListener("abort", done);
        });
    }

    attach(send: PeerPort) {
        this.detach();
        const id = this.io.uuid();
        this.current = { id, send };
        this.registering = true;
        this.notifyState();
        send({ type: "init", scope: id, options: { stun: this.self.stun }, peers: [] });
        this.io.log("开始注册设备 POST /peers");
        void this.io.signal({ device: this.self.id, from: id }).then(({ peers }) => {
            if (this.current?.id !== id) return;
            this.registering = false;
            const discovered = (peers ?? []).filter(p => !this.gone.has(p));
            this.io.log(`注册成功，发现 ${discovered.length} 台其他在线设备`);
            const toConnect = discovered.filter(p => !this.online.has(p) && !this.negotiating.has(p));
            if (toConnect.length) {
                for (const peer of toConnect) this.negotiating.add(peer);
                send({ type: "init", scope: id, options: { stun: this.self.stun }, peers: toConnect });
            }
            this.notifyState();
        }).catch(error => {
            if (this.current?.id !== id) return;
            this.registering = false;
            this.io.log(`设备注册失败，${peerFailure(error)}`);
            this.detach();
        });
    }

    private drop(peer: string) {
        const removedOnline = this.online.delete(peer);
        const removedPending = this.negotiating.delete(peer);
        for (const [id, row] of this.served) if (row.peer === peer) this.served.delete(id);
        for (const pending of this.pending.values()) if (pending.peer === peer) pending.done();
        if (removedOnline || removedPending) this.notifyState();
    }

    detach(leave = false) {
        const active = this.current;
        if (!active) return;
        this.current = undefined;
        this.registering = false;
        this.negotiating.clear();
        for (const pending of this.pending.values()) pending.done();
        this.online.clear();
        this.served.clear();
        this.gone.clear();
        active.send({ type: "close", scope: active.id });
        this.notifyState();
        if (leave) void this.io.signal({ device: this.self.id, from: active.id, leave: true }).catch(() => {});
    }

    private context(from: string, to: string, frame?: PeerFrame) {
        return JSON.stringify(["canvas-peer-v1", ...this.scope, from, to,
            ...(frame ? ["block", frame.id, frame.slot, frame.epoch, frame.bytes, frame.offset] : ["signal"])]);
    }

    async notice(event: PeerNotice) {
        const active = this.current;
        if (!active) return;
        const { send, id } = active;
        if (event.type === "peer-left") {
            this.io.log("对端已离线");
            this.gone.add(event.id);
            this.drop(event.id);
            send({ type: "close", scope: id, peer: event.id });
            return;
        }
        const { from, to, cipher } = event.signal;
        if (to !== id || this.gone.has(from)) {
            this.io.log("忽略已过期的信令");
            return;
        }
        try {
            const bytes = await this.io.open(this.io.key(this.scope[2])!, cipher, this.context(from, id));
            const desc = this.io.unpack(bytes) as { type: "offer" | "answer"; sdp: string };
            if (this.current !== active || this.gone.has(from)) return;
            if (!["offer", "answer"].includes(desc.type) || typeof desc.sdp !== "string") {
                this.io.log("收到的信令格式无效");
                return;
            }
            this.io.log(`已接收并解密 ${desc.type}`);
            if (desc.type === "offer" && !this.online.has(from)) {
                this.negotiating.add(from);
                this.notifyState();
            }
            send({ type: "description", scope: id, peer: from, description: desc });
        } catch (error) { this.io.log(`信令解密或解析失败，${peerFailure(error)}`); }
    }

    async feedback(message: PeerFeedback) {
        const active = this.current;
        if (!active || message.scope !== active.id || this.gone.has(message.peer)) return;
        const { id, send } = active;
        const { peer } = message;
        if (message.type === "route") {
            if (message.route === "lan" || message.route === "direct") {
                this.negotiating.delete(peer);
                this.online.set(peer, message.route);
                this.io.log(`通道状态更新，当前直连数 ${this.online.size}`);
                this.notifyState();
            } else {
                this.drop(peer);
                this.io.log(`直连已关闭，剩余 ${this.online.size} 台设备`);
            }
            return;
        }
        if (message.type === "description") {
            const kind = message.description.type === "offer" ? "offer" : "answer";
            let stage = "加密";
            try {
                const cipher = await this.io.seal(this.io.key(this.scope[2])!, this.io.pack(message.description), this.context(id, peer));
                if (this.current === active && !this.gone.has(peer)) {
                    stage = "发送";
                    await this.io.signal({ device: this.self.id, from: id, to: peer, cipher });
                    this.io.log(`已提交 ${kind} 信令`);
                }
            } catch (error) {
                this.io.log(`${kind} 信令${stage}失败，${peerFailure(error)}`);
                if (this.current === active) {
                    this.drop(peer);
                    send({ type: "close", scope: id, peer });
                }
            }
            return;
        }
        if (message.type !== "receive" || !this.online.has(peer)) return;
        const frame = message.frame;
        if (frame.type !== "get") {
            const pending = this.pending.get(frame.id);
            if (pending?.peer === peer) pending.done(frame);
            return;
        }
        const { slot, epoch, bytes, offset } = frame;
        if (!/^[a-f0-9]{64}$/.test(slot) || !Number.isSafeInteger(bytes) || !Number.isSafeInteger(offset) ||
            offset < 0 || offset >= bytes || offset % cloudCipherBlockBytes !== 0 || typeof frame.id !== "string") {
            send({ type: "close", scope: id, peer });
            return;
        }
        const grant = this.served.get(frame.id);
        const continuation = grant && grant.peer === peer && grant.slot === slot && grant.epoch === epoch &&
            grant.offset === offset && grant.bytes === bytes;
        if (continuation) this.served.delete(frame.id);
        const key = !offset || continuation ? this.io.key(epoch) : undefined;
        let part: string | undefined;
        try {
            const length = Math.min(cloudCipherBlockBytes, bytes - offset);
            const block = key && await this.io.read(frame, length);
            if (key && block?.length === length) part = await this.io.seal(key, block, this.context(id, peer, frame));
        } catch { /* 本机没有完整、获授权的原件，交由下载端使用云备份。 */ }
        if (this.current === active && this.online.has(peer)) {
            if (part && offset + cloudCipherBlockBytes < bytes) {
                this.served.set(frame.id, { peer, slot, offset: offset + cloudCipherBlockBytes, bytes, epoch });
            }
            send({ type: "send", scope: id, peer, frame: { ...frame, type: part ? "block" : "miss", part } });
        }
    }

    private async request(peer: string, frame: PeerFrame, stop: Cancel) {
        const active = this.current;
        if (!active || !this.online.has(peer)) return;
        const answer = await new Promise<PeerFrame | undefined>(resolve => {
            const abort = () => done();
            const done = (result?: PeerFrame) => {
                this.pending.delete(frame.id);
                stop.removeEventListener("abort", abort);
                resolve(result);
            };
            this.pending.set(frame.id, { peer, done });
            stop.addEventListener("abort", abort);
            active.send({ type: "send", scope: active.id, peer, frame });
        });
        stop.throwIfAborted();
        if (!answer || answer.type !== "block" || !answer.part || active !== this.current) return;
        const data = await this.io.open(this.io.key(frame.epoch)!, answer.part, this.context(peer, active.id, frame));
        if (active !== this.current || !this.online.has(peer)) return;
        if (data.byteLength !== Math.min(cloudCipherBlockBytes, frame.bytes - frame.offset)) throw new Error("素材分块不完整");
        return data;
    }

    /** 以接收方实际写完一块为下一次读取的条件；失败不复用部分写入的文件。直连注册或握手进行中时等待结果，避免抢跑回退云端。 */
    async pull(slot: string, remote: PeerAsset, stop: Cancel,
        stage: (write: (append: (data: Bytes) => Promise<void>) => Promise<void>, route: DirectRoute) => Promise<void>) {
        if (!remote.bytes) return false;
        const tried = new Set<string>();
        let waited = false;
        for (;;) {
            stop.throwIfAborted();
            const peer = [...this.online.keys()].find(id => !tried.has(id));
            if (!peer) {
                if (!this.current || (!this.registering && !this.negotiating.size)) return false;
                if (!waited) {
                    waited = true;
                    this.io.log("等待直连通道建立后再拉取素材");
                }
                await this.waitForChange(stop);
                continue;
            }
            tried.add(peer);
            try {
                const id = this.io.uuid();
                const read = (offset: number) => this.request(peer, {
                    type: "get", id, slot, bytes: remote.bytes, epoch: remote.keyEpoch, offset,
                }, stop);
                const first = await read(0);
                // 以交付首个有效分块的设备为准，不能用所有在线连接中优先级最高的那条。
                const route = this.online.get(peer);
                if (!first || !route) continue;
                await stage(async append => {
                    for (let offset = 0; offset < remote.bytes; offset += cloudCipherBlockBytes) {
                        stop.throwIfAborted();
                        const part = offset ? await read(offset) : first;
                        if (!part) throw new Error("直连已中断");
                        stop.throwIfAborted();
                        await append(part);
                    }
                    stop.throwIfAborted();
                }, route);
                return true;
            } catch {
                stop.throwIfAborted();
                return false;
            }
        }
    }
}
