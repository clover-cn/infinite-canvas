import { layouts, sizes, visibleBubbles, type Book, type Bubble, type Panel } from "./book";
import { decode } from "./studio";

type Pen = CanvasRenderingContext2D;
export type FileReaderFn = (key: string) => Promise<Blob>;
export type Rect = { x: number; y: number; w: number; h: number };

export function png(canvas: HTMLCanvasElement) {
    return new Promise<Blob>((resolve, reject) => canvas.toBlob(file => file ? resolve(file) :
        reject(new Error("设备无法输出此尺寸，请改用分页导出。")), "image/png"));
}

function lines(ctx: Pen, text: string, width: number) {
    const result: string[] = [];
    for (const part of text.split("\n")) {
        let row = "";
        for (const c of part) {
            if (row && ctx.measureText(row + c).width > width) {
                result.push(row);
                row = "";
            }
            row += c;
        }
        result.push(row);
    }
    return result;
}

function lettering(ctx: Pen, b: Bubble): Rect {
    const { width, height } = ctx.canvas;
    const speech = b.shape === "对白";
    const pad = 24, tail = speech ? 27 : 0;
    const max = width * (speech ? 0.73 : 0.93) - pad * 2;
    let font = b.size;
    let rows: string[];
    do {
        ctx.font = '600 ' + font + 'px "Microsoft YaHei", "PingFang SC", sans-serif';
        rows = lines(ctx, b.text, max);
        if (rows.length * font * 1.3 + 2 * pad + tail < height - 20 || font <= 1) break;
        font--;
    } while (true);
    const scale = Math.min(1, (height - 20 - 2 * pad - tail) / (rows.length * font * 1.3));
    const line = font * 1.3 * scale;
    const h = rows.length * line + pad * 2;
    const w = Math.max(...rows.map(row => ctx.measureText(row).width), 48) + pad * 2;
    const x = Math.max(10, Math.min(width - w - 10, b.x * width - w / 2));
    const y = Math.max(10, Math.min(height - h - tail - 10, b.y * height - h / 2));
    ctx.save();
    ctx.fillStyle = speech ? "#ffffff" : "#fff1c4";
    ctx.lineWidth = 5;
    ctx.strokeStyle = "#241d1b";
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, speech ? 36 : 4);
    ctx.fill();
    ctx.stroke();
    if (speech) {
        ctx.beginPath();
        ctx.moveTo(x + w / 2 - 12, y + h);
        ctx.lineTo(x + w / 2 - 23, y + h + tail);
        ctx.lineTo(x + w / 2 + 13, y + h);
        ctx.fill();
        ctx.stroke();
        ctx.fillRect(x + w / 2 - 11, y + h - 3, 23, 6);
    }
    ctx.fillStyle = "#241d1b";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.translate(x + w / 2, y + pad);
    ctx.scale(1, scale);
    rows.forEach((row, i) => ctx.fillText(row, 0, (i + 0.5) * font * 1.3));
    ctx.restore();
    return { x, y, w, h };
}

export function paint(canvas: HTMLCanvasElement, image: HTMLImageElement | undefined, bubbles: Bubble[]) {
    const { width, height } = canvas;
    const pen = canvas.getContext("2d")!;
    pen.fillStyle = "#fffdf8";
    pen.fillRect(0, 0, width, height);
    if (image) {
        const scale = Math.min(width / image.naturalWidth, height / image.naturalHeight);
        const w = image.naturalWidth * scale, h = image.naturalHeight * scale;
        pen.drawImage(image, (width - w) / 2, (height - h) / 2, w, h);
    }
    return bubbles.map(b => b.text.trim() ? lettering(pen, b) : null);
}

export function surface(w: number, h: number) {
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    if (!canvas.getContext("2d")) throw new Error("无法创建画布，请使用分页导出。");
    return canvas;
}

export async function sheet(book: Book, panels: Panel[], read: FileReaderFn, signal: AbortSignal, single = false) {
    const [cols] = layouts[book.layout];
    const columns = single ? 1 : cols;
    const [w, h] = sizes[book.size];
    const gap = 24;
    const canvas = surface(columns * (w + gap) + gap, Math.ceil(panels.length / columns) * (h + gap) + gap);
    const pen = canvas.getContext("2d")!;
    pen.fillStyle = "#fffdf8";
    pen.fillRect(0, 0, canvas.width, canvas.height);
    const tile = surface(w, h);
    for (const [i, p] of panels.entries()) {
        signal.throwIfAborted();
        const key = p.image || p.sketch;
        paint(tile, key ? await decode(await read(key)) : undefined, visibleBubbles(book, p));
        const x = gap + i % columns * (w + gap), y = gap + Math.floor(i / columns) * (h + gap);
        pen.drawImage(tile, x, y);
        pen.lineWidth = 5;
        pen.strokeStyle = "#241d1b";
        pen.strokeRect(x, y, w, h);
    }
    return canvas;
}
