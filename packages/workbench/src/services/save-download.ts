import saveAs from "file-saver";
import { exportAndroidFile, transferAndroidBlob } from "./network/android-files";
import { nativeMediaInfo, type MediaCollection } from "./storage/mobile-media";

/** 原生尚未持有的 Blob 沿用对应平台的下载方式。 */
export async function saveDownload(blob: Blob, name: string, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    if (await transferAndroidBlob(blob, name, signal)) return true;
    saveAs(blob, name);
    return false;
}

/** 已落盘的媒体由系统直接从应用私有目录导出。 */
export async function saveMediaDownload(collection: MediaCollection, key: string | undefined, read: () => Promise<Blob>, name: string, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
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
