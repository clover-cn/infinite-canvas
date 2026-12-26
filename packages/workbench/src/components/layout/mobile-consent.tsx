import { useEffect, useRef, useState, type PointerEvent } from "react";
import { createRoot } from "react-dom/client";
import { HardDrive, Images, ShieldCheck, Undo2 } from "lucide-react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import type { SketchStroke } from "@infinite-canvas/shared/canvas/schema/canvas";
import { readSketchPoint, renderSketchCanvas, exportSketchPngBlob, SKETCH_WIDTH, SKETCH_HEIGHT, SKETCH_COLORS } from "../canvas/nodes/sketch-engine";
import { setMobileConsent } from "../../startup/consent";
import { finishStartup } from "../../startup/screen";
import { LegalReader } from "./legal-reader";
import "../../styles/app.css";

// 仅复用本地画笔，不启动账号、同步、插件、渠道或设备信息读取。
function LocalSketch({ back }: { back: () => void }) {
    const canvas = useRef<HTMLCanvasElement>(null);
    const strokes = useRef<SketchStroke[]>([]);
    const layer = useRef<HTMLCanvasElement | null>(null);
    const [message, setMessage] = useState("");
    function paint() {
        layer.current ??= document.createElement("canvas");
        renderSketchCanvas(canvas.current!, strokes.current, "grid", undefined, layer.current);
    }
    useEffect(paint, []);
    function draw(event: PointerEvent<HTMLCanvasElement>) {
        if (!event.isPrimary) return;
        const target = event.currentTarget;
        if (event.type === "pointerdown") {
            target.setPointerCapture(event.pointerId);
            strokes.current.push({ id: crypto.randomUUID(), tool: "pen", size: 4, color: SKETCH_COLORS[0], points: [] });
        }
        if (!target.hasPointerCapture(event.pointerId)) return;
        strokes.current.at(-1)?.points.push(readSketchPoint(target, event.clientX, event.clientY, event.pressure, event.pointerType));
        paint();
    }
    async function save() {
        try {
            const { saveDownload } = await import("@workbench/services/save-download");
            const blob = await exportSketchPngBlob(strokes.current, "grid");
            await saveDownload(blob, "星序画布手绘.png", new AbortController().signal);
            setMessage("已请求导出，请查看系统保存提示。");
        } catch { setMessage("导出失败，请重试或截图保留画面。"); }
    }
    return <>
        <h1 className="text-xl font-semibold">本地手绘</h1>
        <p className="text-sm leading-6 text-muted-foreground">此模式不联网。画稿仅在当前页面保留，关闭应用或进入工作台前请先导出。</p>
        <canvas ref={canvas} width={SKETCH_WIDTH} height={SKETCH_HEIGHT} aria-label="本地手绘画布"
            className="w-full touch-none rounded-lg border" onPointerDown={draw} onPointerMove={draw} />
        <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => { strokes.current.pop(); paint(); }}><Undo2 />撤销</Button>
            <Button onClick={save}>导出图片</Button>
            <Button className="ml-auto" variant="ghost" onClick={back}>返回协议</Button>
        </div>
        <p role="status" className="text-sm">{message}</p>
    </>;
}

function Welcome({ proceed }: { proceed: () => void }) {
    const [local, setLocal] = useState<boolean>();
    const [error, setError] = useState(false);
    useEffect(finishStartup, []);
    return <main className="flex h-dvh overflow-auto bg-muted/40 p-4 text-foreground">
        <section className="m-auto w-full max-w-md space-y-5 rounded-3xl border bg-background p-6 shadow-sm">
            {local !== undefined && <div hidden={!local} className="space-y-4"><LocalSketch back={() => setLocal(false)} /></div>}
            {!local && <>
                <header className="space-y-2">
                    <img src="/favicon.png" className="mb-4 size-12 rounded-xl" alt="" />
                    <h1 className="text-xl font-semibold">欢迎使用星序画布</h1>
                    <p className="text-sm text-muted-foreground">开始之前，请了解我们如何处理你的信息。</p>
                </header>
                <div className="space-y-4 border-y py-5 text-sm leading-6">
                    <p className="flex gap-3"><HardDrive className="mt-1 size-4 shrink-0" />作品保存在本机。已开启的同步会在联网后接续，可在账号面板暂停。</p>
                    <p className="flex gap-3"><Images className="mt-1 size-4 shrink-0" />使用 AI 时，提示词和所选图片、音视频等素材会发送到相应模型服务。</p>
                    <p className="flex gap-3"><ShieldCheck className="mt-1 size-4 shrink-0" />应用读取设备和版本信息以适配界面及检查更新。相机、麦克风等权限可在系统设置中管理。</p>
                </div>
                <p className="text-sm leading-7 text-muted-foreground">请阅读<LegalReader id="terms" />和<LegalReader id="privacy" />。你可在「设置 → 关于」重新查看或撤回同意。</p>
                {error && <p role="alert" className="text-sm text-destructive">无法保存选择，请检查本机存储或使用本地手绘。</p>}
                <div className="grid gap-2">
                    <Button className="h-11 rounded-full" onClick={() => {
                        try { setMobileConsent(true); proceed(); }
                        catch { setError(true); }
                    }}>同意并继续</Button>
                    <Button variant="outline" className="h-11 rounded-full" onClick={() => setLocal(true)}>暂不同意，使用本地手绘</Button>
                </div>
            </>}
        </section>
    </main>;
}

export async function requestMobileConsent() {
    const root = createRoot(document.getElementById("root")!);
    await new Promise<void>(resolve => root.render(<Welcome proceed={resolve} />));
    root.unmount();
}
