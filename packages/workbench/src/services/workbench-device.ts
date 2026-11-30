const nativeOrigin = "https://canvas-preview.invalid";
let device: "web" | "phone" | "tablet" = "web";

export function isNativeWorkbench() {
    return import.meta.env?.MODE === "mobile-preview" && location.origin === nativeOrigin;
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
