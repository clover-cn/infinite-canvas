/** 只传输协商密文及能力，不公开 SDP、候选地址或工作区密钥。 */
export type PeerRoute = "negotiating" | "lan" | "direct" | "cloud";
export type TransferRoute = Exclude<PeerRoute, "negotiating">;
export type DirectRoute = Exclude<TransferRoute, "cloud">;
export type AssetDownload = { route: TransferRoute; active: boolean };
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

/** 只观察素材正文；命中本地缓存、同步记录和上传备份都不覆盖上次下载。 */
export async function observeAssetDownload(
    transfer: (via: (route: TransferRoute) => void) => Promise<void>,
    publish: (download?: AssetDownload) => void,
) {
    let route: TransferRoute | undefined;
    try {
        await transfer(next => {
            route = next;
            publish({ route: next, active: true });
        });
    } catch (error) {
        if (route) publish();
        throw error;
    }
    if (route) publish({ route, active: false });
}

/** 只输出已知错误类别，异常原文可能含地址、候选或凭据。 */
export function peerFailure(error: unknown) {
    if (error && typeof error === "object" && "status" in error && typeof error.status === "number") {
        return `HTTP ${error.status}`;
    }
    if (error instanceof Error) {
        switch (error.name) {
            case "AbortError": return "操作已取消";
            case "OperationError": return "加解密或协商操作失败";
            case "InvalidStateError": return "连接状态无效";
            case "NotSupportedError": return "当前环境不支持";
            case "NotAllowedError": return "权限被拒绝";
            case "SyntaxError": return "格式无效";
            case "TypeError": return "请求或参数异常";
            case "NetworkError": return "网络错误";
        }
    }
    return "未知错误";
}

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
