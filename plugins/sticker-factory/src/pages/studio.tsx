import { useEffect, useRef, useState } from "react";
import { Archive, Download, Grid3X3, ImagePlus, LoaderCircle, Sparkles, Sticker } from "lucide-react";
import { zipSync } from "fflate";
import type { PluginPage, PluginPageProps } from "@infinite-canvas/plugin-sdk";
import { AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogTitle } from "@infinite-canvas/plugin-sdk/ui/alert-dialog";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { Switch } from "@infinite-canvas/plugin-sdk/ui/switch";
import { Textarea } from "@infinite-canvas/plugin-sdk/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@infinite-canvas/plugin-sdk/ui/select";
import { labels, packs, paintSticker, sheetPrompt, splitSheet, type Pack } from "../lib/sheet";

const styles = ["手绘贴纸", "软萌黏土", "夸张漫画", "保留原貌"];
const themes = Object.keys(packs) as Pack[];
const generationJob = "正在生成九宫格";

async function decode(src: string) {
    const image = new Image();
    image.src = src;
    try { await image.decode(); }
    catch { throw new Error("图片无法打开，请检查文件格式或生成结果。"); }
    return image;
}

function readFile(file: Blob) {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error("读取图片失败。"));
        reader.onload = () => resolve(String(reader.result));
        reader.readAsDataURL(file);
    });
}

function png(canvas: HTMLCanvasElement) {
    return new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("无法导出图片。")), "image/png"));
}

function Studio({ ctx, setNavigationBlocked }: PluginPageProps) {
    const [reference, setReference] = useState("");
    const [model, setModel] = useState("");
    const [style, setStyle] = useState(styles[0]);
    const [pack, setPack] = useState<Pack>("日常聊天");
    const [note, setNote] = useState("");
    const [captions, setCaptions] = useState(labels[pack]);
    const [paper, setPaper] = useState(true);
    const [tolerance, setTolerance] = useState(22);
    const [text, setText] = useState(true);
    const [sheet, setSheet] = useState<HTMLImageElement>();
    const [tiles, setTiles] = useState<HTMLCanvasElement[]>([]);
    const [job, setJob] = useState("");
    const [error, setError] = useState("");
    const [message, setMessage] = useState("");
    const file = useRef<HTMLInputElement>(null);
    const grid = useRef<HTMLInputElement>(null);
    const output = useRef<Array<HTMLCanvasElement | null>>([]);
    const request = useRef<AbortController | null>(null);
    const generateButton = useRef<HTMLButtonElement>(null);
    const dialogTitle = useRef<HTMLHeadingElement>(null);
    const generating = job === generationJob;
    const models = ctx.models.listModels({ capability: "image" });
    const busy = !!job;
    const canZip = ctx.images.canPackGenerated !== false;

    useEffect(() => () => request.current?.abort(), []);
    useEffect(() => {
        if (!generating) return;
        const warn = (event: BeforeUnloadEvent) => {
            event.preventDefault();
            event.returnValue = "";
        };
        setNavigationBlocked?.(true);
        window.addEventListener("beforeunload", warn);
        return () => {
            setNavigationBlocked?.(false);
            window.removeEventListener("beforeunload", warn);
        };
    }, [generating, setNavigationBlocked]);
    useEffect(() => {
        if (!sheet) return;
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

    async function run(title: string, action: (signal: AbortSignal) => Promise<void>) {
        if (request.current) return;
        const controller = new AbortController();
        request.current = controller;
        const signal = AbortSignal.any([controller.signal, ctx.signal]);
        setJob(title);
        setError("");
        setMessage("");
        try { await action(signal); }
        catch (e) {
            if (!signal.aborted) {
                const problem = e instanceof Error && e.cause instanceof Error ? e.cause : e;
                setError(problem instanceof Error ? problem.message : "操作失败，请重试。");
            }
        } finally {
            request.current = null;
            setJob("");
        }
    }

    function upload(element: HTMLInputElement, ready: boolean) {
        const selected = element.files?.[0];
        element.value = "";
        if (!selected) return;
        void run("正在读取图片", async signal => {
            const src = await readFile(selected);
            const image = await decode(src);
            signal.throwIfAborted();
            if (ready) {
                setSheet(image);
                setText(false);
                setMessage("已在本地切图。打开配字即可添加文字。");
            } else setReference(src);
        });
    }

    function generate() {
        void run(generationJob, async signal => {
            const { images } = await ctx.models.generateImage({
                model: model || undefined,
                prompt: sheetPrompt(pack, style, note),
                references: [reference],
                count: 1,
                size: "1:1",
                signal,
            });
            if (!images[0]) throw new Error("模型没有返回图片。");
            const src = images[0].startsWith("data:") ? images[0] : await readFile(await ctx.images.read(undefined, images[0], signal));
            const image = await decode(src);
            signal.throwIfAborted();
            setSheet(image);
            setMessage("已生成并切分九格，可直接编辑下方配字。");
        });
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
        void run("正在导出", async signal => {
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

    return <main className="sf-studio">
        <header className="sf-bar">
            <div><h1>表情包工厂</h1><p>一张参考图，九种心情</p></div>
            <input type="file" hidden ref={grid} accept="image/*" onChange={e => upload(e.target, true)} />
            <Button variant="outline" disabled={busy} onClick={() => grid.current?.click()}><Grid3X3 />导入九宫格</Button>
        </header>
        <div className="sf-layout">
            <section className="sf-controls" aria-label="生成设置">
                <input type="file" hidden ref={file} accept="image/*" onChange={e => upload(e.target, false)} />
                <button type="button" className="sf-upload" disabled={busy} onClick={() => file.current?.click()}>
                    {reference ? <img src={reference} alt="主角参考图" /> : <ImagePlus size={32} strokeWidth={1.5} />}
                    <span>{reference ? "更换参考图" : "选择人物、宠物或角色"}</span>
                </button>
                <label>图片模型
                    <Select disabled={busy} value={model || "default-model"} onValueChange={v => setModel(v === "default-model" ? "" : v)}>
                        <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                        <SelectContent>
                            <SelectItem value="default-model">工作台默认模型</SelectItem>
                            {models.map(m => <SelectItem key={m.value} value={m.value}>{m.label}</SelectItem>)}
                        </SelectContent>
                    </Select>
                </label>
                <div className="sf-options">表情主题
                    <div>{themes.map(key => <Button size="sm" variant={pack === key ? "secondary" : "ghost"} aria-pressed={pack === key} disabled={busy} key={key} onClick={() => {
                        if (key !== pack) { setPack(key); setCaptions(labels[key]); }
                    }}>{key}</Button>)}</div>
                </div>
                <div className="sf-options">画面风格
                    <div>{styles.map(s => <Button size="sm" variant={style === s ? "secondary" : "ghost"} disabled={busy} aria-pressed={s === style} key={s} onClick={() => setStyle(s)}>{s}</Button>)}</div>
                </div>
                <Textarea disabled={busy} aria-label="补充要求" placeholder="补充要求，例如保留红围巾和圆框眼镜" value={note} onChange={e => setNote(e.target.value)} />
                <Button ref={generateButton} disabled={!reference || busy} onClick={generate}><Sparkles />{sheet ? "重新生成" : "一键生成表情包"}</Button>
                <AlertDialog open={generating}>
                    <AlertDialogContent
                        onEscapeKeyDown={e => e.preventDefault()}
                        onOpenAutoFocus={e => { e.preventDefault(); dialogTitle.current?.focus(); }}
                        onCloseAutoFocus={e => { e.preventDefault(); generateButton.current?.focus(); }}>
                        <AlertDialogTitle ref={dialogTitle} tabIndex={-1} className="flex items-center gap-2 outline-none">
                            <LoaderCircle className="size-5 animate-spin" aria-hidden="true" />正在生成表情包
                        </AlertDialogTitle>
                        <AlertDialogDescription>
                            <strong className="text-foreground">请留在当前页面。</strong>切换页面、刷新或关闭窗口会中断生成，无法取回本次结果。
                        </AlertDialogDescription>
                        <AlertDialogFooter>
                            <Button variant="outline" onClick={() => request.current?.abort()}>停止生成</Button>
                        </AlertDialogFooter>
                    </AlertDialogContent>
                </AlertDialog>
                <p>每次向所选模型提交一张参考图，生成一张九宫格，按渠道计费。切图和配字在本地完成。</p>
            </section>
            <section className="sf-results" aria-label="表情预览与导出">
                <div className="sf-bar">
                    <h2>{tiles.length ? "我的表情" : "配字预览"}</h2>
                    {canZip && <Button size="sm" variant="outline" disabled={!tiles.length || busy} onClick={() => save()}><Archive />打包下载</Button>}
                </div>
                <div className="sf-tools">
                    <label><Switch disabled={busy} checked={text} onCheckedChange={setText} />配字</label>
                    <label><Switch disabled={busy} checked={paper} onCheckedChange={setPaper} />去白底</label>
                    {paper && <label>容差 <input type="range" min={0} max={255} disabled={busy} value={tolerance} onChange={e => setTolerance(e.target.valueAsNumber)} />{tolerance}</label>}
                </div>
                {error && <p role="alert">{error}</p>}
                <p role="status">{job || message || (tiles.length ? "" : "选择主题或修改配字。也可以导入现成的三行三列图片，直接切图。")}</p>
                <div className="sf-grid">
                    {captions.map((caption, i) => <div className="sf-cell" key={i}>
                        {tiles[i] ? <canvas ref={c => { output.current[i] = c; }} aria-label={"第 " + (i + 1) + " 张表情"} /> :
                            <div className="sf-placeholder"><Sticker strokeWidth={1.4} /><span>{packs[pack][i]}</span></div>}
                        <div className="sf-caption">
                            {text && <Input aria-label={"第 " + (i + 1) + " 张配字"} disabled={busy} value={caption} placeholder="留空不配字"
                                onChange={e => setCaptions(captions.map((c, j) => j === i ? e.target.value : c))} />}
                            {tiles[i] && <Button variant="ghost" size="sm" aria-label={"下载第 " + (i + 1) + " 张"} disabled={busy} onClick={() => save(i)}><Download /></Button>}
                        </div>
                    </div>)}
                </div>
                {sheet && <Button variant="ghost" size="sm" disabled={busy} onClick={() => run("正在导出", async signal => {
                    const canvas = document.createElement("canvas");
                    canvas.width = sheet.naturalWidth;
                    canvas.height = sheet.naturalHeight;
                    canvas.getContext("2d")!.drawImage(sheet, 0, 0);
                    await download(await png(canvas), "原始九宫格.png", signal);
                })}><Download />保存原始九宫格</Button>}
                <p>{canZip ? "" : "当前设备需逐张保存带生成标识的图片。"}请在离开页面前保存需要的结果。</p>
            </section>
        </div>
    </main>;
}

export const stickerPage: PluginPage = {
    id: "sticker-factory:studio",
    title: "表情包工厂",
    navigation: true,
    icon: <Sticker className="size-4" />,
    Content: Studio,
};
