import { GeneratedExportError, saveHarmonyGenerated, type GeneratedBridge } from "./harmony-generated-download";
export { generatedExportMessage } from "./harmony-generated-download";
import saveAs from "file-saver";
import { exportAndroidFile, transferAndroidBlob } from "./network/android-files";
import { resolveStoredAiContentId } from "./ai-media-provenance";
import { requiresGeneratedExport } from "./workbench-device";
import { importNativeMedia, removeNativeMedia, nativeMediaInfo, type MediaCollection } from "./storage/mobile-media";

/** 原生尚未持有的 Blob 沿用对应平台的下载方式。 */
export async function saveDownload(blob: Blob, name: string, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    if (await transferAndroidBlob(blob, name, signal)) return true;
    saveAs(blob, name);
    return false;
}

/** 仅明确无需写标识的音频允许直接打包，未知格式仍交由原生识别。 */
export function canPackOriginalAudio(mimeType?: string) {
    return /^audio\/(opus|ogg|flac|x-flac|aac|x-aac|pcm|x-pcm|l16|raw)(;|$)/i.test(mimeType ?? "");
}

export async function checkGeneratedBatch(hasGenerated: () => Promise<boolean>) {
    if (requiresGeneratedExport() && await hasGenerated()) throw new GeneratedExportError("选中内容包含需添加标识的 AI 生成媒体，请逐项保存，不能直接打包原件。");
}

/** 已落盘的媒体由系统直接从应用私有目录导出。 */
export async function saveMediaDownload(collection: MediaCollection, key: string | undefined, read: () => Promise<Blob>, name: string, signal: AbortSignal, generated?: { kind: "image" | "video" | "audio"; contentId?: string }): Promise<boolean> {
    signal.throwIfAborted();
    if (generated && requiresGeneratedExport()) {
        const contentId = generated.contentId ?? await resolveStoredAiContentId({ kind: generated.kind, storageKey: key }, signal);
        if (contentId) {
            const bridge = (window as Window & { CanvasNativeFileExport?: GeneratedBridge }).CanvasNativeFileExport;
            return saveHarmonyGenerated(bridge, { info: nativeMediaInfo, stage: importNativeMedia, remove: removeNativeMedia }, collection, key, read, name, signal, { kind: generated.kind, contentId });
        }
    }
    if (key && await nativeMediaInfo(collection, key, signal)) {
        const target = { collection, key };
        const harmony = (window as Window & { CanvasNativeFileExport?: { saveFile(payload: string): boolean } }).CanvasNativeFileExport;
        if (harmony) {
            if (!harmony.saveFile(JSON.stringify({ ...target, name }))) throw new Error("保存文件失败，请重试。");
            return false;
        }
        if (await exportAndroidFile(target, name, signal)) return true;
    }
    return saveDownload(await read(), name, signal);
}
