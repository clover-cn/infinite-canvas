import type { SketchBackground, SketchStroke } from "@infinite-canvas/shared/canvas/schema/canvas";

export const SKETCH_WIDTH = 1024;
export const SKETCH_HEIGHT = 768;

export const SKETCH_COLORS = [
    "#18181b",
    "#71717a",
    "#ffffff",
    "#ef4444",
    "#f59e0b",
    "#10b981",
    "#2563eb",
    "#8b5cf6",
] as const;

export const SKETCH_PRESET_SIZES = [4, 10, 22] as const;

export const SKETCH_BACKGROUNDS: ReadonlyArray<{ value: SketchBackground; label: string }> = [
    { value: "white", label: "白纸" },
    { value: "grid", label: "方格" },
    { value: "dark", label: "深色" },
    { value: "transparent", label: "透明" },
];

export type SketchRenderOptions = {
    traceImage?: HTMLImageElement | null;
    traceOpacity?: number;
};

/** 将客户端指针坐标换算为涂鸦逻辑坐标（1024×768），手写笔保留真实压感。 */
export function readSketchPoint(
    canvas: HTMLCanvasElement,
    clientX: number,
    clientY: number,
    pressure: number,
    pointerType: string,
): [number, number, number] {
    const rect = canvas.getBoundingClientRect();
    const x = round1(((clientX - rect.left) / Math.max(1, rect.width)) * SKETCH_WIDTH);
    const y = round1(((clientY - rect.top) / Math.max(1, rect.height)) * SKETCH_HEIGHT);
    const normalizedPressure = pointerType === "pen" && pressure > 0 ? clamp(pressure, 0.1, 1) : 0.55;
    return [clamp(x, 0, SKETCH_WIDTH), clamp(y, 0, SKETCH_HEIGHT), round2(normalizedPressure)];
}

/** 根据底纸与笔迹完整渲染涂鸦画布；橡皮擦只在墨迹层擦除，不破坏底纸。 */
export function renderSketchCanvas(
    canvas: HTMLCanvasElement,
    strokes: readonly SketchStroke[],
    background: SketchBackground,
    options?: SketchRenderOptions,
    inkCanvas?: HTMLCanvasElement,
) {
    const context = canvas.getContext("2d");
    if (!context) return;
    const width = canvas.width;
    const height = canvas.height;
    context.clearRect(0, 0, width, height);

    drawSketchBackground(context, width, height, background);

    if (options?.traceImage && options.traceOpacity && options.traceOpacity > 0) {
        drawContainedImage(context, options.traceImage, width, height, options.traceOpacity);
    }

    if (!strokes.length) return;
    const layer = inkCanvas ?? document.createElement("canvas");
    if (layer.width !== width) layer.width = width;
    if (layer.height !== height) layer.height = height;
    const inkContext = layer.getContext("2d");
    if (!inkContext) return;
    inkContext.clearRect(0, 0, width, height);
    const scaleX = width / SKETCH_WIDTH;
    const scaleY = height / SKETCH_HEIGHT;
    const scale = (scaleX + scaleY) / 2;
    for (const stroke of strokes) drawSketchStroke(inkContext, stroke, scaleX, scaleY, scale);
    context.drawImage(layer, 0, 0);
}

/** 导出高清 PNG Blob，供保存至图片存储并作为下游 AI 节点的参考图。 */
export async function exportSketchPngBlob(
    strokes: readonly SketchStroke[],
    background: SketchBackground,
    options?: SketchRenderOptions,
): Promise<Blob> {
    const canvas = document.createElement("canvas");
    canvas.width = SKETCH_WIDTH;
    canvas.height = SKETCH_HEIGHT;
    renderSketchCanvas(canvas, strokes, background, options);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (blob) return blob;
    const response = await fetch(canvas.toDataURL("image/png"));
    return response.blob();
}

function drawSketchBackground(context: CanvasRenderingContext2D, width: number, height: number, background: SketchBackground) {
    if (background === "transparent") return;
    if (background === "dark") {
        context.fillStyle = "#1c1917";
        context.fillRect(0, 0, width, height);
        return;
    }
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, width, height);
    if (background !== "grid") return;
    const step = 32 * (width / SKETCH_WIDTH);
    context.save();
    context.strokeStyle = "rgba(148, 163, 184, 0.24)";
    context.lineWidth = 1;
    context.beginPath();
    for (let x = step; x < width; x += step) {
        context.moveTo(x + 0.5, 0);
        context.lineTo(x + 0.5, height);
    }
    for (let y = step; y < height; y += step) {
        context.moveTo(0, y + 0.5);
        context.lineTo(width, y + 0.5);
    }
    context.stroke();
    context.restore();
}

function drawContainedImage(context: CanvasRenderingContext2D, image: HTMLImageElement, width: number, height: number, opacity: number) {
    const naturalWidth = image.naturalWidth || image.width;
    const naturalHeight = image.naturalHeight || image.height;
    if (!naturalWidth || !naturalHeight) return;
    const ratio = Math.min(width / naturalWidth, height / naturalHeight);
    const drawWidth = naturalWidth * ratio;
    const drawHeight = naturalHeight * ratio;
    const offsetX = (width - drawWidth) / 2;
    const offsetY = (height - drawHeight) / 2;
    context.save();
    context.globalAlpha = clamp(opacity, 0, 1);
    context.drawImage(image, offsetX, offsetY, drawWidth, drawHeight);
    context.restore();
}

function drawSketchStroke(
    context: CanvasRenderingContext2D,
    stroke: SketchStroke,
    scaleX: number,
    scaleY: number,
    scale: number,
) {
    const points = stroke.points;
    if (!points.length) return;
    context.save();
    context.lineCap = "round";
    context.lineJoin = "round";
    context.globalCompositeOperation = stroke.tool === "eraser" ? "destination-out" : "source-over";
    context.strokeStyle = stroke.tool === "eraser" ? "#000000" : stroke.color;
    context.fillStyle = stroke.tool === "eraser" ? "#000000" : stroke.color;

    if (points.length === 1) {
        const [x, y, pressure] = points[0];
        const radius = Math.max(0.8, (strokeWidthFor(stroke.size, pressure, stroke.tool) * scale) / 2);
        context.beginPath();
        context.arc(x * scaleX, y * scaleY, radius, 0, Math.PI * 2);
        context.fill();
        context.restore();
        return;
    }

    // 分段二次贝塞尔中点插值，兼顾压感粗细过渡与高速落笔顺滑度。
    let prevMidX = points[0][0] * scaleX;
    let prevMidY = points[0][1] * scaleY;
    for (let index = 1; index < points.length; index++) {
        const previous = points[index - 1];
        const current = points[index];
        const prevX = previous[0] * scaleX;
        const prevY = previous[1] * scaleY;
        const currX = current[0] * scaleX;
        const currY = current[1] * scaleY;
        const midX = index === points.length - 1 ? currX : (prevX + currX) / 2;
        const midY = index === points.length - 1 ? currY : (prevY + currY) / 2;
        const pressure = (previous[2] + current[2]) / 2;
        context.lineWidth = Math.max(1, strokeWidthFor(stroke.size, pressure, stroke.tool) * scale);
        context.beginPath();
        context.moveTo(prevMidX, prevMidY);
        context.quadraticCurveTo(prevX, prevY, midX, midY);
        context.stroke();
        prevMidX = midX;
        prevMidY = midY;
    }
    context.restore();
}

function strokeWidthFor(baseSize: number, pressure: number, tool: SketchStroke["tool"]) {
    if (tool === "eraser") return baseSize * 1.8;
    return baseSize * (0.45 + 1.0 * clamp(pressure, 0.1, 1));
}

function clamp(value: number, min: number, max: number) {
    return Math.min(max, Math.max(min, value));
}

function round1(value: number) {
    return Math.round(value * 10) / 10;
}

function round2(value: number) {
    return Math.round(value * 100) / 100;
}
