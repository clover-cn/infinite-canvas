import { peerFailure, type PeerCommand, type PeerFeedback, type PeerFrame, type PeerOptions, type PeerRoute } from "@infinite-canvas/shared/peer";
import { fromBase64Url, toBase64Url } from "./cloud-crypto";
import { PeerLink } from "./peer-link";

let route: PeerRoute = "cloud";
const handshakeTimeoutMs = 15000;
const changes = new EventTarget();
export const syncPeerRoute = () => route;
export function subscribeSyncPeer(listener: () => void) {
    changes.addEventListener("change", listener);
    return () => changes.removeEventListener("change", listener);
}

/** 纯 Web、移动、Desktop 共用。桌面上这里只能看到协商描述、盲化槽位和密文。 */
export class PeerMesh {
    private links = new Map<string, PeerLink<PeerFrame>>();
    private timers = new Map<string, ReturnType<typeof setTimeout>>();
    private scope?: string;
    private options: PeerOptions = {};
    constructor(private post: (message: PeerFeedback) => void) {}

    private clearTimer(peer: string) {
        const timer = this.timers.get(peer);
        if (!timer) return;
        clearTimeout(timer);
        this.timers.delete(peer);
    }

    private refresh() {
        const routes = [...this.links.values()].map(link => link.route);
        const next = routes.includes("lan") ? "lan" : routes.includes("direct") ? "direct"
            : routes.includes("negotiating") ? "negotiating" : "cloud";
        if (next !== route) {
            route = next;
            changes.dispatchEvent(new Event("change"));
        }
    }

    close() {
        this.scope = undefined;
        for (const timer of this.timers.values()) clearTimeout(timer);
        this.timers.clear();
        for (const link of this.links.values()) link.close();
        this.links.clear();
        this.refresh();
    }

    private async connect(peer: string, offer?: string) {
        const scope = this.scope;
        if (!scope || this.links.has(peer)) return;
        let link: PeerLink<PeerFrame>;
        try {
            link = new PeerLink<PeerFrame>("canvas-assets", this.options, next => {
                if (this.scope !== scope || this.links.get(peer) !== link) return;
                if (next !== "negotiating") this.clearTimer(peer);
                if (next === "cloud") this.links.delete(peer);
                this.refresh();
                this.post({ type: "route", peer, route: next, scope });
            }, (frame, bytes) => {
                if (this.scope !== scope || this.links.get(peer) !== link) return;
                if (bytes) frame.part = toBase64Url(bytes);
                this.post({ type: "receive", peer, scope, frame });
            });
        } catch (error) {
            console.warn("[P2P][云同步] 创建直连失败", peerFailure(error));
            this.post({ type: "route", peer, route: "cloud", scope });
            return;
        }
        this.links.set(peer, link);
        this.timers.set(peer, setTimeout(() => {
            if (this.scope === scope && this.links.get(peer) === link && !link.open) link.close("直连建立超时，已回退云端");
        }, handshakeTimeoutMs));
        this.refresh();
        try {
            const sdp = await link.describe(offer);
            if (this.scope !== scope || this.links.get(peer) !== link) return;
            this.post({ type: "description", scope, peer, description: { type: offer ? "answer" : "offer", sdp } });
        } catch (error) { link.close("生成本地信令失败，" + peerFailure(error)); }
    }

    command = (cmd: PeerCommand) => {
        if (cmd.type === "init") {
            if (this.scope !== cmd.scope) this.close();
            this.scope = cmd.scope;
            this.options = cmd.options;
            for (const peer of cmd.peers) void this.connect(peer).catch(error => console.warn("[P2P][云同步] 创建发起端失败", peerFailure(error)));
            return;
        }
        if (this.scope !== cmd.scope) return;
        if (cmd.type === "close") {
            if (cmd.peer) this.links.get(cmd.peer)?.close();
            else this.close();
            return;
        }
        const link = this.links.get(cmd.peer);
        if (cmd.type === "description") {
            const { type, sdp } = cmd.description;
            if (type === "offer") {
                if (link) {
                    // 双端并发发起 offer 时，由字典序较小的一方让步并改为应答，避免互相忽略死锁。
                    if (link.open || this.scope! > cmd.peer) return;
                    this.clearTimer(cmd.peer);
                    this.links.delete(cmd.peer);
                    link.close("检测到并发 offer，切换为应答端");
                }
                void this.connect(cmd.peer, sdp).catch(error => console.warn("[P2P][云同步] 创建应答端失败", peerFailure(error)));
            }
            else if (link) void link.accept(sdp).catch(error => link.close("应用 answer 失败，" + peerFailure(error)));
            else console.warn("[P2P][云同步] 收到 answer 时连接已失效");
        } else if (cmd.type === "send") {
            if (!link?.open) {
                this.post({ type: "route", peer: cmd.peer, scope: cmd.scope, route: "cloud" });
                return;
            }
            const { part, ...frame } = cmd.frame;
            void link.send(frame, part ? fromBase64Url(part) : undefined).catch(() => link.close());
        }
    };
}
