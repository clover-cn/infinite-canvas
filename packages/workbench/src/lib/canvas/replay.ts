import type { CanvasGraph, CanvasNodeData, SketchStroke } from "@infinite-canvas/shared/canvas/schema/canvas";
import { renderSketchCanvas, SKETCH_HEIGHT, SKETCH_WIDTH } from "@workbench/components/canvas/nodes/sketch-engine";
import type { CanvasBackgroundMode, CanvasTheme } from "../canvas-theme";
import { paintSheet, readPictures, workflow } from "./share-image";

// 从目标回溯，在汇合点去重；经过文本等节点继续寻找上游，环路只展示一次。
export function replaySteps(graph: CanvasGraph, targets: string[]) {
    const nodes = new Map(graph.nodes.map(node => [node.id, node]));
    const parents = new Map<string, string[]>();
    for (const edge of graph.connections) {
        if (!parents.has(edge.toNodeId)) parents.set(edge.toNodeId, []);
        parents.get(edge.toNodeId)!.push(edge.fromNodeId);
    }
    const visited = new Set<string>();
    const steps: CanvasNodeData[] = [];
    function visit(id: string) {
        const node = nodes.get(id);
        if (!node || visited.has(id)) return;
        visited.add(id);
        for (const parent of parents.get(id) ?? []) visit(parent);
        if (node.type === "image" || node.type === "sketch" || node.type === "video") steps.push(node);
    }
    if (!targets.length) graph.nodes.forEach(node => visit(node.id));
    else for (const node of graph.nodes) {
        if (targets.includes(node.id) || targets.includes(node.metadata?.groupId ?? "")) visit(node.id);
    }
    return steps;
}

function partialStrokes(strokes: SketchStroke[], progress: number) {
    let remaining = Math.ceil(strokes.reduce((sum, s) => sum + s.points.length, 0) * progress);
    const part = [];
    for (const stroke of strokes) {
        if (remaining <= 0) break;
        part.push(remaining >= stroke.points.length ? stroke : { ...stroke, points: stroke.points.slice(0, remaining) });
        remaining -= stroke.points.length;
    }
    return part;
}

export async function prepareReplay(graph: CanvasGraph, theme: CanvasTheme, mode: CanvasBackgroundMode, signal: AbortSignal) {
    const { pictures, contentId } = await readPictures(graph.nodes, signal);
    const steps = graph.nodes.filter(n => pictures.has(n.id));
    if (!steps.length) throw new Error("没有可回放的草图、图片或视频首帧。");
    const sheet = workflow({ nodes: steps.map(n => ({ ...n, title: "" })), connections: graph.connections }, pictures, theme, mode);
    const map = document.createElement("canvas");
    const scale = Math.min(1, 1200 / Math.max(sheet.width, sheet.height));
    await paintSheet(map, sheet, scale);
    signal.throwIfAborted();
    const background = map.getContext("2d")!.getImageData(0, 0, 1, 1).data;
    const sketch = document.createElement("canvas"), ink = document.createElement("canvas");
    sketch.width = SKETCH_WIDTH;
    sketch.height = SKETCH_HEIGHT;
    // 只解码当前镜头和下一镜头的原件，跳转时释放离开的图片。
    const originals = new Map<number, HTMLImageElement>();
    function release(i: number) {
        URL.revokeObjectURL(originals.get(i)!.src);
        originals.delete(i);
    }
    signal.addEventListener("abort", () => originals.forEach((_, i) => release(i)), { once: true });
    function draw(canvas: HTMLCanvasElement, position: number, tour: boolean) {
        if (signal.aborted) return;
        const i = Math.min(steps.length - 1, Math.floor(position));
        const node = steps[i], picture = pictures.get(node.id)!;
        for (const key of originals.keys()) if (key !== i && key !== i + 1) release(key);
        for (const key of [i, i + 1]) {
            const blob = pictures.get(steps[key]?.id)?.original;
            if (!blob || originals.has(key)) continue;
            const img = new Image();
            img.src = URL.createObjectURL(blob);
            originals.set(key, img);
        }
        const ctx = canvas.getContext("2d")!;
        const { width, height } = canvas;
        const t = position - i;
        const u = Math.min(1, t / .28);
        const blend = u * u * (3 - 2 * u);
        ctx.fillStyle = `rgb(${background[0]},${background[1]},${background[2]})`;
        ctx.fillRect(0, 0, width, height);
        if (tour && blend < 1) {
            const view = (n: CanvasNodeData) => ({
                x: n.position.x + n.width / 2 - sheet.left, y: n.position.y + n.height / 2 - sheet.top,
                k: Math.min(width / n.width, height / n.height),
            });
            const a = i ? view(steps[i - 1]) : { x: sheet.width / 2, y: sheet.height / 2, k: Math.min(width / sheet.width, height / sheet.height) };
            const b = view(node);
            const k = (a.k + (b.k - a.k) * blend) / (1 + 3 * Math.sin(blend * Math.PI));
            ctx.drawImage(map, width / 2 - (a.x + (b.x - a.x) * blend) * k, height / 2 - (a.y + (b.y - a.y) * blend) * k, map.width / scale * k, map.height / scale * k);
        }
        const strokes = node.metadata?.sketchStrokes;
        const photo = originals.get(i);
        let source: CanvasImageSource = photo?.naturalWidth ? photo : picture.preview;
        if (node.type === "sketch" && strokes?.length && t < .9) {
            renderSketchCanvas(sketch, partialStrokes(strokes, Math.max(0, (t - .12) / .78)), node.metadata?.sketchBackground ?? "white", undefined, ink);
            source = sketch;
        }
        const zoom = Math.min(width / picture.width, height / picture.height) * (.96 + .04 * t);
        const w = picture.width * zoom, h = picture.height * zoom;
        ctx.globalAlpha = tour ? blend : i ? Math.min(1, t * 8) : 1;
        ctx.drawImage(source, (width - w) / 2, (height - h) / 2, w, h);
        ctx.globalAlpha = 1;
    }
    return { steps, draw, contentId, signal };
}

export function recordReplay(canvas: HTMLCanvasElement, duration: number, frame: (fraction: number) => void, signal: AbortSignal) {
    return new Promise<Blob>((resolve, reject) => {
        signal.throwIfAborted();
        frame(0);
        const mimeType = ["video/mp4", "video/webm"].find(type => MediaRecorder.isTypeSupported(type));
        if (!mimeType) throw new Error("当前设备缺少视频编码器");
        const stream = canvas.captureStream(30);
        const chunks: Blob[] = [];
        let raf = 0;
        const cleanup = () => {
            cancelAnimationFrame(raf);
            stream.getTracks().forEach(track => track.stop());
            signal.removeEventListener("abort", cancel);
        };
        const cancel = () => { cleanup(); reject(signal.reason); };
        try {
            const recorder = new MediaRecorder(stream, { mimeType });
            recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
            recorder.onerror = () => { cleanup(); reject(new Error("编码失败")); };
            recorder.onstop = () => {
                cleanup();
                if (chunks.length) resolve(new Blob(chunks, { type: mimeType }));
                else reject(new Error("没有可用视频帧"));
            };
            signal.addEventListener("abort", cancel, { once: true });
            recorder.start();
            const start = performance.now();
            function tick() {
                try {
                    const p = Math.min(1, (performance.now() - start) / duration);
                    frame(p);
                    if (p < 1) raf = requestAnimationFrame(tick);
                    else recorder.stop();
                } catch (error) { cleanup(); reject(error); }
            }
            raf = requestAnimationFrame(tick);
        } catch (error) { cleanup(); reject(error); }
    });
}
