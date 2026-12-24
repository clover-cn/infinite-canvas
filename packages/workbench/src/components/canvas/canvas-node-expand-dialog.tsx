import { useRef, useState, type PointerEvent } from "react";
import { Expand, LoaderCircle, RotateCcw } from "lucide-react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { Textarea } from "@infinite-canvas/plugin-sdk/ui/textarea";
import { getPluginErrorMessage, PluginError } from "@infinite-canvas/shared/plugins";
import { hostActions } from "@workbench/lib/canvas/host-actions";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { imageReferenceLabel } from "@workbench/lib/image-reference-prompt";
import { mediaRatioOptions, parsePixelSize } from "@workbench/lib/media-size";
import { resolveRequestSize } from "@workbench/services/api/image";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { CanvasDialog } from "./canvas-dialog";
import type { ImageNodeEditorProps } from "./use-image-node-edits";

const edges = [
    ["left", "左", "left-0 top-1/2"], ["right", "右", "left-full top-1/2"],
    ["top", "上", "left-1/2 top-0"], ["bottom", "下", "left-1/2 top-full"],
] as const;
type Edge = typeof edges[number][0];
const empty = { left: 0, right: 0, top: 0, bottom: 0 };

export function CanvasNodeExpandDialog({ nodeId, scope, image, dataUrl, open, onClose, loadingPreview, onLoadPreview }: ImageNodeEditorProps) {
    const theme = canvasThemes[useThemeStore(state => state.theme)];
    const [pad, setPad] = useState(empty);
    const [prompt, setPrompt] = useState("");
    const [ready, setReady] = useState("");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const photo = useRef<HTMLImageElement>(null);
    const drag = useRef<{ id: number; edge: Edge; start: number; scale: number; value: number } | null>(null);
    const w = image?.width || 1, h = image?.height || 1;
    const width = w + pad.left + pad.right, height = h + pad.top + pad.bottom;
    const preset = mediaRatioOptions.find(r => r.width && Math.abs(width - height * r.width / r.height) < 1);
    const ratio = preset?.value ?? width + ":" + height;
    let issue = "", size = "";
    try { size = resolveRequestSize(ratio) ?? ""; }
    catch (e) { issue = (e as Error).message; }

    function center(x: number, y: number) {
        const dx = Math.max(0, Math.round(h * x / y - w));
        const dy = Math.max(0, Math.round(w * y / x - h));
        setPad({ left: Math.floor(dx / 2), right: Math.ceil(dx / 2), top: Math.floor(dy / 2), bottom: Math.ceil(dy / 2) });
    }

    function change(edge: Edge, value: number) {
        setPad(old => ({ ...old, [edge]: Math.max(0, Math.round(value) || 0) }));
        setError("");
    }

    function start(e: PointerEvent<HTMLButtonElement>, edge: Edge, horizontal: boolean) {
        if (!photo.current) return;
        const rect = photo.current.getBoundingClientRect();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { id: e.pointerId, edge, start: horizontal ? e.clientX : e.clientY, scale: horizontal ? w / rect.width : h / rect.height, value: pad[edge] };
    }

    async function submit(generate: boolean) {
        const pixels = parsePixelSize(size);
        if (!pixels || !photo.current || busy) return;
        setBusy(true);
        setError("");
        try {
            const guide = document.createElement("canvas");
            guide.width = pixels.width;
            guide.height = pixels.height;
            const ctx = guide.getContext("2d")!;
            ctx.fillStyle = "#2563eb";
            ctx.fillRect(0, 0, guide.width, guide.height);
            ctx.drawImage(photo.current, pad.left / width * guide.width, pad.top / height * guide.height, w / width * guide.width, h / height * guide.height);
            const margins = edges.map(([edge, label]) => label + Math.round(pad[edge] / (edge === "left" || edge === "right" ? width : height) * 100) + "%").join("、");
            const instruction = `向外扩图。${imageReferenceLabel(0)}为原图，${imageReferenceLabel(1)}规定最终构图。按构图中原图的位置和比例保留原有内容，向外延展到蓝色边缘区域（占成片宽或高的比例为${margins}）。延续透视、材质和光线，衔接自然，不保留标记或边框。输出完整画面。${prompt.trim()}`;
            await hostActions.nodeExpandImage({ nodeId, ratio, guide: guide.toDataURL(), prompt: instruction, generate }, scope.signal);
            onClose();
        } catch (e) {
            if (!scope.signal.aborted) setError(e instanceof PluginError ? getPluginErrorMessage(e) : "无法准备扩图，请重新加载原图。");
        } finally { setBusy(false); }
    }

    return <CanvasDialog title="AI 扩图" open={open} onClose={onClose} width={900}>
        <fieldset disabled={busy} className="grid min-w-0 gap-5 text-sm md:grid-cols-[1fr_280px]">
            <div className="grid min-h-64 place-items-center rounded-lg p-7 [container-type:size] h-[42dvh] md:h-auto" style={{ background: theme.canvas.background }}>
                {!dataUrl || !image || ready === "failed:" + dataUrl ? <Button variant="ghost" disabled={loadingPreview} onClick={onLoadPreview}>
                    {loadingPreview ? "正在加载…" : "加载图片预览"}
                </Button> : <div className="relative border border-dashed" style={{
                    width: `min(100cqw, ${100 * width / height}cqh)`, aspectRatio: width / height, borderColor: theme.node.activeStroke,
                    background: `repeating-linear-gradient(135deg, transparent 0 6px, ${theme.canvas.line} 6px 8px)`,
                }}>
                    <img ref={photo} src={dataUrl} draggable={false} alt="扩图构图预览" onLoad={() => setReady(dataUrl)} onError={() => setReady("failed:" + dataUrl)}
                        className="absolute select-none" style={{ width: w / width * 100 + "%", height: h / height * 100 + "%", left: pad.left / width * 100 + "%", top: pad.top / height * 100 + "%" }} />
                    {edges.map(([edge, label, position]) => {
                        const horizontal = edge === "left" || edge === "right";
                        const sign = edge === "left" || edge === "top" ? -1 : 1;
                        return <button key={edge} aria-label={"向" + label + "扩展"} title="拖动调整，方向键微调" type="button"
                            className={`absolute grid size-10 -translate-x-1/2 -translate-y-1/2 touch-none place-items-center ${position} ${horizontal ? "cursor-ew-resize" : "cursor-ns-resize"}`}
                            onPointerDown={e => start(e, edge, horizontal)} onLostPointerCapture={() => { drag.current = null; }}
                            onKeyDown={e => {
                                const delta = ({ ArrowLeft: -1, ArrowRight: 1, ArrowDown: 1, ArrowUp: -1 } as Record<string, number>)[e.key];
                                if (delta) { e.preventDefault(); change(edge, pad[edge] + delta * sign); }
                            }}
                            onPointerMove={e => {
                                const d = drag.current;
                                if (d?.id === e.pointerId && d.edge === edge) change(edge, d.value + sign * ((horizontal ? e.clientX : e.clientY) - d.start) * d.scale);
                            }}>
                            <span className={horizontal ? "h-7 w-1.5 rounded" : "h-1.5 w-7 rounded"} style={{ background: theme.node.activeStroke, outline: "2px solid " + theme.node.panel }} />
                        </button>;
                    })}
                </div>}
            </div>
            <div className="space-y-3">
                <div className="flex items-center justify-between">拖动边缘或选目标比例
                    <Button size="sm" variant="ghost" onClick={() => { setPad(empty); setError(""); }}><RotateCcw />重置</Button>
                </div>
                <div className="flex flex-wrap gap-1">{mediaRatioOptions.filter(r => r.width).map(r =>
                    <Button variant="ghost" size="sm" key={r.value} disabled={!image} aria-pressed={preset === r}
                        style={{ background: preset === r ? theme.toolbar.activeBg : undefined }} onClick={() => { center(r.width, r.height); setError(""); }}>{r.value}</Button>)}</div>
                <div className="grid grid-cols-2 gap-2">{edges.map(([key, label]) =>
                    <label key={key} className="flex items-center gap-2">{label}<Input type="number" min={0} value={pad[key]} onChange={e => change(key, e.target.valueAsNumber)} /></label>)}</div>
                <p className="text-xs text-muted-foreground">按原图像素设置扩展量。{issue || (size && "请求尺寸 " + size + "，实际结果由模型决定。")}</p>
                <Textarea aria-label="扩图要求" placeholder="例如，右侧延伸出河流和木桥。留空自然延展。" value={prompt} onChange={e => setPrompt(e.target.value)} />
                <p className="text-xs text-muted-foreground">保留原节点，另建构图和结果节点。模型可能改动原图细节。</p>
                {error && <p role="alert" className="text-destructive">{error}</p>}
                <div className="flex justify-end gap-1">{[false, true].map(generate =>
                    <Button key={String(generate)} variant="ghost" disabled={!dataUrl || ready !== dataUrl || !image || !!issue || width === w && height === h} onClick={() => submit(generate)}>
                        {generate && (busy ? <LoaderCircle className="animate-spin" /> : <Expand />)}{generate ? "生成 1 张" : "先放到画布"}</Button>)}</div>
            </div>
        </fieldset>
    </CanvasDialog>;
}
