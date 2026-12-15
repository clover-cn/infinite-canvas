import type { ReadonlyCanvasNode } from "@infinite-canvas/plugin-sdk";
import type { PixelBuffer, TrimBounds } from "./extract";

/** 将图片 Blob 解码为 Canvas RGBA 像素缓冲区，可选限制长边以加速实时滑杆预览。 */
export async function decodeImageBlob(blob: Blob, maxEdge?: number): Promise<{ buffer: PixelBuffer; naturalWidth: number; naturalHeight: number }> {
    const url = URL.createObjectURL(blob);
    try {
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = () => reject(new Error("无法读取该图片，请确认文件格式有效。"));
            el.src = url;
        });
        const naturalWidth = img.naturalWidth || img.width;
        const naturalHeight = img.naturalHeight || img.height;
        if (!naturalWidth || !naturalHeight) throw new Error("图片尺寸无效。");

        let width = naturalWidth;
        let height = naturalHeight;
        if (maxEdge && Math.max(width, height) > maxEdge) {
            const scale = maxEdge / Math.max(width, height);
            width = Math.max(1, Math.round(width * scale));
            height = Math.max(1, Math.round(height * scale));
        }

        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) throw new Error("当前环境不支持画布渲染。");
        ctx.drawImage(img, 0, 0, width, height);
        const imageData = ctx.getImageData(0, 0, width, height);
        return {
            buffer: { width, height, data: imageData.data },
            naturalWidth,
            naturalHeight,
        };
    } finally {
        URL.revokeObjectURL(url);
    }
}

/** 将 RGBA 像素缓冲区绘制到 Canvas 并导出透明 PNG Blob。 */
export async function encodePixelBufferToPng(buffer: PixelBuffer): Promise<Blob> {
    const canvas = document.createElement("canvas");
    canvas.width = buffer.width;
    canvas.height = buffer.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("当前环境不支持画布导出。");
    const imageData = new ImageData(new Uint8ClampedArray(buffer.data), buffer.width, buffer.height);
    ctx.putImageData(imageData, 0, 0);
    return new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((blob) => {
            if (blob) resolve(blob);
            else reject(new Error("透明 PNG 导出失败。"));
        }, "image/png");
    });
}

/** 将原图按裁切区域绘制到预览数据 URL（用于前后对比滑杆严格对齐）。 */
export async function renderCroppedSourceUrl(blob: Blob, sourceWidth: number, sourceHeight: number, bounds: TrimBounds): Promise<string> {
    const url = URL.createObjectURL(blob);
    try {
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = () => reject(new Error("无法读取原图预览。"));
            el.src = url;
        });
        const scaleX = (img.naturalWidth || img.width) / sourceWidth;
        const scaleY = (img.naturalHeight || img.height) / sourceHeight;
        const canvas = document.createElement("canvas");
        canvas.width = bounds.width;
        canvas.height = bounds.height;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("当前环境不支持画布预览。");
        ctx.drawImage(
            img,
            bounds.x * scaleX,
            bounds.y * scaleY,
            bounds.width * scaleX,
            bounds.height * scaleY,
            0,
            0,
            bounds.width,
            bounds.height,
        );
        return canvas.toDataURL("image/png");
    } finally {
        URL.revokeObjectURL(url);
    }
}

/** 触发浏览器或移动壳下载透明 PNG 文件。 */
export function downloadPngBlob(blob: Blob, fileName: string) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = fileName.endsWith(".png") ? fileName : `${fileName}.png`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 复制透明 PNG 到系统剪贴板。 */
export async function copyPngBlob(blob: Blob): Promise<boolean> {
    if (typeof navigator === "undefined" || !navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
        return false;
    }
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    return true;
}

/** 提取画布图片节点当前生效的图片来源（兼容单图与多图槽位）。 */
export function resolveImageNodeSource(node: ReadonlyCanvasNode): { storageKey?: string; url?: string } | null {
    if (node.type !== "image") return null;
    const meta = node.metadata;
    if (!meta) return null;
    const images = Array.isArray(meta.images) ? meta.images : [];
    if (images.length > 0) {
        const activeId = typeof meta.selectedImageId === "string" ? meta.selectedImageId : undefined;
        const picked = (activeId ? images.find((item) => item.id === activeId) : undefined)
            ?? images.find((item) => item.status === "success" && (item.storageKey || item.content))
            ?? images[0];
        if (picked && (picked.storageKey || picked.content)) {
            return { storageKey: picked.storageKey, url: picked.content || undefined };
        }
    }
    const storageKey = typeof meta.storageKey === "string" ? meta.storageKey : undefined;
    const url = typeof meta.content === "string" && meta.content ? meta.content : undefined;
    if (!storageKey && !url) return null;
    return { storageKey, url };
}
