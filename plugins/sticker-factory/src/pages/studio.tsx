import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Archive, CircleAlert, CircleCheck, Download, Grid3X3, ImagePlus, LoaderCircle, Sparkles, Sticker, Trash2 } from "lucide-react";
import { zipSync } from "fflate";
import type { PluginPage, PluginPageProps } from "@infinite-canvas/plugin-sdk";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogTitle, AlertDialogTrigger } from "@infinite-canvas/plugin-sdk/ui/alert-dialog";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { Switch } from "@infinite-canvas/plugin-sdk/ui/switch";
import { Textarea } from "@infinite-canvas/plugin-sdk/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@infinite-canvas/plugin-sdk/ui/select";
import { labels, packs, paintSticker, splitSheet, type Pack } from "../lib/sheet";
import { pageId, styles } from "../lib/studio";
import { studio } from "../setup";

const themes = Object.keys(packs) as Pack[];
const jobs = { idle: "", loading: "正在恢复作品…", importing: "正在读取图片…", generating: "正在后台生成，可切换到画布继续创作。", saving: "正在保存图片…", clearing: "正在清空作品…" };

function png(canvas: HTMLCanvasElement) {
    return new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("无法导出图片。")), "image/png"));
}

function Studio({ ctx }: PluginPageProps) {
    const state = useSyncExternalStore(studio.subscribe, studio.getSnapshot, studio.getSnapshot);
    useEffect(studio.enter, []);
    const { reference, sheet, settings, job } = state;
    const { model, style, pack, note, captions, paper, tolerance, text } = settings;
    const [tiles, setTiles] = useState<HTMLCanvasElement[]>([]);
    const [exporting, setExporting] = useState(false);
    const [error, setError] = useState("");
    const [message, setMessage] = useState("");
    const file = useRef<HTMLInputElement>(null);
    const grid = useRef<HTMLInputElement>(null);
    const output = useRef<Array<HTMLCanvasElement | null>>([]);
    const generating = job === "generating";
    const models = ctx.models.listModels({ capability: "image" });
    const busy = job !== "idle" || exporting;
    const canZip = ctx.images.canPackGenerated !== false;
    const errorText = error || state.error;
    const statusText = (exporting && "正在导出…") || (!generating && jobs[job]) || message || state.message || "";
    const showHint = !errorText && !statusText && !busy && !tiles.length;

    useEffect(() => {
        if (!sheet) { setTiles([]); return; }
        try {
            setTiles(splitSheet(sheet, paper ? tolerance : null));
            setError("");
        } catch {
            setTiles([]);
            setError("切图失败，请确认图片可以分为三行三列。");
        }
    }, [sheet, paper, tolerance]);
    useEffect(() => {
        tiles.forEach((source, i) => {
            const canvas = output.current[i];
            if (canvas) paintSticker(canvas, source, text ? captions[i].trim() : "");
        });
    }, [tiles, captions, text]);

    async function exportImage(action: (signal: AbortSignal) => Promise<void>) {
        if (busy) return;
        setExporting(true);
        setError("");
        setMessage("");
        try { await action(ctx.signal); }
        catch (e) { if (!ctx.signal.aborted) setError(e instanceof Error ? e.message : "导出失败，请重试。"); }
        finally { setExporting(false); }
    }

    function upload(element: HTMLInputElement, ready: boolean) {
        const selected = element.files?.[0];
        element.value = "";
        if (!selected) return;
        setError("");
        setMessage("");
        void studio.upload(selected, ready);
    }

    async function download(blob: Blob, name: string, signal: AbortSignal) {
        signal.throwIfAborted();
        if (ctx.images.saveGenerated) await ctx.images.saveGenerated(blob, name);
        else {
            const a = document.createElement("a");
            a.href = URL.createObjectURL(blob);
            a.download = name;
            a.click();
            requestAnimationFrame(() => URL.revokeObjectURL(a.href));
        }
        setMessage("已提交保存 " + name);
    }

    function save(index?: number) {
        void exportImage(async signal => {
            const name = (i: number) => "表情-" + (i + 1) + ".png";
            if (index !== undefined) return download(await png(output.current[index]!), name(index), signal);
            const files: Record<string, Uint8Array> = {};
            for (const i of tiles.keys()) {
                signal.throwIfAborted();
                files[name(i)] = new Uint8Array(await (await png(output.current[i]!)).arrayBuffer());
            }
            const zip = new Blob([zipSync(files, { level: 0 })], { type: "application/zip" });
            await download(zip, "表情包.zip", signal);
        });
    }

    function saveOriginal() {
        if (!sheet) return;
        void exportImage(async signal => {
            const canvas = document.createElement("canvas");
            canvas.width = sheet.naturalWidth;
            canvas.height = sheet.naturalHeight;
            canvas.getContext("2d")!.drawImage(sheet, 0, 0);
            await download(await png(canvas), "原始九宫格.png", signal);
        });
    }

    return <main className="sf-studio">
        <header className="sf-header">
            <div className="sf-brand">
                <div className="sf-brand-icon" aria-hidden="true">
                    <Sticker className="size-5" strokeWidth={1.8} />
                </div>
                <div className="sf-title-block">
                    <div className="sf-title-row">
                        <h1>表情包工厂</h1>
                        <span className="sf-pill">九宫格</span>
                    </div>
                    <p>一张参考图，九种心情，本地切图、去白底与配字</p>
                </div>
            </div>
            <input type="file" hidden ref={grid} accept="image/*" onChange={e => upload(e.target, true)} />
            <Button variant="outline" size="sm" className="sf-header-btn" disabled={busy} onClick={() => grid.current?.click()}>
                <Grid3X3 />导入九宫格
            </Button>
        </header>

        <div className="sf-layout">
            <section className="sf-panel sf-controls" aria-label="生成设置">
                <input type="file" hidden ref={file} accept="image/*" onChange={e => upload(e.target, false)} />
                <button type="button" className={reference ? "sf-upload is-filled" : "sf-upload"} disabled={busy} onClick={() => file.current?.click()}>
                    {reference ? <>
                        <div className="sf-upload-preview">
                            <img src={reference} alt="主角参考图" />
                        </div>
                        <span className="sf-upload-badge"><ImagePlus className="size-3.5" />更换参考图</span>
                    </> : <>
                        <span className="sf-upload-icon" aria-hidden="true"><ImagePlus className="size-5" strokeWidth={1.6} /></span>
                        <span className="sf-upload-title">上传主角参考图</span>
                        <span className="sf-upload-desc">选择人物、宠物或角色图片</span>
                    </>}
                </button>

                <div className="sf-field">
                    <label className="sf-label" htmlFor="sf-model-select">图片模型</label>
                    <Select disabled={busy} value={model || "default-model"} onValueChange={v => studio.edit({ model: v === "default-model" ? "" : v })}>
                        <SelectTrigger id="sf-model-select" className="w-full rounded-xl"><SelectValue /></SelectTrigger>
                        <SelectContent>
                            <SelectItem value="default-model">工作台默认模型</SelectItem>
                            {models.map(m => <SelectItem key={m.value} value={m.value}>{m.label}</SelectItem>)}
                        </SelectContent>
                    </Select>
                </div>

                <div className="sf-field">
                    <span className="sf-label">表情主题</span>
                    <div className="sf-segmented" role="group" aria-label="表情主题">
                        {themes.map(key => (
                            <button
                                key={key}
                                type="button"
                                className={pack === key ? "sf-segmented-btn is-active" : "sf-segmented-btn"}
                                aria-pressed={pack === key}
                                disabled={busy}
                                onClick={() => { if (key !== pack) studio.edit({ pack: key, captions: labels[key] }); }}
                            >
                                {key}
                            </button>
                        ))}
                    </div>
                </div>

                <div className="sf-field">
                    <span className="sf-label">画面风格</span>
                    <div className="sf-style-grid" role="group" aria-label="画面风格">
                        {styles.map(s => (
                            <button
                                key={s}
                                type="button"
                                className={style === s ? "sf-style-chip is-active" : "sf-style-chip"}
                                aria-pressed={style === s}
                                disabled={busy}
                                onClick={() => studio.edit({ style: s })}
                            >
                                {s}
                            </button>
                        ))}
                    </div>
                </div>

                <div className="sf-field">
                    <div className="sf-label-row">
                        <label className="sf-label" htmlFor="sf-note-input">补充要求</label>
                        <span className="sf-label-hint">可选</span>
                    </div>
                    <Textarea
                        id="sf-note-input"
                        disabled={busy}
                        className="sf-note-input"
                        placeholder="例如：保留红围巾和圆框眼镜，线条粗一些"
                        value={note}
                        onChange={e => studio.edit({ note: e.target.value })}
                    />
                </div>

                <div className="sf-cta-block">
                    {generating ? <>
                        <div className="sf-banner is-info" role="status"><LoaderCircle className="size-4 shrink-0 animate-spin" /><span>{jobs.generating}</span></div>
                        <Button variant="outline" className="w-full rounded-xl" onClick={studio.stop}>停止生成</Button>
                    </> : <Button className="sf-generate-btn" disabled={!reference || busy} onClick={() => { setError(""); setMessage(""); void studio.generate(); }}>
                        <Sparkles />{sheet ? "重新生成" : "一键生成表情包"}
                    </Button>}
                    {state.saveError && <p className="sf-banner is-error" role="alert"><CircleAlert className="size-4 shrink-0" /><span>{state.saveError}</span></p>}
                    <p className="sf-controls-tip">每次向所选模型提交一张参考图，生成一张九宫格，按渠道计费。切图和配字均在本地完成。</p>
                </div>
            </section>

            <section className="sf-panel sf-results" aria-label="表情预览与导出">
                <div className="sf-stage-header">
                    <div className="sf-stage-title-row">
                        <h2>{tiles.length ? "我的表情" : "配字预览"}</h2>
                        <span className="sf-pill">{tiles.length ? `${tiles.length} 张` : pack}</span>
                    </div>
                    <div className="sf-stage-actions">
                        {sheet && <Button size="sm" variant="ghost" disabled={busy} onClick={saveOriginal}><Download />保存原图</Button>}
                        {canZip && <Button size="sm" variant="outline" disabled={!tiles.length || busy} onClick={() => save()}><Archive />打包下载</Button>}
                    </div>
                </div>

                <div className="sf-tools-bar">
                    <div className="sf-tools-group">
                        <label className="sf-switch-item"><Switch size="sm" disabled={busy} checked={text} onCheckedChange={value => studio.edit({ text: value })} /><span>配字</span></label>
                        <span className="sf-tools-divider" aria-hidden="true" />
                        <label className="sf-switch-item"><Switch size="sm" disabled={busy} checked={paper} onCheckedChange={value => studio.edit({ paper: value })} /><span>去白底</span></label>
                    </div>
                    {paper && <label className="sf-tolerance">
                        <span>容差</span>
                        <input type="range" min={0} max={255} disabled={busy} value={tolerance} onChange={e => studio.edit({ tolerance: e.target.valueAsNumber })} />
                        <span className="sf-tolerance-value">{tolerance}</span>
                    </label>}
                </div>

                <div className="sf-stage-body">
                    {errorText && <p className="sf-banner is-error" role="alert"><CircleAlert className="size-4 shrink-0" /><span>{errorText}</span></p>}
                    {statusText && <p className="sf-banner is-success" role="status"><CircleCheck className="size-4 shrink-0" /><span>{statusText}</span></p>}
                    {showHint && <p className="sf-banner is-muted" role="status">选择主题或修改配字；也可以点击右上角「导入九宫格」直接切图与去底。</p>}

                    <div className="sf-grid">
                        {captions.map((caption, i) => {
                            const hasTile = Boolean(tiles[i]);
                            const showFooter = text || hasTile;
                            return <div className={hasTile ? "sf-cell is-ready" : "sf-cell"} key={i}>
                                <div className={hasTile ? "sf-cell-stage sf-checker" : "sf-cell-stage"}>
                                    {hasTile ? <canvas ref={c => { output.current[i] = c; }} aria-label={"第 " + (i + 1) + " 张表情"} /> :
                                        <div className="sf-placeholder">
                                            <span className="sf-placeholder-icon" aria-hidden="true"><Sticker strokeWidth={1.5} /></span>
                                            <span>{packs[pack][i]}</span>
                                        </div>}
                                </div>
                                {showFooter && <div className="sf-cell-footer">
                                    {text ? <Input
                                        className="sf-caption-input"
                                        aria-label={"第 " + (i + 1) + " 张配字"}
                                        disabled={busy}
                                        value={caption}
                                        placeholder="留空不配字"
                                        onChange={e => studio.edit({ captions: captions.map((c, j) => j === i ? e.target.value : c) })}
                                    /> : <span className="sf-cell-index">{String(i + 1).padStart(2, "0")} · {packs[pack][i]}</span>}
                                    {hasTile && <Button variant="ghost" size="icon-sm" className="sf-cell-dl" title={"下载第 " + (i + 1) + " 张"} aria-label={"下载第 " + (i + 1) + " 张"} disabled={busy} onClick={() => save(i)}><Download className="size-3.5" /></Button>}
                                </div>}
                            </div>;
                        })}
                    </div>
                </div>

                <div className="sf-stage-footer">
                    <p>{canZip ? "" : "当前设备需逐张保存带生成标识的图片。"}自动保存当前一套作品，重新生成成功或导入九宫格会替换当前图片。</p>
                    <AlertDialog>
                        <AlertDialogTrigger asChild><Button size="sm" variant="ghost" className="sf-clear-btn" disabled={busy}><Trash2 className="size-3.5" />清空作品</Button></AlertDialogTrigger>
                        <AlertDialogContent>
                            <AlertDialogTitle>清空当前作品？</AlertDialogTitle>
                            <AlertDialogDescription>将移除插件保存的参考图、九宫格和配字，并重置生成设置。已下载的图片不受影响。</AlertDialogDescription>
                            <AlertDialogFooter>
                                <AlertDialogCancel>取消</AlertDialogCancel>
                                <AlertDialogAction variant="destructive" onClick={() => { setError(""); setMessage(""); void studio.clear(); }}>清空作品</AlertDialogAction>
                            </AlertDialogFooter>
                        </AlertDialogContent>
                    </AlertDialog>
                </div>
            </section>
        </div>
    </main>;
}

function StudioIcon() {
    const status = () => {
        const { job, unread } = studio.getSnapshot();
        return job === "generating" || job === "saving" ? "running" : unread;
    };
    const value = useSyncExternalStore(studio.subscribe, status, status);
    if (value === "running") return <LoaderCircle className="size-4 animate-spin" aria-label="生成中" />;
    if (value === "success") return <CircleCheck className="size-4" style={{ color: "var(--workbench-message-success)" }} aria-label="生成完成" />;
    if (value === "error") return <CircleAlert className="size-4 text-destructive" aria-label="任务失败" />;
    return <Sticker className="size-4" />;
}

export const stickerPage: PluginPage = {
    id: pageId,
    title: "表情包工厂",
    navigation: true,
    icon: <StudioIcon />,
    Content: Studio,
};
