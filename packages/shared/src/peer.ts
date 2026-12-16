/** 只传输协商密文及能力，不公开 SDP、候选地址或工作区密钥。 */
export type PeerRoute = "negotiating" | "lan" | "direct" | "cloud";
export type PeerOptions = { stun?: string };
export type PeerCapability = PeerOptions & { id: string; protocol: "canvas-peer-v1" };
export type PeerDescription = { type: "offer" | "answer"; sdp: string };
export type PeerSignal = { from: string; to: string; cipher: string };
export type PeerNotice =
    | { type: "peer-ready"; self: PeerCapability; peers: string[] }
    | { type: "peer-left"; id: string }
    | { type: "peer-signal"; signal: PeerSignal };

export const peerLabels: Record<PeerRoute, string> = {
    negotiating: "正在建立直连",
    lan: "局域网直连",
    direct: "P2P 直连",
    cloud: "云端传输",
};

// 仅接受单个 stun: 主机（可选端口）。不接受凭据、路径、查询参数或 TURN。
export function stunAddress(value?: string) {
    const raw = value?.trim();
    const match = raw && /^stun:(\[[a-f0-9:.]+\]|[a-z0-9.-]+)(?::(\d+))?$/i.exec(raw);
    if (!match || match[2] && !(Number(match[2]) > 0 && Number(match[2]) <= 65535)) return undefined;
    return raw;
}
