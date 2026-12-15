import { Stamp } from "lucide-react";
import type { NodeToolContribution } from "@infinite-canvas/plugin-sdk";
import { resolveImageNodeSource } from "../lib/canvas-image";
import { openCanvasToolSession } from "../lib/state";

/**
 * 画布图片节点悬浮工具条快捷入口：
 * 读取当前图片节点原图并打开图像工具弹窗，处理完成后直接生成透明 PNG 新节点回落画布。
 */
export const imageToolsNodeTool: NodeToolContribution = {
    resolve(ctx) {
        const source = resolveImageNodeSource(ctx.node);
        if (!source) return null;
        return {
            title: "印章抠图 / 签名抠图（纯本地）",
            label: "图像工具",
            icon: <Stamp className="size-4" />,
            async run() {
                if (ctx.scope.signal.aborted) return;
                const blob = await ctx.images.read(source.storageKey, source.url, ctx.scope.signal);
                if (ctx.scope.signal.aborted) return;
                openCanvasToolSession({
                    nodeCtx: ctx,
                    sourceBlob: blob,
                    title: ctx.node.title || "画布图片",
                    initialTool: "stamp",
                });
            },
        };
    },
};
