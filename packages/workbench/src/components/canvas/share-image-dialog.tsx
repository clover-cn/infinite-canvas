import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Download, Images, Layers, LoaderCircle } from "lucide-react";
import { toast } from "sonner";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Switch } from "@infinite-canvas/plugin-sdk/ui/switch";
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
const scalePresets = ["0.5", "1", "1.5", "2"] as const;
const bgPresets = [
    { value: "#f4f2ed", label: "暖米" },
    { value: "#ffffff", label: "纯白" },
    { value: "#e7e5df", label: "浅灰" },
    { value: "#181715", label: "深炭" },
] as const;
const bgModeLabels: Record<CanvasBackgroundMode, string> = { dots: "点阵底纸", lines: "网格底纸", blank: "纯色背景" };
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
    const isCollage = nodes === images;
    const availableChoices = useMemo(
        () => choices.filter(([key]) => key === "selection" ? selected.length > 0 : key === "workflow" || images.length >= 2),
        [selected.length, images.length],
    );
    const connectionCount = useMemo(() => {
        if (isCollage) return 0;
        const nodeIds = new Set(nodes.map(n => n.id));
        return graph.connections.filter(edge => nodeIds.has(edge.fromNodeId) && nodeIds.has(edge.toNodeId)).length;
    }, [isCollage, nodes, graph.connections]);
    const currentLabel = choices.find(([key]) => key === layout)?.[1] ?? "整张画布";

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
    const scale = Number(resolution) * (isCollage ? 1 : 2);
    const dimensionsText = sheet && scale > 0
        ? `${Math.ceil(sheet.width * scale)} × ${Math.ceil(sheet.height * scale)} px`
        : "—";

    async function download() {
        if (!sheet || !loaded || busy) return;
        const { signal, sources } = loaded;
        setBusy(true);
        setError("");
        try {
            const canvas = document.createElement("canvas");
            await paintSheet(canvas, sheet, scale, signal);
            const saved = await saveMediaDownload("images", undefined, () => pngBlob(canvas), isCollage ? "拼图.png" : "画布工作流.png", signal, { kind: "image", contentId: sources.contentId });
            if (signal.aborted) return;
            if (saved) toast.success("文件已保存到「下载／星序画布」。", workbenchMessageOptions.success);
            close();
        } catch (reason) {
            if (!signal.aborted) setError(generatedExportMessage(reason, "导出失败，请减小倍率或缩小选区后重试。"));
        } finally { if (!signal.aborted) setBusy(false); }
    }

    return <CanvasDialog title="导出分享图" open width={900} onClose={close}>
        <fieldset disabled={busy} className="min-w-0 text-sm">
            {/* 存在多种导出模式时展示分段切换栏，单一模式直接收敛到右侧参数卡头部 */}
            {availableChoices.length > 1 && (
                <div
                    role="group"
                    aria-label="导出模式"
                    className="mb-4 inline-flex max-w-full flex-wrap gap-1 rounded-xl border p-1"
                    style={{ borderColor: theme.toolbar.border, background: `color-mix(in srgb, ${theme.node.fill} 55%, transparent)` }}
                >
                    {availableChoices.map(([key, label]) => {
                        const active = layout === key;
                        return (
                            <button
                                key={key}
                                type="button"
                                aria-pressed={active}
                                onClick={() => setLayout(key)}
                                className="rounded-lg px-3 py-1.5 text-xs font-medium transition-all hover:bg-black/5 dark:hover:bg-white/10"
                                style={{
                                    background: active ? theme.toolbar.activeBg : undefined,
                                    color: active ? theme.toolbar.activeText : theme.node.muted,
                                }}
                            >
                                {label}
                            </button>
                        );
                    })}
                </div>
            )}

            <div className="mt-1 grid gap-4 sm:grid-cols-[minmax(0,1fr)_272px] sm:items-stretch">
                {/* 左侧柔和底色预览舞台 */}
                <div
                    className="relative grid h-[34dvh] min-w-0 place-items-center overflow-hidden rounded-2xl border p-4 sm:h-[54dvh] sm:p-6"
                    style={{
                        borderColor: theme.toolbar.border,
                        background: `color-mix(in srgb, ${theme.node.fill} 52%, transparent)`,
                    }}
                >
                    <canvas
                        ref={preview}
                        hidden={!sheet}
                        aria-label="分享图预览"
                        onContextMenu={event => event.preventDefault()}
                        className="max-h-[calc(34dvh_-_32px)] max-w-full rounded-lg object-contain shadow-md sm:max-h-[calc(54dvh_-_48px)]"
                    />
                    {!sheet && !error && (
                        <div role="status" className="flex items-center gap-2 text-xs" style={{ color: theme.node.muted }}>
                            <LoaderCircle className="size-4 animate-spin" />
                            <span>正在读取素材…</span>
                        </div>
                    )}
                </div>

                {/* 右侧参数与导出操作卡片 */}
                <div
                    className="flex min-w-0 flex-col justify-between gap-4 rounded-2xl border p-4"
                    style={{
                        borderColor: theme.toolbar.border,
                        background: `color-mix(in srgb, ${theme.node.panel} 72%, transparent)`,
                    }}
                >
                    <div className="flex min-w-0 flex-col gap-4">
                        {/* 导出范围摘要 */}
                        <div className="flex items-start justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-2">
                                <span
                                    className="grid size-8 shrink-0 place-items-center rounded-xl border"
                                    style={{ borderColor: theme.toolbar.border, color: theme.node.text }}
                                >
                                    {isCollage ? <Images className="size-4" /> : <Layers className="size-4" />}
                                </span>
                                <div className="min-w-0">
                                    <div className="truncate text-sm font-semibold" style={{ color: theme.node.text }}>{currentLabel}</div>
                                    <div className="text-xs tabular-nums" style={{ color: theme.node.muted }}>
                                        {isCollage ? `共 ${images.length} 张主图` : `${nodes.length} 个节点 · ${connectionCount} 条连线`}
                                    </div>
                                </div>
                            </div>
                            <span
                                className="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium"
                                style={{ background: theme.toolbar.activeBg, color: theme.node.text }}
                            >
                                PNG
                            </span>
                        </div>

                        {isCollage ? (
                            <div className="flex flex-col gap-3.5 border-t pt-3.5" style={{ borderColor: theme.toolbar.border }}>
                                <p className="text-xs leading-relaxed" style={{ color: theme.node.muted }}>
                                    按从上到下、从左到右自动排列。
                                </p>
                                <div className="grid grid-cols-2 gap-2.5">
                                    {([["间距", gap, setGap], ["圆角", radius, setRadius]] as const).map(([title, value, change]) => (
                                        <label key={title} className="flex flex-col gap-1.5 text-xs font-medium" style={{ color: theme.node.text }}>
                                            <span>{title} (px)</span>
                                            <Input
                                                type="number"
                                                className="h-9 rounded-lg tabular-nums"
                                                value={value}
                                                min={0}
                                                onChange={e => change(Math.max(0, Number(e.target.value)))}
                                            />
                                        </label>
                                    ))}
                                </div>

                                <div className="flex flex-col gap-1.5">
                                    <span className="text-xs font-medium" style={{ color: theme.node.text }}>画布底色</span>
                                    <div className="flex flex-wrap items-center gap-1.5">
                                        {bgPresets.map(preset => {
                                            const active = background.toLowerCase() === preset.value;
                                            return (
                                                <button
                                                    key={preset.value}
                                                    type="button"
                                                    title={preset.label}
                                                    aria-label={`底色 ${preset.label}`}
                                                    aria-pressed={active}
                                                    onClick={() => setBackground(preset.value)}
                                                    className="size-6 rounded-full border transition-transform hover:scale-105"
                                                    style={{
                                                        background: preset.value,
                                                        borderColor: active ? theme.node.activeStroke : theme.toolbar.border,
                                                        boxShadow: active ? `0 0 0 1px ${theme.node.activeStroke}` : undefined,
                                                    }}
                                                />
                                            );
                                        })}
                                        <label
                                            className="ml-auto flex h-7 cursor-pointer items-center gap-1.5 rounded-lg border px-2 text-[11px] font-mono"
                                            style={{ borderColor: theme.toolbar.border, color: theme.node.muted }}
                                            title="自定义底色"
                                        >
                                            <input
                                                type="color"
                                                value={background}
                                                onChange={e => setBackground(e.target.value)}
                                                className="size-4 cursor-pointer rounded border-0 bg-transparent p-0"
                                            />
                                            <span>{background.toUpperCase()}</span>
                                        </label>
                                    </div>
                                </div>

                                <label className="flex cursor-pointer items-center justify-between gap-2 text-xs font-medium" style={{ color: theme.node.text }}>
                                    <span>添加图片标注</span>
                                    <Switch size="sm" checked={caption} onCheckedChange={setCaption} />
                                </label>
                                {caption && (
                                    <div className="thin-scrollbar grid max-h-36 gap-1.5 overflow-auto pr-0.5">
                                        {labels.map((label, i) => (
                                            <div key={images[i].id} className="flex items-center gap-1.5">
                                                <span className="w-5 shrink-0 text-center text-[11px] font-mono tabular-nums" style={{ color: theme.node.muted }}>
                                                    {String(i + 1).padStart(2, "0")}
                                                </span>
                                                <Input
                                                    className="h-8 rounded-lg text-xs"
                                                    aria-label={"第 " + (i + 1) + " 张标注"}
                                                    value={label}
                                                    onChange={e => setLabels(labels.map((v, j) => i === j ? e.target.value : v))}
                                                />
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </div>
                        ) : (
                            <div className="flex flex-col gap-2.5 border-t pt-3.5" style={{ borderColor: theme.toolbar.border }}>
                                <span className="text-xs font-medium" style={{ color: theme.node.text }}>导出内容</span>
                                <ul className="space-y-2 text-xs" style={{ color: theme.node.muted }}>
                                    {[`${nodes.length} 个画布节点与内部连线`, `保留当前${bgModeLabels[mode]}`, "视频显示首帧，音频与插件显示标题", "自动隐藏编辑工具栏与选中框"].map(item => (
                                        <li key={item} className="flex items-center gap-2">
                                            <Check className="size-3.5 shrink-0" style={{ color: theme.node.text }} />
                                            <span>{item}</span>
                                        </li>
                                    ))}
                                </ul>
                            </div>
                        )}
                    </div>

                    {/* 底部倍率与主下载按钮 */}
                    <div className="flex flex-col gap-3 border-t pt-3.5" style={{ borderColor: theme.toolbar.border }}>
                        <div className="flex flex-col gap-2">
                            <div className="flex items-center justify-between gap-2 text-xs">
                                <span className="font-medium" style={{ color: theme.node.text }}>输出倍率</span>
                                <span className="font-mono tabular-nums" style={{ color: theme.node.muted }}>{dimensionsText}</span>
                            </div>
                            <div className="flex items-center gap-1.5">
                                <div
                                    className="grid flex-1 grid-cols-4 gap-0.5 rounded-lg border p-0.5"
                                    style={{ borderColor: theme.toolbar.border, background: `color-mix(in srgb, ${theme.node.fill} 55%, transparent)` }}
                                >
                                    {scalePresets.map(preset => {
                                        const active = Number(resolution) === Number(preset);
                                        return (
                                            <button
                                                key={preset}
                                                type="button"
                                                aria-pressed={active}
                                                onClick={() => setResolution(preset)}
                                                className="h-7 rounded-md text-[11px] font-medium tabular-nums transition-colors hover:bg-black/5 dark:hover:bg-white/10"
                                                style={{
                                                    background: active ? theme.toolbar.activeBg : undefined,
                                                    color: active ? theme.toolbar.activeText : theme.node.muted,
                                                }}
                                            >
                                                {preset}×
                                            </button>
                                        );
                                    })}
                                </div>
                                <Input
                                    aria-label="自定义输出倍率"
                                    className="h-8 w-14 shrink-0 rounded-lg px-2 text-center text-xs tabular-nums"
                                    type="number"
                                    step="any"
                                    min={0.1}
                                    value={resolution}
                                    onChange={e => setResolution(e.target.value)}
                                />
                            </div>
                        </div>

                        {error && (
                            <p role="alert" className="rounded-lg bg-destructive/10 px-2.5 py-2 text-xs leading-relaxed text-destructive">
                                {error}
                            </p>
                        )}

                        <Button
                            className="h-10 w-full rounded-xl font-medium"
                            disabled={!sheet || !(scale > 0)}
                            onClick={() => void download()}
                        >
                            {busy ? <LoaderCircle className="size-4 animate-spin" /> : <Download className="size-4" />}
                            <span>{busy ? "正在导出…" : "下载 PNG"}</span>
                        </Button>
                    </div>
                </div>
            </div>
        </fieldset>
    </CanvasDialog>;
}
