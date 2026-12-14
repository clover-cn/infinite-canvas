export type NativeMediaKey = { collection: "images" | "media"; key: string };
export type NativeBodyPart = { text: string } | { file: NativeMediaKey; base64?: boolean };
export type NativeTransfer = { parts?: NativeBodyPart[]; destination?: NativeMediaKey; lanFingerprint?: string;
    cloudCipher?: { secret: string; context: string; bytes: number; mime: string } };

export type NetworkAdapter = {
    /**
     * 决定当前入口是否展示浏览器专用代理设置。
     */
    kind: "browser" | "server" | "mobile";
    /**
     * 将外部地址映射到当前入口的请求路径，本地素材地址保持不变。
     */
    url: (url: string, mode?: "sync") => string;
    request?: (url: string, init?: RequestInit, purpose?: "model" | "download" | "media" | "object-upload" | "lan-sync" | "lan-capture" | "usage" | "feedback" | "cloud-sync" | "cloud-asset", transfer?: NativeTransfer) => Promise<Response>;
};

export let network: NetworkAdapter;

export function initializeNetwork(adapter: NetworkAdapter) {
    if (network) throw new Error("NETWORK_ALREADY_INITIALIZED");
    network = adapter;
}

export function requestNetwork(url: string, init?: RequestInit) {
    return network.request ? network.request(url, init) : fetch(network.url(url), init);
}
