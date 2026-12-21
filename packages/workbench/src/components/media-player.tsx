import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type MouseEvent } from "react";
import { toast } from "sonner";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { Play, X } from "lucide-react";
import { PluginError } from "@infinite-canvas/shared/plugins";
import { cn } from "@infinite-canvas/plugin-sdk/ui/utils";
import { readMediaBlob } from "@workbench/services/file-storage";
import { getImagePreviewRevision, loadImagePreview, previewUrlFor, subscribeImagePreviews } from "@workbench/services/image-storage";
import { nativeAppVersion, requiresGeneratedExport } from "@workbench/services/workbench-device";
import { network } from "@workbench/services/network/runtime";
import { downloadNativeMedia, nativeMediaInfo, nativeMediaUrl, removeNativeMedia } from "@workbench/services/storage/mobile-media";

type Source = { aiGenerated?: boolean; kind: "video" | "audio"; storageKey?: string; url?: string; signal?: AbortSignal };
type CanvasSource = { projectId: string; nodeId: string; contributionId: string };
type VideoPlayback = CanvasSource & { storageKey?: string; url?: string; src: string; signal: AbortSignal };
const videoPlaybacks = new WeakMap<HTMLVideoElement, VideoPlayback>();

export function readVideoPlayhead(element: HTMLVideoElement | null, projectId: string, nodeId: string, resource: { storageKey?: string; url?: string; contributionId: string }): number {
    const playback = element && videoPlaybacks.get(element);
    if (!element || !playback || playback.signal.aborted || !element.isConnected) throw new PluginError("PLUGIN_OPERATION_FAILED");
    const sameNode = playback.projectId === projectId && playback.nodeId === nodeId;
    const sameResource = playback.contributionId === resource.contributionId && playback.storageKey === resource.storageKey && playback.url === resource.url;
    if (!sameNode || !sameResource || element.getAttribute("src") !== playback.src || element.currentSrc !== element.src || element.error || element.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !Number.isFinite(element.currentTime)) throw new PluginError("PLUGIN_OPERATION_FAILED");
    return element.currentTime;
}

export function MediaPlayer({ source, read, canvas, className, assetPreview }: { source: Source; assetPreview?: { coverUrl: string; onDimensions: (width: number, height: number) => void }; read?: (key: string | undefined, url: string | undefined, signal: AbortSignal) => Promise<Blob>; canvas?: CanvasSource; className?: string }) {
    const { kind, storageKey, url, signal: parentSignal } = source;
    const marked = source.aiGenerated && requiresGeneratedExport();
    const video = useRef<HTMLVideoElement>(null);
    const audio = useRef<HTMLAudioElement>(null);
    const current = useRef<((notify?: boolean) => void) | null>(null);
    const [phase, setPhase] = useState<"idle" | "loading" | "ready">("idle");
    const [playing, setPlaying] = useState(false);
    const [seeking, setSeeking] = useState(false);
    const [fullscreen, setFullscreen] = useState(false);
    const pauseFrame = useRef<number | null>(null);
    const canvasVideo = Boolean(canvas && kind === "video");
    const clearPauseFrame = () => {
        if (pauseFrame.current === null) return;
        cancelAnimationFrame(pauseFrame.current);
        pauseFrame.current = null;
    };
    useSyncExternalStore(subscribeImagePreviews, getImagePreviewRevision);
    const cachedPoster = kind === "video" ? previewUrlFor(storageKey) : undefined;
    const [failedPosters, setFailedPosters] = useState<string[]>([]);
    const poster = assetPreview
        ? [assetPreview.coverUrl !== url ? assetPreview.coverUrl : undefined, cachedPoster].find((src) => src && !failedPosters.includes(src))
        : cachedPoster;
    const cacheOnly = Boolean(assetPreview);
    // 浏览器无法下载保存的外链视频没有封面图，直接让视频元素加载开头画面作为封面。
    const androidLink = kind === "video" && !storageKey && nativeAppVersion?.platform === "android"
        && url?.startsWith("https://") && !url.startsWith(location.origin + "/");
    const remotePoster = kind === "video" && !storageKey && url && !androidLink && !assetPreview ? network.url(url) : undefined;
    useEffect(() => { if (kind === "video") void loadImagePreview(storageKey, cacheOnly).catch(() => {}); }, [kind, storageKey, cacheOnly]);
    useEffect(() => {
        if (!canvasVideo) return;
        const syncFullscreen = () => setFullscreen(Boolean(video.current && document.fullscreenElement === video.current));
        document.addEventListener("fullscreenchange", syncFullscreen);
        return () => {
            document.removeEventListener("fullscreenchange", syncFullscreen);
            clearPauseFrame();
        };
    }, [canvasVideo]);
    useLayoutEffect(() => {
        clearPauseFrame();
        setPhase("idle");
        setPlaying(false);
        setSeeking(false);
        setFullscreen(false);
        return () => {
            clearPauseFrame();
            current.current?.(false);
        };
    }, [kind, storageKey, url, parentSignal, canvas?.projectId, canvas?.nodeId, canvas?.contributionId]);

    const start = async () => {
        const videoElement = kind === "video" ? video.current : null;
        const element = videoElement ?? audio.current;
        if (!element || parentSignal?.aborted) return;
        current.current?.();
        const controller = new AbortController();
        const signal = parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal;
        let ownedUrl: string | undefined;
        let temporaryKey: string | undefined;
        let route = storageKey ? "lookup" : androidLink ? "native-link" : "direct";
        let mime: string | undefined;
        const discardTemporary = (key: string) => { void removeNativeMedia("media", key).catch(() => console.warn("[media] temporary cleanup failed")); };
        const close = (notify = true) => {
            if (current.current !== close) return;
            current.current = null;
            signal.removeEventListener("abort", cancel);
            element.removeEventListener("error", onMediaError);
            controller.abort();
            if (videoElement && videoPlaybacks.get(videoElement)?.signal === signal) videoPlaybacks.delete(videoElement);
            element.pause();
            element.removeAttribute("src");
            element.load();
            if (ownedUrl) URL.revokeObjectURL(ownedUrl);
            if (temporaryKey) discardTemporary(temporaryKey);
            if (notify) {
                clearPauseFrame();
                setPhase("idle");
                setPlaying(false);
                setSeeking(false);
            }
        };
        const cancel = () => close();
        const fail = (error: unknown) => {
            if (signal.aborted || current.current !== close) return;
            const mediaCode = element.error?.code ?? 0;
            const cause = error instanceof DOMException && ["NotSupportedError", "NetworkError", "AbortError"].includes(error.name) ? error.name : "unknown";
            const type = mime && /^(?:(?:video|audio)\/(?:mp4|webm|ogg|mpeg|quicktime|wav|aac)|application\/octet-stream)$/.test(mime) ? mime : "unknown";
            console.error(`[media] playback kind=${kind} route=${route} code=${mediaCode} cause=${cause} type=${type} ready=${element.readyState} network=${element.networkState}`);
            close();
            toast.error(kind === "video" ? "视频暂时无法播放，请重试。" : "音频暂时无法播放，请重试。", workbenchMessageOptions.error);
        };
        const onMediaError = () => { if (element.error) fail(element.error); };
        current.current = close;
        signal.addEventListener("abort", cancel, { once: true });
        element.addEventListener("error", onMediaError);
        setPhase("loading");
        try {
            let src: string;
            const info = storageKey ? await nativeMediaInfo("media", storageKey, signal) : null;
            if (storageKey && info) {
                route = "native";
                mime = info.mimeType;
                src = nativeMediaUrl("media", storageKey);
            } else if (storageKey) {
                route = "blob";
                const blob = read ? await read(storageKey, url, signal) : await readMediaBlob(storageKey, url, { signal });
                signal.throwIfAborted();
                mime = blob.type;
                src = ownedUrl = URL.createObjectURL(blob);
            } else if (androidLink && url) {
                // Android WebView 不直连外站；沿用原生 HTTPS 下载到私有临时文件，视频不进入 JS 堆。
                const key = "__native_request_ref__:play:" + crypto.randomUUID();
                try {
                    const cached = await downloadNativeMedia("media", key, url, signal);
                    signal.throwIfAborted();
                    temporaryKey = key;
                    mime = cached.mimeType;
                    src = nativeMediaUrl("media", key);
                } finally {
                    if (temporaryKey !== key) discardTemporary(key);
                }
            } else {
                if (!url) throw new PluginError("PLUGIN_NOT_FOUND");
                src = network.url(url);
            }
            signal.throwIfAborted();
            element.setAttribute("src", src);
            if (videoElement && canvas) videoPlaybacks.set(videoElement, { ...canvas, storageKey, url, src, signal });
            setPhase("ready");
            try { await element.play(); }
            catch (error) {
                if (error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "AbortError")) return;
                throw error;
            }
        } catch (error) { fail(error); }
    };

    const showCanvasControls = phase === "ready" && (playing || seeking || fullscreen);
    const togglePlayback = (event: MouseEvent<HTMLButtonElement>) => {
        event.stopPropagation();
        if (phase === "loading") {
            current.current?.();
            return;
        }
        if (canvasVideo && phase === "ready") {
            const element = video.current;
            if (!element) return;
            if (element.ended) element.currentTime = 0;
            void element.play().catch((error) => {
                if (error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "AbortError")) return;
                toast.error("视频暂时无法播放，请重试。", workbenchMessageOptions.error);
            });
            return;
        }
        void start();
    };
    const playLabel = phase === "loading" ? <><X className="size-4" />取消加载</> : <><Play className="size-4" />{kind === "video" ? "播放视频" : "播放音频"}</>;

    if (canvasVideo) {
        return (
            <div
                className={cn(
                    className,
                    "relative flex min-h-9 select-none items-center justify-center overflow-hidden bg-contain bg-center bg-no-repeat text-sm",
                    phase !== "ready" && "bg-transparent",
                )}
                style={phase !== "ready" && poster ? { backgroundImage: `url("${poster}")` } : undefined}
            >
                <video
                    ref={video}
                    controls={showCanvasControls}
                    controlsList={marked ? "nodownload nofullscreen" : undefined}
                    disablePictureInPicture={marked || undefined}
                    onContextMenu={marked ? (event) => event.preventDefault() : undefined}
                    playsInline
                    preload="none"
                    poster={poster}
                    onPlay={() => { clearPauseFrame(); setPlaying(true); }}
                    onPause={(event) => {
                        const element = event.currentTarget;
                        clearPauseFrame();
                        if (element.seeking) return;
                        // 拖动原生进度条时部分浏览器会在 seeking 前瞬时触发 pause，延后一帧确认避免进度条中途消失。
                        pauseFrame.current = requestAnimationFrame(() => {
                            pauseFrame.current = null;
                            if (element.paused && !element.seeking) setPlaying(false);
                        });
                    }}
                    onSeeking={() => { clearPauseFrame(); setSeeking(true); }}
                    onSeeked={(event) => { setSeeking(false); if (event.currentTarget.paused) setPlaying(false); }}
                    onEnded={() => { clearPauseFrame(); setSeeking(false); setPlaying(false); }}
                    className={cn("size-full object-contain", phase !== "ready" && "hidden", !showCanvasControls && "pointer-events-none")}
                    data-canvas-video={canvas?.nodeId}
                    data-canvas-media-player={showCanvasControls ? canvas?.nodeId : undefined}
                    data-canvas-no-zoom={showCanvasControls ? "" : undefined}
                />
                {phase !== "ready" && remotePoster ? <video src={remotePoster} muted playsInline preload="metadata" onLoadedMetadata={(event) => { event.currentTarget.currentTime = Math.min(0.1, event.currentTarget.duration / 2); }} onError={(event) => console.error("[media] poster", event.currentTarget.error)} className="pointer-events-none absolute inset-0 size-full object-contain" /> : null}
                {!showCanvasControls ? (
                    // 画布视频节点未播放与暂停时均仅中间胶囊按钮触发播放，点击其余区域可正常选中、拖拽或唤起菜单。
                    <button
                        type="button"
                        data-canvas-media-player={canvas?.nodeId}
                        data-canvas-no-zoom
                        className={cn(
                            "absolute left-1/2 top-1/2 flex -translate-x-1/2 -translate-y-1/2 cursor-pointer items-center gap-2 whitespace-nowrap rounded-full px-3.5 py-1.5 text-white transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white",
                            phase === "ready" || poster || remotePoster ? "bg-black/55 hover:bg-black/75" : "bg-white/15 ring-1 ring-white/25 hover:bg-white/25",
                        )}
                        onMouseDown={(event) => event.stopPropagation()}
                        onClick={togglePlayback}
                    >
                        {playLabel}
                    </button>
                ) : null}
            </div>
        );
    }

    return <>
        {kind === "video" ? <video ref={video} controls controlsList={marked ? "nodownload nofullscreen" : undefined} disablePictureInPicture={marked || undefined} onContextMenu={marked ? (event) => event.preventDefault() : undefined} playsInline preload="none" poster={poster} onLoadedMetadata={assetPreview ? ({ currentTarget }) => {
            if (currentTarget.videoWidth && currentTarget.videoHeight) assetPreview.onDimensions(currentTarget.videoWidth, currentTarget.videoHeight);
        } : undefined} className={cn(className, phase !== "ready" && "hidden")} data-canvas-video={canvas?.nodeId} data-canvas-media-player={canvas?.nodeId} data-canvas-no-zoom /> : <audio ref={audio} controls controlsList={marked ? "nodownload" : undefined} onContextMenu={marked ? (event) => event.preventDefault() : undefined} preload="none" className={cn(className, phase !== "ready" && "hidden")} data-canvas-media-player={canvas?.nodeId} data-canvas-no-zoom />}
        {phase !== "ready" ? <button type="button" data-canvas-media-player={canvas?.nodeId} data-canvas-no-zoom className={cn(className, "relative flex min-h-9 items-center justify-center bg-transparent bg-contain bg-center bg-no-repeat text-sm", assetPreview ? "absolute inset-0 bg-stone-900 focus-visible:outline-2 focus-visible:-outline-offset-4 focus-visible:outline-white" : "hover:opacity-75")} style={poster && !assetPreview ? { backgroundImage: `url("${poster}")` } : undefined} onMouseDown={(event) => event.stopPropagation()} onClick={togglePlayback}>
            {assetPreview && poster ? <img src={poster} alt="" draggable={false} onError={() => setFailedPosters((items) => [...items, poster])} className="pointer-events-none absolute inset-0 size-full object-contain" /> : null}
            {remotePoster ? <video src={remotePoster} muted playsInline preload="metadata" onLoadedMetadata={(event) => { event.currentTarget.currentTime = Math.min(0.1, event.currentTarget.duration / 2); }} onError={(event) => console.error("[media] poster", event.currentTarget.error)} className="pointer-events-none absolute inset-0 size-full object-contain" /> : null}
            <span className={cn("relative flex items-center gap-2", assetPreview ? "flex-col" : (poster || remotePoster) && "rounded-full bg-black/55 px-3 py-1.5 text-white")}>
                {assetPreview && !poster && phase === "idle" ? <span className="text-xs text-stone-300">暂无视频封面</span> : null}
                <span className={assetPreview ? "flex h-11 items-center gap-2 whitespace-nowrap rounded-full bg-black/75 px-4 font-medium text-white ring-1 ring-white/60" : "contents"}>
                    {playLabel}
                </span>
            </span>
        </button> : null}
    </>;
}
