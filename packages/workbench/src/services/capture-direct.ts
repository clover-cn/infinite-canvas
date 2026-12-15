import QRCode from "qrcode";
import type { CapturePacket, Answer } from "./capture-wire";

type Frame = { id: string; packet?: CapturePacket; reply?: Answer; changed?: boolean };
type Handler = (packet: CapturePacket) => Promise<Answer>;

/** 两次扫码交换本地连接信息，数据通道不配置外网发现或中转服务。 */
export class CaptureDirect {
    private pc = new RTCPeerConnection({ iceServers: [] });
    private channel = this.pc.createDataChannel("capture", { negotiated: true, id: 0 });
    private pending = new Map<string, { resolve: (value: Answer) => void; reject: (error: Error) => void }>();
    private changes = new EventTarget();
    private revision = 0;
    private closed = false;
    private finishGathering?: () => void;
    constructor(readonly id: string, private onState: (open: boolean) => void, private handle?: Handler) {
        const parts: ArrayBuffer[] = [];
        this.channel.binaryType = "arraybuffer";
        this.channel.onmessage = async ({ data }) => {
            if (data instanceof ArrayBuffer) { parts.push(data); return; }
            try {
                const frame: Frame = JSON.parse(await new Blob(parts.splice(0)).text());
                if (frame.changed) {
                    this.revision++;
                    this.changes.dispatchEvent(new Event("change"));
                } else if (frame.packet && this.handle) {
                    const reply = await this.handle(frame.packet).catch(() => ({ error: "接收失败，请检查目标画布。" }));
                    this.send({ id: frame.id, reply });
                } else if (frame.reply) this.pending.get(frame.id)?.resolve(frame.reply);
            } catch { this.close(); }
        };
        this.channel.onopen = () => onState(true);
        this.channel.onclose = this.channel.onerror = () => this.close();
        this.pc.onconnectionstatechange = () => {
            if (["failed", "closed", "disconnected"].includes(this.pc.connectionState)) this.close();
        };
    }
    get open() { return this.channel.readyState === "open" && !this.closed; }
    private send(frame: Frame) {
        if (!this.open) throw new Error("局域网直连已断开");
        const bytes = new TextEncoder().encode(JSON.stringify(frame));
        const size = this.pc.sctp?.maxMessageSize || bytes.length;
        for (let i = 0; i < bytes.length; i += size) this.channel.send(bytes.subarray(i, i + size));
        this.channel.send("end");
    }
    changed() { if (this.open) this.send({ id: "", changed: true }); }
    async exchange(packet: CapturePacket, signal?: AbortSignal) {
        signal?.throwIfAborted();
        const id = crypto.randomUUID();
        const version = this.revision;
        let abort!: () => void;
        try {
            const reply = await new Promise<Answer>((resolve, reject) => {
                abort = () => reject(signal?.reason);
                signal?.addEventListener("abort", abort, { once: true });
                this.pending.set(id, { resolve, reject });
                this.send({ id, packet });
            });
            if (reply.error) throw new Error(reply.error);
            return { ...reply, version };
        } finally {
            signal?.removeEventListener("abort", abort);
            this.pending.delete(id);
        }
    }
    async wait(version: number, signal: AbortSignal) {
        if (version !== this.revision || signal.aborted || !this.open) return;
        await new Promise<void>((resolve) => {
            const done = () => {
                signal.removeEventListener("abort", done);
                this.changes.removeEventListener("change", done);
                resolve();
            };
            this.changes.addEventListener("change", done);
            signal.addEventListener("abort", done);
        });
    }
    async describe(offer?: string) {
        if (offer) await this.pc.setRemoteDescription({ type: "offer", sdp: offer });
        await this.pc.setLocalDescription(offer ? await this.pc.createAnswer() : await this.pc.createOffer());
        if (this.pc.iceGatheringState !== "complete") await new Promise<void>((resolve) => {
            this.finishGathering = resolve;
            this.pc.onicegatheringstatechange = () => {
                if (this.pc.iceGatheringState === "complete") resolve();
            };
        });
        this.finishGathering = undefined;
        this.pc.onicegatheringstatechange = null;
        if (this.closed) throw new Error("直连配对已取消");
        const sdp = this.pc.localDescription?.sdp;
        if (!sdp?.includes("a=candidate:")) throw new Error("未检测到直连地址，请连接同一局域网。");
        return sdp;
    }
    accept(sdp: string) { return this.pc.setRemoteDescription({ type: "answer", sdp }); }
    close() {
        if (this.closed) return;
        this.closed = true;
        this.finishGathering?.();
        this.pc.close();
        for (const request of this.pending.values()) request.reject(new Error("局域网直连已断开"));
        this.changes.dispatchEvent(new Event("change"));
        this.onState(false);
    }
}

export const directLinks = new Map<string, CaptureDirect>();

export function captureQr(value: object) {
    return QRCode.toDataURL(JSON.stringify(value), { errorCorrectionLevel: "L" });
}
