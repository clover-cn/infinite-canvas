import { legalText } from "@infinite-canvas/shared/legal";

const nativeOrigin = "https://canvas-preview.invalid";
let device: "web" | "phone" | "tablet" = "web";
export type NativeDeviceDetails = {
    manufacturer?: string;
    brand?: string;
    marketName?: string;
    model?: string;
    deviceType?: string;
    osName?: string;
    osVersion?: string;
    apiLevel?: number;
    abis?: string;
};
export let nativeAppVersion: { platform: "android" | "harmony"; versionCode: number; versionName: string } | undefined;
export let nativeDeviceDetails: NativeDeviceDetails | undefined;

function nonEmptyString(value: unknown) {
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function workbenchFormFactor() {
    return device;
}

export function isNativeWorkbench() {
    return import.meta.env?.MODE === "mobile-preview" && location.origin === nativeOrigin;
}

/** 旧移动壳没有版本资料。只把已识别的 Android 交回普通下载，未知壳不冒险导出生成原件。 */
export function requiresGeneratedExport(): boolean {
    if (!isNativeWorkbench()) return false;
    if (nativeAppVersion) return nativeAppVersion.platform === "harmony";
    return "CanvasNativeFileExport" in window || !("CanvasNativeDownload" in window);
}

/** 将工作台的亮暗模式和背景色同步给原生系统栏。 */
export function syncNativeSystemBars(theme: "light" | "dark", background?: string) {
    if (!isNativeWorkbench()) return;
    const bridge = (window as Window & {
        CanvasNativeAppearance?: {
            postMessage?: (value: string) => void;
            setAppearance?: (value: string) => void;
        };
    }).CanvasNativeAppearance;
    const fallback = theme === "dark" ? "#0a0a0a" : "#ffffff";
    const color = background?.trim();
    const value = `${theme}:${color && /^#[0-9a-f]{6}$/i.test(color) ? color : fallback}`;
    try {
        if (bridge?.postMessage) bridge.postMessage(value);
        else bridge?.setAppearance?.(value);
    } catch (error) {
        console.warn("系统栏主题同步失败", error);
    }
}

let nativeSplashDismissed = false;

/** 通知 Android / 鸿蒙原生壳首屏工作台已就绪，触发原生启动页平滑淡出。 */
export function dismissNativeSplash() {
    if (nativeSplashDismissed || !isNativeWorkbench()) return;
    nativeSplashDismissed = true;
    const bridge = (window as Window & {
        CanvasNativeSplash?: {
            postMessage?: (value: string) => void;
            dismiss?: () => void;
        };
    }).CanvasNativeSplash;
    try {
        if (bridge?.postMessage) bridge.postMessage("ready");
        else bridge?.dismiss?.();
    } catch (error) {
        console.warn("通知原生关闭启动页失败", error);
    }
}

export async function loadWorkbenchDevice() {
    if (!isNativeWorkbench()) return;
    device = "phone";
    try {
        const response = await fetch("/_native/device", { cache: "no-store" });
        if (!response.ok) return;
        const info = await response.json();
        if (info.formFactor === "tablet") device = "tablet";
        if ((info.platform === "android" || info.platform === "harmony") && Number.isSafeInteger(info.versionCode) && typeof info.versionName === "string") {
            nativeAppVersion = { platform: info.platform, versionCode: info.versionCode, versionName: info.versionName };
        }
        nativeDeviceDetails = {
            manufacturer: nonEmptyString(info.manufacturer),
            brand: nonEmptyString(info.brand),
            marketName: nonEmptyString(info.marketName),
            model: nonEmptyString(info.model),
            deviceType: nonEmptyString(info.deviceType),
            osName: nonEmptyString(info.osName),
            osVersion: nonEmptyString(info.osVersion),
            apiLevel: Number.isSafeInteger(info.apiLevel) && info.apiLevel > 0 ? info.apiLevel : undefined,
            abis: nonEmptyString(info.abis),
        };
    } catch {
        // 未识别的原生设备使用手机入口。
    }
}

export function canUseCanvas() {
    return device !== "phone";
}

export function canOpenWorkbenchPath(path: string) {
    return canUseCanvas() || !/^\/canvas(?:[/?#]|$)/i.test(path);
}

type HuaweiAuthBridge = {
    login?: (id: string, optionsJson?: string) => void;
};

type HuaweiAuthEventPayload = {
    id?: string;
    ok?: boolean;
    code?: string;
    inviteCode?: string;
    switchToEmail?: boolean;
    cancelled?: boolean;
    error?: string;
};

export type HarmonyHuaweiLoginOptions = {
    inviteRequired?: boolean;
    inviteCode?: string;
    hint?: string;
};

export type HarmonyHuaweiLoginOutcome =
    | { action: "authorized"; authorizationCode: string; inviteCode?: string }
    | { action: "email" }
    | { action: "cancelled" };

/** 判断当前是否运行在支持华为账号原生登录面板的鸿蒙包内工作台。 */
export function isHarmonyWorkbench(): boolean {
    if (!isNativeWorkbench()) return false;
    if (nativeAppVersion) return nativeAppVersion.platform === "harmony";
    return "CanvasNativeHuaweiAuth" in window;
}

/** 调起鸿蒙原生华为账号登录面板（使用官方 LoginWithHuaweiIDButton）并等待操作结果。 */
export function requestHarmonyHuaweiLogin(options?: HarmonyHuaweiLoginOptions): Promise<HarmonyHuaweiLoginOutcome> {
    const bridge = (window as Window & { CanvasNativeHuaweiAuth?: HuaweiAuthBridge }).CanvasNativeHuaweiAuth;
    if (!isHarmonyWorkbench() || !bridge?.login) {
        return Promise.reject(new Error("当前版本暂不支持华为账号登录，请更新鸿蒙客户端或使用邮箱验证码登录。"));
    }
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
        const onEvent = (event: Event) => {
            const raw = (event as CustomEvent<string>).detail;
            let payload: HuaweiAuthEventPayload | null = null;
            try {
                payload = typeof raw === "string" ? JSON.parse(raw) as HuaweiAuthEventPayload : raw as HuaweiAuthEventPayload;
            } catch {
                return;
            }
            if (!payload || payload.id !== id) return;
            window.removeEventListener("canvas-huawei-login", onEvent);
            if (payload.ok && typeof payload.code === "string" && payload.code.trim()) {
                resolve({
                    action: "authorized",
                    authorizationCode: payload.code.trim(),
                    inviteCode: typeof payload.inviteCode === "string" && payload.inviteCode.trim() ? payload.inviteCode.trim() : undefined,
                });
                return;
            }
            if (payload.switchToEmail) {
                resolve({ action: "email" });
                return;
            }
            if (payload.cancelled) {
                resolve({ action: "cancelled" });
                return;
            }
            reject(new Error(payload.error || "华为账号登录失败，请稍后重试。"));
        };
        window.addEventListener("canvas-huawei-login", onEvent);
        try {
            bridge.login!(id, JSON.stringify({ ...options, terms: legalText("terms"), privacy: legalText("privacy") }));
        } catch {
            window.removeEventListener("canvas-huawei-login", onEvent);
            reject(new Error("无法拉起华为账号登录面板，请稍后重试。"));
        }
    });
}
