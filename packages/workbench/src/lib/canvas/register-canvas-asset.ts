import { aiMediaMetadata, canvasAiContentId } from "@workbench/services/ai-media-provenance";
import type { ReadonlyCanvasNode } from "@infinite-canvas/plugin-sdk";
import { CanvasNodeType } from "@infinite-canvas/shared/canvas/schema/canvas";
import { registerMediaAsset } from "@workbench/stores/use-asset-store";

/** 登记画布生成的视频或音频。 */
export async function registerCanvasNodeAsset(node: ReadonlyCanvasNode, source = "画布") {
    if (node.type !== CanvasNodeType.Video && node.type !== CanvasNodeType.Audio) return;
    const metadata = node.metadata;
    if (!metadata?.storageKey && !metadata?.content) return;
    const kind = node.type === CanvasNodeType.Video ? "video" : "audio";
    const resource = { kind, storageKey: metadata.storageKey, url: metadata.content };
    const title = node.title?.trim() || (kind === "video" ? "画布视频" : "画布音频");
    await registerMediaAsset({
        kind,
        storageKey: metadata.storageKey,
        url: metadata.content,
        width: metadata.naturalWidth ?? (kind === "audio" ? 0 : node.width),
        height: metadata.naturalHeight ?? (kind === "audio" ? 0 : node.height),
        bytes: metadata.bytes ?? 0,
        mimeType: metadata.mimeType || (kind === "video" ? "video/mp4" : "audio/mpeg"),
        title,
        source,
        metadata: { ...aiMediaMetadata(resource, canvasAiContentId(node, resource)), source: "canvas", nodeId: node.id, ...(metadata.prompt && { prompt: metadata.prompt }) },
    }).catch((error) => console.error("[assets] register canvas media", error));
}
