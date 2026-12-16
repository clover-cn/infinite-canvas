/** 只传输协商密文及能力，不公开 SDP、候选地址或工作区密钥。 */
export type PeerRoute = "negotiating" | "lan" | "direct" | "cloud";
export type PeerOptions = { stun?: string };
export type PeerCapability = PeerOptions & { id: string; protocol: "canvas-peer-v1" };
export type PeerDescription = { type: "offer" | "answer"; sdp: string };
export type PeerSignal = { from: string; to: string; cipher: string };
export type PeerNotice =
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

export type PeerFrame = {
    id: string;
    type: "get" | "miss" | "block";
    slot: string;
    epoch: number;
    bytes: number;
    offset: number;
    part?: string;
};

// 桌面工作台只处理会话信令和密文块；素材路径、记录和密钥都不跨桥。
export type PeerCommand =
    | { type: "init"; scope: string; options: PeerOptions; peers: string[] }
    | { type: "description"; scope: string; peer: string; description: PeerDescription }
    | { type: "close"; scope: string; peer?: string }
    | { type: "send"; scope: string; peer: string; frame: PeerFrame };

export type PeerFeedback =
    | { type: "route"; scope: string; peer: string; route: PeerRoute }
    | { type: "description"; scope: string; peer: string; description: PeerDescription }
    | { type: "receive"; scope: string; peer: string; frame: PeerFrame };

export type PeerRegistration = { device: string; from: string; to?: string; cipher?: string; leave?: boolean };
export type PeerAsset = { bytes: number; keyEpoch: number };
export type PeerPort = (command: PeerCommand) => void;
