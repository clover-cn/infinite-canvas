import { useEffect, useMemo, useRef, useState } from "react";
import { Download, LoaderCircle } from "lucide-react";
import { toast } from "sonner";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { canvasThemes, type CanvasBackgroundMode } from "@workbench/lib/canvas-theme";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import { collage, paintSheet, readPictures, workflow, type SheetLayout } from "@workbench/lib/canvas/share-image";
import { pngBlob } from "@workbench/lib/canvas/canvas-image-data";
import { generatedExportMessage, saveMediaDownload } from "@workbench/services/save-download";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { workbenchMessageOptions } from "../ui/sonner";
import { CanvasDialog } from "./canvas-dialog";
import { compareItems } from "./compare-items";

type Mode = SheetLayout | "selection";
const choices = [["workflow", "整张画布"], ["selection", "当前选区"], ["grid", "宫格"], ["row", "横向对比"], ["column", "竖向分镜"]] as const;
type Sources = Awaited<ReturnType<typeof readPictures>>;

export default function ShareImageDialog({ session, selection, mode, close }: {
    session: CanvasSession; selection: boolean; mode: CanvasBackgroundMode; close: () => void;
}) {
    const theme = canvasThemes[useThemeStore(state => state.theme)];
    const [graph] = useState(session.getSnapshot);
    const { selected, images } = useMemo(() => {
        const ids = new Set(graph.selection.nodeIds);
        const selected = graph.nodes.filter(n => ids.has(n.id) || (n.metadata?.groupId && ids.has(n.metadata.groupId)));
        const images = selected.filter(n => compareItems([n], false).length)
            .sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x);
        return { selected, images };
    }, [graph]);
    const [layout, setLayout] = useState<Mode>(selection ? images.length > 1 ? "grid" : "selection" : "workflow");
    const [gap, setGap] = useState(32);
    const [radius, setRadius] = useState(24);
    const [background, setBackground] = useState("#f4f2ed");
    const [caption, setCaption] = useState(false);
    const [labels, setLabels] = useState(() => images.map(n => n.title));
    const [resolution, setResolution] = useState("1");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [loaded, setLoaded] = useState<{ nodes: typeof images; sources: Sources; signal: AbortSignal }>();
    const preview = useRef<HTMLCanvasElement>(null);
    const nodes = layout === "workflow" ? graph.nodes : layout === "selection" ? selected : images;
    useEffect(() => {
        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, session.signal]);
        setError("");
        setLoaded(undefined);
        void readPictures(nodes, signal).then(sources => {
            if (!signal.aborted) setLoaded({ nodes, sources, signal });
        }).catch(() => {
            if (!signal.aborted) setError("部分图片或视频无法读取，请检查素材或改选其他节点。");
            controller.abort();
        });
        return () => controller.abort();
    }, [nodes, session]);
    const sheet = useMemo(() => {
        if (loaded?.nodes !== nodes) return;
        const { pictures } = loaded.sources;
        return layout === "selection" || layout === "workflow"
            ? workflow({ nodes, connections: graph.connections }, pictures, theme, mode)
            : collage(nodes, pictures, layout, gap, radius, background, caption ? labels : undefined);
    }, [loaded, nodes, layout, graph, theme, mode, gap, radius, background, caption, labels]);
    useEffect(() => {
        if (!sheet || !preview.current) return;
        void paintSheet(preview.current, sheet, Math.min(1, 1200 / Math.max(sheet.width, sheet.height)))
            .catch(() => setError("无法绘制预览，请检查布局和尺寸。"));
    }, [sheet]);
    const scale = Number(resolution) * (nodes === images ? 1 : 2);
    async function download() {
        if (!sheet || !loaded || busy) return;
        const { signal, sources } = loaded;
        setBusy(true);
        setError("");
        try {
            const canvas = document.createElement("canvas");
            await paintSheet(canvas, sheet, scale, signal);
            const saved = await saveMediaDownload("images", undefined, () => pngBlob(canvas), nodes === images ? "拼图.png" : "画布工作流.png", signal, { kind: "image", contentId: sources.contentId });
            if (signal.aborted) return;
            if (saved) toast.success("文件已保存到「下载／星序画布」。", workbenchMessageOptions.success);
            close();
        } catch (reason) {
            if (!signal.aborted) setError(generatedExportMessage(reason, "导出失败，请减小倍率或缩小选区后重试。"));
        } finally { if (!signal.aborted) setBusy(false); }
    }
    return <CanvasDialog title="导出分享图" open width={840} onClose={close}>
        <fieldset disabled={busy} className="min-w-0 text-sm">
            <div className="mb-3 flex flex-wrap gap-1">
                {choices.map(([key, label]) => {
                    if (key === "selection" ? !selected.length : key !== "workflow" && images.length < 2) return null;
                    return <button key={key} type="button" aria-pressed={layout === key} onClick={() => setLayout(key)}
                        className="rounded-lg px-3 py-2 hover:bg-black/5 dark:hover:bg-white/10" style={{ background: layout === key ? theme.toolbar.activeBg : undefined }}>{label}</button>;
                })}
            </div>
            <div className="grid gap-5 sm:grid-cols-[minmax(0,1fr)_12rem]">
                <div className="grid h-[32dvh] min-w-0 place-items-center rounded-xl border p-3 sm:h-[48dvh]" style={{ borderColor: theme.toolbar.border }}>
                    <canvas ref={preview} hidden={!sheet} aria-label="分享图预览" onContextMenu={event => event.preventDefault()} className="max-h-[calc(32dvh_-_28px)] max-w-full object-contain sm:max-h-[calc(48dvh_-_28px)]" />
                    {!sheet && !error && <span role="status">正在读取素材…</span>}
                </div>
                <div className="flex min-w-0 flex-col gap-3">
                    {nodes === images ? <>
                        <p className="text-xs opacity-65">共 {images.length} 张主图，按从上到下、从左到右排列。</p>
                        {([["间距", gap, setGap], ["圆角", radius, setRadius]] as const).map(([title, value, change]) =>
                            <label key={title} className="flex items-center justify-between gap-3">{title}
                                <Input type="number" className="w-24" value={value} min={0} onChange={e => change(Math.max(0, Number(e.target.value)))} />
                            </label>)}
                        <label className="flex items-center justify-between">底色<input className="h-8 w-12 cursor-pointer bg-transparent" type="color" value={background} onChange={e => setBackground(e.target.value)} /></label>
                        <label className="flex items-center gap-2"><input type="checkbox" checked={caption} onChange={e => setCaption(e.target.checked)} />添加标注</label>
                        {caption && <div className="thin-scrollbar grid max-h-36 gap-1 overflow-auto p-1">
                            {labels.map((label, i) => <Input key={images[i].id} aria-label={"第 " + (i + 1) + " 张标注"} value={label} onChange={e => setLabels(labels.map((v, j) => i === j ? e.target.value : v))} />)}
                        </div>}
                    </> : <p className="text-sm leading-relaxed opacity-70">包含 {nodes.length} 个节点、内部连线和当前底纸。视频显示首帧，音频与插件节点显示标题。仅导出节点内容，隐藏编辑工具。</p>}
                    <label className="mt-auto flex items-center justify-between gap-3">输出倍率<Input className="w-24" type="number" step="any" value={resolution} onChange={e => setResolution(e.target.value)} /></label>
                    <span className="text-right text-xs tabular-nums opacity-65">{sheet && scale > 0 && Math.ceil(sheet.width * scale) + " × " + Math.ceil(sheet.height * scale) + " px"}</span>
                    <Button variant="ghost" disabled={!sheet || !(scale > 0)} onClick={() => void download()}>
                        {busy ? <LoaderCircle className="size-4 animate-spin" /> : <Download className="size-4" />}下载 PNG
                    </Button>
                </div>
            </div>
        </fieldset>
        {error && <p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}
    </CanvasDialog>;
}
