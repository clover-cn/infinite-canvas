import type { MediaCollection } from "./storage/mobile-media";

export class GeneratedExportError extends Error {}

export function generatedExportMessage(error: unknown, fallback: string) {
    const seen = new Set<Error>();
    while (error instanceof Error && !seen.has(error)) {
        if (error instanceof GeneratedExportError) return error.message;
        seen.add(error);
        error = error.cause;
    }
    return fallback;
}

type GeneratedMedia = { kind: "image" | "video" | "audio"; contentId: string };
export type GeneratedBridge = {
    startGeneratedExport?(payload: string, requestId: string): boolean;
    takeGeneratedExportResult?(requestId: string): string;
    supportsDebugImageLabelOption?(): boolean;
};
// 旧偏好可能已开启，使用新键让更新后的设备从关闭状态开始确认。
const debugImageLabelKey = "wanxiang.harmony.debug.omitVisibleImageLabelConfirmed";

function currentBridge(): GeneratedBridge | undefined {
    return (window as Window & { CanvasNativeFileExport?: GeneratedBridge }).CanvasNativeFileExport;
}

/** 本机调试壳的小型偏好，不进入账号、同步或备份；能力或存储不可用时按正式行为保存。 */
export function readDebugImageLabelOption(bridge = currentBridge()): boolean | undefined {
    try {
        if (bridge?.supportsDebugImageLabelOption?.() !== true) return undefined;
        return window.localStorage.getItem(debugImageLabelKey) === "on";
    } catch { return undefined; }
}

export function writeDebugImageLabelOption(enabled: boolean): boolean {
    try {
        if (currentBridge()?.supportsDebugImageLabelOption?.() !== true) return false;
        window.localStorage.setItem(debugImageLabelKey, enabled ? "on" : "off");
        return true;
    } catch { return false; }
}
const failed = "生成文件未能保存，请稍后重试。";
const messages = new Map<string, string>([
    ["AIGC_PROVIDER_UNCONFIGURED", "当前版本未配置生成服务提供者，暂不能保存生成文件。"],
    ["AIGC_INVALID_REQUEST", "生成文件的信息不完整，请重新打开作品后再保存。"],
    ["AIGC_SOURCE_UNAVAILABLE", "找不到原件，请先确认这份素材仍可打开。"],
    ["AIGC_IMAGE_FORMAT_UNSUPPORTED", "此图片格式暂不支持带标识导出。当前支持符合条件的静态 PNG、JPEG 和 WebP；WebP 将保存为 PNG。"],
    ["AIGC_SIGNED_SOURCE", "这张图片含 C2PA 内容凭证，添加标识会改变图片。当前不能为修改后的副本重新签名，原件未改动。"],
    ["AIGC_METADATA_UNSUPPORTED", "无法在添加标识时完整保留这张图片的元数据，已停止导出。原件未改动。"],
    ["AIGC_UPSTREAM_METADATA", "无法保留图片已有的来源标识，未导出原件。"],
    ["AIGC_IMAGE_TOO_SMALL", "图片尺寸太小，无法完整放下标识。请使用更大尺寸的图片。"],
    ["AIGC_IMAGE_MARK_FAILED", "图片标识写入或校验失败，未导出原件。请重试。"],
    ["AIGC_AUDIO_MARK_FAILED", "音频标识写入或校验失败，未导出原件。请检查 MP3 或 WAV 文件是否完整。"],
    ["AIGC_AUDIO_METADATA_UNSUPPORTED", "无法安全保留这段音频已有的元数据，已停止导出。原件未改动。"],
    ["AIGC_VIDEO_UNAVAILABLE", "此版本暂不支持保存带标识的生成视频，原件仍可预览。"],
    ["AIGC_DESTINATION_FAILED", "目标文件未写完，请检查存储空间或改选保存位置。"],
    ["unknown", "无法确认是否保存成功，请先到所选位置检查文件。"],
]);
type ReadyBridge = Required<Pick<GeneratedBridge, "startGeneratedExport" | "takeGeneratedExportResult">>;

// 系统代理只能同步确认接单。事件只负责唤醒，以按请求号取回的原生终态为准。
function waitForExport(bridge: ReadyBridge, events: EventTarget, payload: string, id: string, onUnconfirmed: () => void): Promise<void> {
    return new Promise((resolve, reject) => {
        let accepted = false;
        let readFailed = false;
        let timer: ReturnType<typeof setInterval> | undefined;
        const close = () => {
            accepted = false;
            if (timer !== undefined) clearInterval(timer);
            events.removeEventListener("canvas-generated-export", wake);
            events.removeEventListener("focus", check);
            events.removeEventListener("pageshow", check);
        };
        function check() {
            if (!accepted) return;
            let outcome: string;
            try { outcome = bridge.takeGeneratedExportResult(id); readFailed = false; }
            catch {
                if (!readFailed) { readFailed = true; return; }
                outcome = "unknown"; // 连续不能查询也不假报失败或抢删原生仍在用的源文件。
            }
            if (outcome === "pending") return;
            close();
            if (outcome === "saved" || outcome === "cancelled") resolve();
            else {
                if (!messages.has(outcome)) outcome = "unknown";
                if (outcome === "unknown") onUnconfirmed();
                reject(new GeneratedExportError(messages.get(outcome) ?? failed));
            }
        }
        function wake(event: Event) {
            const detail: unknown = (event as CustomEvent).detail;
            if (Array.isArray(detail) && detail[0] === id) check();
        }
        events.addEventListener("canvas-generated-export", wake);
        events.addEventListener("focus", check);
        events.addEventListener("pageshow", check);
        try { accepted = bridge.startGeneratedExport(payload, id) === true; }
        catch { onUnconfirmed(); close(); reject(new GeneratedExportError(messages.get("unknown"))); return; }
        if (!accepted) { close(); reject(new GeneratedExportError("保存未能开始，请稍后重试。")); return; }
        timer = setInterval(check, 5000);
        check();
    });
}

type NativeFiles = {
    info: (collection: MediaCollection, key: string, signal: AbortSignal) => Promise<unknown>;
    stage: (collection: MediaCollection, key: string, source: Blob, signal: AbortSignal) => Promise<void>;
    remove: (collection: MediaCollection, key: string) => Promise<void>;
};

/** 独占鸿蒙生成文件导出。这里没有普通下载接口，因此失败/取消不会走原件回退。 */
export async function saveHarmonyGenerated(bridge: GeneratedBridge | undefined, files: NativeFiles, collection: MediaCollection, key: string | undefined, read: () => Promise<Blob>, name: string, signal: AbortSignal, generated: GeneratedMedia, events: EventTarget = window) {
    signal.throwIfAborted();
    if (typeof bridge?.startGeneratedExport !== "function" || typeof bridge.takeGeneratedExportResult !== "function") throw new GeneratedExportError("此版本不能保存带标识的生成内容，请升级鸿蒙应用。");
    const requestId = crypto.randomUUID();
    let temporary: string | undefined;
    try {
        // 同一输出在创作记录、资产和画布中共用标识，不传账号、设备、URL 或提示词。
        const bytes = new TextEncoder().encode(JSON.stringify(["wanxiang/output/v1", generated.kind, generated.contentId]));
        const digest = await crypto.subtle.digest("SHA-256", bytes);
        const contentId = Array.from(new Uint8Array(digest), (v) => v.toString(16).padStart(2, "0")).join("");
        if (!key || !await files.info(collection, key, signal)) {
            const blob = await read();
            signal.throwIfAborted();
            key = temporary = `__native_request_ref__:export:${requestId}`;
            await files.stage(collection, temporary, blob, signal);
        }
        signal.throwIfAborted();
        // 勿与 abort 竞速：选择器未关闭前，原生仍可能需要临时源文件。
        const debugOmitVisibleLabel = generated.kind === "image" && readDebugImageLabelOption(bridge) === true;
        await waitForExport(bridge as ReadyBridge, events, JSON.stringify({ collection, key, name, kind: generated.kind, contentId, ...(debugOmitVisibleLabel && { debugOmitVisibleLabel: true }) }), requestId, () => { temporary = undefined; });
        return false;
    } finally {
        if (temporary) await files.remove(collection, temporary).catch(() => console.warn("未能清理导出临时媒体"));
    }
}
