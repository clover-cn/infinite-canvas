import { useEffect, useRef, useState } from "react";
import { Download, LoaderCircle, Pause, Play, RotateCcw } from "lucide-react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { CanvasDialog } from "./canvas-dialog";
import { canvasThemes, type CanvasBackgroundMode } from "@workbench/lib/canvas-theme";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import { prepareReplay, recordReplay, replaySteps } from "@workbench/lib/canvas/replay";
import { generatedExportMessage, saveMediaDownload } from "@workbench/services/save-download";

const formats = { "16:9": [1280, 720], "9:16": [720, 1280], "1:1": [1080, 1080] } as const;
type Film = Awaited<ReturnType<typeof prepareReplay>>;

export default function ReplayDialog({ session, mode, close }: { session: CanvasSession; mode: CanvasBackgroundMode; close: () => void }) {
    const theme = canvasThemes[useThemeStore(s => s.theme)];
    const [graph] = useState(session.getSnapshot);
    const [selection, setSelection] = useState(!!graph.selection.nodeIds.length);
    const [film, setFilm] = useState<Film>();
    const [error, setError] = useState("");
    const [message, setMessage] = useState("");
    const [position, setPosition] = useState(0);
    const [playing, setPlaying] = useState(false);
    const [speed, setSpeed] = useState(1);
    const [format, setFormat] = useState<keyof typeof formats>("16:9");
    const [tour, setTour] = useState(true);
    const [recording, setRecording] = useState<AbortController>();
    const canvas = useRef<HTMLCanvasElement>(null);
    const cursor = useRef(0);
    const count = film?.steps.length ?? 0;
    const duration = count * 3000 / speed;
    const [width, height] = formats[format];
    const canRecord = typeof MediaRecorder !== "undefined" && !!HTMLCanvasElement.prototype.captureStream &&
        ["video/mp4", "video/webm"].some(m => MediaRecorder.isTypeSupported(m));
    function seek(value: number) {
        cursor.current = value;
        setPosition(value);
    }

    useEffect(() => {
        const controller = new AbortController();
        const signal = AbortSignal.any([session.signal, controller.signal]);
        const nodes = replaySteps(graph, selection ? graph.selection.nodeIds : []);
        setFilm(undefined);
        setPlaying(false);
        setError("");
        setMessage("");
        seek(0);
        void prepareReplay({ nodes, connections: graph.connections }, theme, mode, signal).then(result => {
            if (!signal.aborted) setFilm(result);
        }).catch(e => {
            if (!signal.aborted) setError(e instanceof Error && e.message.startsWith("没有可回放") ? e.message : "无法读取回放素材，请检查原件或调整选区。");
        });
        return () => controller.abort();
    }, [graph, mode, selection, session, theme]);
    useEffect(() => () => recording?.abort(), [recording]);

    useEffect(() => {
        if (!film || !canvas.current || recording || session.signal.aborted) return;
        film.draw(canvas.current, position, tour);
    }, [film, position, format, tour, recording, session]);

    useEffect(() => {
        if (!playing || !count) return;
        const start = performance.now() - cursor.current * duration / count;
        let id: number;
        function advance() {
            const p = Math.min(1, (performance.now() - start) / duration);
            seek(p * count);
            if (p < 1) id = requestAnimationFrame(advance);
            else setPlaying(false);
        }
        id = requestAnimationFrame(advance);
        return () => cancelAnimationFrame(id);
    }, [playing, duration, count]);

    async function save() {
        const target = canvas.current;
        if (!film || !target || recording) return;
        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, film.signal]);
        setRecording(controller);
        setPlaying(false);
        setMessage("");
        try {
            const blob = await recordReplay(target, duration, p => {
                film.draw(target, p * count, tour);
                seek(p * count);
            }, signal);
            const name = "创作回放." + (blob.type === "video/mp4" ? "mp4" : "webm");
            const saved = await saveMediaDownload("media", undefined, async () => blob, name, signal, { kind: "video", contentId: film.contentId });
            if (!signal.aborted) setMessage(saved ? "已保存到「下载／星序画布」。" : "已提交保存 " + name);
        } catch (e) {
            if (!signal.aborted) setMessage(generatedExportMessage(e, "视频导出失败，请检查设备编码支持或切换到桌面端。"));
        } finally { setRecording(undefined); }
    }

    const index = Math.min(count - 1, Math.floor(position));
    return <CanvasDialog title="创作过程回放" open onClose={close} width={880}>
        <fieldset disabled={!!recording} className="min-w-0 space-y-3 text-sm">
            <div className="flex flex-wrap items-center gap-1">
                {!!graph.selection.nodeIds.length && <>
                    <Button size="sm" variant="ghost" aria-pressed={selection} style={{ background: selection ? theme.toolbar.activeBg : undefined }} onClick={() => setSelection(true)}>选区及上游</Button>
                    <Button size="sm" variant="ghost" aria-pressed={!selection} style={{ background: !selection ? theme.toolbar.activeBg : undefined }} onClick={() => setSelection(false)}>全部画布</Button>
                </>}
                <div className="flex-1" />
                {(["16:9", "9:16", "1:1"] as const).map(value => <Button key={value} size="sm" variant="ghost" aria-pressed={format === value}
                    style={{ background: format === value ? theme.toolbar.activeBg : undefined }} onClick={() => setFormat(value)}>{value}</Button>)}
            </div>
            <div className="grid min-h-48 grid-cols-1 place-items-center overflow-hidden rounded-lg" style={{ background: theme.canvas.background }}>
                {film ? <canvas ref={canvas} width={width} height={height} className="block max-h-[48dvh] max-w-full" aria-label="回放预览" /> :
                    error ? <p role="alert">{error}</p> : <span className="flex gap-2"><LoaderCircle className="size-4 animate-spin" />正在读取素材…</span>}
            </div>
            {film && <>
                <div className="flex items-center gap-3 tabular-nums">
                    <Button variant="ghost" size="icon" aria-label={playing ? "暂停" : "播放"} onClick={() => { if (position >= count) seek(0); setPlaying(!playing); }}>
                        {playing ? <Pause /> : position >= count ? <RotateCcw /> : <Play />}
                    </Button>
                    <input aria-label="回放进度" className="min-w-0 flex-1 accent-current" type="range" min={0} max={count} step="any" value={position}
                        onChange={e => { setPlaying(false); seek(e.target.valueAsNumber); }} />
                    <span>{(position * 3 / speed).toFixed(1)} / {duration / 1000} 秒</span>
                </div>
                <div className="thin-scrollbar flex gap-1 overflow-x-auto pb-1">
                    {film.steps.map((step, i) => <Button key={step.id} size="sm" variant="ghost" aria-pressed={index === i}
                        style={{ background: index === i ? theme.toolbar.activeBg : undefined }} onClick={() => { setPlaying(false); seek(i + .9); }}>
                        <span className="opacity-60">{i + 1}</span><span className="max-w-32 truncate">{step.title || "未命名"}</span>
                    </Button>)}
                </div>
                <div className="flex flex-wrap items-center gap-1">
                    <Button size="sm" variant="ghost" aria-pressed={tour} onClick={() => setTour(!tour)}>{tour ? "画布漫游" : "逐张淡入"}</Button>
                    {[.5, 1, 2].map(value => <Button key={value} variant="ghost" size="sm" aria-pressed={speed === value}
                        style={{ background: speed === value ? theme.toolbar.activeBg : undefined }} onClick={() => setSpeed(value)}>{value}×</Button>)}
                    <div className="flex-1" />
                    <Button variant="ghost" disabled={!canRecord} onClick={save}><Download />导出视频</Button>
                </div>
                <div className="text-xs text-muted-foreground">按当前连线和笔迹重建，视频取首帧。导出不含声音和节点标题。{!canRecord && "此设备仅支持预览，请在支持录制的浏览器导出。"}</div>
            </>}
        </fieldset>
        {recording && <div className="flex items-center justify-between text-sm">正在实时导出，请保持前台<Button variant="ghost" onClick={() => recording.abort()}>取消导出</Button></div>}
        {message && <p role="status" className="mt-2 text-sm">{message}</p>}
    </CanvasDialog>;
}
