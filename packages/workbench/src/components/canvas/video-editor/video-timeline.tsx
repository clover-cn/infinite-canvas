import { useEffect, useMemo, useRef, useState } from "react";
import {
    Copy,
    FileText,
    Film,
    Magnet,
    Maximize,
    Music,
    Plus,
    Scissors,
    Sparkles,
    Trash2,
    Type,
    ZoomIn,
    ZoomOut,
} from "lucide-react";
import {
    VIDEO_EDIT_LIMITS,
    layoutVideoTimeline,
    type VideoEditAudioClip,
    type VideoEditClip,
    type VideoEditDraft,
    type VideoEditSubtitle,
    type VideoThumbnailFrame,
} from "@infinite-canvas/shared/video-editor";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import type { EditorSelection } from "./use-video-draft-session";
import { formatRulerLabel, formatTimecode } from "./format";

type Props = {
    draft: VideoEditDraft;
    playheadMs: number;
    totalDurationMs: number;
    selection: EditorSelection;
    thumbnails: Record<string, VideoThumbnailFrame[]>;
    waveforms: Record<string, number[]>;
    onPlayheadChange: (ms: number) => void;
    onPausePlayback: () => void;
    onSelect: (next: EditorSelection) => void;
    onAddVideo: () => void;
    onAddAudio: () => void;
    onAddSubtitle: () => void;
    onImportSrt: () => void;
    onSplit: () => void;
    onDuplicate: () => void;
    onDelete: () => void;
    onReorderClip: (fromIndex: number, toIndex: number) => void;
    onUpdateVideoClip: (id: string, patch: Partial<VideoEditClip>, transient?: boolean) => void;
    onUpdateSubtitle: (id: string, patch: Partial<VideoEditSubtitle>, transient?: boolean) => void;
    onUpdateAudioClip: (id: string, patch: Partial<VideoEditAudioClip>, transient?: boolean) => void;
    onFinishTransient: () => void;
};

const TRACK_HEADER_W = 68;
const SNAP_PX = 9;
const MAX_PX_PER_SEC = 200;
const MAJOR_TICK_STEPS_MS = [
    500, 1000, 2000, 5000, 10_000, 15_000, 30_000,
    60_000, 120_000, 300_000, 600_000, 900_000, 1_800_000,
];

/**
 * 可视区域渲染的多轨时间线：
 * - 只渲染当前滚动窗口及两侧缓冲区的刻度、片段和缩略图瓦片；
 * - 拖动期间仅更新局部状态，松手才提交历史和保存；
 * - 支持磁铁吸附、左右裁剪手柄、主视频轨拖拽排序与相邻转场配置入口。
 */
export function VideoTimeline({
    draft,
    playheadMs,
    totalDurationMs,
    selection,
    thumbnails,
    waveforms,
    onPlayheadChange,
    onPausePlayback,
    onSelect,
    onAddVideo,
    onAddAudio,
    onAddSubtitle,
    onImportSrt,
    onSplit,
    onDuplicate,
    onDelete,
    onReorderClip,
    onUpdateVideoClip,
    onUpdateSubtitle,
    onUpdateAudioClip,
    onFinishTransient,
}: Props) {
    const theme = canvasThemes[useThemeStore((s) => s.theme)];
    const [pxPerSec, setPxPerSec] = useState(56);
    const [snapping, setSnapping] = useState(true);
    const [snapGuideMs, setSnapGuideMs] = useState<number | null>(null);
    const [scrollLeft, setScrollLeft] = useState(0);
    const [viewportW, setViewportW] = useState(800);
    // 主视频轨水平拖拽排序状态：仅锁定在 X 轴内平滑滑动，不产生浏览器原生拖拽残影。
    const [clipReorder, setClipReorder] = useState<{ fromIndex: number; targetIndex: number; offsetX: number; insertX: number } | null>(null);
    const [scrubbingPlayhead, setScrubbingPlayhead] = useState(false);
    const scrollRef = useRef<HTMLDivElement>(null);
    const userZoomedRef = useRef(false);
    const dragCleanupRef = useRef<(() => void) | null>(null);

    useEffect(() => () => {
        dragCleanupRef.current?.();
        dragCleanupRef.current = null;
    }, []);

    function bindPointerDrag(
        event: React.PointerEvent,
        options: {
            capture?: boolean;
            onMove: (ev: PointerEvent) => void;
            onEnd?: (cancelled: boolean) => void;
        },
    ) {
        dragCleanupRef.current?.();
        const target = event.currentTarget;
        const pointerId = event.pointerId;
        if (options.capture) {
            try {
                target.setPointerCapture(pointerId);
            } catch {}
        }
        const cleanup = () => {
            window.removeEventListener("pointermove", move);
            window.removeEventListener("pointerup", end);
            window.removeEventListener("pointercancel", end);
            if (options.capture) {
                try {
                    if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId);
                } catch {}
            }
            if (dragCleanupRef.current === cleanup) dragCleanupRef.current = null;
        };
        const move = (ev: PointerEvent) => {
            if (ev.pointerId !== pointerId) return;
            options.onMove(ev);
        };
        const end = (ev: PointerEvent) => {
            if (ev.pointerId !== pointerId) return;
            cleanup();
            options.onEnd?.(ev.type === "pointercancel");
        };
        dragCleanupRef.current = cleanup;
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", end);
        window.addEventListener("pointercancel", end);
    }

    const timeline = useMemo(() => layoutVideoTimeline(draft.videoClips, draft.transitions), [draft.videoClips, draft.transitions]);

    // 根据总时长与可视宽度动态计算“一屏完整展示全长”的缩放下限与适应值（支持长视频全景浏览）。
    const fitPxPerSec = useMemo(() => {
        const durSec = Math.max(1, totalDurationMs / 1000);
        const usableW = Math.max(240, viewportW - 48);
        return Math.max(0.25, Math.min(80, usableW / durSec));
    }, [totalDurationMs, viewportW]);

    const minPxPerSec = useMemo(() => Math.min(12, fitPxPerSec * 0.85), [fitPxPerSec]);

    // 打开草稿或时长加载/更新完成且用户未手动缩放过时，自动适配到一屏完整展示，避免超宽溢出。
    useEffect(() => {
        userZoomedRef.current = false;
    }, [draft.id]);

    useEffect(() => {
        if (userZoomedRef.current || viewportW <= 0 || totalDurationMs <= 0) return;
        setPxPerSec(fitPxPerSec);
        if (scrollRef.current) {
            scrollRef.current.scrollLeft = 0;
            setScrollLeft(0);
        }
    }, [fitPxPerSec, totalDurationMs, viewportW]);

    const displayDurationMs = Math.max(totalDurationMs, 5_000);
    const contentWidth = Math.max(viewportW, Math.ceil((displayDurationMs / 1000) * pxPerSec) + 48);

    useEffect(() => {
        const el = scrollRef.current;
        if (!el) return;
        const update = () => setViewportW(el.clientWidth || 800);
        update();
        const observer = new ResizeObserver(update);
        observer.observe(el);
        return () => observer.disconnect();
    }, []);

    // 播放头超出当前可视滚动区域时自动平滑跟进，避免播放头跑出画面看不到。
    useEffect(() => {
        const el = scrollRef.current;
        if (!el || contentWidth <= viewportW + 2) return;
        const x = (playheadMs / 1000) * pxPerSec;
        const margin = Math.min(80, viewportW * 0.15);
        if (x < el.scrollLeft + margin) {
            const next = Math.max(0, x - margin);
            el.scrollLeft = next;
            setScrollLeft(next);
        } else if (x > el.scrollLeft + viewportW - margin) {
            const next = Math.min(contentWidth - viewportW, x - viewportW + margin);
            el.scrollLeft = next;
            setScrollLeft(next);
        }
    }, [playheadMs, pxPerSec, viewportW, contentWidth]);

    function applyManualZoom(nextPxPerSec: number) {
        userZoomedRef.current = true;
        setPxPerSec(Math.max(minPxPerSec, Math.min(MAX_PX_PER_SEC, nextPxPerSec)));
    }

    function fitTimelineToView() {
        userZoomedRef.current = false;
        setPxPerSec(fitPxPerSec);
        if (scrollRef.current) {
            scrollRef.current.scrollLeft = 0;
            setScrollLeft(0);
        }
    }

    // 可视区域时间范围（两侧各留 240px 缓冲避免快速滚动闪白）。
    const visibleStartMs = Math.max(0, ((scrollLeft - 240) / pxPerSec) * 1000);
    const visibleEndMs = ((scrollLeft + viewportW + 240) / pxPerSec) * 1000;

    // 收集所有吸附锚点（播放头、片段边界、字幕边界、配乐边界）。
    const snapPointsMs = useMemo(() => {
        const points = new Set<number>([0, playheadMs]);
        for (const p of timeline.placements) {
            points.add(p.startMs);
            points.add(p.endMs);
        }
        for (const s of draft.subtitles) {
            points.add(s.startMs);
            points.add(s.endMs);
        }
        for (const a of draft.audioClips) {
            points.add(a.startMs);
            points.add(a.startMs + Math.max(0, a.trimEndMs - a.trimStartMs));
        }
        return [...points];
    }, [timeline.placements, draft.subtitles, draft.audioClips, playheadMs]);

    function applySnap(rawMs: number, ignoreMs?: number): number {
        const clamped = Math.max(0, Math.round(rawMs));
        if (!snapping) {
            setSnapGuideMs(null);
            return clamped;
        }
        const thresholdMs = (SNAP_PX / pxPerSec) * 1000;
        let best = clamped;
        let bestDist = thresholdMs + 1;
        let snappedTo: number | null = null;
        for (const pt of snapPointsMs) {
            if (ignoreMs !== undefined && Math.abs(pt - ignoreMs) < 2) continue;
            const dist = Math.abs(pt - clamped);
            if (dist <= thresholdMs && dist < bestDist) {
                best = pt;
                bestDist = dist;
                snappedTo = pt;
            }
        }
        setSnapGuideMs(snappedTo);
        return best;
    }

    function clientXToTimeMs(clientX: number): number {
        const el = scrollRef.current;
        if (!el) return 0;
        const rect = el.getBoundingClientRect();
        const x = clientX - rect.left + el.scrollLeft;
        return Math.max(0, Math.min(totalDurationMs, Math.round((x / pxPerSec) * 1000)));
    }

    function handleRulerPointerDown(event: React.PointerEvent<HTMLDivElement>, capture = false) {
        if (event.pointerType === "mouse" && event.button !== 0) return;
        onPausePlayback();
        setScrubbingPlayhead(true);
        onPlayheadChange(clientXToTimeMs(event.clientX));
        bindPointerDrag(event, {
            capture,
            onMove: (ev) => onPlayheadChange(clientXToTimeMs(ev.clientX)),
            onEnd: () => setScrubbingPlayhead(false),
        });
    }

    function handlePlayheadPointerDown(event: React.PointerEvent<HTMLDivElement>) {
        if (event.pointerType === "mouse" && event.button !== 0) return;
        event.stopPropagation();
        event.preventDefault();
        onPausePlayback();
        setScrubbingPlayhead(true);
        const el = scrollRef.current;
        let grabOffsetPx = 0;
        if (el) {
            const rect = el.getBoundingClientRect();
            // 记录按下落点与当前播放头竖线的像素偏差，长按瞬间不跳位、拖动精准跟手。
            const currentPlayheadClientX = rect.left - el.scrollLeft + (playheadMs / 1000) * pxPerSec;
            grabOffsetPx = event.clientX - currentPlayheadClientX;
        }
        bindPointerDrag(event, {
            capture: true,
            onMove: (ev) => onPlayheadChange(clientXToTimeMs(ev.clientX - grabOffsetPx)),
            onEnd: () => setScrubbingPlayhead(false),
        });
    }

    function startVideoClipPointerDown(clip: VideoEditClip, index: number, event: React.PointerEvent<HTMLDivElement>) {
        if (event.button !== 0 && event.pointerType === "mouse") return;
        event.stopPropagation();
        onSelect({ kind: "video", id: clip.id });
        const startX = event.clientX;
        const multiClip = timeline.placements.length > 1;
        let mode: "idle" | "reorder" | "scrub" = "idle";
        let latestTarget = index;

        const computeInsertTarget = (clientX: number) => {
            const el = scrollRef.current;
            if (!el) return { targetIndex: index, insertX: 0 };
            const rect = el.getBoundingClientRect();
            const pointerTrackX = clientX - rect.left + el.scrollLeft;
            let slot = timeline.placements.length;
            for (let i = 0; i < timeline.placements.length; i++) {
                const p = timeline.placements[i];
                const midX = ((p.startMs + p.durationMs / 2) / 1000) * pxPerSec;
                if (pointerTrackX < midX) {
                    slot = i;
                    break;
                }
            }
            const insertX = slot >= timeline.placements.length
                ? (totalDurationMs / 1000) * pxPerSec
                : (timeline.placements[slot].startMs / 1000) * pxPerSec;
            const targetIndex = slot > index ? slot - 1 : slot;
            return { targetIndex: Math.max(0, Math.min(timeline.placements.length - 1, targetIndex)), insertX };
        };

        bindPointerDrag(event, {
            capture: true,
            onMove: (ev) => {
                const dx = ev.clientX - startX;
                if (mode === "idle") {
                    if (Math.abs(dx) < 6) return;
                    onPausePlayback();
                    // 仅一个片段时左右滑动直接扫查播放头；多个片段时锁定水平轨道滑动重排。
                    mode = multiClip ? "reorder" : "scrub";
                }
                if (mode === "scrub") {
                    onPlayheadChange(clientXToTimeMs(ev.clientX));
                    return;
                }
                const { targetIndex, insertX } = computeInsertTarget(ev.clientX);
                latestTarget = targetIndex;
                setClipReorder({ fromIndex: index, targetIndex, offsetX: dx, insertX });
            },
            onEnd: (cancelled) => {
                if (mode === "reorder") {
                    setClipReorder(null);
                    if (!cancelled && latestTarget !== index) onReorderClip(index, latestTarget);
                }
            },
        });
    }

    function startTrimVideoClip(clip: VideoEditClip, edge: "left" | "right", event: React.PointerEvent) {
        if (event.pointerType === "mouse" && event.button !== 0) return;
        event.stopPropagation();
        onPausePlayback();
        onSelect({ kind: "video", id: clip.id });
        const asset = draft.assets.find((a) => a.id === clip.assetId);
        const maxSourceMs = Math.max(clip.trimEndMs, asset?.durationMs ?? clip.trimEndMs);
        const startX = event.clientX;
        const origStart = clip.trimStartMs;
        const origEnd = clip.trimEndMs;
        bindPointerDrag(event, {
            capture: true,
            onMove: (ev) => {
                const deltaMs = Math.round(((ev.clientX - startX) / pxPerSec) * 1000);
                if (edge === "left") {
                    const nextStart = Math.max(0, Math.min(origEnd - VIDEO_EDIT_LIMITS.minClipDurationMs, origStart + deltaMs));
                    onUpdateVideoClip(clip.id, { trimStartMs: nextStart }, true);
                } else {
                    const nextEnd = Math.max(origStart + VIDEO_EDIT_LIMITS.minClipDurationMs, Math.min(maxSourceMs, origEnd + deltaMs));
                    onUpdateVideoClip(clip.id, { trimEndMs: nextEnd }, true);
                }
            },
            onEnd: () => {
                setSnapGuideMs(null);
                onFinishTransient();
            },
        });
    }

    function startDragSubtitle(sub: VideoEditSubtitle, mode: "move" | "left" | "right", event: React.PointerEvent) {
        if (event.pointerType === "mouse" && event.button !== 0) return;
        event.stopPropagation();
        onSelect({ kind: "subtitle", id: sub.id });
        const startX = event.clientX;
        const origStart = sub.startMs;
        const origEnd = sub.endMs;
        const dur = origEnd - origStart;
        let moved = false;
        bindPointerDrag(event, {
            capture: true,
            onMove: (ev) => {
                if (!moved && Math.abs(ev.clientX - startX) < 2) return;
                moved = true;
                const deltaMs = Math.round(((ev.clientX - startX) / pxPerSec) * 1000);
                if (mode === "move") {
                    const nextStart = applySnap(Math.max(0, origStart + deltaMs), origStart);
                    onUpdateSubtitle(sub.id, { startMs: nextStart, endMs: nextStart + dur }, true);
                } else if (mode === "left") {
                    const nextStart = Math.min(origEnd - 300, applySnap(Math.max(0, origStart + deltaMs), origStart));
                    onUpdateSubtitle(sub.id, { startMs: nextStart }, true);
                } else {
                    const nextEnd = Math.max(origStart + 300, applySnap(origEnd + deltaMs, origEnd));
                    onUpdateSubtitle(sub.id, { endMs: nextEnd }, true);
                }
            },
            onEnd: () => {
                setSnapGuideMs(null);
                if (moved) onFinishTransient();
            },
        });
    }

    function startDragAudio(clip: VideoEditAudioClip, mode: "move" | "left" | "right", event: React.PointerEvent) {
        if (event.pointerType === "mouse" && event.button !== 0) return;
        event.stopPropagation();
        onSelect({ kind: "audio", id: clip.id });
        const asset = draft.assets.find((a) => a.id === clip.assetId);
        const maxSourceMs = Math.max(clip.trimEndMs, asset?.durationMs ?? clip.trimEndMs);
        const startX = event.clientX;
        const origStartMs = clip.startMs;
        const origTrimStart = clip.trimStartMs;
        const origTrimEnd = clip.trimEndMs;
        let moved = false;
        bindPointerDrag(event, {
            capture: true,
            onMove: (ev) => {
                if (!moved && Math.abs(ev.clientX - startX) < 2) return;
                moved = true;
                const deltaMs = Math.round(((ev.clientX - startX) / pxPerSec) * 1000);
                if (mode === "move") {
                    const nextStart = applySnap(Math.max(0, origStartMs + deltaMs), origStartMs);
                    onUpdateAudioClip(clip.id, { startMs: nextStart }, true);
                } else if (mode === "left") {
                    const maxShift = origTrimEnd - origTrimStart - VIDEO_EDIT_LIMITS.minClipDurationMs;
                    const shift = Math.max(-origTrimStart, Math.min(maxShift, deltaMs));
                    onUpdateAudioClip(clip.id, { startMs: Math.max(0, origStartMs + shift), trimStartMs: origTrimStart + shift }, true);
                } else {
                    const nextEnd = Math.max(origTrimStart + VIDEO_EDIT_LIMITS.minClipDurationMs, Math.min(maxSourceMs, origTrimEnd + deltaMs));
                    onUpdateAudioClip(clip.id, { trimEndMs: nextEnd }, true);
                }
            },
            onEnd: () => {
                setSnapGuideMs(null);
                if (moved) onFinishTransient();
            },
        });
    }

    // 动态选择主刻度与次刻度（主刻度间距至少 84px，兼容短视频到数小时长视频）。
    const tickStepMs = useMemo(
        () => MAJOR_TICK_STEPS_MS.find((step) => (step / 1000) * pxPerSec >= 84) ?? MAJOR_TICK_STEPS_MS[MAJOR_TICK_STEPS_MS.length - 1],
        [pxPerSec],
    );
    const subDivisions = tickStepMs === 2000 || tickStepMs === 1000 ? 4 : 5;
    const subStepMs = tickStepMs / subDivisions;
    const rulerEndMs = Math.max(displayDurationMs, Math.ceil((contentWidth / pxPerSec) * 1000));
    const rulerTicks = useMemo(() => {
        const first = Math.floor(visibleStartMs / subStepMs) * subStepMs;
        const list: Array<{ ms: number; major: boolean }> = [];
        for (let t = Math.max(0, first); t <= Math.min(rulerEndMs, visibleEndMs); t += subStepMs) {
            const rounded = Math.round(t);
            list.push({ ms: rounded, major: rounded % tickStepMs === 0 });
        }
        return list;
    }, [visibleStartMs, visibleEndMs, subStepMs, tickStepMs, rulerEndMs]);

    const canDelete = Boolean(selection) && !(selection?.kind === "video" && draft.videoClips.length <= 1);
    const playheadLeft = (playheadMs / 1000) * pxPerSec;
    const canHorizontalScroll = contentWidth > viewportW + 2;
    const blankTrackTouchClass = canHorizontalScroll ? "touch-pan-x" : "touch-none";
    const playheadBubbleLeft = TRACK_HEADER_W + Math.max(38, Math.min(Math.max(38, viewportW - 38), playheadLeft - scrollLeft));

    return (
        <div
            className="flex shrink-0 flex-col border-t select-none"
            style={{ background: theme.node.panel, borderColor: theme.node.stroke, color: theme.node.text }}
        >
            {/* 时间线操作栏（极简扁平无底色按钮） */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5" style={{ borderColor: theme.node.stroke }}>
                <div className="flex flex-wrap items-center gap-0.5">
                    <TimelineAction icon={<Plus className="size-3.5" />} label="加视频" onClick={onAddVideo} />
                    <TimelineAction icon={<Type className="size-3.5" />} label="加字幕" onClick={onAddSubtitle} />
                    <TimelineAction icon={<FileText className="size-3.5" />} label="导入字幕" title="导入 .srt 字幕文件" onClick={onImportSrt} />
                    <TimelineAction icon={<Music className="size-3.5" />} label="加配乐" onClick={onAddAudio} />
                    <span className="mx-1 h-4 w-px opacity-20" style={{ background: theme.node.text }} />
                    <TimelineAction icon={<Scissors className="size-3.5" />} label="分割" title="在播放头位置分割（S）" onClick={onSplit} />
                    <TimelineAction icon={<Copy className="size-3.5" />} label="复制" disabled={!selection || selection.kind === "transition"} onClick={onDuplicate} />
                    <TimelineAction icon={<Trash2 className="size-3.5" />} label="删除" danger disabled={!canDelete} onClick={onDelete} />
                </div>

                <div className="flex items-center gap-1">
                    <button
                        type="button"
                        title={snapping ? "已开启吸附" : "已关闭吸附"}
                        onClick={() => setSnapping((s) => !s)}
                        className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs transition-colors hover:bg-black/5 dark:hover:bg-white/10"
                        style={snapping ? { background: theme.toolbar.activeBg, color: theme.toolbar.activeText } : { color: theme.node.muted }}
                    >
                        <Magnet className="size-3.5" />
                        <span className="hidden sm:inline">吸附</span>
                    </button>
                    <button
                        type="button"
                        title="自适应铺满整个时间线"
                        onClick={fitTimelineToView}
                        className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs transition-colors hover:bg-black/5 dark:hover:bg-white/10"
                        style={{ color: theme.node.muted }}
                    >
                        <Maximize className="size-3.5" />
                        <span className="hidden sm:inline">适应全长</span>
                    </button>
                    <button
                        type="button"
                        aria-label="缩小时间线"
                        onClick={() => applyManualZoom(pxPerSec * 0.78)}
                        className="grid size-7 place-items-center rounded-md transition-colors hover:bg-black/5 dark:hover:bg-white/10"
                    >
                        <ZoomOut className="size-3.5" />
                    </button>
                    <input
                        type="range"
                        aria-label="时间线缩放"
                        min={0}
                        max={100}
                        value={Math.round(
                            (Math.log(Math.max(minPxPerSec, pxPerSec) / minPxPerSec) /
                                Math.max(0.001, Math.log(MAX_PX_PER_SEC / minPxPerSec))) *
                                100,
                        )}
                        onChange={(e) => {
                            const ratio = Number(e.target.value) / 100;
                            applyManualZoom(minPxPerSec * Math.pow(MAX_PX_PER_SEC / minPxPerSec, ratio));
                        }}
                        className="w-20 accent-current sm:w-24"
                    />
                    <button
                        type="button"
                        aria-label="放大时间线"
                        onClick={() => applyManualZoom(pxPerSec * 1.28)}
                        className="grid size-7 place-items-center rounded-md transition-colors hover:bg-black/5 dark:hover:bg-white/10"
                    >
                        <ZoomIn className="size-3.5" />
                    </button>
                </div>
            </div>

            {/* 左侧固定轨道头 + 右侧横向滚动可视区域 */}
            <div className="relative flex h-56 sm:h-60">
                {/* 按住或拖动播放头时，在刻度尺正上方显示高对比实时时间码气泡，避开手指遮挡与容器裁切 */}
                {scrubbingPlayhead ? (
                    <div
                        className="pointer-events-none absolute -top-7 z-40 -translate-x-1/2 rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums shadow-sm"
                        style={{
                            left: playheadBubbleLeft,
                            background: theme.node.activeStroke,
                            color: theme.canvas.background,
                        }}
                    >
                        {formatTimecode(playheadMs)}
                    </div>
                ) : null}
                <div className="flex shrink-0 flex-col border-r text-[11px]" style={{ width: TRACK_HEADER_W, borderColor: theme.node.stroke, color: theme.node.muted }}>
                    <div className="h-7 border-b px-2 leading-7" style={{ borderColor: theme.node.stroke }}>时间</div>
                    <div className="flex h-12 items-center gap-1.5 border-b px-2" style={{ borderColor: theme.node.stroke }}>
                        <Type className="size-3.5 shrink-0" /><span>字幕</span>
                    </div>
                    <div className="flex h-20 items-center gap-1.5 border-b px-2" style={{ borderColor: theme.node.stroke }}>
                        <Film className="size-3.5 shrink-0" /><span>主轨</span>
                    </div>
                    <div className="flex flex-1 items-center gap-1.5 px-2">
                        <Music className="size-3.5 shrink-0" /><span>配乐</span>
                    </div>
                </div>

                <div
                    ref={scrollRef}
                    onScroll={(e) => setScrollLeft(e.currentTarget.scrollLeft)}
                    onWheel={(e) => {
                        if (e.ctrlKey || e.metaKey) {
                            e.preventDefault();
                            applyManualZoom(pxPerSec * (e.deltaY > 0 ? 0.86 : 1.16));
                        } else if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && scrollRef.current) {
                            // 鼠标滚轮直接横向滚动时间线，无需手动拉底部滚动条。
                            scrollRef.current.scrollLeft += e.deltaY;
                            setScrollLeft(scrollRef.current.scrollLeft);
                        }
                    }}
                    className="thin-scrollbar relative flex-1 overflow-x-auto overflow-y-hidden"
                >
                    <div
                        className="relative h-full"
                        style={{ width: contentWidth }}
                        onDragStart={(e) => e.preventDefault()}
                    >
                        {/* 时间刻度尺（含主刻度与细分次刻度） */}
                        <div
                            onPointerDown={(ev) => handleRulerPointerDown(ev, true)}
                            className="relative h-7 cursor-ew-resize border-b touch-none"
                            style={{ borderColor: theme.node.stroke }}
                        >
                            {rulerTicks.map(({ ms, major }) => (
                                <div key={ms} className="pointer-events-none absolute top-0 bottom-0" style={{ left: (ms / 1000) * pxPerSec }}>
                                    <div
                                        className={major ? "h-3 w-px opacity-45" : "h-1.5 w-px opacity-25"}
                                        style={{ background: theme.node.text }}
                                    />
                                    {major ? (
                                        <span className="absolute left-1 top-2.5 text-[10px] leading-none tabular-nums opacity-65">
                                            {formatRulerLabel(ms)}
                                        </span>
                                    ) : null}
                                </div>
                            ))}
                        </div>

                        {/* 字幕轨（可视区域过滤） */}
                        <div
                            onPointerDown={(ev) => handleRulerPointerDown(ev, !canHorizontalScroll)}
                            className={`relative h-12 border-b ${blankTrackTouchClass}`}
                            style={{ borderColor: theme.node.stroke }}
                        >
                            {draft.subtitles
                                .filter((s) => s.endMs >= visibleStartMs && s.startMs <= visibleEndMs)
                                .map((sub) => {
                                    const left = (sub.startMs / 1000) * pxPerSec;
                                    const width = Math.max(24, ((sub.endMs - sub.startMs) / 1000) * pxPerSec);
                                    const selected = selection?.kind === "subtitle" && selection.id === sub.id;
                                    return (
                                        <div
                                            key={sub.id}
                                            onPointerDown={(ev) => startDragSubtitle(sub, "move", ev)}
                                            onContextMenu={(ev) => ev.preventDefault()}
                                            className="absolute top-2 bottom-2 flex cursor-ew-resize items-center overflow-hidden rounded-md border px-2 text-xs touch-none"
                                            style={{
                                                left,
                                                width,
                                                background: selected ? theme.toolbar.activeBg : theme.canvas.background,
                                                borderColor: selected ? theme.node.activeStroke : theme.node.stroke,
                                            }}
                                        >
                                            {width >= 44 ? (
                                                <div
                                                    onPointerDown={(ev) => startDragSubtitle(sub, "left", ev)}
                                                    className="absolute left-0 top-0 bottom-0 w-2.5 cursor-ew-resize touch-none"
                                                />
                                            ) : null}
                                            <span className="truncate">{sub.text || "空字幕"}</span>
                                            {width >= 44 ? (
                                                <div
                                                    onPointerDown={(ev) => startDragSubtitle(sub, "right", ev)}
                                                    className="absolute right-0 top-0 bottom-0 w-2.5 cursor-ew-resize touch-none"
                                                />
                                            ) : null}
                                        </div>
                                    );
                                })}
                        </div>

                        {/* 主视频轨（水平锁轴滑动排序、缩略图瓦片池复用、左右裁剪手柄、转场徽章） */}
                        <div
                            onPointerDown={(ev) => handleRulerPointerDown(ev, !canHorizontalScroll)}
                            className={`relative h-20 border-b ${blankTrackTouchClass}`}
                            style={{ borderColor: theme.node.stroke }}
                        >
                            {timeline.placements
                                .filter((p) => p.endMs >= visibleStartMs && p.startMs <= visibleEndMs)
                                .map((placement) => {
                                    const { clip, index, startMs, endMs, durationMs } = placement;
                                    const asset = draft.assets.find((a) => a.id === clip.assetId);
                                    const left = (startMs / 1000) * pxPerSec;
                                    const width = Math.max(28, (durationMs / 1000) * pxPerSec);
                                    const selected = selection?.kind === "video" && selection.id === clip.id;
                                    const isReordering = clipReorder?.fromIndex === index;
                                    const frames = asset?.storageKey ? thumbnails[asset.storageKey] ?? [] : [];
                                    const tileW = 64;
                                    const tileCount = Math.max(1, Math.ceil(width / tileW));
                                    return (
                                        <div
                                            key={clip.id}
                                            onPointerDown={(ev) => startVideoClipPointerDown(clip, index, ev)}
                                            className={`absolute top-2 bottom-2 overflow-hidden rounded-lg border-2 touch-none ${timeline.placements.length > 1 ? "cursor-ew-resize" : "cursor-pointer"} ${isReordering ? "z-20 opacity-90 shadow-md" : ""}`}
                                            style={{
                                                left,
                                                width,
                                                transform: isReordering ? `translateX(${clipReorder.offsetX}px)` : undefined,
                                                background: theme.canvas.background,
                                                borderColor: selected || isReordering ? theme.node.activeStroke : theme.node.stroke,
                                            }}
                                        >
                                            {/* 可视区域缩略图帧池复用 */}
                                            {frames.length > 0 ? (
                                                <div className="pointer-events-none flex h-full w-full overflow-hidden opacity-85">
                                                    {Array.from({ length: tileCount }).map((_, idx) => {
                                                        const tileLeftPx = left + idx * tileW;
                                                        if (tileLeftPx + tileW < scrollLeft - 120 || tileLeftPx > scrollLeft + viewportW + 120) {
                                                            return <div key={idx} style={{ width: tileW, flexShrink: 0 }} />;
                                                        }
                                                        // 按当前瓦片中心点对应的时间线像素精确换算源素材时间，避免尾部错位。
                                                        const tileCenterOffsetMs = (((idx + 0.5) * tileW) / pxPerSec) * 1000;
                                                        const sourceTime = Math.min(clip.trimEndMs, clip.trimStartMs + tileCenterOffsetMs);
                                                        const nearest = pickNearestFrame(frames, sourceTime);
                                                        return nearest ? (
                                                            <img
                                                                key={idx}
                                                                src={nearest.url}
                                                                alt=""
                                                                loading="lazy"
                                                                draggable={false}
                                                                className="h-full shrink-0 object-cover"
                                                                style={{ width: tileW }}
                                                            />
                                                        ) : <div key={idx} style={{ width: tileW, flexShrink: 0 }} />;
                                                    })}
                                                </div>
                                            ) : null}

                                            {/* 片段标签 */}
                                            <div className="pointer-events-none absolute inset-x-2 top-1 flex items-center justify-between gap-1 text-[11px]">
                                                <span className="truncate rounded bg-black/55 px-1.5 py-0.5 text-white">
                                                    {asset?.name || `片段 ${index + 1}`}
                                                </span>
                                                <span className="shrink-0 rounded bg-black/55 px-1 py-0.5 text-[10px] tabular-nums text-white/90">
                                                    {(durationMs / 1000).toFixed(1)}s
                                                </span>
                                            </div>

                                            {/* 左右高触控命中区裁剪手柄 */}
                                            <div
                                                title="拖动裁剪入点"
                                                onPointerDown={(ev) => startTrimVideoClip(clip, "left", ev)}
                                                className="absolute left-0 top-0 bottom-0 flex w-3 cursor-ew-resize items-center justify-center bg-black/35 hover:bg-black/55"
                                            >
                                                <span className="h-5 w-0.5 rounded-full bg-white/90" />
                                            </div>
                                            <div
                                                title="拖动裁剪出点"
                                                onPointerDown={(ev) => startTrimVideoClip(clip, "right", ev)}
                                                className="absolute right-0 top-0 bottom-0 flex w-3 cursor-ew-resize items-center justify-center bg-black/35 hover:bg-black/55"
                                            >
                                                <span className="h-5 w-0.5 rounded-full bg-white/90" />
                                            </div>

                                            {/* 与下一片段衔接处的转场节点 */}
                                            {index < timeline.placements.length - 1 ? (() => {
                                                const nextClip = timeline.placements[index + 1].clip;
                                                const hasTransition = Boolean(placement.transitionOut);
                                                const transSelected = selection?.kind === "transition" &&
                                                    selection.fromClipId === clip.id &&
                                                    selection.toClipId === nextClip.id;
                                                return (
                                                    <button
                                                        type="button"
                                                        title={hasTransition ? "编辑转场" : "添加转场"}
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            onSelect({ kind: "transition", fromClipId: clip.id, toClipId: nextClip.id });
                                                        }}
                                                        className="absolute right-1 bottom-1 z-10 inline-flex h-5 items-center gap-0.5 rounded px-1.5 text-[10px] shadow-sm transition-colors"
                                                        style={{
                                                            background: transSelected || hasTransition ? theme.node.activeStroke : "rgba(0,0,0,0.62)",
                                                            color: transSelected || hasTransition ? theme.canvas.background : "#ffffff",
                                                        }}
                                                    >
                                                        <Sparkles className="size-2.5" />
                                                        <span>{hasTransition ? `${(placement.transitionOut!.durationMs / 1000).toFixed(1)}s` : "转场"}</span>
                                                    </button>
                                                );
                                            })() : null}

                                            {/* 确保 endMs 引用完整 */}
                                            <span className="sr-only">{endMs}</span>
                                        </div>
                                    );
                                })}

                            {/* 多片段水平重排落点指示线 */}
                            {clipReorder ? (
                                <div
                                    className="pointer-events-none absolute top-1 bottom-1 z-30 w-1 -translate-x-1/2 rounded-full"
                                    style={{ left: clipReorder.insertX, background: theme.node.activeStroke }}
                                />
                            ) : null}
                        </div>

                        {/* 配乐轨（含轻量波形可视化） */}
                        <div
                            onPointerDown={(ev) => handleRulerPointerDown(ev, !canHorizontalScroll)}
                            className={`relative h-[calc(100%-9.75rem)] ${blankTrackTouchClass}`}
                        >
                            {draft.audioClips
                                .filter((a) => a.startMs + (a.trimEndMs - a.trimStartMs) >= visibleStartMs && a.startMs <= visibleEndMs)
                                .map((clip) => {
                                    const asset = draft.assets.find((a) => a.id === clip.assetId);
                                    const dur = Math.max(VIDEO_EDIT_LIMITS.minClipDurationMs, clip.trimEndMs - clip.trimStartMs);
                                    const left = (clip.startMs / 1000) * pxPerSec;
                                    const width = Math.max(28, (dur / 1000) * pxPerSec);
                                    const selected = selection?.kind === "audio" && selection.id === clip.id;
                                    const peaks = asset?.storageKey ? waveforms[asset.storageKey] ?? [] : [];
                                    return (
                                        <div
                                            key={clip.id}
                                            onPointerDown={(ev) => startDragAudio(clip, "move", ev)}
                                            onContextMenu={(ev) => ev.preventDefault()}
                                            className="absolute top-2 bottom-2 flex cursor-ew-resize flex-col justify-between overflow-hidden rounded-md border px-2 py-1 text-[11px] touch-none"
                                            style={{
                                                left,
                                                width,
                                                background: selected ? theme.toolbar.activeBg : theme.canvas.background,
                                                borderColor: selected ? theme.node.activeStroke : theme.node.stroke,
                                            }}
                                        >
                                            <div className="truncate font-medium">{asset?.name || "背景配乐"}</div>
                                            <AudioWaveformBars
                                                peaks={peaks}
                                                trimStartMs={clip.trimStartMs}
                                                trimEndMs={clip.trimEndMs}
                                                color={theme.node.muted}
                                            />
                                            {width >= 44 ? (
                                                <div
                                                    onPointerDown={(ev) => startDragAudio(clip, "left", ev)}
                                                    className="absolute left-0 top-0 bottom-0 w-2.5 cursor-ew-resize touch-none"
                                                />
                                            ) : null}
                                            {width >= 44 ? (
                                                <div
                                                    onPointerDown={(ev) => startDragAudio(clip, "right", ev)}
                                                    className="absolute right-0 top-0 bottom-0 w-2.5 cursor-ew-resize touch-none"
                                                />
                                            ) : null}
                                        </div>
                                    );
                                })}
                        </div>

                        {/* 吸附竖向参考线 */}
                        {snapGuideMs !== null ? (
                            <div
                                className="pointer-events-none absolute top-0 bottom-0 z-20 w-px opacity-75"
                                style={{ left: (snapGuideMs / 1000) * pxPerSec, background: theme.node.activeStroke }}
                            />
                        ) : null}

                        {/* 可拖拽播放头滑杆：扩大透明命中热区，悬停与长按拖动时提供明确视觉反馈 */}
                        <div
                            role="slider"
                            aria-label="播放时间线位置"
                            aria-valuemin={0}
                            aria-valuemax={Math.round(totalDurationMs / 1000)}
                            aria-valuenow={Math.round(playheadMs / 1000)}
                            onPointerDown={handlePlayheadPointerDown}
                            onContextMenu={(ev) => ev.preventDefault()}
                            onDragStart={(ev) => ev.preventDefault()}
                            className={`group absolute top-0 bottom-0 z-30 flex w-6 -translate-x-1/2 flex-col items-center touch-none select-none ${scrubbingPlayhead ? "cursor-grabbing" : "cursor-grab"}`}
                            style={{ left: playheadLeft }}
                        >
                            {/* 顶部宽触控抓手热区（36×32px） */}
                            <div className="relative -mx-1.5 flex h-8 w-9 shrink-0 items-start justify-center pt-0.5">
                                <div
                                    className={`flex h-4 w-3.5 items-center justify-center gap-[2px] rounded-t-xs rounded-b-md transition-transform duration-100 ${scrubbingPlayhead ? "scale-125" : "group-hover:scale-110"}`}
                                    style={{
                                        background: theme.node.activeStroke,
                                        boxShadow: scrubbingPlayhead
                                            ? `0 0 0 5px color-mix(in srgb, ${theme.node.activeStroke} 24%, transparent)`
                                            : undefined,
                                    }}
                                >
                                    <span className="h-2 w-[1.5px] rounded-full opacity-75" style={{ background: theme.canvas.background }} />
                                    <span className="h-2 w-[1.5px] rounded-full opacity-75" style={{ background: theme.canvas.background }} />
                                </div>
                            </div>
                            {/* 贯通全轨竖线（默认 2px，悬停与长按拖动时加粗并显示柔和光晕带） */}
                            <div className="relative -mt-4 flex w-full flex-1 justify-center">
                                <div
                                    className={`h-full transition-all duration-100 ${scrubbingPlayhead ? "w-3.5 opacity-100" : "w-2.5 opacity-0 group-hover:opacity-100"}`}
                                    style={{
                                        background: `color-mix(in srgb, ${theme.node.activeStroke} ${scrubbingPlayhead ? "18%" : "12%"}, transparent)`,
                                    }}
                                />
                                <div
                                    className={`pointer-events-none absolute inset-y-0 left-1/2 -translate-x-1/2 transition-all duration-100 ${scrubbingPlayhead ? "w-[3px]" : "w-0.5 group-hover:w-[2.5px]"}`}
                                    style={{ background: theme.node.activeStroke }}
                                />
                            </div>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    );
}

function TimelineAction({
    icon,
    label,
    title,
    disabled,
    danger,
    onClick,
}: {
    icon: React.ReactNode;
    label: string;
    title?: string;
    disabled?: boolean;
    danger?: boolean;
    onClick: () => void;
}) {
    return (
        <button
            type="button"
            title={title ?? label}
            disabled={disabled}
            onClick={onClick}
            className={`inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs transition-colors hover:bg-black/5 dark:hover:bg-white/10 disabled:pointer-events-none disabled:opacity-35 ${danger ? "text-red-500" : ""}`}
        >
            {icon}
            <span className="hidden sm:inline">{label}</span>
        </button>
    );
}

function pickNearestFrame(frames: VideoThumbnailFrame[], timeMs: number): VideoThumbnailFrame | undefined {
    if (!frames.length) return undefined;
    let lo = 0;
    let hi = frames.length - 1;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (frames[mid].timeMs < timeMs) lo = mid + 1;
        else hi = mid;
    }
    const right = frames[lo];
    const left = lo > 0 ? frames[lo - 1] : undefined;
    if (left && right) {
        return Math.abs(left.timeMs - timeMs) <= Math.abs(right.timeMs - timeMs) ? left : right;
    }
    return right ?? frames[frames.length - 1];
}

/** 轻量波形条，基于代理阶段提取的 100ms 峰值数组渲染。 */
function AudioWaveformBars({
    peaks,
    trimStartMs,
    trimEndMs,
    color,
}: {
    peaks: number[];
    trimStartMs: number;
    trimEndMs: number;
    color: string;
}) {
    if (!peaks.length) {
        return <div className="h-3 w-full rounded-sm opacity-20" style={{ background: color }} />;
    }
    const startIdx = Math.floor(trimStartMs / VIDEO_EDIT_LIMITS.waveformBucketMs);
    const endIdx = Math.max(startIdx + 1, Math.ceil(trimEndMs / VIDEO_EDIT_LIMITS.waveformBucketMs));
    const slice = peaks.slice(startIdx, endIdx);
    const barCount = Math.min(48, Math.max(8, slice.length));
    const step = Math.max(1, Math.floor(slice.length / barCount));
    const bars: number[] = [];
    for (let i = 0; i < slice.length && bars.length < barCount; i += step) {
        bars.push(slice[i]);
    }
    return (
        <div className="pointer-events-none flex h-4 items-end gap-[2px] opacity-65">
            {bars.map((v, i) => (
                <div
                    key={i}
                    className="flex-1 rounded-full"
                    style={{ height: `${Math.max(18, Math.min(100, Math.round(v * 100)))}%`, background: color }}
                />
            ))}
        </div>
    );
}
