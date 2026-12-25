import { assetKindLabels } from "@workbench/constant/labels";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { CanvasDialog } from "./canvas-dialog";
import { CanvasSegments } from "./canvas-segments";
import { AudioLines, ChevronLeft, ChevronRight, Copy, Ellipsis, FileText, Group, Image as ImageIcon, PenTool, Puzzle, Video, WrapText } from "lucide-react";

import { useCopyText } from "@workbench/hooks/use-copy-text";
import { canvasThemes, type CanvasTheme } from "@workbench/lib/canvas-theme";
import { getNodeDefinition, readNodeResource } from "@workbench/lib/canvas/node-registry";
import { formatBytes, getDataUrlByteSize } from "@workbench/lib/image-utils";
import { getImagePreviewRevision, previewUrlFor, subscribeImagePreviews } from "@workbench/services/image-storage";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { CanvasNodeType, type CanvasNodeData, type CanvasNodeStatus } from "@infinite-canvas/shared/canvas/schema/canvas";
import { type ViewportTransform } from "@workbench/types/canvas";
import type { CanvasNodeToolbarItem, PluginMenuItem } from "@infinite-canvas/plugin-sdk";
import { CanvasToolbarContent } from "./canvas-toolbar-content";
import { ImageToolSettingsModal } from "./canvas-image-toolbar-settings-modal";
import { IMAGE_TOOLBAR_PREFERENCES_KEY, isImageToolbarToolVisible, mergeImageToolOrder, orderedImageTools, type ImageToolbarPreferences } from "./canvas-image-toolbar-preferences";

type CanvasNodeHoverToolbarProps = {
    node: CanvasNodeData | null;
    viewport: ViewportTransform;
    onKeep: (nodeId: string) => void;
    onLeave: () => void;
    extraTools?: CanvasNodeToolbarItem[];
};

export function CanvasNodeHoverToolbar({ node, viewport, onKeep, onLeave, extraTools = [] }: CanvasNodeHoverToolbarProps) {
    const [preferences, setPreferences] = useState<ImageToolbarPreferences>(() => {
        const stored = window.localStorage.getItem(IMAGE_TOOLBAR_PREFERENCES_KEY);
        return stored ? JSON.parse(stored) : { visibility: {}, showLabels: false };
    });
    const [draftPreferences, setDraftPreferences] = useState(preferences);
    const [imageToolSettingsOpen, setImageToolSettingsOpen] = useState(false);
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const scrollerRef = useRef<HTMLDivElement>(null);
    const [overflow, setOverflow] = useState({ left: false, right: false });
    const isImage = node?.type === CanvasNodeType.Image;
    const labeled = isImage && preferences.showLabels;

    const updateOverflow = useCallback(() => {
        const el = scrollerRef.current;
        if (!el || !labeled) {
            setOverflow((prev) => (prev.left || prev.right ? { left: false, right: false } : prev));
            return;
        }
        const left = el.scrollLeft > 2;
        const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
        setOverflow((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
    }, [labeled]);

    useEffect(() => {
        setImageToolSettingsOpen(false);
    }, [node?.id]);

    useEffect(() => {
        if (!node || !labeled) {
            setOverflow((prev) => (prev.left || prev.right ? { left: false, right: false } : prev));
            return;
        }
        const el = scrollerRef.current;
        if (!el) return;
        const raf = window.requestAnimationFrame(updateOverflow);
        const observer = new ResizeObserver(updateOverflow);
        observer.observe(el);
        return () => {
            window.cancelAnimationFrame(raf);
            observer.disconnect();
        };
    }, [node?.id, labeled, extraTools.length, preferences.visibility, updateOverflow]);

    if (!node) return null;

    const activeNode = node;
    const left = viewport.x + (node.position.x + node.width / 2) * viewport.k;
    const top = viewport.y + node.position.y * viewport.k - 14;
    const zoom = Math.min(1, viewport.k);
    const toolbarScale = isImage ? 0.8 + 0.2 * zoom : Math.max(2 / 3, zoom);
    const half = `calc(min(21rem, 50% - 0.5rem) * ${toolbarScale} + 0.5rem)`;
    const hasImage = isImage && readNodeResource(node, "render")?.kind === "image";

    const scrollByDirection = (direction: -1 | 1) => {
        const el = scrollerRef.current;
        if (!el) return;
        el.scrollBy({ left: direction * Math.max(160, Math.round(el.clientWidth * 0.65)), behavior: "smooth" });
    };

    function openImageToolSettings() {
        onKeep(activeNode.id);
        setDraftPreferences(preferences);
        setImageToolSettingsOpen(true);
    }

    const tools = isImage ? orderedImageTools(extraTools, preferences.order) : extraTools;
    const toolbarTools: PluginMenuItem[] = [
        ...tools.map((tool): PluginMenuItem => ({ id: tool.id, type: "action", title: tool.label, tooltip: tool.title, icon: tool.icon, active: tool.active, danger: tool.danger, disabled: tool.disabled, hidden: isImage && !isImageToolbarToolVisible(tool, preferences.visibility), run: tool.onClick })),
        { id: "builtin:more", type: "action", title: "更多", tooltip: "配置快捷工具", icon: <Ellipsis />, hidden: !hasImage, active: imageToolSettingsOpen, run: openImageToolSettings },
    ];

    const closeImageToolSettings = () => {
        setImageToolSettingsOpen(false);
        onLeave();
    };

    const setDraftImageToolVisible = (id: string, visible: boolean) => {
        setDraftPreferences((current) => ({ ...current, visibility: { ...current.visibility, [id]: visible } }));
    };

    const saveImageToolSettings = () => {
        if (scrollerRef.current && preferences.order !== draftPreferences.order) scrollerRef.current.scrollLeft = 0;
        setPreferences(draftPreferences);
        window.localStorage.setItem(IMAGE_TOOLBAR_PREFERENCES_KEY, JSON.stringify(draftPreferences));
        closeImageToolSettings();
    };

    return (
        <>
            <div
                className="absolute z-[70] flex h-12 origin-bottom -translate-x-1/2 -translate-y-full items-center overflow-visible rounded-[18px] border text-[15px] shadow-lg [@media(any-pointer:coarse)]:scale-[var(--canvas-node-toolbar-scale)]"
                data-node-toolbar={node.id}
                data-canvas-no-zoom
                style={{
                    left: labeled ? `clamp(${half}, ${left}px, 100% - ${half})` : left,
                    width: labeled ? "min(42rem, 100% - 1rem)" : undefined,
                    top: `max(${isImage ? 3 * toolbarScale : 3}rem, ${top}px)`,
                    scale: isImage ? toolbarScale : undefined,
                    "--canvas-node-toolbar-scale": toolbarScale,
                    background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text,
                } as CSSProperties}
                onMouseEnter={() => onKeep(node.id)}
                onMouseLeave={() => {
                    if (!imageToolSettingsOpen) onLeave();
                }}
                onMouseDown={(event) => event.stopPropagation()}
                onPointerDown={(event) => event.stopPropagation()}
            >
                <div
                    key={node.id}
                    ref={labeled ? scrollerRef : undefined}
                    className={labeled ? "hide-scrollbar flex h-full w-full touch-pan-x items-center overflow-x-auto overscroll-contain rounded-[inherit]" : "contents"}
                    onScroll={labeled ? updateOverflow : undefined}
                    onWheel={event => {
                        if (!labeled) return;
                        event.stopPropagation();
                        if (!event.deltaX) event.currentTarget.scrollLeft += event.deltaY;
                    }}
                >
                    <CanvasToolbarContent target={{ location: "canvas.nodeToolbar", nodeId: node.id }} items={toolbarTools} showLabels={!isImage || preferences.showLabels} />
                </div>
                {labeled && overflow.left ? (
                    <div
                        className="pointer-events-none absolute inset-y-0 left-0 z-10 flex w-12 items-center justify-start rounded-l-[inherit] pl-1"
                        style={{ background: `linear-gradient(to right, ${theme.toolbar.panel} 52%, transparent)` }}
                    >
                        <button
                            type="button"
                            aria-label="向左滚动工具栏"
                            title="向左查看更多工具"
                            className="pointer-events-auto flex h-8 w-7 items-center justify-center rounded-lg transition hover:bg-black/5 dark:hover:bg-white/10"
                            style={{ color: theme.toolbar.item }}
                            onClick={() => scrollByDirection(-1)}
                        >
                            <ChevronLeft className="size-4" />
                        </button>
                    </div>
                ) : null}
                {labeled && overflow.right ? (
                    <div
                        className="pointer-events-none absolute inset-y-0 right-0 z-10 flex w-12 items-center justify-end rounded-r-[inherit] pr-1"
                        style={{ background: `linear-gradient(to left, ${theme.toolbar.panel} 52%, transparent)` }}
                    >
                        <button
                            type="button"
                            aria-label="向右滚动工具栏"
                            title="向右查看更多工具"
                            className="pointer-events-auto flex h-8 w-7 items-center justify-center rounded-lg transition hover:bg-black/5 dark:hover:bg-white/10"
                            style={{ color: theme.toolbar.item }}
                            onClick={() => scrollByDirection(1)}
                        >
                            <ChevronRight className="size-4" />
                        </button>
                    </div>
                ) : null}
            </div>
            {isImage ? (
                <ImageToolSettingsModal
                    open={imageToolSettingsOpen}
                    tools={orderedImageTools(extraTools, draftPreferences.order)}
                    onOrderChange={order => setDraftPreferences(current => ({
                        ...current,
                        order: mergeImageToolOrder(current.order, order),
                    }))}
                    visibility={draftPreferences.visibility}
                    showLabels={draftPreferences.showLabels}
                    onToggle={setDraftImageToolVisible}
                    onShowLabelsChange={(showLabels) => setDraftPreferences((current) => ({ ...current, showLabels }))}
                    onCancel={closeImageToolSettings}
                    onSave={saveImageToolSettings}
                />
            ) : null}
        </>
    );
}

const STATUS_META: Record<CanvasNodeStatus, { label: string; color: string; bg: string }> = {
    success: { label: "已完成", color: "var(--workbench-message-success)", bg: "color-mix(in srgb, var(--workbench-message-success) 14%, transparent)" },
    loading: { label: "生成中", color: "var(--generation-primary)", bg: "color-mix(in srgb, var(--generation-primary) 14%, transparent)" },
    error: { label: "失败", color: "var(--workbench-message-error)", bg: "color-mix(in srgb, var(--workbench-message-error) 14%, transparent)" },
    idle: { label: "待机", color: "var(--muted-foreground)", bg: "var(--muted)" },
};

const COMMON_RATIOS: ReadonlyArray<readonly [number, number]> = [
    [1, 1], [4, 3], [3, 4], [16, 9], [9, 16], [3, 2], [2, 3], [21, 9], [9, 21],
];

function formatDuration(ms?: number) {
    if (!ms || ms <= 0) return "";
    const total = Math.round(ms / 1000);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n: number) => String(n).padStart(2, "0");
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function formatMime(mime?: string) {
    if (!mime) return "";
    const sub = mime.split("/")[1]?.split(";")[0]?.toLowerCase() || mime;
    if (sub === "mpeg") return "MP3";
    if (sub === "x-wav" || sub === "wave") return "WAV";
    if (sub === "quicktime") return "MOV";
    return sub.toUpperCase();
}

function formatAspectRatio(w?: number, h?: number) {
    if (!w || !h) return "";
    const ratio = w / h;
    for (const [rw, rh] of COMMON_RATIOS) {
        if (Math.abs(ratio - rw / rh) / (rw / rh) <= 0.03) return `${rw}:${rh}`;
    }
    return `${ratio.toFixed(2)}:1`;
}

function getNodeTypeMeta(node: CanvasNodeData) {
    switch (node.type) {
        case CanvasNodeType.Image: return { label: assetKindLabels[node.type], Icon: ImageIcon };
        case CanvasNodeType.Video: return { label: assetKindLabels[node.type], Icon: Video };
        case CanvasNodeType.Audio: return { label: assetKindLabels[node.type], Icon: AudioLines };
        case CanvasNodeType.Text: return { label: assetKindLabels[node.type], Icon: FileText };
        case CanvasNodeType.Sketch: return { label: "涂鸦", Icon: PenTool };
        case CanvasNodeType.Group: return { label: "组", Icon: Group };
        default: return { label: getNodeDefinition(node.type)?.title || node.type, Icon: Puzzle };
    }
}

export function CanvasNodeInfoModal({ node, open, onClose }: { node: CanvasNodeData | null; open: boolean; onClose: () => void }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const copyText = useCopyText();
    useSyncExternalStore(subscribeImagePreviews, getImagePreviewRevision);

    const [view, setView] = useState<"info" | "json">("info");
    const [wrapJson, setWrapJson] = useState(true);
    const [failedPreview, setFailedPreview] = useState<string | null>(null);

    const json = useMemo(() => {
        if (!node) return "";
        return JSON.stringify(
            node,
            (key, value) => {
                if (key === "content" && typeof value === "string" && value.startsWith("data:image/")) {
                    return "[base64 image]";
                }
                return value;
            },
            2,
        );
    }, [node]);

    useEffect(() => {
        if (open) {
            setView("info");
            setFailedPreview(null);
        }
    }, [node?.id, open]);

    const meta = node?.metadata;
    const isImageLike = node?.type === CanvasNodeType.Image || node?.type === CanvasNodeType.Sketch;
    const isVideo = node?.type === CanvasNodeType.Video;
    const isAudio = node?.type === CanvasNodeType.Audio;
    const isText = node?.type === CanvasNodeType.Text;
    const status = STATUS_META[meta?.status || "idle"];
    const typeMeta = node ? getNodeTypeMeta(node) : null;
    const TypeIcon = typeMeta?.Icon || Puzzle;
    const previewSrc = isImageLike ? previewUrlFor(meta?.storageKey) : undefined;
    const bytes = meta?.bytes || (isImageLike && meta?.content ? getDataUrlByteSize(meta.content) : 0);
    const mimeLabel = formatMime(meta?.mimeType);
    const durationLabel = formatDuration(meta?.durationMs);
    const naturalW = meta?.naturalWidth ? Math.round(meta.naturalWidth) : 0;
    const naturalH = meta?.naturalHeight ? Math.round(meta.naturalHeight) : 0;
    const ratioLabel = formatAspectRatio(naturalW, naturalH);
    const batchCount = node?.type === CanvasNodeType.Image ? meta?.images?.length || 0 : 0;
    const textContent = isText ? (meta?.content || "") : "";
    const textLength = textContent.length;
    const textLines = textContent ? textContent.split(/\r?\n/).length : 0;
    const textVersions = isText ? meta?.texts?.length || 0 : 0;

    // 按节点类型组织核心摘要与指标网格。
    const summaryParts = [
        mimeLabel,
        naturalW && naturalH ? `${naturalW} × ${naturalH}` : "",
        durationLabel,
        bytes ? formatBytes(bytes) : "",
        batchCount > 1 ? `图片组 ${batchCount} 张` : "",
        isText ? `${textLength} 字 · ${textLines} 行` : "",
    ].filter(Boolean);

    const metrics: Array<{ label: string; value: string }> = [];
    if (node) {
        if (naturalW && naturalH) metrics.push({ label: isVideo ? "视频分辨率" : "原图尺寸", value: `${naturalW} × ${naturalH}` });
        if (ratioLabel) metrics.push({ label: "画面比例", value: ratioLabel });
        if (durationLabel) metrics.push({ label: "时长", value: durationLabel });
        if (bytes) metrics.push({ label: "文件大小", value: formatBytes(bytes) });
        if (mimeLabel) metrics.push({ label: "文件格式", value: mimeLabel });
        if (isAudio && meta?.audioSpeed) metrics.push({ label: "语速", value: `${meta.audioSpeed}×` });
        if (isText) {
            metrics.push({ label: "字数", value: `${textLength}` });
            metrics.push({ label: "行数", value: `${textLines}` });
            if (meta?.fontSize) metrics.push({ label: "字号", value: `${meta.fontSize} px` });
            if (textVersions > 1) metrics.push({ label: "文本版本", value: `${textVersions} 条` });
        }
        if (batchCount > 1) metrics.push({ label: "图片组", value: `${batchCount} 张` });
        metrics.push({ label: "画布尺寸", value: `${Math.round(node.width)} × ${Math.round(node.height)}` });
        metrics.push({ label: "画布坐标", value: `${Math.round(node.position.x)}, ${Math.round(node.position.y)}` });
    }

    // 仅展示实际存在值的生成参数。
    const params: Array<{ label: string; value: string }> = [];
    if (meta?.model) params.push({ label: "模型", value: meta.model });
    if (meta?.generationType) params.push({ label: "方式", value: meta.generationType === "edit" ? "编辑/图生图" : "生成" });
    if (meta?.size) params.push({ label: "尺寸比例", value: meta.size });
    if (meta?.quality) params.push({ label: "质量", value: meta.quality });
    if (meta?.background) params.push({ label: "背景", value: meta.background });
    if (meta?.seconds) params.push({ label: "目标时长", value: `${meta.seconds}s` });
    if (meta?.vquality) params.push({ label: "清晰度", value: meta.vquality });
    if (meta?.generateAudio) params.push({ label: "生成声音", value: meta.generateAudio === "true" ? "开启" : meta.generateAudio === "false" ? "关闭" : meta.generateAudio });
    if (meta?.watermark) params.push({ label: "水印", value: meta.watermark === "true" ? "开启" : meta.watermark === "false" ? "关闭" : meta.watermark });
    if (meta?.audioVoice) params.push({ label: "音色", value: meta.audioVoice });
    if (meta?.reasoningEffort) params.push({ label: "推理强度", value: meta.reasoningEffort });
    if (meta?.references?.length) params.push({ label: "参考素材", value: `${meta.references.length} 项` });

    const identifiers: Array<{ label: string; value: string }> = [];
    if (node) {
        identifiers.push({ label: "节点 ID", value: node.id });
        if (meta?.storageKey) identifiers.push({ label: "存储键", value: meta.storageKey });
        if (meta?.webVideoTask?.id) identifiers.push({ label: "任务 ID", value: meta.webVideoTask.id });
        if (meta?.groupId) identifiers.push({ label: "所属分组", value: meta.groupId });
    }

    return (
        <CanvasDialog title="节点信息" hideTitle width={540} open={open && Boolean(node)} onClose={onClose}>
            <div className="mb-3 flex items-center justify-between gap-3 pr-10">
                <div className="flex min-w-0 items-center gap-2">
                    <span
                        className="grid size-7 shrink-0 place-items-center rounded-lg border"
                        style={{ background: theme.node.fill, borderColor: theme.node.stroke, color: theme.node.text }}
                    >
                        <TypeIcon className="size-4" />
                    </span>
                    <h2 className="truncate text-base font-semibold">节点信息</h2>
                    {typeMeta ? (
                        <span
                            className="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium"
                            style={{ background: theme.node.fill, color: theme.node.muted }}
                        >
                            {typeMeta.label}
                        </span>
                    ) : null}
                    <span
                        className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                        style={{ background: status.bg, color: status.color }}
                    >
                        <span className="size-1.5 rounded-full" style={{ background: status.color }} aria-hidden />
                        {status.label}
                    </span>
                </div>
                <CanvasSegments<"info" | "json"> label="信息视图" compact value={view} onChange={setView}
                    options={[{ label: "信息", value: "info" }, { label: "JSON", value: "json" }]} />
            </div>
            {node ? (
                <div className="max-h-[68vh] min-h-0 select-text text-sm" data-canvas-shortcuts-ignore>
                    {view === "info" ? (
                        <div className="thin-scrollbar max-h-[68vh] space-y-3 overflow-auto pr-1">
                            <div
                                className="flex items-center gap-3 rounded-xl border p-3"
                                style={{ background: `color-mix(in srgb, ${theme.node.fill} 55%, transparent)`, borderColor: theme.node.stroke }}
                            >
                                {previewSrc && previewSrc !== failedPreview ? (
                                    <span
                                        className="grid size-20 shrink-0 place-items-center overflow-hidden rounded-lg border p-1"
                                        style={{ background: theme.node.fill, borderColor: theme.node.stroke }}
                                    >
                                        <img
                                            src={previewSrc}
                                            alt={node.title || "节点预览"}
                                            className="max-h-full max-w-full rounded object-contain"
                                            onError={() => setFailedPreview(previewSrc)}
                                        />
                                    </span>
                                ) : (
                                    <span
                                        className="grid size-14 shrink-0 place-items-center rounded-lg border"
                                        style={{ background: theme.node.fill, borderColor: theme.node.stroke, color: theme.node.muted }}
                                    >
                                        <TypeIcon className="size-6" />
                                    </span>
                                )}
                                <div className="min-w-0 flex-1 space-y-1">
                                    <div className="break-words text-sm font-semibold leading-5" style={{ color: theme.node.text }}>
                                        {node.title || `未命名${typeMeta?.label || "节点"}`}
                                    </div>
                                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs" style={{ color: theme.node.muted }}>
                                        {summaryParts.length ? summaryParts.join(" · ") : `画布尺寸 ${Math.round(node.width)} × ${Math.round(node.height)}`}
                                    </div>
                                </div>
                            </div>

                            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                                {metrics.map((item) => (
                                    <div
                                        key={item.label}
                                        className="rounded-lg border px-2.5 py-2"
                                        style={{ borderColor: theme.node.stroke }}
                                    >
                                        <div className="text-[11px]" style={{ color: theme.node.muted }}>{item.label}</div>
                                        <div className="mt-0.5 truncate text-[13px] font-medium tabular-nums" style={{ color: theme.node.text }}>
                                            {item.value}
                                        </div>
                                    </div>
                                ))}
                            </div>

                            {textContent ? (
                                <InfoSection title="文本内容" theme={theme} onCopy={() => void copyText(textContent, "已复制文本内容")}>
                                    <div className="thin-scrollbar max-h-36 overflow-auto whitespace-pre-wrap break-words text-[13px] leading-6" style={{ color: theme.node.text }}>
                                        {textContent}
                                    </div>
                                </InfoSection>
                            ) : null}

                            {meta?.prompt ? (
                                <InfoSection title="提示词" theme={theme} onCopy={() => void copyText(meta.prompt!, "已复制提示词")}>
                                    <div className="thin-scrollbar max-h-32 overflow-auto whitespace-pre-wrap break-words text-[13px] leading-6" style={{ color: theme.node.text }}>
                                        {meta.prompt}
                                    </div>
                                </InfoSection>
                            ) : null}

                            {params.length > 0 ? (
                                <InfoSection title="生成参数" theme={theme}>
                                    <div className="space-y-1.5">
                                        {params.map((item) => (
                                            <InfoRow key={item.label} label={item.label} value={item.value} theme={theme} />
                                        ))}
                                    </div>
                                </InfoSection>
                            ) : null}

                            <InfoSection title="标识与存储" theme={theme}>
                                <div className="space-y-1.5">
                                    {identifiers.map((item) => (
                                        <InfoRow
                                            key={item.label}
                                            label={item.label}
                                            value={item.value}
                                            theme={theme}
                                            mono
                                            onCopy={() => void copyText(item.value, `已复制${item.label}`)}
                                        />
                                    ))}
                                </div>
                            </InfoSection>

                            {meta?.errorDetails ? (
                                <div
                                    className="rounded-xl border p-3"
                                    style={{
                                        borderColor: "color-mix(in srgb, var(--workbench-message-error) 35%, transparent)",
                                        background: "color-mix(in srgb, var(--workbench-message-error) 8%, transparent)",
                                    }}
                                >
                                    <div className="mb-1.5 flex items-center justify-between gap-2">
                                        <span className="text-xs font-medium" style={{ color: "var(--workbench-message-error)" }}>错误详情</span>
                                        <CopyButton label="复制错误信息" theme={theme} onClick={() => void copyText(meta.errorDetails!, "已复制错误信息")} />
                                    </div>
                                    <div className="whitespace-pre-wrap break-words text-xs leading-5" style={{ color: "var(--workbench-message-error)" }}>
                                        {meta.errorDetails}
                                    </div>
                                </div>
                            ) : null}
                        </div>
                    ) : (
                        <div className="flex max-h-[68vh] flex-col gap-2">
                            <div className="flex items-center justify-between gap-2 text-xs" style={{ color: theme.node.muted }}>
                                <span className="tabular-nums">{json.length} 字符</span>
                                <div className="flex items-center gap-1.5">
                                    <button
                                        type="button"
                                        aria-pressed={wrapJson}
                                        className="inline-flex h-7 items-center gap-1 rounded-md px-2 transition hover:bg-black/5 dark:hover:bg-white/10"
                                        style={{ color: wrapJson ? theme.node.text : theme.node.muted, background: wrapJson ? theme.toolbar.activeBg : undefined }}
                                        onClick={() => setWrapJson((prev) => !prev)}
                                    >
                                        <WrapText className="size-3.5" />
                                        自动换行
                                    </button>
                                    <CopyButton label="复制 JSON" text="复制 JSON" theme={theme} onClick={() => void copyText(json, "已复制 JSON")} />
                                </div>
                            </div>
                            <pre
                                className={`thin-scrollbar max-h-[60vh] overflow-auto rounded-xl border p-3.5 font-mono text-xs leading-5 ${wrapJson ? "whitespace-pre-wrap break-all" : "whitespace-pre"}`}
                                style={{ background: theme.node.fill, borderColor: theme.node.stroke, color: theme.node.text }}
                            >
                                {json}
                            </pre>
                        </div>
                    )}
                </div>
            ) : null}
        </CanvasDialog>
    );
}

function InfoSection({ title, theme, onCopy, children }: { title: string; theme: CanvasTheme; onCopy?: () => void; children: ReactNode }) {
    return (
        <section className="rounded-xl border p-3" style={{ borderColor: theme.node.stroke }}>
            <div className="mb-2 flex items-center justify-between gap-2">
                <h3 className="text-xs font-medium" style={{ color: theme.node.muted }}>{title}</h3>
                {onCopy ? <CopyButton label={`复制${title}`} theme={theme} onClick={onCopy} /> : null}
            </div>
            {children}
        </section>
    );
}

function InfoRow({ label, value, theme, mono, onCopy }: { label: string; value: string; theme: CanvasTheme; mono?: boolean; onCopy?: () => void }) {
    return (
        <div className="grid grid-cols-[68px_minmax(0,1fr)_auto] items-center gap-2 text-xs">
            <span style={{ color: theme.node.muted }}>{label}</span>
            <span className={`min-w-0 break-all leading-5 ${mono ? "font-mono text-[11.5px]" : ""}`} style={{ color: theme.node.text }}>{value}</span>
            {onCopy ? <CopyButton label={`复制${label}`} theme={theme} onClick={onCopy} /> : <span />}
        </div>
    );
}

function CopyButton({ label, text, theme, onClick }: { label: string; text?: string; theme: CanvasTheme; onClick: () => void }) {
    return (
        <button
            type="button"
            aria-label={label}
            title={label}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs transition hover:bg-black/5 dark:hover:bg-white/10"
            style={{ color: theme.node.muted }}
            onClick={onClick}
        >
            <Copy className="size-3.5" />
            {text ? <span>{text}</span> : null}
        </button>
    );
}
