import { nodeBounds } from "@infinite-canvas/shared/canvas/ops/groups";
import type { CanvasGraph, CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import { renderSketchCanvas, SKETCH_HEIGHT, SKETCH_WIDTH } from "@workbench/components/canvas/nodes/sketch-engine";
import { compareItems } from "@workbench/components/canvas/compare-items";
import { canvasAiContentId, resolveStoredAiContentId } from "@workbench/services/ai-media-provenance";
import { readImageBlob } from "@workbench/services/image-storage";
import { requiresGeneratedExport } from "@workbench/services/workbench-device";
import type { CanvasBackgroundMode, CanvasTheme } from "../canvas-theme";
import { captureVideoFrame } from "./canvas-video-frame";

export type SheetLayout = "grid" | "row" | "column" | "workflow";
type Picture = { width: number; height: number; preview: HTMLCanvasElement; original?: Blob };
type Context = CanvasRenderingContext2D;

export async function readPictures(nodes: CanvasNodeData[], signal: AbortSignal) {
    const pictures = new Map<string, Picture>();
    let contentId: string | undefined;
    signal.addEventListener("abort", () => pictures.clear(), { once: true });
    for (const node of nodes) {
        signal.throwIfAborted();
        const meta = node.metadata;
        if (node.type === "sketch" && meta?.sketchStrokes?.length) {
            const canvas = document.createElement("canvas");
            canvas.width = SKETCH_WIDTH;
            canvas.height = SKETCH_HEIGHT;
            renderSketchCanvas(canvas, meta.sketchStrokes, meta.sketchBackground ?? "white");
            pictures.set(node.id, { width: canvas.width, height: canvas.height, preview: canvas });
            continue;
        }
        const video = node.type === "video";
        const item = video || node.type === "sketch" ? meta : compareItems([node], false)[0];
        if (!item?.storageKey && !item?.content) continue;
        const media = { kind: video ? "video" : "image", storageKey: item.storageKey, url: item.content };
        if (requiresGeneratedExport()) contentId ??= canvasAiContentId(node, media) ?? await resolveStoredAiContentId(media, signal);
        const blob = video ? await captureVideoFrame(media, "first", 0, signal) : await readImageBlob(media.storageKey, media.url, { signal });
        // 预览只保留缩略图和压缩原件，导出时逐张解码，避免常驻整组原图像素。
        const picture = await createImageBitmap(blob);
        try {
            signal.throwIfAborted();
            const { width, height } = picture;
            const scale = Math.min(1, 1200 / Math.sqrt(nodes.length) / Math.max(width, height));
            const preview = document.createElement("canvas");
            preview.width = Math.ceil(width * scale);
            preview.height = Math.ceil(height * scale);
            preview.getContext("2d")!.drawImage(picture, 0, 0, preview.width, preview.height);
            pictures.set(node.id, { width, height, preview, original: blob });
        } finally {
            picture.close();
        }
    }
    return { pictures, contentId };
}

async function drawPicture(ctx: Context, source: Picture, x: number, y: number, width: number, height: number, radius: number, exportSignal?: AbortSignal) {
    const k = Math.min(width / source.width, height / source.height);
    const w = source.width * k, h = source.height * k;
    const left = x + (width - w) / 2, top = y + (height - h) / 2;
    exportSignal?.throwIfAborted();
    const bitmap = exportSignal && source.original ? await createImageBitmap(source.original) : undefined;
    ctx.save();
    try {
        exportSignal?.throwIfAborted();
        ctx.beginPath();
        ctx.roundRect(left, top, w, h, radius);
        ctx.clip();
        ctx.drawImage(bitmap ?? source.preview, left, top, w, h);
    } finally {
        bitmap?.close();
        ctx.restore();
    }
}

export function collage(nodes: CanvasNodeData[], pictures: Map<string, Picture>, layout: SheetLayout, gap: number, radius: number, background: string, labels?: string[]) {
    const cols = layout === "column" ? 1 : layout === "row" ? nodes.length : Math.min(3, nodes.length);
    const tile = 1024, caption = labels ? 88 : 0;
    const frames = nodes.map(node => {
        const image = pictures.get(node.id)!;
        const ratio = image.width / image.height;
        return { image, w: layout === "row" ? tile * ratio : tile, h: layout === "column" ? tile / ratio : tile };
    });
    const width = frames.slice(0, cols).reduce((sum, frame) => sum + frame.w + gap, gap);
    const height = frames.reduce((sum, frame, i) => i % cols ? sum : sum + frame.h + caption + gap, gap);
    return { width, height, async draw(ctx: Context, exportSignal?: AbortSignal) {
        ctx.fillStyle = background;
        ctx.fillRect(0, 0, width, height);
        const [r, g, b] = [1, 3, 5].map(i => parseInt(background.slice(i, i + 2), 16));
        ctx.fillStyle = r * .299 + g * .587 + b * .114 > 150 ? "#191919" : "#fafafa";
        ctx.textAlign = "center";
        ctx.font = "500 40px sans-serif";
        let x = gap, y = gap;
        for (const [i, { image, w, h }] of frames.entries()) {
            await drawPicture(ctx, image, x, y, w, h, radius, exportSignal);
            if (labels) ctx.fillText(labels[i], x + w / 2, y + h + 56, w);
            x += w + gap;
            if ((i + 1) % cols === 0) {
                x = gap;
                y += h + caption + gap;
            }
        }
    } };
}

function drawText(ctx: Context, text: string, width: number, height: number, size: number) {
    ctx.font = size + "px sans-serif";
    let line = "", y = size + 16;
    for (const char of text) {
        if (char === "\n" || ctx.measureText(line + char).width > width - 32) {
            if (y + size * 1.5 > height - 10) {
                ctx.fillText(line + "…", 16, y, width - 32);
                return;
            }
            ctx.fillText(line, 16, y);
            line = "";
            y += size * 1.5;
        }
        if (char !== "\n") line += char;
    }
    ctx.fillText(line, 16, y);
}

export function workflow({ nodes, connections }: CanvasGraph, pictures: Map<string, Picture>, theme: CanvasTheme, mode: CanvasBackgroundMode) {
    const index = new Map(nodes.map(node => [node.id, node]));
    const bounds = nodeBounds(nodes);
    const curves = connections.flatMap(edge => {
        const a = index.get(edge.fromNodeId), b = index.get(edge.toNodeId);
        if (!a || !b) return [];
        const x = a.position.x + a.width, y = a.position.y + a.height / 2;
        const end = b.position.x, bottom = b.position.y + b.height / 2;
        const bend = Math.max(Math.abs(end - x) / 2, 50);
        bounds.left = Math.min(bounds.left, end - bend);
        bounds.right = Math.max(bounds.right, x + bend);
        return [{ x, y, end, bottom, bend }];
    });
    const left = bounds.left - 64, top = bounds.top - 64;
    const width = bounds.right - left + 64, height = bounds.bottom - top + 64;
    return { width, height, left, top, async draw(ctx: Context, exportSignal?: AbortSignal) {
        const probe = document.createElement("span");
        document.body.append(probe);
        function color(value: string) {
            probe.style.color = value;
            return getComputedStyle(probe).color;
        }
        const panel = color(theme.node.panel), stroke = color(theme.node.stroke), text = color(theme.node.text);
        const muted = color(theme.node.muted), group = color(theme.canvas.selectionFill);
        const grid = color(mode === "dots" ? theme.canvas.dot : theme.canvas.line);
        ctx.fillStyle = color(theme.canvas.background);
        probe.remove();
        ctx.fillRect(0, 0, width, height);
        ctx.translate(-left, -top);
        if (mode !== "blank") {
            const tile = document.createElement("canvas");
            tile.width = tile.height = 48;
            const pattern = tile.getContext("2d")!;
            pattern.fillStyle = grid;
            if (mode === "dots") pattern.fillRect(23, 23, 2, 2);
            else {
                pattern.fillRect(0, 0, 1, 48);
                pattern.fillRect(0, 0, 48, 1);
            }
            ctx.fillStyle = ctx.createPattern(tile, "repeat")!;
            ctx.fillRect(left, top, width, height);
        }
        ctx.lineWidth = 2;
        ctx.strokeStyle = muted;
        for (const { x, y, end, bottom, bend } of curves) {
            ctx.beginPath();
            ctx.moveTo(x, y);
            ctx.bezierCurveTo(x + bend, y, end - bend, bottom, end, bottom);
            ctx.stroke();
        }
        for (const node of nodes) {
            const { width: w, height: h, metadata: m } = node;
            ctx.save();
            ctx.translate(node.position.x, node.position.y);
            ctx.fillStyle = muted;
            ctx.font = "500 16px sans-serif";
            ctx.fillText(node.title, 0, -10, w);
            ctx.beginPath();
            ctx.roundRect(0, 0, w, h, 14);
            ctx.fillStyle = node.type === "group" ? group : panel;
            ctx.fill();
            ctx.strokeStyle = stroke;
            ctx.stroke();
            ctx.clip();
            const picture = pictures.get(node.id);
            ctx.fillStyle = text;
            if (picture) await drawPicture(ctx, picture, 0, 0, w, h, 0, exportSignal);
            else if (node.type !== "group") {
                const body = node.type === "text" ? m?.content : node.type === "audio" ? "音频" : "";
                drawText(ctx, body || node.title, w, h, m?.fontSize || 18);
            }
            ctx.restore();
        }
    } };
}

export async function paintSheet(canvas: HTMLCanvasElement, sheet: ReturnType<typeof workflow | typeof collage>, scale: number, exportSignal?: AbortSignal) {
    canvas.width = Math.ceil(sheet.width * scale);
    canvas.height = Math.ceil(sheet.height * scale);
    const ctx = canvas.getContext("2d");
    if (!ctx || !canvas.width || !canvas.height || canvas.width !== Math.ceil(sheet.width * scale) || canvas.height !== Math.ceil(sheet.height * scale)) throw new Error("无法创建图片");
    ctx.scale(scale, scale);
    ctx.imageSmoothingQuality = "high";
    await sheet.draw(ctx, exportSignal);
}
