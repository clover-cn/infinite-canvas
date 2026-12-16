import QRCode from "qrcode";
import type { PeerOptions, PeerRoute } from "@infinite-canvas/shared/peer";
import type { CapturePacket, Answer } from "./capture-wire";
import { fromBase64Url, toBase64Url } from "./cloud-crypto";
import { PeerLink } from "./peer-link";

type Frame = { id: string; packet?: CapturePacket; reply?: Answer; changed?: boolean };
type Handler = (packet: CapturePacket) => Promise<Answer>;

/** 扫码配对不提供 STUN；云配对仅用经双方加密确认的连接描述。 */
export class CaptureDirect {
    private readonly link: PeerLink<Frame>;
    private pending = new Map<string, { resolve: (value: Answer) => void; reject: (error: Error) => void }>();
    private changes = new EventTarget();
    private revision = 0;
    constructor(readonly id: string, onState: (open: boolean) => void, handle?: Handler, options: PeerOptions = {},
        private routeChanged?: (route: PeerRoute) => void) {
        let active = false;
        this.link = new PeerLink("capture", options, route => {
            if (route === "cloud") {
                for (const request of this.pending.values()) request.reject(new Error("直连已断开"));
                this.changes.dispatchEvent(new Event("change"));
                onState(false);
            } else if (!active) {
                active = true;
                onState(true);
            }
            this.routeChanged?.(route);
        }, async (frame, bytes) => {
            const body = frame.packet ?? frame.reply;
            if (bytes && body) body.part = toBase64Url(bytes);
            if (frame.changed) {
                this.revision++;
                this.changes.dispatchEvent(new Event("change"));
            } else if (frame.packet && handle) {
                const reply = await handle(frame.packet).catch(() => ({ error: "接收失败，请检查目标画布。" }));
                await this.send({ id: frame.id, reply });
            } else if (frame.reply) this.pending.get(frame.id)?.resolve(frame.reply);
        });
    }
    get open() { return this.link.open; }
    get route() { return this.link.route; }
    private send(frame: Frame) {
        const body = frame.packet ?? frame.reply;
        if (!this.routeChanged || !body?.part) return this.link.send(frame);
        const bytes = fromBase64Url(body.part);
        return this.link.send(frame.packet ? { id: frame.id, packet: { ...frame.packet, part: undefined } }
            : { id: frame.id, reply: { ...frame.reply!, part: undefined } }, bytes);
    }
    changed() { if (this.open) void this.send({ id: "", changed: true }).catch(() => this.close()); }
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
                void this.send({ id, packet }).catch(reject);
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
    describe(offer?: string) { return this.link.describe(offer); }
    accept(sdp: string) { return this.link.accept(sdp); }
    close() { this.link.close(); }
}

export const directLinks = new Map<string, CaptureDirect>();
export const captureRouteChanges = new EventTarget();

export function subscribeCaptureRoute(listener: () => void) {
    captureRouteChanges.addEventListener("change", listener);
    return () => captureRouteChanges.removeEventListener("change", listener);
}

export function captureQr(value: object) {
    return QRCode.toDataURL(JSON.stringify(value), { errorCorrectionLevel: "L" });
}
