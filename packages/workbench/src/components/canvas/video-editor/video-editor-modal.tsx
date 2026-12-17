import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
    ArrowLeft,
    Check,
    Gauge,
    LoaderCircle,
    Redo2,
    SlidersHorizontal,
    Undo2,
    Volume2,
    VolumeX,
    X,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import type { CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import {
    VIDEO_EDIT_LIMITS,
    parseSrtSubtitles,
    resolveVideoDraftOutputSize,
    type VideoEditAspectRatio,
    type VideoEditDraft,
    type VideoEditResolution,
    type VideoEditSubtitle,
    type VideoEditingCapabilities,
    type VideoThumbnailFrame,
} from "@infinite-canvas/shared/video-editor";
import { CanvasDialog } from "../canvas-dialog";
import { CanvasSegments } from "../canvas-segments";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { hasVideoEditor, videoEditor } from "@workbench/services/video-editor/runtime";
import { createEditorId, extractFallbackThumbnails, formatTimecode, resolvePlayableMediaUrl } from "./format";
import { useVideoDraftSession, type EditorSelection } from "./use-video-draft-session";
import { VideoPreviewStage } from "./video-preview-stage";
import { VideoTimeline } from "./video-timeline";
import { VideoAssetPickerDialog } from "./video-asset-picker-dialog";
import { VideoEditorExtendedInspector } from "./extended-inspectors";
import { VideoEditorBenchmarkDialog } from "./benchmark-dialog";

export type VideoEditorInspectorContext = {
    draft: VideoEditDraft;
    selection: EditorSelection;
    capabilities: VideoEditingCapabilities | null;
    transitionPrerenderUrls: Record<string, string>;
    onPrerenderTransition: (fromClipId: string, toClipId: string) => Promise<void>;
    onUpdateVideoClip: ReturnType<typeof useVideoDraftSession>["updateVideoClip"];
    onUpdateSubtitle: ReturnType<typeof useVideoDraftSession>["updateSubtitle"];
    onUpdateAudioClip: ReturnType<typeof useVideoDraftSession>["updateAudioClip"];
    onSetTransition: ReturnType<typeof useVideoDraftSession>["setTransition"];
    onFinishTransient: () => void;
};

type Props = {
    draft: VideoEditDraft;
    canvasNodes: readonly CanvasNodeData[];
    exporting?: { progress: number; message: string } | null;
    onSaveDraft: (draft: VideoEditDraft) => Promise<void> | void;
    onExportDraft?: (draft: VideoEditDraft, capabilities: VideoEditingCapabilities | null) => void;
    onCancelExport?: () => void;
    onOpenBenchmark?: (draft: VideoEditDraft) => void;
    renderExtendedInspector?: (context: VideoEditorInspectorContext) => ReactNode;
    onClose: () => void;
};

/**
 * 全屏独立视频剪辑工作台：
 * - 按需加载，关闭时彻底释放播放器、音频元素与临时 ObjectURL；
 * - 宽屏（桌面/横屏平板）展示右侧检查器，窄屏（Web 窄屏/竖屏平板）采用底部抽屉编辑属性；
 * - 严格使用 canvasThemes 配色，保持浅/深主题视觉一致。
 */
export function VideoEditorModal({
    draft: initialDraft,
    canvasNodes,
    exporting,
    onSaveDraft,
    onExportDraft,
    onCancelExport,
    onOpenBenchmark,
    renderExtendedInspector,
    onClose,
}: Props) {
    const theme = canvasThemes[useThemeStore((s) => s.theme)];
    const session = useVideoDraftSession(initialDraft, onSaveDraft);
    const [playheadMs, setPlayheadMs] = useState(0);
    const [playing, setPlaying] = useState(false);
    const [capabilities, setCapabilities] = useState<VideoEditingCapabilities | null>(null);
    const [mediaUrls, setMediaUrls] = useState<Record<string, string>>({});
    const [proxyStatus, setProxyStatus] = useState<Record<string, "idle" | "building" | "ready" | "fallback">>({});
    const [thumbnails, setThumbnails] = useState<Record<string, VideoThumbnailFrame[]>>({});
    const [waveforms, setWaveforms] = useState<Record<string, number[]>>({});
    const [transitionPrerenderUrls, setTransitionPrerenderUrls] = useState<Record<string, string>>({});
    const [pickerKind, setPickerKind] = useState<"video" | "audio" | null>(null);
    const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
    const [benchmarkOpen, setBenchmarkOpen] = useState(false);
    const [pendingSrtImport, setPendingSrtImport] = useState<{ fileName: string; items: VideoEditSubtitle[] } | null>(null);
    const srtInputRef = useRef<HTMLInputElement>(null);

    const ownedObjectUrlsRef = useRef<Map<string, string>>(new Map());
    const proxyRequestedRef = useRef<Set<string>>(new Set());

    // 卸载时统一释放所有由本模态框创建的 Blob URL。
    useEffect(() => {
        const urls = ownedObjectUrlsRef.current;
        return () => {
            for (const url of urls.values()) URL.revokeObjectURL(url);
            urls.clear();
        };
    }, []);

    // 读取当前平台媒体能力（1080p / 4K 硬编 / 剩余磁盘空间 / 纯 Web 限制）。
    useEffect(() => {
        let alive = true;
        if (!hasVideoEditor()) return;
        void videoEditor.capabilities().then((caps) => {
            if (alive) setCapabilities(caps);
        }).catch(() => {});
        return () => { alive = false; };
    }, []);

    const assetsKey = useMemo(
        () => session.draft.assets.map((a) => `${a.id}:${a.storageKey ?? ""}:${a.sourceUrl ?? ""}`).join("|"),
        [session.draft.assets],
    );

    // 按需为草稿素材准备可播放流、低清短 GOP 代理、缩略图池与轻量音频波形（兼容 StrictMode 重挂）。
    useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;

        for (const asset of session.draft.assets) {
            void (async () => {
                // 1. 先立即准备可直接播放的流/Blob URL，确保打开剪辑器即刻有画面。
                let playableUrl = ownedObjectUrlsRef.current.get(asset.id);
                if (!playableUrl) {
                    const resolved = await resolvePlayableMediaUrl(asset.storageKey, asset.sourceUrl);
                    if (signal.aborted) {
                        if (resolved?.owned) URL.revokeObjectURL(resolved.url);
                        return;
                    }
                    if (resolved) {
                        playableUrl = resolved.url;
                        if (resolved.owned) ownedObjectUrlsRef.current.set(asset.id, resolved.url);
                    }
                }
                if (!signal.aborted && playableUrl) {
                    setMediaUrls((prev) => (prev[asset.id] ? prev : { ...prev, [asset.id]: playableUrl! }));
                }
                if (!asset.storageKey || !hasVideoEditor() || signal.aborted) return;

                // 2. 探针补充真实宽高与时长。
                const probe = await videoEditor.probe(asset.storageKey).catch(() => null);
                if (!signal.aborted && probe && probe.durationMs > 0) {
                    session.updateAssetMeta(asset.id, {
                        durationMs: probe.durationMs,
                        width: probe.width || asset.width,
                        height: probe.height || asset.height,
                        fps: probe.fps || asset.fps,
                        hasAudio: probe.hasAudio,
                        isHdr: probe.isHdr,
                    });
                }

                // 3. 视频素材：后台生成短 GOP 代理与缩略图池（服务端失败时自动走前端抽帧兜底）。
                if (asset.kind === "video") {
                    if (videoEditor.kind !== "web" && !proxyRequestedRef.current.has(asset.id)) {
                        proxyRequestedRef.current.add(asset.id);
                        if (!signal.aborted) setProxyStatus((prev) => ({ ...prev, [asset.id]: "building" }));
                        try {
                            const proxy = await videoEditor.ensureProxy(asset.storageKey, {
                                maxLongSide: VIDEO_EDIT_LIMITS.proxyMaxLongSide,
                                fps: VIDEO_EDIT_LIMITS.proxyFps,
                                bitrate: VIDEO_EDIT_LIMITS.proxyBitrateBps,
                            });
                            if (!signal.aborted && proxy.proxyUrl) {
                                setMediaUrls((prev) => ({ ...prev, [asset.id]: proxy.proxyUrl }));
                                setProxyStatus((prev) => ({ ...prev, [asset.id]: "ready" }));
                            }
                        } catch {
                            proxyRequestedRef.current.delete(asset.id);
                            if (!signal.aborted) setProxyStatus((prev) => ({ ...prev, [asset.id]: "fallback" }));
                        }
                    }
                    const thumbs = await videoEditor.getThumbnails(asset.storageKey, {
                        width: VIDEO_EDIT_LIMITS.thumbnailWidthPx,
                    }).catch(() => null);
                    if (!signal.aborted && thumbs?.frames?.length) {
                        setThumbnails((prev) => ({ ...prev, [asset.storageKey!]: thumbs.frames }));
                    } else if (!signal.aborted && playableUrl) {
                        const fallbackFrames = await extractFallbackThumbnails(playableUrl, probe?.durationMs || asset.durationMs, signal);
                        if (!signal.aborted && fallbackFrames.length) {
                            setThumbnails((prev) => (prev[asset.storageKey!]?.length ? prev : { ...prev, [asset.storageKey!]: fallbackFrames }));
                        }
                    }
                } else {
                    const wave = await videoEditor.getWaveform(asset.storageKey, {
                        bucketMs: VIDEO_EDIT_LIMITS.waveformBucketMs,
                    }).catch(() => null);
                    if (!signal.aborted && wave?.peaks?.length) {
                        setWaveforms((prev) => ({ ...prev, [asset.storageKey!]: wave.peaks }));
                    }
                }
            })();
        }
        return () => { controller.abort(); };
    }, [assetsKey, session.updateAssetMeta]);

    // 播放头超出缩短后的总时长时自动收敛。
    useEffect(() => {
        if (playheadMs > session.totalDurationMs) setPlayheadMs(session.totalDurationMs);
    }, [playheadMs, session.totalDurationMs]);

    const handleClose = useCallback(async () => {
        setPlaying(false);
        await session.flushPersist();
        onClose();
    }, [onClose, session]);

    // 剪辑器专属键盘快捷键（屏蔽输入框聚焦）。
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            const target = event.target as HTMLElement | null;
            const inInput = target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
            if (event.key === "Escape") {
                if (pickerKind || pendingSrtImport) return;
                event.preventDefault();
                event.stopPropagation();
                void handleClose();
                return;
            }
            if (inInput) return;
            if (event.code === "Space") {
                event.preventDefault();
                setPlaying((p) => !p);
            } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
                event.preventDefault();
                if (event.shiftKey) session.redo();
                else session.undo();
            } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "y") {
                event.preventDefault();
                session.redo();
            } else if (event.key.toLowerCase() === "s" && !event.ctrlKey && !event.metaKey) {
                event.preventDefault();
                const ok = session.splitAtTime(playheadMs);
                if (!ok) toast.info("请将播放头移至视频片段内部再分割。", workbenchMessageOptions.info);
            } else if (event.key === "Delete" || event.key === "Backspace") {
                event.preventDefault();
                session.deleteSelected();
            } else if (event.key === "ArrowLeft") {
                event.preventDefault();
                setPlaying(false);
                setPlayheadMs((ms) => Math.max(0, ms - Math.round(1000 / Math.max(24, session.draft.output.fps))));
            } else if (event.key === "ArrowRight") {
                event.preventDefault();
                setPlaying(false);
                setPlayheadMs((ms) => Math.min(session.totalDurationMs, ms + Math.round(1000 / Math.max(24, session.draft.output.fps))));
            }
        };
        window.addEventListener("keydown", onKeyDown, true);
        return () => window.removeEventListener("keydown", onKeyDown, true);
    }, [handleClose, pendingSrtImport, pickerKind, playheadMs, session]);

    /** 读取本地 .srt 文件（优先 UTF-8，遇到 GBK/GB18030 中文编码自动回退解码）。 */
    const handleSrtFileSelected = useCallback(async (file: File | undefined) => {
        if (!file) return;
        try {
            const buffer = await file.arrayBuffer();
            let text: string;
            try {
                text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
            } catch {
                text = new TextDecoder("gb18030").decode(buffer);
            }
            const items = parseSrtSubtitles(text, () => createEditorId("sub"));
            if (!items.length) {
                toast.error("未在文件中识别到有效字幕，请确认文件为标准 .srt 格式。", workbenchMessageOptions.error);
                return;
            }
            if (session.draft.subtitles.length > 0) {
                setPendingSrtImport({ fileName: file.name, items });
            } else {
                session.importSubtitles(items, "replace");
                setPlayheadMs(items[0].startMs);
                toast.success(`已导入 ${items.length} 条字幕。`, workbenchMessageOptions.success);
            }
        } catch {
            toast.error("读取 .srt 字幕文件失败，请重试。", workbenchMessageOptions.error);
        } finally {
            if (srtInputRef.current) srtInputRef.current.value = "";
        }
    }, [session]);

    const handlePrerenderTransition = useCallback(async (fromClipId: string, toClipId: string) => {
        if (!hasVideoEditor() || !videoEditor.prerenderTransition) {
            toast.info("当前平台不支持转场局部预渲染。", workbenchMessageOptions.info);
            return;
        }
        const fromClip = session.draft.videoClips.find((c) => c.id === fromClipId);
        const toClip = session.draft.videoClips.find((c) => c.id === toClipId);
        const transition = session.draft.transitions.find((t) => t.fromClipId === fromClipId && t.toClipId === toClipId);
        if (!fromClip || !toClip || !transition) return;
        const fromAsset = session.draft.assets.find((a) => a.id === fromClip.assetId);
        const toAsset = session.draft.assets.find((a) => a.id === toClip.assetId);
        if (!fromAsset?.storageKey || !toAsset?.storageKey) return;
        const out = resolveVideoDraftOutputSize(session.draft);
        const scale = VIDEO_EDIT_LIMITS.proxyMaxLongSide / Math.max(out.width, out.height);
        const w = Math.max(2, Math.round(out.width * scale) & ~1);
        const h = Math.max(2, Math.round(out.height * scale) & ~1);
        const result = await videoEditor.prerenderTransition({
            fromStorageKey: fromAsset.storageKey,
            toStorageKey: toAsset.storageKey,
            fromStartMs: Math.max(fromClip.trimStartMs, fromClip.trimEndMs - transition.durationMs),
            fromEndMs: fromClip.trimEndMs,
            toStartMs: toClip.trimStartMs,
            toEndMs: Math.min(toClip.trimEndMs, toClip.trimStartMs + transition.durationMs),
            type: transition.type,
            durationMs: transition.durationMs,
            width: w,
            height: h,
        });
        setTransitionPrerenderUrls((prev) => ({ ...prev, [`${fromClipId}:${toClipId}`]: result.url }));
        toast.success("转场区间预渲染完成，预览将切换为流畅单流播放。", workbenchMessageOptions.success);
    }, [session.draft]);

    const selectedVideoClip = session.selection?.kind === "video"
        ? session.draft.videoClips.find((c) => c.id === session.selection!.id) ?? null
        : null;
    const selectedVideoAsset = selectedVideoClip
        ? session.draft.assets.find((a) => a.id === selectedVideoClip.assetId) ?? null
        : null;

    const inspectorContext: VideoEditorInspectorContext = useMemo(() => ({
        draft: session.draft,
        selection: session.selection,
        capabilities,
        transitionPrerenderUrls,
        onPrerenderTransition: handlePrerenderTransition,
        onUpdateVideoClip: session.updateVideoClip,
        onUpdateSubtitle: session.updateSubtitle,
        onUpdateAudioClip: session.updateAudioClip,
        onSetTransition: session.setTransition,
        onFinishTransient: session.finishTransient,
    }), [capabilities, handlePrerenderTransition, session, transitionPrerenderUrls]);

    const inspectorBody = (
        <div className="thin-scrollbar flex h-full flex-col gap-4 overflow-y-auto p-4 text-sm">
            {session.selection && session.selection.kind !== "video" ? (
                renderExtendedInspector ? renderExtendedInspector(inspectorContext) : <VideoEditorExtendedInspector {...inspectorContext} />
            ) : selectedVideoClip ? (
                <div className="space-y-4">
                    <div>
                        <div className="text-xs font-medium opacity-60">主轨视频片段</div>
                        <div className="mt-1 truncate text-sm font-semibold">{selectedVideoAsset?.name || "视频片段"}</div>
                        <div className="mt-0.5 text-xs opacity-60 tabular-nums">
                            {selectedVideoAsset?.width && selectedVideoAsset?.height ? `${selectedVideoAsset.width}×${selectedVideoAsset.height} · ` : ""}
                            时长 {formatTimecode(selectedVideoClip.trimEndMs - selectedVideoClip.trimStartMs)}
                            {selectedVideoAsset?.isHdr ? " · HDR" : ""}
                        </div>
                    </div>

                    {/* 原声音量与静音 */}
                    <div className="space-y-2 border-t pt-3" style={{ borderColor: theme.node.stroke }}>
                        <div className="flex items-center justify-between text-xs">
                            <span className="opacity-70">原声音量</span>
                            <div className="flex items-center gap-2">
                                <span className="tabular-nums">{selectedVideoClip.muted ? "静音" : `${Math.round(selectedVideoClip.volume * 100)}%`}</span>
                                <button
                                    type="button"
                                    onClick={() => session.updateVideoClip(selectedVideoClip.id, { muted: !selectedVideoClip.muted })}
                                    className="grid size-6 place-items-center rounded hover:bg-black/5 dark:hover:bg-white/10"
                                    title={selectedVideoClip.muted ? "恢复原声" : "静音原声"}
                                >
                                    {selectedVideoClip.muted ? <VolumeX className="size-3.5" /> : <Volume2 className="size-3.5" />}
                                </button>
                            </div>
                        </div>
                        <input
                            type="range"
                            min={0}
                            max={200}
                            value={Math.round((selectedVideoClip.muted ? 0 : selectedVideoClip.volume) * 100)}
                            onChange={(e) => {
                                const v = Number(e.target.value) / 100;
                                session.updateVideoClip(selectedVideoClip.id, { volume: v, muted: v <= 0.001 }, true);
                            }}
                            onPointerUp={() => session.finishTransient()}
                            className="w-full accent-current"
                        />
                    </div>

                    {/* 片段入出点数值查看 */}
                    <div className="grid grid-cols-2 gap-2 border-t pt-3 text-xs" style={{ borderColor: theme.node.stroke }}>
                        <div className="rounded-lg border p-2" style={{ borderColor: theme.node.stroke }}>
                            <div className="opacity-55">入点</div>
                            <div className="mt-0.5 font-medium tabular-nums">{formatTimecode(selectedVideoClip.trimStartMs)}</div>
                        </div>
                        <div className="rounded-lg border p-2" style={{ borderColor: theme.node.stroke }}>
                            <div className="opacity-55">出点</div>
                            <div className="mt-0.5 font-medium tabular-nums">{formatTimecode(selectedVideoClip.trimEndMs)}</div>
                        </div>
                    </div>
                </div>
            ) : (
                <div className="space-y-3 text-xs" style={{ color: theme.node.muted }}>
                    <div className="font-medium" style={{ color: theme.node.text }}>输出规格与项目概况</div>
                    <div className="space-y-1.5">
                        <div>主轨片段：{session.draft.videoClips.length} 段</div>
                        <div>字幕条数：{session.draft.subtitles.length} 条</div>
                        <div>配乐音轨：{session.draft.audioClips.length} 段</div>
                        <div>总时长：{formatTimecode(session.totalDurationMs)}</div>
                    </div>
                    {capabilities?.reason ? (
                        <div className="rounded-lg border p-2.5 leading-relaxed" style={{ borderColor: theme.node.stroke }}>
                            {capabilities.reason}
                        </div>
                    ) : null}
                </div>
            )}
        </div>
    );

    const aspectOptions: Array<{ value: VideoEditAspectRatio; label: string }> = [
        { value: "source", label: "原比例" },
        { value: "16:9", label: "16:9" },
        { value: "9:16", label: "9:16" },
        { value: "1:1", label: "1:1" },
    ];

    const resolutionOptions: Array<{ value: VideoEditResolution; label: string; disabled?: boolean }> = [
        { value: "1080p", label: "1080p" },
        { value: "4k", label: "4K", disabled: capabilities ? !capabilities.supports4k : false },
    ];

    return (
        <div
            role="dialog"
            aria-modal="true"
            aria-label="视频剪辑工作台"
            data-canvas-shortcuts-ignore
            className="fixed inset-0 z-[900] flex flex-col overflow-hidden"
            style={{ background: theme.canvas.background, color: theme.node.text }}
        >
            {/* 极简扁平顶栏 */}
            <header
                className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-2 sm:px-4"
                style={{ borderColor: theme.node.stroke }}
            >
                <div className="flex min-w-0 items-center gap-1.5">
                    <button
                        type="button"
                        onClick={() => void handleClose()}
                        className="inline-flex h-8 items-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors hover:bg-black/5 dark:hover:bg-white/10"
                    >
                        <ArrowLeft className="size-4" />
                        <span className="hidden sm:inline">返回画布</span>
                    </button>
                    <input
                        type="text"
                        aria-label="剪辑草稿标题"
                        value={session.draft.title}
                        onChange={(e) => session.updateTitle(e.target.value)}
                        className="h-8 w-32 truncate rounded-md bg-transparent px-2 text-sm font-semibold outline-none focus:bg-black/5 dark:focus:bg-white/10 sm:w-48"
                    />
                    <span className="hidden items-center gap-1 text-[11px] sm:inline-flex" style={{ color: theme.node.muted }}>
                        {session.saveState === "saving" ? <LoaderCircle className="size-3 animate-spin" /> : <Check className="size-3" />}
                        {session.saveState === "saving" ? "保存中…" : session.saveState === "dirty" ? "待保存" : "已自动保存"}
                    </span>
                </div>

                {/* 中央撤销/重做与输出画幅/分辨率 */}
                <div className="flex flex-wrap items-center gap-1.5">
                    <button
                        type="button"
                        title="撤销（Ctrl+Z）"
                        disabled={!session.canUndo}
                        onClick={session.undo}
                        className="grid size-8 place-items-center rounded-md transition-colors hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-35"
                    >
                        <Undo2 className="size-4" />
                    </button>
                    <button
                        type="button"
                        title="重做（Ctrl+Y）"
                        disabled={!session.canRedo}
                        onClick={session.redo}
                        className="grid size-8 place-items-center rounded-md transition-colors hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-35"
                    >
                        <Redo2 className="size-4" />
                    </button>
                    <div className="hidden md:block">
                        <CanvasSegments<VideoEditAspectRatio>
                            label="画幅比例"
                            compact
                            value={session.draft.output.aspectRatio}
                            onChange={(aspectRatio) => session.updateOutput({ aspectRatio })}
                            options={aspectOptions}
                        />
                    </div>
                    <CanvasSegments<VideoEditResolution>
                        label="输出清晰度"
                        compact
                        value={session.draft.output.resolution}
                        onChange={(resolution) => session.updateOutput({ resolution })}
                        options={resolutionOptions}
                    />
                </div>

                {/* 右侧操作：性能验证、窄屏属性抽屉、导出成片 */}
                <div className="flex items-center gap-1.5">
                    {capabilities?.supportsBenchmark ? (
                        <button
                            type="button"
                            title="真机性能验证"
                            onClick={() => {
                                if (onOpenBenchmark) onOpenBenchmark(session.draft);
                                else setBenchmarkOpen(true);
                            }}
                            className="inline-flex h-8 items-center gap-1 rounded-md px-2 text-xs transition-colors hover:bg-black/5 dark:hover:bg-white/10"
                            style={{ color: theme.node.muted }}
                        >
                            <Gauge className="size-3.5" />
                            <span className="hidden md:inline">性能验证</span>
                        </button>
                    ) : null}

                    <button
                        type="button"
                        onClick={() => setMobileDrawerOpen(true)}
                        className="inline-flex h-8 items-center gap-1 rounded-md px-2 text-xs transition-colors hover:bg-black/5 dark:hover:bg-white/10 lg:hidden"
                    >
                        <SlidersHorizontal className="size-3.5" />
                        <span>属性</span>
                    </button>

                    {exporting ? (
                        <div className="flex items-center gap-2 rounded-md border px-2.5 py-1 text-xs" style={{ borderColor: theme.node.stroke }}>
                            <LoaderCircle className="size-3.5 animate-spin" />
                            <span className="max-w-36 truncate tabular-nums">{exporting.message || `${Math.round(exporting.progress * 100)}%`}</span>
                            {onCancelExport ? (
                                <button type="button" onClick={onCancelExport} className="text-red-500 hover:underline">取消</button>
                            ) : null}
                        </div>
                    ) : (
                        <Button
                            type="button"
                            size="sm"
                            disabled={session.draft.videoClips.length === 0}
                            onClick={() => {
                                setPlaying(false);
                                void session.flushPersist().then(() => onExportDraft?.(session.draft, capabilities));
                            }}
                        >
                            生成视频节点
                        </Button>
                    )}
                </div>
            </header>

            {/* 主舞台 + 宽屏右侧属性检查器 */}
            <div className="flex min-h-0 flex-1 overflow-hidden">
                <VideoPreviewStage
                    draft={session.draft}
                    playheadMs={playheadMs}
                    playing={playing}
                    totalDurationMs={session.totalDurationMs}
                    mediaUrls={mediaUrls}
                    proxyStatus={proxyStatus}
                    transitionPrerenderUrls={transitionPrerenderUrls}
                    selectedSubtitleId={session.selection?.kind === "subtitle" ? session.selection.id : null}
                    onPlayheadChange={setPlayheadMs}
                    onPlayingChange={setPlaying}
                    onSelectSubtitle={(id) => session.setSelection({ kind: "subtitle", id })}
                    onDragSubtitlePosition={(id, x, y, done) => {
                        session.updateSubtitle(id, { x, y }, !done);
                        if (done) session.finishTransient();
                    }}
                    onToggleFitMode={() => session.updateOutput({ fitMode: session.draft.output.fitMode === "contain" ? "cover" : "contain" })}
                />

                <aside
                    className="hidden w-72 shrink-0 border-l lg:block xl:w-80"
                    style={{ background: theme.node.panel, borderColor: theme.node.stroke }}
                >
                    {inspectorBody}
                </aside>
            </div>

            {/* 下部可视区域多轨时间线 */}
            <VideoTimeline
                draft={session.draft}
                playheadMs={playheadMs}
                totalDurationMs={session.totalDurationMs}
                selection={session.selection}
                thumbnails={thumbnails}
                waveforms={waveforms}
                onPlayheadChange={setPlayheadMs}
                onPausePlayback={() => setPlaying(false)}
                onSelect={(next) => {
                    session.setSelection(next);
                    if (next && window.innerWidth < 1024 && next.kind !== "video") setMobileDrawerOpen(true);
                }}
                onAddVideo={() => setPickerKind("video")}
                onAddAudio={() => setPickerKind("audio")}
                onAddSubtitle={() => {
                    session.addSubtitle(playheadMs);
                    if (window.innerWidth < 1024) setMobileDrawerOpen(true);
                }}
                onImportSrt={() => srtInputRef.current?.click()}
                onSplit={() => {
                    const ok = session.splitAtTime(playheadMs);
                    if (!ok) toast.info("请将播放头移至视频片段内部再分割。", workbenchMessageOptions.info);
                }}
                onDuplicate={session.duplicateSelected}
                onDelete={session.deleteSelected}
                onReorderClip={session.reorderVideoClip}
                onUpdateVideoClip={session.updateVideoClip}
                onUpdateSubtitle={session.updateSubtitle}
                onUpdateAudioClip={session.updateAudioClip}
                onFinishTransient={session.finishTransient}
            />

            {/* 窄屏 / 竖屏平板底部属性抽屉 */}
            {mobileDrawerOpen ? (
                <div className="fixed inset-0 z-[920] flex flex-col justify-end bg-black/40 lg:hidden" onClick={() => setMobileDrawerOpen(false)}>
                    <div
                        className="max-h-[65dvh] rounded-t-2xl border-t shadow-xl"
                        style={{ background: theme.node.panel, borderColor: theme.node.stroke }}
                        onClick={(e) => e.stopPropagation()}
                    >
                        <div className="flex items-center justify-between border-b px-4 py-2.5" style={{ borderColor: theme.node.stroke }}>
                            <span className="text-sm font-semibold">属性设置</span>
                            <div className="flex items-center gap-2">
                                <CanvasSegments<VideoEditAspectRatio>
                                    label="画幅比例"
                                    compact
                                    value={session.draft.output.aspectRatio}
                                    onChange={(aspectRatio) => session.updateOutput({ aspectRatio })}
                                    options={aspectOptions}
                                />
                                <button
                                    type="button"
                                    aria-label="关闭属性"
                                    onClick={() => setMobileDrawerOpen(false)}
                                    className="grid size-7 place-items-center rounded hover:bg-black/5 dark:hover:bg-white/10"
                                >
                                    <X className="size-4" />
                                </button>
                            </div>
                        </div>
                        <div className="max-h-[calc(65dvh-48px)] overflow-y-auto">{inspectorBody}</div>
                    </div>
                </div>
            ) : null}

            {/* 从画布 / 我的资产 / 本地文件添加素材 */}
            <VideoAssetPickerDialog
                open={pickerKind !== null}
                kind={pickerKind ?? "video"}
                canvasNodes={canvasNodes}
                onClose={() => setPickerKind(null)}
                onSelect={(asset) => {
                    if (asset.kind === "video") session.addVideoAsset(asset);
                    else session.addAudioAsset(asset, playheadMs);
                }}
            />

            {/* 真机性能验证弹窗 */}
            <VideoEditorBenchmarkDialog open={benchmarkOpen} draft={session.draft} onClose={() => setBenchmarkOpen(false)} />

            {/* .srt 字幕本地文件选择与冲突导入确认 */}
            <input
                ref={srtInputRef}
                type="file"
                className="hidden"
                accept=".srt,application/x-subrip,text/plain"
                onChange={(e) => void handleSrtFileSelected(e.target.files?.[0])}
            />
            <CanvasDialog
                title="导入 SRT 字幕"
                open={Boolean(pendingSrtImport)}
                onClose={() => setPendingSrtImport(null)}
                width={440}
            >
                {pendingSrtImport ? (
                    <div className="mt-2 space-y-4 text-sm">
                        <p className="text-xs leading-relaxed" style={{ color: theme.node.muted }}>
                            已从「{pendingSrtImport.fileName}」解析出 <span className="font-semibold" style={{ color: theme.node.text }}>{pendingSrtImport.items.length}</span> 条字幕，当前字幕轨已有 {session.draft.subtitles.length} 条字幕。导入后均支持撤销恢复。
                        </p>
                        <div className="rounded-lg border px-3 py-2 text-xs" style={{ borderColor: theme.node.stroke }}>
                            <div className="opacity-55">首条预览（{formatTimecode(pendingSrtImport.items[0].startMs)} - {formatTimecode(pendingSrtImport.items[0].endMs)}）</div>
                            <div className="mt-1 line-clamp-2 whitespace-pre-wrap">{pendingSrtImport.items[0].text}</div>
                        </div>
                        <div className="flex flex-wrap items-center justify-end gap-2">
                            <Button type="button" variant="ghost" size="sm" onClick={() => setPendingSrtImport(null)}>
                                取消
                            </Button>
                            <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                onClick={() => {
                                    const { items } = pendingSrtImport;
                                    session.importSubtitles(items, "append");
                                    setPlayheadMs(items[0].startMs);
                                    setPendingSrtImport(null);
                                    toast.success(`已追加 ${items.length} 条字幕。`, workbenchMessageOptions.success);
                                }}
                            >
                                追加到字幕轨
                            </Button>
                            <Button
                                type="button"
                                size="sm"
                                onClick={() => {
                                    const { items } = pendingSrtImport;
                                    session.importSubtitles(items, "replace");
                                    setPlayheadMs(items[0].startMs);
                                    setPendingSrtImport(null);
                                    toast.success(`已替换为 ${items.length} 条新字幕。`, workbenchMessageOptions.success);
                                }}
                            >
                                替换现有字幕
                            </Button>
                        </div>
                    </div>
                ) : null}
            </CanvasDialog>
        </div>
    );
}
