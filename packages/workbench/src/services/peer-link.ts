import { stunAddress, type PeerOptions, type PeerRoute } from "@infinite-canvas/shared/peer";

const localAddress = (address: string) =>
    /(?:\.local\.?$)|^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|127\.|169\.254\.|f[cd][a-f0-9]{2}:|fe[89ab][a-f0-9]:|::1$)/i.test(address);

/** 单条可靠有序通道。协商由调用方携带在配对码或已认证密文中。 */
export class PeerLink<T extends object> {
    private readonly pc: RTCPeerConnection;
    private readonly channel: RTCDataChannel;
    private writing: Promise<void> = Promise.resolve();
    private gathering?: () => void;
    private drained?: () => void;
    private closed = false;
    private readonly stun?: string;
    route: PeerRoute = "negotiating";

    constructor(label: string, options: PeerOptions, private state: (route: PeerRoute) => void,
        receive: (frame: T, data?: Uint8Array<ArrayBuffer>) => void | Promise<void>) {
        this.stun = stunAddress(options.stun);
        const pc = this.pc = new RTCPeerConnection({ iceServers: this.stun ? [{ urls: this.stun }] : [] });
        const channel = this.channel = pc.createDataChannel(label, { negotiated: true, id: 0 });
        channel.binaryType = "arraybuffer";
        channel.bufferedAmountLowThreshold = 0;
        channel.onbufferedamountlow = () => this.drained?.();
        let parts: ArrayBuffer[] = [];
        let header: T | undefined;
        channel.onmessage = ({ data }) => {
            if (this.closed) return;
            if (data instanceof ArrayBuffer) { parts.push(data); return; }
            try {
                const joined = new Uint8Array(parts.reduce((total, p) => total + p.byteLength, 0));
                let offset = 0;
                for (const part of parts) {
                    joined.set(new Uint8Array(part), offset);
                    offset += part.byteLength;
                }
                parts = [];
                if (data === "header" && !header) {
                    header = JSON.parse(new TextDecoder().decode(joined));
                    return;
                }
                if (data !== "end") throw new Error();
                const frame = header;
                header = undefined;
                void Promise.resolve(receive(frame ?? JSON.parse(new TextDecoder().decode(joined)), frame ? joined : undefined))
                    .catch(() => this.close());
            } catch { this.close(); }
        };
        channel.onopen = () => {
            if (this.closed) return;
            this.setRoute(this.stun ? "direct" : "lan");
            void this.routeFromStats().catch(() => {});
        };
        channel.onclose = channel.onerror = () => this.close();
        pc.oniceconnectionstatechange = pc.onconnectionstatechange = () => {
            if ([pc.connectionState, pc.iceConnectionState].some(s => ["failed", "closed", "disconnected"].includes(s))) this.close();
        };
    }

    get open() { return !this.closed && this.channel.readyState === "open"; }
    private setRoute(route: PeerRoute) {
        if (this.route === route) return;
        this.route = route;
        this.state(route);
    }
    private async routeFromStats() {
        const stats = await this.pc.getStats();
        let selected: string | undefined;
        stats.forEach(report => {
            if (report.type === "transport" && report.selectedCandidatePairId) selected = report.selectedCandidatePairId;
            if (!selected && report.type === "candidate-pair" && report.nominated && report.state === "succeeded") selected = report.id;
        });
        if (!this.open || !selected) return;
        const pair = stats.get(selected);
        if (!pair) return;
        const local = stats.get(pair.localCandidateId), remote = stats.get(pair.remoteCandidateId);
        const host = (c?: { candidateType?: string; address?: string }) => c?.candidateType === "host" &&
            (!c.address || localAddress(c.address));
        this.setRoute(host(local) && host(remote) ? "lan" : "direct");
    }

    private candidates(sdp: string) {
        if (this.stun) return sdp;
        return sdp.split("\r\n").filter(line => {
            if (!line.startsWith("a=candidate:")) return true;
            const fields = line.split(/\s+/);
            return fields[7] === "host" && localAddress(fields[4]);
        }).join("\r\n");
    }

    async describe(offer?: string) {
        const pc = this.pc;
        if (offer) await pc.setRemoteDescription({ type: "offer", sdp: this.candidates(offer) });
        await pc.setLocalDescription(offer ? await pc.createAnswer() : await pc.createOffer());
        if (!this.closed && pc.iceGatheringState !== "complete") await new Promise<void>((resolve) => {
            this.gathering = resolve;
            pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === "complete") resolve(); };
        });
        this.gathering = undefined;
        pc.onicegatheringstatechange = null;
        if (this.closed) throw new Error("直连配对已取消");
        const sdp = this.candidates(pc.localDescription?.sdp ?? "");
        if (!sdp?.includes("a=candidate:")) throw new Error("未检测到直连地址，请连接同一局域网。");
        return sdp;
    }
    accept(sdp: string) { return this.pc.setRemoteDescription({ type: "answer", sdp: this.candidates(sdp) }); }

    send(frame: T, payload?: Uint8Array<ArrayBuffer>) {
        const write = async (bytes: Uint8Array<ArrayBuffer>) => {
            const size = this.pc.sctp?.maxMessageSize || bytes.length;
            for (let i = 0; i < bytes.length; i += size) {
                if (!this.open) throw new Error("直连已断开");
                if (this.channel.bufferedAmount) await new Promise<void>((resolve) => { this.drained = resolve; });
                this.drained = undefined;
                if (!this.open) throw new Error("直连已断开");
                this.channel.send(bytes.subarray(i, i + size));
            }
        };
        const next = this.writing.then(async () => {
            if (!this.open) throw new Error("直连已断开");
            await write(new TextEncoder().encode(JSON.stringify(frame)));
            if (payload) {
                this.channel.send("header");
                await write(payload);
            }
            this.channel.send("end");
        });
        this.writing = next.catch(() => this.close());
        return next;
    }
    close() {
        if (this.closed) return;
        this.closed = true;
        this.gathering?.();
        this.drained?.();
        this.channel.close();
        this.pc.close();
        this.setRoute("cloud");
    }
}
