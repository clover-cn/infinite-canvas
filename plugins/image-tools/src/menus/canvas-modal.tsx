import { useEffect, useSyncExternalStore } from "react";
import type { PluginMenu } from "@infinite-canvas/plugin-sdk";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@infinite-canvas/plugin-sdk/ui/dialog";
import { ImageToolsWorkspace } from "../components/workspace";
import {
    closeCanvasToolSession,
    getCanvasToolSession,
    subscribeCanvasToolSession,
} from "../lib/state";

function CanvasImageToolsModalHost() {
    const session = useSyncExternalStore(subscribeCanvasToolSession, getCanvasToolSession);

    // 画布作用域销毁时自动关闭弹窗，避免向已卸载画布写入。
    useEffect(() => {
        if (!session) return;
        const signal = session.nodeCtx.scope.signal;
        if (signal.aborted) {
            closeCanvasToolSession();
            return;
        }
        const onAbort = () => closeCanvasToolSession();
        signal.addEventListener("abort", onAbort, { once: true });
        return () => signal.removeEventListener("abort", onAbort);
    }, [session]);

    if (!session) return null;

    const handleApplyToCanvas = async ({ blob, width, height, title }: { blob: Blob; width: number; height: number; title: string }) => {
        const { nodeCtx } = session;
        if (nodeCtx.scope.signal.aborted) return;
        const stored = await nodeCtx.images.store(blob, nodeCtx.scope.signal);
        if (nodeCtx.scope.signal.aborted) return;

        // 严格按输出透明图的原始宽高比计算画布节点尺寸，避免自由变形。
        const maxDisplay = 360;
        const minDisplay = 140;
        const ratio = width / Math.max(1, height);
        let nodeWidth = Math.min(maxDisplay, Math.max(minDisplay, width));
        let nodeHeight = Math.max(48, Math.round(nodeWidth / ratio));
        if (nodeHeight > maxDisplay) {
            nodeHeight = maxDisplay;
            nodeWidth = Math.max(48, Math.round(nodeHeight * ratio));
        }

        const source = nodeCtx.node;
        const newId = `image-tools-${crypto.randomUUID()}`;
        await nodeCtx.transact(
            [
                {
                    type: "add_node",
                    node: {
                        id: newId,
                        type: "image",
                        title,
                        position: { x: source.position.x + source.width + 48, y: source.position.y },
                        width: nodeWidth,
                        height: nodeHeight,
                        metadata: {
                            status: "success",
                            storageKey: stored.storageKey,
                            content: stored.url,
                            naturalWidth: stored.width || width,
                            naturalHeight: stored.height || height,
                            bytes: stored.bytes || blob.size,
                            mimeType: stored.mimeType || "image/png",
                        },
                    },
                },
            ],
            { selection: { nodeIds: [newId], connectionId: null } },
        );
        closeCanvasToolSession();
    };

    return (
        <Dialog open onOpenChange={(next) => { if (!next) closeCanvasToolSession(); }}>
            <DialogContent
                data-canvas-shortcuts-ignore
                data-canvas-no-zoom
                aria-describedby={undefined}
                className="image-tools-dialog z-[1200] sm:max-w-[960px]"
                overlayClassName="z-[1190]"
                onKeyDown={(event) => event.stopPropagation()}
                onKeyUp={(event) => event.stopPropagation()}
            >
                <DialogHeader className="shrink-0 border-b border-border/70 px-5 py-3.5">
                    <DialogTitle className="text-base">图像工具 · {session.title}</DialogTitle>
                </DialogHeader>
                <div className="min-h-0 flex-1 overflow-y-auto">
                    <ImageToolsWorkspace
                        mode="canvas"
                        initialTool={session.initialTool}
                        initialBlob={session.sourceBlob}
                        initialName={session.title}
                        onApplyToCanvas={handleApplyToCanvas}
                    />
                </div>
            </DialogContent>
        </Dialog>
    );
}

/** 挂载于画布常驻底栏的零占位弹窗宿主，仅在用户触发图片节点快捷入口时渲染弹窗。 */
export const canvasModalHostMenu: PluginMenu = {
    id: "image-tools:canvas-modal-host",
    locations: ["canvas.toolbar"],
    transform: ({ items }) => [
        ...items,
        {
            id: "image-tools:canvas-modal-host",
            type: "content",
            title: "图像工具弹窗",
            Content: CanvasImageToolsModalHost,
        },
    ],
};
