import type { StoredOutputImage } from "@infinite-canvas/shared/sync-records";
import { uploadImage } from "@workbench/services/image-storage";

/** 先把原件写入新键，再由调用方写入生成记录。 */
export async function prepareImageResult(id: string, url: string, startedAt: number, signal?: AbortSignal): Promise<StoredOutputImage> {
    const { url: dataUrl, ...meta } = await uploadImage(url, { signal });
    if (dataUrl.startsWith("blob:")) URL.revokeObjectURL(dataUrl);
    return { ...meta, dataUrl: meta.storageKey ? undefined : dataUrl, id, durationMs: performance.now() - startedAt };
}
