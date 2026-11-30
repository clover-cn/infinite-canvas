const nativeOrigin = "https://canvas-preview.invalid";
let device: "web" | "phone" | "tablet" = "web";

export function isNativeWorkbench() {
    return import.meta.env?.MODE === "mobile-preview" && location.origin === nativeOrigin;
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
        if (response.ok && (await response.json()).formFactor === "tablet") device = "tablet";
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
