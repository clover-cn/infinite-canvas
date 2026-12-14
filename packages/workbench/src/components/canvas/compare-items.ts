import type { ReadonlyCanvasNode } from "@infinite-canvas/plugin-sdk";
import type { CanvasNodeImage } from "@infinite-canvas/shared/canvas/schema/canvas";

export type CompareItem = CanvasNodeImage & { nodeId: string; title: string; read?: (signal: AbortSignal) => Promise<Blob> };

export function compareItems(nodes: readonly ReadonlyCanvasNode[], all: boolean): CompareItem[] {
    return nodes.flatMap((node): CompareItem[] => {
        const m = node.metadata;
        if (node.type !== "image" || !m) return [];
        const slots = m.images?.filter(s => s.status === "success" && (s.content || s.storageKey)) ?? [];
        const primary = slots.find(s => s.id === m.primaryImageId);
        const source = { nodeId: node.id, title: node.title ?? "" };
        if (all || primary) return (all ? slots : slots.filter(s => s === primary)).map(s => ({ ...s, ...source }));
        if (!m.content && !m.storageKey || m.status === "error" || m.status === "loading") return [];
        return [{ ...source, id: node.id, content: m.content ?? "", storageKey: m.storageKey, status: "success",
            naturalWidth: m.naturalWidth ?? 0, naturalHeight: m.naturalHeight ?? 0, mimeType: m.mimeType ?? "", bytes: m.bytes ?? 0 }];
    });
}
