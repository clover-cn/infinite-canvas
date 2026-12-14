import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeftRight, X, ZoomIn, ZoomOut } from "lucide-react";
import { toast } from "sonner";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { loadImagePreview, readImageBlob } from "@workbench/services/image-storage";
import type { CompareItem } from "./compare-items";

const center = { x: .5, y: .5, zoom: 1, actual: false };
type View = typeof center;
type Point = Pick<View, "x" | "y">;

function properties(item: CompareItem): Record<string, string | undefined> {
    const config = item.generationSnapshot;
    return {
        来源: item.title, 分辨率: item.naturalWidth ? item.naturalWidth + " × " + item.naturalHeight : undefined,
        大小: item.bytes ? item.bytes.toLocaleString() + " 字节" : undefined, 格式: item.mimeType,
        模型: config?.model, 方式: config && (config.generationType === "edit" ? "图片编辑" : "文生图"),
        请求尺寸: config?.size, 质量: config?.quality, 背景: config?.background, 提示词: config?.prompt,
    };
}

function Thumbnail({ item }: { item: CompareItem }) {
    const [url, setUrl] = useState<string>();
    useEffect(() => {
        let live = true;
        void loadImagePreview(item.storageKey, true).then(value => { if (live) setUrl(value); }).catch(() => {});
        return () => { live = false; };
    }, [item]);
    return url ? <img alt="" src={url} className="size-10 object-contain" /> : null;
}

function useOriginal(item: CompareItem) {
    const [result, set] = useState<{ item: CompareItem; url?: string; width: number; height: number }>();
    useEffect(() => {
        const controller = new AbortController();
        let url = "";
        void (async () => {
            const blob = item.read ? await item.read(controller.signal) : await readImageBlob(item.storageKey, item.content, { signal: controller.signal });
            controller.signal.throwIfAborted();
            const img = new Image();
            img.src = url = URL.createObjectURL(blob);
            await img.decode();
            if (!controller.signal.aborted) set({ item, url, width: img.naturalWidth, height: img.naturalHeight });
        })().catch(() => { if (!controller.signal.aborted) set({ item, width: 0, height: 0 }); });
        return () => { controller.abort(); if (url) URL.revokeObjectURL(url); };
    }, [item]);
    return result?.item === item ? result : undefined;
}

export default function ImageCompare({ items, close, apply }: {
    items: CompareItem[]; close: () => void; apply: (item: CompareItem) => Promise<void>;
}) {
    const theme = canvasThemes[useThemeStore(s => s.theme)];
    const [order, setOrder] = useState(items);
    const [blind, setBlind] = useState(false);
    const [winner, setWinner] = useState<number>();
    const [details, setDetails] = useState(false);
    const [different, setDifferent] = useState(false);
    function shuffle() {
        const next = [...items];
        for (let i = next.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [next[i], next[j]] = [next[j], next[i]];
        }
        setDetails(false);
        setBlind(true);
        setOrder(next);
        setWinner(undefined);
        setConfirmation(undefined);
        setA(0);
        setB(1);
        setViews([center, center]);
        setLens(undefined);
    }
    const [a, setA] = useState(0);
    const [b, setB] = useState(1);
    const [mode, setMode] = useState(innerWidth < 768 ? "滑杆" : "并排");
    const [flash, setFlash] = useState(false);
    const [split, setSplit] = useState(50);
    const [linked, setLinked] = useState(true);
    const [views, setViews] = useState([center, center]);
    const [lens, setLens] = useState<Point>();
    const [locked, setLocked] = useState(false);
    const [box, setBox] = useState({ w: 1, h: 1, dpr: devicePixelRatio });
    const dialog = useRef<HTMLDialogElement>(null);
    const stage = useRef<HTMLDivElement>(null);
    const pointers = useRef(new Map<number, Point>());
    const side = useRef(0);
    const [busy, setBusy] = useState(false);
    const [confirmation, setConfirmation] = useState<number>();
    const sources = [useOriginal(order[a]), useOriginal(order[b])];
    const each = mode === "并排" && !flash;
    const w = box.w / (each ? 2 : 1);
    const h = box.h;
    const dims = sources.map((src, i) => {
        const width = src?.width || 1, height = src?.height || 1;
        const view = views[i];
        const k = view.zoom * (view.actual ? 1 / box.dpr : Math.min(w / width, h / height));
        return { width: width * k, height: height * k };
    });
    function transform(i: number, fn: (view: View) => View) {
        setViews(old => {
            const next = fn(old[i]);
            return old.map((v, index) => linked || index === i ? next : v);
        });
    }
    function zoom(i: number, factor: number, x = 0, y = 0) {
        const size = dims[i];
        transform(i, v => ({ ...v, zoom: v.zoom * factor,
            x: v.x + x * (1 - 1 / factor) / size.width, y: v.y + y * (1 - 1 / factor) / size.height }));
    }
    function rotate(delta: number) {
        setB(prev => {
            const next = (prev + delta + order.length) % order.length;
            return next === a ? (next + delta + order.length) % order.length : next;
        });
    }
    useLayoutEffect(() => {
        const el = dialog.current!;
        el.showModal();
        const resize = () => setBox({ w: stage.current!.clientWidth, h: stage.current!.clientHeight, dpr: devicePixelRatio });
        let query: MediaQueryList;
        function density() {
            resize();
            query = matchMedia("(resolution: " + devicePixelRatio + "dppx)");
            query.addEventListener("change", density, { once: true });
        }
        density();
        const observer = new ResizeObserver(resize);
        observer.observe(stage.current!);
        window.addEventListener("resize", resize);
        return () => { query.removeEventListener("change", density); observer.disconnect(); window.removeEventListener("resize", resize); el.close(); };
    }, []);
    useEffect(() => {
        const blur = () => { setFlash(false); pointers.current.clear(); };
        function key(e: KeyboardEvent) {
            if (e.key === "Tab") return;
            if (confirmation != null && e.key !== "Escape") { e.stopImmediatePropagation(); return; }
            e.stopImmediatePropagation();
            if (e.code === "Space") { e.preventDefault(); setFlash(e.type === "keydown"); }
            if (e.type !== "keydown") return;
            if (e.key === "Escape") { e.preventDefault(); if (confirmation != null) setConfirmation(undefined); else if (details) setDetails(false); else close(); }
            if (e.target instanceof HTMLInputElement || (e.target instanceof HTMLElement && e.target.getAttribute("role") === "slider")) {
                if (e.key === "ArrowLeft" || e.key === "ArrowRight") setSplit(s => Math.min(100, Math.max(0, s + (e.key === "ArrowLeft" ? -1 : 1))));
                return;
            }
            if (e.key === "ArrowLeft") rotate(-1);
            if (e.key === "ArrowRight") rotate(1);
        }
        window.addEventListener("keydown", key, true);
        window.addEventListener("keyup", key, true);
        window.addEventListener("blur", blur);
        return () => {
            window.removeEventListener("keydown", key, true);
            window.removeEventListener("keyup", key, true);
            window.removeEventListener("blur", blur);
        };
    });
    const button = "rounded-md px-2 py-1.5 hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-40";
    const active = (on: boolean) => on ? { background: theme.toolbar.activeBg } : undefined;
    async function choose(index: number) {
        if (blind) { setWinner(index); return; }
        if (confirmation !== index) { setConfirmation(index); return; }
        setBusy(true);
        try { await apply(order[index]); close(); }
        catch { toast.error("图片已失效或操作失败"); }
        finally { setBusy(false); }
    }
    return createPortal(<dialog ref={dialog} aria-label="图片对比" className="fixed inset-0 m-0 h-dvh max-h-none w-screen max-w-none p-0 text-sm open:flex open:flex-col"
        style={{ background: theme.canvas.background, color: theme.node.text }} onCancel={close} onPointerDown={e => e.stopPropagation()} onWheel={e => e.stopPropagation()}>
        <header className="flex flex-wrap items-center justify-center gap-1 p-2">
            <button aria-label="关闭对比" className={button} onClick={close}><X size={18}/></button>
            <strong className="mr-auto">图片对比</strong>
            {["并排", "滑杆", "闪切"].map(m => <button key={m} className={button} style={active(mode === m)} onClick={() => setMode(m)}>{m}</button>)}
            <button aria-label="交换基准图与候选图" className={button} onClick={() => { setA(b); setB(a); setViews([views[1], views[0]]); }}><ArrowLeftRight size={16}/></button>
            {blind ? <button className={button} disabled={winner == null} onClick={() => {
                if (winner == null) return;
                if (winner !== a) setB(winner);
                setBlind(false);
                setDetails(true);
            }}>{winner == null ? "请选择最佳" : "揭晓 #" + (winner + 1)}</button> : <>
                <button className={button} onClick={shuffle}>盲选</button>
                <button className={button} style={active(details)} onClick={() => setDetails(!details)}>参数</button>
            </>}
        </header>
        {details && !blind && <aside className="absolute inset-x-0 bottom-0 z-10 max-h-[65dvh] overflow-auto p-4 shadow-lg md:inset-x-auto md:top-16 md:right-3 md:bottom-auto md:w-96 md:max-h-[80dvh]" style={{ background: theme.node.panel }}>
            <div className="flex items-center justify-between"><strong>参数对比</strong>
                <label><input type="checkbox" checked={different} onChange={e => setDifferent(e.target.checked)} /> 仅显示差异</label>
                <button className={button} aria-label="关闭参数" onClick={() => setDetails(false)}><X size={16}/></button>
            </div>
            {winner != null && <button className={button} disabled={busy} onClick={() => void choose(winner)}>应用最佳 #{winner + 1} · {order[winner].title}</button>}
            <div className="grid grid-cols-[4rem_1fr_1fr] gap-2 py-2"><span/><b>A</b><b>B</b></div>
            {Object.entries(properties(order[a])).map(([label, left]) => {
                const right = properties(order[b])[label];
                if (different && left === right) return null;
                return <div className="grid grid-cols-[4rem_1fr_1fr] gap-2 whitespace-pre-wrap break-all rounded p-2" key={label} style={active(left !== right)}>
                    <span style={{ color: theme.node.label }}>{label}</span><span>{left || "未记录"}</span><span>{right || "未记录"}</span>
                </div>;
            })}
        </aside>}
        <div ref={stage} className="relative min-h-0 flex-1 touch-none select-none overflow-hidden"
            onWheel={e => {
                const rect = e.currentTarget.getBoundingClientRect();
                const i = each && e.clientX - rect.left >= w ? 1 : 0;
                zoom(i, 2 ** (-e.deltaY / 500), e.clientX - rect.left - w * (i + .5), e.clientY - rect.top - h / 2);
            }}
            onPointerDown={e => {
                const map = pointers.current;
                if (!map.size) side.current = each && e.clientX - e.currentTarget.getBoundingClientRect().left >= w ? 1 : 0;
                map.set(e.pointerId, { x: e.clientX, y: e.clientY });
                e.currentTarget.setPointerCapture(e.pointerId);
            }}
            onLostPointerCapture={e => pointers.current.delete(e.pointerId)}
            onContextMenu={e => {
                e.preventDefault();
                const rect = e.currentTarget.getBoundingClientRect();
                const i = each && e.clientX - rect.left >= w ? 1 : 0;
                setLens({ x: views[i].x + (e.clientX - rect.left - w * (i + .5)) / dims[i].width,
                    y: views[i].y + (e.clientY - rect.top - h / 2) / dims[i].height });
                setLocked(true);
            }}
            onPointerMove={e => {
                const map = pointers.current;
                const prev = map.get(e.pointerId);
                const rect = e.currentTarget.getBoundingClientRect();
                const i = prev ? side.current : each && e.clientX - rect.left >= w ? 1 : 0;
                const size = dims[i];
                const x = e.clientX - rect.left - w * (i + .5);
                const y = e.clientY - rect.top - h / 2;
                if (lens && !locked) setLens({ x: views[i].x + x / size.width, y: views[i].y + y / size.height });
                if (!prev) return;
                map.set(e.pointerId, { x: e.clientX, y: e.clientY });
                const other = [...map].find(([id]) => id !== e.pointerId)?.[1];
                if (other) {
                    const d = Math.hypot(prev.x - other.x, prev.y - other.y);
                    const next = Math.hypot(e.clientX - other.x, e.clientY - other.y);
                    if (d && next) zoom(i, next / d, x + (other.x - e.clientX) / 2, y + (other.y - e.clientY) / 2);
                } else transform(i, v => ({ ...v, x: v.x - (e.clientX - prev.x) / size.width, y: v.y - (e.clientY - prev.y) / size.height }));
            }}>
            {sources.map((src, i) => {
                const size = dims[i], view = views[i];
                const slide = mode === "滑杆" && !flash;
                return <div key={i} className="absolute inset-y-0 overflow-hidden" style={{
                    left: each ? w * i : 0, width: w, background: theme.canvas.background,
                    visibility: each || slide || i === Number(flash) ? "visible" : "hidden",
                    clipPath: slide && i ? "inset(0 0 0 " + split + "%)" : undefined }}>
                    {src?.url ? <img alt={i ? "候选图" : "基准图"} draggable={false} src={src.url} className="absolute max-w-none" style={{
                        width: size.width, height: size.height, transform: "translate3d(" + (w / 2 - view.x * size.width) + "px," + (h / 2 - view.y * size.height) + "px,0)" }} />
                        : <span className="absolute left-1/2 top-1/2 -translate-x-1/2">{src ? "原图不可用" : "正在读取原图…"}</span>}
                    <span className="absolute top-2 left-2 rounded px-2 py-1" style={{ background: theme.toolbar.panel }}>{i ? "B" : "A"} · #{(i ? b : a) + 1}</span>
                </div>;
            })}
            {mode === "滑杆" && !flash && <div className="absolute inset-y-0 w-6 -translate-x-1/2 cursor-ew-resize" role="slider" tabIndex={0} aria-label="分割线" aria-valuenow={split}
                style={{ left: split + "%" }} onPointerDown={e => { e.stopPropagation(); e.currentTarget.setPointerCapture(e.pointerId); }}
                onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) setSplit(Math.max(0, Math.min(100, (e.clientX - stage.current!.getBoundingClientRect().left) / box.w * 100))); }}>
                <div className="mx-auto h-full w-px" style={{ background: theme.node.activeStroke }} />
                <ArrowLeftRight className="absolute top-1/2 rounded-full p-1" style={{ background: theme.toolbar.panel }} />
            </div>}
            {lens && sources.map((src, i) => src?.url && <div key={i} className="pointer-events-none absolute bottom-3 size-32 overflow-hidden rounded-full border" style={{
                left: i ? "52%" : undefined, right: i ? undefined : "52%", background: theme.node.panel, borderColor: theme.node.stroke }}>
                <img alt="" src={src.url} className="absolute left-1/2 top-1/2 max-w-none" style={{ width: src.width * 2 / box.dpr, height: src.height * 2 / box.dpr, transform: "translate(" + -100 * lens.x + "%," + -100 * lens.y + "%)" }}/>
                <span className="absolute left-1/2 bottom-1">{i ? "B" : "A"}</span>
            </div>)}
        </div>
        <div className="flex flex-wrap items-center justify-center gap-1 p-2">
            <button className={button} onClick={() => setViews([center, center])}>适应窗口</button>
            <button aria-label="缩小" className={button} onClick={() => zoom(0, .8)}><ZoomOut size={16}/></button>
            <button className={button} style={active(views[0].actual && views[0].zoom === 1)} onClick={() => setViews(views.map(v => ({ ...v, actual: true, zoom: 1 })))}>100%</button>
            <button aria-label="放大" className={button} onClick={() => zoom(0, 1.25)}><ZoomIn size={16}/></button>
            <button className={button} style={active(linked)} onClick={() => { if (!linked) setViews([views[0], views[0]]); setLinked(!linked); }}>同步视图</button>
            <button className={button} style={active(!!lens)} onClick={() => { setLocked(false); setLens(lens ? undefined : views[0]); }}>局部放大</button>
            {lens && <button className={button} style={active(locked)} onClick={() => setLocked(!locked)}>固定</button>}
            <button className={button + " touch-none select-none"} onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId); setFlash(true); }} onLostPointerCapture={() => setFlash(false)}>按住闪切</button>
        </div>
        {confirmation != null && <div role="alertdialog" aria-label="应用选择" className="absolute inset-0 z-20 grid place-items-center" style={{ background: theme.canvas.selectionFill }}>
            <div className="rounded-xl p-5 shadow-lg" style={{ background: theme.node.panel }}>
                <p className="mb-3">{order[confirmation].read ? "向桌面推荐" : items[0].nodeId === items[1].nodeId ? "设为主图" : "定位并选中"} #{confirmation + 1} · {order[confirmation].title}？</p>
                <button className={button} disabled={busy} onClick={() => setConfirmation(undefined)}>取消</button>
                <button className={button} disabled={busy} onClick={() => void choose(confirmation)}>确认</button>
            </div>
        </div>}
        <footer className="flex items-center gap-2 px-3 pb-3">
            <button className={button + " shrink-0"} disabled={busy || !sources[0]?.url} onClick={() => void choose(a)}>选 A</button>
            <div className="flex flex-1 gap-2 overflow-x-auto">
                {order.map((item, i) => <button key={i} className={button + " flex shrink-0 items-center gap-1"} style={active(i === a || i === b)}
                    onClick={() => { if (i !== a) setB(i); }}>
                    <Thumbnail key={item.nodeId + item.id} item={item}/>{i === a ? "A " : i === b ? "B " : ""}#{i + 1}
                </button>)}
            </div>
            <button className={button + " shrink-0"} disabled={busy || !sources[1]?.url} onClick={() => void choose(b)}>选 B</button>
        </footer>
    </dialog>, document.body);
}
