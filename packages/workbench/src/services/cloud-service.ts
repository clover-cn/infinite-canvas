import {
    CLOUD_ANNOUNCEMENT_PATH,
    CLOUD_CALL_SCRIPTS_PATH,
    CLOUD_FEEDBACK_PATH,
    cloudAnnouncementSchema,
    cloudCallScriptSchema,
    cloudReleaseSchema,
    cloudUsageDay,
    releaseChannelSchema,
    releaseVersionSchema,
    type CloudCallScript,
    type CloudFeedbackCategory,
    type CloudFeedbackDeviceInfo,
    type CloudFeedbackImageInput,
    type CloudRelease,
} from "@infinite-canvas/shared/cloud-service";
import { APP_VERSION } from "@workbench/constant/env";
import { network } from "./network/runtime";
import { getLanSyncStatus } from "./storage/lan-sync";
import { isCloudSyncEnabled, onCloudSyncChange, setCloudServerAddress } from "./cloud-runtime";
import { isNativeWorkbench, nativeAppVersion, nativeDeviceDetails, workbenchFormFactor } from "./workbench-device";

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

    let pending: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    onCloudSyncChange(() => { if (!pending) report(); });
    function report() {
        clearTimeout(timer);
        if (document.hidden) return;
        const day = cloudUsageDay();
        const nextDay = Date.parse(`${day}T00:00:00+08:00`) + 86_400_000;
        timer = setTimeout(report, Math.max(0, nextDay - Date.now()));
        if (pending || typeof crypto.randomUUID !== "function") return;
        const activePlatform = currentPlatform();
        const version = releaseVersionSchema.safeParse(cloudClientVersion());
        if (!activePlatform || !version.success) return;
        const cloudEnabled = isCloudSyncEnabled();
        const channel = configuration?.channel;
        const webBuildId = activePlatform === "web" && configuration?.webBuildId && /^[a-zA-Z0-9._-]+$/.test(configuration.webBuildId)
            ? configuration.webBuildId
            : undefined;
        const appVersionCode = (activePlatform === "android" || activePlatform === "harmony")
            && Number.isSafeInteger(nativeAppVersion?.versionCode) && (nativeAppVersion?.versionCode ?? 0) > 0
            ? nativeAppVersion!.versionCode
            : undefined;
        const usageState = `${version.data}:${cloudEnabled}:${channel ?? ""}:${webBuildId ?? ""}:${appVersionCode ?? ""}`;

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
                body: JSON.stringify({
                    platform: activePlatform,
                    version: version.data,
                    dailyId: daily.id,
                    cloudEnabled,
                    ...(channel ? { channel } : {}),
                    ...(webBuildId ? { buildId: webBuildId } : {}),
                    ...(appVersionCode ? { versionCode: appVersionCode } : {}),
                }),
            }, "usage");
            if (response.ok && !controller.signal.aborted && cloudUsageDay() === daily.day) {
                localStorage.setItem(usageKey, JSON.stringify({ ...daily, sent: usageState }));
            }
        })().catch(() => {}).finally(() => {
            if (pending === controller) pending = undefined;
            if (cloudEnabled !== isCloudSyncEnabled() && !pending) report();
        });
    }
    document.addEventListener("visibilitychange", report);
    window.addEventListener("online", report);
    report();
}

function request(path: string, init: RequestInit, purpose: "download" | "usage" | "feedback") {
    const url = configuration!.base + path;
    if (isNativeWorkbench() && network?.request) return network.request(url, init, purpose);
    // CLI 与桌面端经本地服务代理请求云服务，避免浏览器 localhost Origin 触发云端白名单拒绝。
    if (network?.kind === "server") return fetch(network.url(url, "sync"), { ...init, credentials: "omit" });
    return fetch(url, { ...init, credentials: "omit", redirect: "error", referrerPolicy: "no-referrer" });
}

function clampText(value: string | undefined, max: number) {
    const trimmed = value?.trim();
    return trimmed ? trimmed.slice(0, max) : undefined;
}

function detectBrowserOsName(ua: string, browserPlatform: string | undefined) {
    const source = `${browserPlatform ?? ""} ${ua}`.toLowerCase();
    if (source.includes("harmony")) return "HarmonyOS";
    if (source.includes("android")) return "Android";
    if (source.includes("iphone") || source.includes("ipad") || source.includes("ios")) return "iOS";
    if (source.includes("win")) return "Windows";
    if (source.includes("mac")) return "macOS";
    if (source.includes("linux")) return "Linux";
    return undefined;
}

/** 采集当前客户端的设备与运行环境信息，用于意见反馈排查问题。 */
export function collectFeedbackDeviceInfo(): CloudFeedbackDeviceInfo {
    const lanSync = getLanSyncStatus();
    const platform = currentPlatform() ?? "web";
    const appVersion = clampText(cloudClientVersion(), 64) ?? APP_VERSION;
    const nav = typeof navigator !== "undefined" ? navigator : undefined;
    const uaData = (nav as (Navigator & { userAgentData?: { platform?: string } }) | undefined)?.userAgentData;
    const browserPlatform = clampText(uaData?.platform || nav?.platform, 128);
    const userAgent = clampText(nav?.userAgent, 512);
    const hostSystem = lanSync.localHostSystem;
    const nativeInfo = nativeDeviceDetails;

    const info: CloudFeedbackDeviceInfo = {
        platform,
        appVersion,
        ...(configuration?.channel ? { releaseChannel: configuration.channel } : {}),
        ...(platform === "web" && configuration?.webBuildId ? { webBuildId: clampText(configuration.webBuildId, 128) } : {}),
        ...(nativeAppVersion?.versionCode ? { versionCode: nativeAppVersion.versionCode } : {}),
        formFactor: workbenchFormFactor(),
        syncMode: lanSync.kind ?? "none",
        syncPhase: clampText(lanSync.phase, 32),
        ...(userAgent ? { userAgent } : {}),
        ...(browserPlatform ? { browserPlatform } : {}),
        osName: clampText(nativeInfo?.osName || hostSystem?.osName || detectBrowserOsName(userAgent ?? "", browserPlatform), 64),
        osVersion: clampText(nativeInfo?.osVersion || hostSystem?.osVersion, 128),
        osArch: clampText(hostSystem?.osArch, 64),
        manufacturer: clampText(nativeInfo?.manufacturer, 128),
        brand: clampText(nativeInfo?.brand, 128),
        model: clampText(nativeInfo?.model, 128),
        marketName: clampText(nativeInfo?.marketName, 128),
        deviceType: clampText(nativeInfo?.deviceType, 64),
        ...(nativeInfo?.apiLevel ? { apiLevel: nativeInfo.apiLevel } : {}),
        abis: clampText(nativeInfo?.abis, 160),
        nodeVersion: clampText(hostSystem?.nodeVersion, 64),
        electronVersion: clampText(hostSystem?.electronVersion, 64),
        language: clampText(nav?.language, 64),
        timeZone: clampText(Intl.DateTimeFormat().resolvedOptions().timeZone, 64),
        ...(typeof window !== "undefined" && window.screen?.width && window.screen?.height
            ? { screen: `${window.screen.width}x${window.screen.height}` }
            : {}),
        ...(typeof window !== "undefined" && window.innerWidth && window.innerHeight
            ? { viewport: `${window.innerWidth}x${window.innerHeight}` }
            : {}),
        ...(typeof window !== "undefined" && Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0
            ? { devicePixelRatio: Number(window.devicePixelRatio.toFixed(2)) }
            : {}),
        ...(nav && Number.isInteger(nav.hardwareConcurrency) && nav.hardwareConcurrency > 0
            ? { hardwareConcurrency: nav.hardwareConcurrency }
            : {}),
        ...(nav && typeof (nav as Navigator & { deviceMemory?: number }).deviceMemory === "number" && (nav as Navigator & { deviceMemory?: number }).deviceMemory! > 0
            ? { deviceMemoryGb: (nav as Navigator & { deviceMemory?: number }).deviceMemory }
            : {}),
        ...(nav && Number.isInteger(nav.maxTouchPoints) && nav.maxTouchPoints >= 0
            ? { maxTouchPoints: nav.maxTouchPoints }
            : {}),
        ...(nav && typeof nav.onLine === "boolean" ? { online: nav.onLine } : {}),
    };

    for (const key of Object.keys(info) as (keyof CloudFeedbackDeviceInfo)[]) {
        if (info[key] === undefined) delete info[key];
    }
    return info;
}

/** 向云服务提交意见反馈及附带的截图与设备信息。 */
export async function submitCloudFeedback(input: {
    category: CloudFeedbackCategory;
    content: string;
    contact?: string;
    images: CloudFeedbackImageInput[];
    deviceInfo?: CloudFeedbackDeviceInfo;
}, signal?: AbortSignal) {
    if (!configuration) throw new Error("当前环境未配置云服务地址，无法提交反馈。");
    const deviceInfo = input.deviceInfo ?? collectFeedbackDeviceInfo();
    const accountUsername = clampText(getLanSyncStatus().cloudAccount?.username, 64);
    const payload = {
        category: input.category,
        content: input.content.trim(),
        ...(input.contact?.trim() ? { contact: input.contact.trim() } : {}),
        ...(accountUsername ? { accountUsername } : {}),
        platform: deviceInfo.platform,
        appVersion: deviceInfo.appVersion,
        deviceInfo,
        images: input.images,
    };

    const response = await request(CLOUD_FEEDBACK_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal,
    }, "feedback");

    if (!response.ok) {
        const body = await response.json().catch(() => null) as { error?: string | { message?: string } } | null;
        const serverMessage = typeof body?.error === "string" ? body.error : undefined;
        if (serverMessage) throw new Error(serverMessage);
        if (response.status === 413) throw new Error("上传的图片体积超过允许上限，请精简后重试。");
        if (response.status === 429) throw new Error("提交过于频繁，请稍后再试。");
        if (response.status === 507) throw new Error("服务端附件存储空间已满，请稍后重试或移除图片后提交。");
        if (response.status === 400) throw new Error("反馈内容或附件格式有误，请检查后重试。");
        throw new Error(`提交失败（${response.status}），请检查网络连接后重试。`);
    }

    return await response.json() as { id: string; createdAt: string };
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

export async function fetchCloudAnnouncement(signal?: AbortSignal) {
    if (!configuration) return null;
    const response = await request(CLOUD_ANNOUNCEMENT_PATH, { signal, cache: "no-store" }, "download");
    if (response.status === 204) return null;
    if (!response.ok) throw new Error("读取公告失败。");
    return cloudAnnouncementSchema.parse(await response.json());
}

/** 从云服务读取可供客户端按需下载的调用脚本列表。 */
export async function fetchCloudCallScripts(signal?: AbortSignal): Promise<CloudCallScript[]> {
    if (!configuration) return [];
    const response = await request(CLOUD_CALL_SCRIPTS_PATH, { signal, cache: "no-store" }, "download");
    if (!response.ok) throw new Error("读取云端脚本列表失败，请稍后重试。");
    const data: unknown = await response.json();
    if (!Array.isArray(data)) throw new Error("云端脚本列表格式异常。");
    return data.map((item) => cloudCallScriptSchema.parse(item));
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
