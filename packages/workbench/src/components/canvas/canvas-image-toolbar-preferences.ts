import type { CanvasNodeToolbarItem } from "@infinite-canvas/plugin-sdk";

export type ImageToolbarPreferences = {
    order?: string[];
    /**
     * 按贡献 ID 保存用户选择，暂时不可用的工具仍保留选择。
     */
    visibility: Record<string, boolean>;
    /**
     * 是否在按钮旁显示文字。
     */
    showLabels: boolean;
};

export const IMAGE_TOOLBAR_PREFERENCES_KEY = "canvas-image-toolbar-preferences";

export function orderedImageTools(tools: CanvasNodeToolbarItem[], order?: string[]) {
    if (!order?.length) return tools;
    const positions = new Map(order.map((id, index) => [id, index]));
    return [...tools].sort((a, b) => (positions.get(a.id) ?? order.length) - (positions.get(b.id) ?? order.length));
}

export function mergeImageToolOrder(previous: string[] = [], next: string[]) {
    if (!next.length) return [];
    // 只重排当前可用的工具，暂时不可用的工具留在原位。
    const available = new Set(next);
    let index = 0;
    const order = previous.map(id => available.has(id) ? next[index++] : id);
    return order.concat(next.slice(index));
}

export function isImageToolbarToolVisible(tool: Pick<CanvasNodeToolbarItem, "id" | "defaultVisible">, visibility: Record<string, boolean>) {
    return visibility[tool.id] ?? (tool.defaultVisible !== false);
}
