import { cloudReleaseSchema, cloudUsageDay, releaseChannelSchema, releaseVersionSchema, type CloudRelease } from "@infinite-canvas/shared/cloud-service";
import { APP_VERSION } from "@workbench/constant/env";
import { CONFIG_STORE_KEY, useConfigStore } from "@workbench/stores/use-config-store";
import { network } from "./network/runtime";
import { isCloudSyncEnabled, onCloudSyncChange, setCloudServerAddress } from "./cloud-runtime";
import { isNativeWorkbench, nativeAppVersion } from "./workbench-device";

type NativeUpdateBridge = {
    postMessage?: (value: string) => void;
    onmessage?: (event: MessageEvent<string>) => void;
    market?: (action: "check" | "show", id: string) => void;
};

const usageKey = "infinite-canvas:usage-day";
let configuration: { base: string; channel: "stable" | "preview"; webBuildId: string; platform?: "cli" | "desktop" } | undefined;
const bridge = () => (window as Window & { CanvasNativeUpdate?: NativeUpdateBridge }).CanvasNativeUpdate;
export const hasCloudService = () => configuration !== undefined;
export const cloudClientVersion = () => nativeAppVersion?.versionName ?? APP_VERSION;

function toVersionParts(version: string) {
    const match = version.trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
    return match ? match.slice(1).map(Number) : null;
}

/** 比较三段语义化版本号，判断最新版本号是否高于当前版本。 */
export function isNewerVersion(latestVersion: string, currentVersion: string) {
    const latest = toVersionParts(latestVersion);
    const current = toVersionParts(currentVersion);
    if (!latest || !current) return false;
    return latest.some((value, index) => value > current[index] && latest.slice(0, index).every((part, prevIndex) => part === current[prevIndex]));
}

function currentPlatform() {
    if (configuration?.platform) return configuration.platform;
    return isNativeWorkbench() ? nativeAppVersion?.platform : "web";
}

export function initializeCloudService(base: string, channel: string, webBuildId: string, platform?: "cli" | "desktop") {
    if (configuration || !base || !URL.canParse(base)) return;
    const url = new URL(base);
    const selected = releaseChannelSchema.safeParse(channel);
    const loopbackHosts = ["localhost", "127.0.0.1", "[::1]"];
    const localDevelopment = import.meta.env.DEV && import.meta.env.MODE === "development" && url.protocol === "http:"
        && loopbackHosts.includes(location.hostname) && loopbackHosts.includes(url.hostname);
    if (!selected.success || (url.protocol !== "https:" && !localDevelopment) || url.username || url.password || url.search || url.hash) return;
    configuration = { base: url.href.replace(/\/+$/, ""), channel: selected.data, webBuildId, platform };
    setCloudServerAddress(configuration.base);

    let active = false;
    let pending: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    onCloudSyncChange(() => { if (!pending) report(); });
    function report() {
        clearTimeout(timer);
        if (!active || document.hidden) return;
        const day = cloudUsageDay();
        const nextDay = Date.parse(`${day}T00:00:00+08:00`) + 86_400_000;
        timer = setTimeout(report, Math.max(0, nextDay - Date.now()));
        if (pending || typeof crypto.randomUUID !== "function") return;
        const activePlatform = currentPlatform();
        const version = releaseVersionSchema.safeParse(cloudClientVersion());
        if (!activePlatform || !version.success) return;
        const cloudEnabled = isCloudSyncEnabled();
        const usageState = `${version.data}:${cloudEnabled}`;

        const controller = pending = new AbortController();
        const readDay = (): { day: string; id: string; sent?: string } => {
            const saved = JSON.parse(localStorage.getItem(usageKey) ?? "null");
            if (saved?.day === day) return saved;
            const daily = { day, id: crypto.randomUUID() };
            localStorage.setItem(usageKey, JSON.stringify(daily));
            return daily;
        };
        void (async () => {
            // 同一浏览器的多个标签页复用当天的安装标识。
            const daily = navigator.locks ? await navigator.locks.request(usageKey, readDay) : readDay();
            if (daily.sent === usageState || controller.signal.aborted || cloudUsageDay() !== daily.day) return;
            const response = await request("/v1/usage", {
                method: "POST", headers: { "Content-Type": "application/json" }, signal: controller.signal,
                body: JSON.stringify({ platform: activePlatform, version: version.data, dailyId: daily.id, cloudEnabled }),
            }, "usage");
            if (response.ok && !controller.signal.aborted && cloudUsageDay() === daily.day) {
                localStorage.setItem(usageKey, JSON.stringify({ ...daily, sent: usageState }));
            }
        })().catch(() => {}).finally(() => {
            if (pending === controller) pending = undefined;
            if (cloudEnabled !== isCloudSyncEnabled() && !pending) report();
        });
    }
    function setEnabled(enabled: boolean) {
        active = enabled;
        if (!enabled) { pending?.abort(); pending = undefined; }
        report();
    }
    useConfigStore.subscribe((state, previous) => {
        if (state.config.anonymousUsage !== previous.config.anonymousUsage) setEnabled(state.config.anonymousUsage);
    });
    window.addEventListener("storage", (event) => {
        if (event.key !== CONFIG_STORE_KEY || !event.newValue) return;
        try {
            const enabled = JSON.parse(event.newValue).state?.config?.anonymousUsage;
            const state = useConfigStore.getState();
            if (typeof enabled === "boolean" && enabled !== state.config.anonymousUsage) state.updateConfig("anonymousUsage", enabled);
        } catch { /* 忽略内容不完整的浏览器偏好。 */ }
    });
    document.addEventListener("visibilitychange", report);
    window.addEventListener("online", report);
    setEnabled(useConfigStore.getState().config.anonymousUsage);
}

function request(path: string, init: RequestInit, purpose: "download" | "usage") {
    const url = configuration!.base + path;
    if (isNativeWorkbench() && network?.request) return network.request(url, init, purpose);
    // CLI 与桌面端经本地服务代理请求云服务，避免浏览器 localhost Origin 触发云端白名单拒绝。
    if (network?.kind === "server") return fetch(network.url(url, "sync"), { ...init, credentials: "omit" });
    return fetch(url, { ...init, credentials: "omit", redirect: "error", referrerPolicy: "no-referrer" });
}

export async function fetchCloudRelease(signal?: AbortSignal) {
    const platform = currentPlatform();
    if (!configuration || !platform) return;
    const response = await request(`/v1/releases/${platform}/${configuration.channel}`, { signal, cache: "no-cache" }, "download");
    if (response.status === 204) return null;
    if (!response.ok) throw new Error("版本读取失败");
    const release = cloudReleaseSchema.parse(await response.json());
    if (release.platform !== platform || release.channel !== configuration.channel) throw new Error("版本清单与当前发行渠道不符");
    return release;
}

export function hasCloudUpdate(release?: CloudRelease) {
    if (!release) return false;
    if (release.platform === "web") return Boolean(configuration?.webBuildId && configuration.webBuildId !== release.buildId);
    if (release.platform === "android" || release.platform === "harmony") return release.versionCode > (nativeAppVersion?.versionCode ?? Infinity);
    if (release.platform === "cli" || release.platform === "desktop") return isNewerVersion(release.version, cloudClientVersion());
    return false;
}

function market(action: "check" | "show") {
    const service = bridge();
    if (!service?.market) return Promise.resolve("failed");
    return new Promise<string>((resolve) => {
        const id = crypto.randomUUID();
        const receive = (event: Event) => {
            const [reply, value] = (event as CustomEvent<[string, string]>).detail;
            if (reply !== id) return;
            window.removeEventListener("canvas-market-update", receive);
            resolve(value);
        };
        window.addEventListener("canvas-market-update", receive);
        try { service.market!(action, id); }
        catch { window.removeEventListener("canvas-market-update", receive); resolve("failed"); }
    });
}

let marketCheck: Promise<string> | undefined;
export async function checkHarmonyUpdate() {
    if (nativeAppVersion?.platform !== "harmony") return undefined;
    marketCheck ??= market("check").finally(() => { marketCheck = undefined; });
    const result = await marketCheck;
    return result === "available" ? true : result === "current" ? false : undefined;
}

export function applyCloudUpdate(release?: CloudRelease): Promise<string> {
    if (nativeAppVersion?.platform === "harmony") return market("show");
    if (release?.platform === "web") {
        window.location.reload();
        return Promise.resolve("opened");
    }
    if (release?.platform === "cli" || release?.platform === "desktop") {
        if (!release.downloadUrl) return Promise.resolve("failed");
        window.open(release.downloadUrl, "_blank", "noopener,noreferrer");
        return Promise.resolve("opened");
    }
    if (release?.platform !== "android") return Promise.resolve("failed");
    const service = bridge();
    if (!service?.postMessage) return Promise.resolve("failed");
    return new Promise((resolve) => {
        service.onmessage = ({ data }) => { service.onmessage = undefined; resolve(data); };
        try { service.postMessage!(JSON.stringify({ url: release.apkUrl, sha256: release.sha256, versionCode: release.versionCode })); }
        catch { service.onmessage = undefined; resolve("failed"); }
    });
}
