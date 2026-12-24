import type { PluginContext } from "@infinite-canvas/plugin-sdk";
import { zipSync } from "fflate";
import { PDFDocument } from "pdf-lib";
import { pages, type Book } from "./book";
import { png, sheet, type FileReaderFn } from "./render";

export async function pdf(images: AsyncIterable<Blob>) {
    const doc = await PDFDocument.create();
    for await (const image of images) {
        const item = await doc.embedPng(await image.arrayBuffer());
        const page = doc.addPage([item.width, item.height]);
        page.drawImage(item, { x: 0, y: 0, width: item.width, height: item.height });
    }
    return new Blob([new Uint8Array(await doc.save())], { type: "application/pdf" });
}

export function videoFormat() {
    if (typeof MediaRecorder === "undefined" || typeof AudioContext === "undefined" || !HTMLCanvasElement.prototype.captureStream) return "";
    return ["video/mp4", "video/webm"].find(type => MediaRecorder.isTypeSupported(type)) ?? "";
}

async function movie(book: Book, read: FileReaderFn, signal: AbortSignal, report: (s: string) => void) {
    const type = videoFormat();
    if (!type) throw new Error("当前设备不支持有声视频合成。");
    const audio = new AudioContext();
    let stream: MediaStream | undefined;
    let recorder: MediaRecorder | undefined;
    try {
        await audio.resume();
        const dest = audio.createMediaStreamDestination();
        const frames = [];
        for (const [i, p] of book.panels.entries()) {
            signal.throwIfAborted();
            report("准备第 " + (i + 1) + " 格音画");
            const canvas = await sheet(book, [p], read, signal, true);
            const buffer = await audio.decodeAudioData(await (await read(p.audio)).arrayBuffer()).catch(() => {
                throw new Error("第 " + (i + 1) + " 格音频无法解码，请更换音频。");
            });
            frames.push({ canvas, buffer });
        }
        signal.throwIfAborted();
        const target = frames[0].canvas;
        const ctx = target.getContext("2d")!;
        stream = target.captureStream();
        dest.stream.getAudioTracks().forEach(track => stream!.addTrack(track));
        recorder = new MediaRecorder(stream, { mimeType: type });
        const chunks: Blob[] = [];
        const recording = recorder;
        await new Promise<void>((resolve, reject) => {
            let index = 0;
            recording.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
            recording.onerror = () => reject(new Error("视频编码失败，请更换浏览器。"));
            recording.onstop = () => index === frames.length ? resolve() : reject(new Error("视频录制中断。"));
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            function next() {
                if (signal.aborted || recording.state === "inactive") return;
                if (index === frames.length) { recording.stop(); return; }
                const { canvas, buffer } = frames[index++];
                report("正在合成 " + index + " / " + frames.length + "，请保持页面在前台");
                ctx.drawImage(canvas, 0, 0);
                const source = audio.createBufferSource();
                source.buffer = buffer;
                source.connect(dest);
                source.onended = next;
                source.start();
            }
            recording.start();
            next();
        });
        if (!chunks.length) throw new Error("设备未输出视频。");
        return new Blob(chunks, { type });
    } finally {
        if (recorder?.state === "recording") recorder.stop();
        stream?.getTracks().forEach(t => t.stop());
        await audio.close();
    }
}

export type Format = "长图" | "分页" | "PDF" | "有声绘本" | number;

export async function publish(ctx: PluginContext, book: Book, read: FileReaderFn, format: Format, signal: AbortSignal, report: (s: string) => void) {
    const name = book.title.replace(/[\\/:*?"<>|]/g, "_").trim() || "绘本";
    const list = pages(book);
    async function* render() {
        for (const [i, page] of list.entries()) {
            report("排版第 " + (i + 1) + " 页");
            yield await png(await sheet(book, page, read, signal));
        }
    }
    let blob: Blob, suffix: string;
    if (format === "有声绘本") {
        blob = await movie(book, read, signal, report);
        suffix = blob.type === "video/mp4" ? ".mp4" : ".webm";
    } else if (format === "PDF") {
        blob = await pdf(render());
        suffix = ".pdf";
    } else if (format === "分页") {
        const files: Record<string, Uint8Array> = {};
        let i = 0;
        for await (const page of render()) files[String(++i).padStart(3, "0") + ".png"] = new Uint8Array(await page.arrayBuffer());
        blob = new Blob([new Uint8Array(zipSync(files, { level: 0 }))], { type: "application/zip" });
        suffix = ".zip";
    } else {
        const single = typeof format === "number";
        blob = await png(await sheet(book, single ? list[format] : book.panels, read, signal));
        suffix = single ? "-" + (format + 1) + ".png" : "-长图.png";
    }
    signal.throwIfAborted();
    if (ctx.images.saveGenerated) return ctx.images.saveGenerated(blob, name + suffix);
    const a = document.createElement("a");
    a.download = name + suffix;
    a.href = URL.createObjectURL(blob);
    a.click();
    requestAnimationFrame(() => URL.revokeObjectURL(a.href));
}
