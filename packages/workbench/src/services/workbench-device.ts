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
