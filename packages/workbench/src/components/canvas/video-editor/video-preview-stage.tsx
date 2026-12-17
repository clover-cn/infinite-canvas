import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Maximize2, Minimize2, Pause, Play, Volume2, VolumeX } from "lucide-react";
import {
    layoutVideoTimeline,
    resolveVideoDraftOutputSize,
    type VideoEditDraft,
    type VideoEditSubtitle,
    type VideoEditTransition,
} from "@infinite-canvas/shared/video-editor";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { formatTimecode } from "./format";

type Props = {
    draft: VideoEditDraft;
    playheadMs: number;
    playing: boolean;
    totalDurationMs: number;
    mediaUrls: Record<string, string>;
    proxyStatus: Record<string, "idle" | "building" | "ready" | "fallback">;
    transitionPrerenderUrls: Record<string, string>;
    selectedSubtitleId: string | null;
    onPlayheadChange: (ms: number) => void;
    onPlayingChange: (playing: boolean) => void;
    onSelectSubtitle: (id: string) => void;
    onDragSubtitlePosition: (id: string, x: number, y: number, done: boolean) => void;
    onToggleFitMode: () => void;
};

/**
 * 四端统一代理预览舞台：
 * - 优先流式播放低清短 GOP 代理，不把大视频读进 JS 内存；
 * - 支持双片段实时转场（交叉淡化 / 淡黑 / 左右滑动），并在存在局部预渲染缓存时切单流播放；
 * - 实时渲染归一化坐标字幕层，支持直接在画面上拖拽定位。
 */
export function VideoPreviewStage({
    draft,
    playheadMs,
    playing,
    totalDurationMs,
    mediaUrls,
    proxyStatus,
    transitionPrerenderUrls,
    selectedSubtitleId,
    onPlayheadChange,
    onPlayingChange,
    onSelectSubtitle,
    onDragSubtitlePosition,
    onToggleFitMode,
}: Props) {
    const theme = canvasThemes[useThemeStore((s) => s.theme)];
    const [stageMuted, setStageMuted] = useState(false);
    const [mediaReadyTick, setMediaReadyTick] = useState(0);
    const [playbackError, setPlaybackError] = useState("");
    const stageRef = useRef<HTMLDivElement>(null);
    const primaryVideoRef = useRef<HTMLVideoElement>(null);
    const secondaryVideoRef = useRef<HTMLVideoElement>(null);
    const prerenderVideoRef = useRef<HTMLVideoElement>(null);
    const audioElsRef = useRef<Map<string, HTMLAudioElement>>(new Map());
    const rafRef = useRef<number | null>(null);
    const lastTickRef = useRef<number>(0);
    const playheadRef = useRef<number>(playheadMs);
    const dragCleanupRef = useRef<(() => void) | null>(null);
    playheadRef.current = playheadMs;

    const timeline = useMemo(() => layoutVideoTimeline(draft.videoClips, draft.transitions), [draft.videoClips, draft.transitions]);
    const outputSize = useMemo(() => resolveVideoDraftOutputSize(draft), [draft]);
    const aspectRatioStyle = `${outputSize.width} / ${outputSize.height}`;

    // 计算当前播放头命中的主片段与可能处于重叠转场期的相邻片段。
    const activeState = useMemo(() => {
        const placements = timeline.placements;
        if (!placements.length) return { primary: null, incoming: null, transition: null as VideoEditTransition | null, transitionProgress: 0 };
        const clamped = Math.min(Math.max(0, playheadMs), Math.max(0, totalDurationMs));
        for (let i = 0; i < placements.length; i++) {
            const p = placements[i];
            const next = placements[i + 1];
            if (next && p.transitionOut && clamped >= next.startMs && clamped < p.endMs) {
                const dur = Math.max(1, p.endMs - next.startMs);
                return {
                    primary: p,
                    incoming: next,
                    transition: p.transitionOut,
                    transitionProgress: Math.min(1, Math.max(0, (clamped - next.startMs) / dur)),
                };
            }
            if (clamped >= p.startMs && (clamped < p.endMs || i === placements.length - 1)) {
                return { primary: p, incoming: null, transition: null, transitionProgress: 0 };
            }
        }
        return { primary: placements[0], incoming: null, transition: null, transitionProgress: 0 };
    }, [timeline.placements, playheadMs, totalDurationMs]);

    const activePrerenderUrl = activeState.transition
        ? transitionPrerenderUrls[`${activeState.transition.fromClipId}:${activeState.transition.toClipId}`]
        : undefined;

    const primaryUrl = activeState.primary ? mediaUrls[activeState.primary.clip.assetId] : undefined;
    const incomingUrl = activeState.incoming ? mediaUrls[activeState.incoming.clip.assetId] : undefined;
    const isBuildingProxy = activeState.primary ? proxyStatus[activeState.primary.clip.assetId] === "building" : false;

    const visibleSubtitles = useMemo(
        () => draft.subtitles.filter((s) => playheadMs >= s.startMs && playheadMs <= s.endMs),
        [draft.subtitles, playheadMs],
    );

    const activeStateRef = useRef(activeState);
    activeStateRef.current = activeState;

    // 播放主时钟循环：主视频正常解码推进时直接以视频真实 currentTime 驱动播放头，确保音画与时间线严格对齐。
    useEffect(() => {
        if (!playing) {
            if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
            rafRef.current = null;
            return;
        }
        lastTickRef.current = performance.now();
        const step = (now: number) => {
            const delta = Math.min(100, Math.max(0, now - lastTickRef.current));
            lastTickRef.current = now;
            const { primary, transition } = activeStateRef.current;
            const videoEl = primaryVideoRef.current;
            let next = playheadRef.current + delta;
            if (primary && !transition && videoEl && !videoEl.paused && videoEl.readyState >= 2) {
                const videoTimelineMs = primary.startMs + (videoEl.currentTime * 1000 - primary.clip.trimStartMs);
                // 仅在视频真实时间落在当前片段合理窗口内时采用视频时钟，防止跳段瞬间回弹。
                if (videoTimelineMs >= primary.startMs - 40 && videoTimelineMs <= primary.endMs + 80) {
                    next = Math.max(primary.startMs, Math.min(primary.endMs, videoTimelineMs));
                }
            }
            if (next >= totalDurationMs) {
                onPlayheadChange(totalDurationMs);
                onPlayingChange(false);
                return;
            }
            onPlayheadChange(next);
            rafRef.current = requestAnimationFrame(step);
        };
        rafRef.current = requestAnimationFrame(step);
        return () => {
            if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
            rafRef.current = null;
        };
    }, [playing, totalDurationMs, onPlayheadChange, onPlayingChange]);

    // 同步主视频、转场入场视频与局部预渲染流的时间与音量（含媒体就绪回补）。
    useEffect(() => {
        const syncVideo = (el: HTMLVideoElement | null, url: string | undefined, targetSec: number, volume: number, active: boolean) => {
            if (!el) return;
            if (!active || !url) {
                if (!el.paused) el.pause();
                return;
            }
            if (el.dataset.srcKey !== url) {
                el.dataset.srcKey = url;
                el.src = url;
                el.load();
                setPlaybackError("");
            }
            const shouldMute = stageMuted || volume <= 0.001;
            el.muted = shouldMute;
            el.volume = Math.min(1, Math.max(0, volume));
            if (el.readyState < 1) return;
            const maxTime = Number.isFinite(el.duration) && el.duration > 0 ? Math.max(0, el.duration - 0.04) : targetSec;
            const safeTarget = Math.max(0, Math.min(maxTime, targetSec));
            const drift = Math.abs((el.currentTime || 0) - safeTarget);
            if (!playing) {
                if (!el.paused) el.pause();
                if (drift > 0.03) {
                    try { el.currentTime = safeTarget; } catch {}
                } else if (safeTarget === 0 && el.readyState < 2 && el.currentTime === 0) {
                    // 触发浏览器在暂停首帧时立即解码并绘制第 0 帧画面，避免静止黑屏。
                    try { el.currentTime = 0.001; } catch {}
                }
            } else {
                if (drift > 0.25) {
                    try { el.currentTime = safeTarget; } catch {}
                }
                if (el.paused) {
                    void el.play().catch((err: unknown) => {
                        if (err instanceof DOMException && err.name === "NotAllowedError" && !el.muted) {
                            el.muted = true;
                            setStageMuted(true);
                            void el.play().catch(() => {});
                        }
                    });
                }
            }
        };

        const { primary, incoming, transition, transitionProgress } = activeState;
        if (activePrerenderUrl && transition && primary && incoming) {
            const trTimeSec = (playheadMs - incoming.startMs) / 1000;
            syncVideo(prerenderVideoRef.current, activePrerenderUrl, Math.max(0, trTimeSec), 0, true);
            syncVideo(primaryVideoRef.current, undefined, 0, 0, false);
            syncVideo(secondaryVideoRef.current, undefined, 0, 0, false);
        } else {
            syncVideo(prerenderVideoRef.current, undefined, 0, 0, false);
            if (primary) {
                const srcSec = (primary.clip.trimStartMs + Math.max(0, playheadMs - primary.startMs)) / 1000;
                const baseVol = primary.clip.muted ? 0 : primary.clip.volume;
                const fadedVol = transition ? baseVol * (1 - transitionProgress) : baseVol;
                syncVideo(primaryVideoRef.current, primaryUrl, srcSec, fadedVol, true);
            } else {
                syncVideo(primaryVideoRef.current, undefined, 0, 0, false);
            }
            if (incoming && transition) {
                const inSec = (incoming.clip.trimStartMs + Math.max(0, playheadMs - incoming.startMs)) / 1000;
                const baseVol = incoming.clip.muted ? 0 : incoming.clip.volume;
                syncVideo(secondaryVideoRef.current, incomingUrl, inSec, baseVol * transitionProgress, true);
            } else {
                syncVideo(secondaryVideoRef.current, undefined, 0, 0, false);
            }
        }
    }, [activeState, activePrerenderUrl, primaryUrl, incomingUrl, playheadMs, playing, stageMuted, mediaReadyTick]);

    // 同步配乐轨音频播放、裁剪区间、音量及淡入淡出。
    useEffect(() => {
        const activeIds = new Set(draft.audioClips.map((c) => c.id));
        for (const [id, el] of audioElsRef.current) {
            if (!activeIds.has(id)) {
                el.pause();
                el.removeAttribute("src");
                audioElsRef.current.delete(id);
            }
        }
        for (const clip of draft.audioClips) {
            const url = mediaUrls[clip.assetId];
            if (!url) continue;
            let el = audioElsRef.current.get(clip.id);
            if (!el) {
                el = document.createElement("audio");
                el.preload = "auto";
                audioElsRef.current.set(clip.id, el);
            }
            if (el.dataset.srcKey !== url) {
                el.dataset.srcKey = url;
                el.src = url;
            }
            const clipDuration = Math.max(50, clip.trimEndMs - clip.trimStartMs);
            const clipEndOnTimeline = clip.startMs + clipDuration;
            const inWindow = playheadMs >= clip.startMs && playheadMs < clipEndOnTimeline;
            if (!inWindow || !playing) {
                if (!el.paused) el.pause();
                continue;
            }
            const localMs = playheadMs - clip.startMs;
            const targetSec = (clip.trimStartMs + localMs) / 1000;
            const fadeInFactor = clip.fadeInMs > 0 && localMs < clip.fadeInMs ? localMs / clip.fadeInMs : 1;
            const remainingMs = clipDuration - localMs;
            const fadeOutFactor = clip.fadeOutMs > 0 && remainingMs < clip.fadeOutMs ? remainingMs / clip.fadeOutMs : 1;
            el.muted = stageMuted;
            el.volume = Math.min(1, Math.max(0, clip.volume * fadeInFactor * fadeOutFactor));
            if (Math.abs((el.currentTime || 0) - targetSec) > 0.25 && el.readyState >= 1) el.currentTime = targetSec;
            if (el.paused && el.readyState >= 2) void el.play().catch(() => {});
        }
    }, [draft.audioClips, mediaUrls, playheadMs, playing, stageMuted]);

    // 卸载时释放全部动态创建的音频元素，并清理可能仍在进行的拖拽监听。
    useEffect(() => () => {
        dragCleanupRef.current?.();
        dragCleanupRef.current = null;
        for (const el of audioElsRef.current.values()) {
            el.pause();
            el.removeAttribute("src");
            el.load();
        }
        audioElsRef.current.clear();
    }, []);

    function startSubtitleDrag(sub: VideoEditSubtitle, event: React.PointerEvent<HTMLDivElement>) {
        if (event.pointerType === "mouse" && event.button !== 0) return;
        event.stopPropagation();
        const activeEl = document.activeElement;
        if (activeEl instanceof HTMLElement && (activeEl.tagName === "INPUT" || activeEl.tagName === "TEXTAREA")) {
            activeEl.blur();
        }
        onSelectSubtitle(sub.id);
        const container = stageRef.current;
        if (!container) return;
        const initRect = container.getBoundingClientRect();
        if (initRect.width <= 0 || initRect.height <= 0) return;

        dragCleanupRef.current?.();
        const target = event.currentTarget;
        const pointerId = event.pointerId;
        const startClientX = event.clientX;
        const startClientY = event.clientY;
        // 记录落点与字幕中心的归一化偏移，保证按住任意位置拖动都不跳位。
        const grabOffsetX = (startClientX - initRect.left) / initRect.width - sub.x;
        const grabOffsetY = (startClientY - initRect.top) / initRect.height - sub.y;
        let moved = false;
        let lastX = sub.x;
        let lastY = sub.y;

        try {
            target.setPointerCapture(pointerId);
        } catch {
            // 部分 WebView 在元素重绘瞬间可能拒绝指针捕获，继续由 window 监听兜底。
        }

        const resolvePos = (clientX: number, clientY: number) => {
            const rect = container.getBoundingClientRect();
            const width = rect.width > 0 ? rect.width : initRect.width;
            const height = rect.height > 0 ? rect.height : initRect.height;
            return {
                x: Math.min(0.95, Math.max(0.05, (clientX - rect.left) / width - grabOffsetX)),
                y: Math.min(0.95, Math.max(0.05, (clientY - rect.top) / height - grabOffsetY)),
            };
        };

        const cleanup = () => {
            window.removeEventListener("pointermove", move);
            window.removeEventListener("pointerup", finish);
            window.removeEventListener("pointercancel", finish);
            try {
                if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId);
            } catch {}
            if (dragCleanupRef.current === cleanup) dragCleanupRef.current = null;
        };

        const move = (ev: PointerEvent) => {
            if (ev.pointerId !== pointerId) return;
            if (!moved && Math.hypot(ev.clientX - startClientX, ev.clientY - startClientY) < 2) return;
            moved = true;
            const pos = resolvePos(ev.clientX, ev.clientY);
            lastX = pos.x;
            lastY = pos.y;
            onDragSubtitlePosition(sub.id, lastX, lastY, false);
        };

        const finish = (ev: PointerEvent) => {
            if (ev.pointerId !== pointerId) return;
            cleanup();
            if (!moved) return;
            if (ev.type === "pointerup") {
                const pos = resolvePos(ev.clientX, ev.clientY);
                lastX = pos.x;
                lastY = pos.y;
            }
            onDragSubtitlePosition(sub.id, lastX, lastY, true);
        };

        dragCleanupRef.current = cleanup;
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", finish);
        window.addEventListener("pointercancel", finish);
    }

    const fitClass = draft.output.fitMode === "cover" ? "object-cover" : "object-contain";
    const { transition, transitionProgress } = activeState;
    const primaryOpacity = transition
        ? transition.type === "fade_black"
            ? Math.max(0, 1 - transitionProgress * 2)
            : transition.type === "crossfade"
                ? 1 - transitionProgress
                : 1
        : 1;
    const incomingOpacity = transition
        ? transition.type === "fade_black"
            ? Math.max(0, (transitionProgress - 0.5) * 2)
            : transition.type === "crossfade"
                ? transitionProgress
                : 1
        : 0;
    const primaryTransform = transition?.type === "slide_left"
        ? `translateX(${-transitionProgress * 100}%)`
        : transition?.type === "slide_right"
            ? `translateX(${transitionProgress * 100}%)`
            : undefined;
    const incomingTransform = transition?.type === "slide_left"
        ? `translateX(${(1 - transitionProgress) * 100}%)`
        : transition?.type === "slide_right"
            ? `translateX(${-(1 - transitionProgress) * 100}%)`
            : undefined;

    const frameStepMs = Math.round(1000 / Math.max(24, draft.output.fps));

    return (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-between gap-2 px-3 py-2 sm:px-5 sm:py-3">
            {/* 视频画框 */}
            <div className="flex min-h-0 w-full flex-1 items-center justify-center overflow-hidden">
                <div
                    ref={stageRef}
                    className="relative max-h-full max-w-full overflow-hidden rounded-lg border shadow-sm touch-none select-none"
                    style={{
                        aspectRatio: aspectRatioStyle,
                        height: "100%",
                        background: "#0b0b0b",
                        borderColor: theme.node.stroke,
                    }}
                >
                    <video
                        ref={primaryVideoRef}
                        playsInline
                        preload="auto"
                        onLoadedMetadata={() => setMediaReadyTick((n) => n + 1)}
                        onLoadedData={() => setMediaReadyTick((n) => n + 1)}
                        onCanPlay={() => setMediaReadyTick((n) => n + 1)}
                        onError={() => setPlaybackError("当前视频预览流解码失败，请检查文件格式或重新打开。")}
                        className={`pointer-events-none absolute inset-0 size-full ${fitClass}`}
                        style={{ opacity: activePrerenderUrl ? 0 : primaryOpacity, transform: primaryTransform }}
                    />
                    <video
                        ref={secondaryVideoRef}
                        playsInline
                        preload="auto"
                        onLoadedMetadata={() => setMediaReadyTick((n) => n + 1)}
                        onCanPlay={() => setMediaReadyTick((n) => n + 1)}
                        className={`pointer-events-none absolute inset-0 size-full ${fitClass}`}
                        style={{
                            opacity: activePrerenderUrl || !activeState.incoming ? 0 : incomingOpacity,
                            transform: incomingTransform,
                        }}
                    />
                    {activePrerenderUrl ? (
                        <video
                            ref={prerenderVideoRef}
                            playsInline
                            muted
                            preload="auto"
                            onLoadedMetadata={() => setMediaReadyTick((n) => n + 1)}
                            onCanPlay={() => setMediaReadyTick((n) => n + 1)}
                            className={`pointer-events-none absolute inset-0 size-full ${fitClass}`}
                        />
                    ) : null}

                    {playbackError ? (
                        <div className="pointer-events-none absolute inset-0 grid place-items-center bg-black/70 px-4 text-center text-xs text-white/85">
                            {playbackError}
                        </div>
                    ) : null}

                    {/* 代理准备中轻提示 */}
                    {isBuildingProxy ? (
                        <div className="pointer-events-none absolute left-2.5 top-2.5 rounded-md bg-black/65 px-2 py-1 text-[11px] text-white/90">
                            正在生成流畅代理…
                        </div>
                    ) : null}

                    {/* 归一化坐标字幕叠加层（可直接在画面上拖拽调整位置） */}
                    {visibleSubtitles.map((sub) => {
                        const selected = sub.id === selectedSubtitleId;
                        const stageHeight = stageRef.current?.clientHeight || 360;
                        const fontSizePx = Math.max(12, Math.round(stageHeight * sub.fontSizeRatio));
                        const strokePx = Math.max(0, Math.round(fontSizePx * sub.strokeWidthRatio));
                        return (
                            <div
                                key={sub.id}
                                onPointerDown={(ev) => startSubtitleDrag(sub, ev)}
                                onDragStart={(ev) => ev.preventDefault()}
                                onContextMenu={(ev) => ev.preventDefault()}
                                className={`absolute z-10 max-w-[88%] -translate-x-1/2 -translate-y-1/2 cursor-move touch-none select-none whitespace-pre-wrap break-words rounded px-2.5 py-1 text-center font-semibold leading-tight ${selected ? "ring-1 ring-white/85" : ""}`}
                                style={{
                                    left: `${sub.x * 100}%`,
                                    top: `${sub.y * 100}%`,
                                    fontSize: `${fontSizePx}px`,
                                    color: sub.color,
                                    WebkitTextStroke: strokePx > 0 ? `${strokePx}px ${sub.strokeColor}` : undefined,
                                    paintOrder: "stroke fill",
                                    textShadow: strokePx > 0 ? `0 1px 4px rgba(0,0,0,0.45)` : undefined,
                                    WebkitUserSelect: "none",
                                    WebkitTouchCallout: "none",
                                }}
                            >
                                {sub.text || "空字幕"}
                            </div>
                        );
                    })}
                </div>
            </div>

            {/* 极简扁平播放控制栏 */}
            <div className="flex w-full max-w-2xl flex-wrap items-center justify-between gap-2 text-xs" style={{ color: theme.node.text }}>
                <div className="flex items-center gap-1 tabular-nums">
                    <span className="font-medium">{formatTimecode(playheadMs)}</span>
                    <span style={{ color: theme.node.muted }}>/ {formatTimecode(totalDurationMs)}</span>
                </div>

                <div className="flex items-center gap-1">
                    <button
                        type="button"
                        title="上一帧"
                        aria-label="上一帧"
                        onClick={() => { onPlayingChange(false); onPlayheadChange(Math.max(0, playheadMs - frameStepMs)); }}
                        className="grid size-8 place-items-center rounded-md transition-colors hover:bg-black/5 dark:hover:bg-white/10"
                    >
                        <ChevronLeft className="size-4" />
                    </button>
                    <button
                        type="button"
                        title={playing ? "暂停（空格）" : "播放（空格）"}
                        aria-label={playing ? "暂停" : "播放"}
                        onClick={() => {
                            if (!playing && playheadMs >= totalDurationMs && totalDurationMs > 0) onPlayheadChange(0);
                            onPlayingChange(!playing);
                        }}
                        className="grid size-9 place-items-center rounded-full transition-colors"
                        style={{ background: theme.toolbar.activeBg, color: theme.toolbar.activeText }}
                    >
                        {playing ? <Pause className="size-4" /> : <Play className="size-4 translate-x-[1px]" />}
                    </button>
                    <button
                        type="button"
                        title="下一帧"
                        aria-label="下一帧"
                        onClick={() => { onPlayingChange(false); onPlayheadChange(Math.min(totalDurationMs, playheadMs + frameStepMs)); }}
                        className="grid size-8 place-items-center rounded-md transition-colors hover:bg-black/5 dark:hover:bg-white/10"
                    >
                        <ChevronRight className="size-4" />
                    </button>
                </div>

                <div className="flex items-center gap-1">
                    <button
                        type="button"
                        title={draft.output.fitMode === "contain" ? "切换为裁切铺满" : "切换为等比完整显示"}
                        onClick={onToggleFitMode}
                        className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs transition-colors hover:bg-black/5 dark:hover:bg-white/10"
                        style={{ color: theme.node.muted }}
                    >
                        {draft.output.fitMode === "cover" ? <Maximize2 className="size-3.5" /> : <Minimize2 className="size-3.5" />}
                        <span className="hidden sm:inline">{draft.output.fitMode === "cover" ? "铺满" : "适应"}</span>
                    </button>
                    <button
                        type="button"
                        title={stageMuted ? "取消静音" : "预览静音"}
                        aria-label={stageMuted ? "取消静音" : "预览静音"}
                        onClick={() => setStageMuted((m) => !m)}
                        className="grid size-7 place-items-center rounded-md transition-colors hover:bg-black/5 dark:hover:bg-white/10"
                        style={{ color: stageMuted ? theme.node.text : theme.node.muted }}
                    >
                        {stageMuted ? <VolumeX className="size-3.5" /> : <Volume2 className="size-3.5" />}
                    </button>
                </div>
            </div>
        </div>
    );
}
