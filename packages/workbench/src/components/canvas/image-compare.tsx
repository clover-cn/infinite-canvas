import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeftRight, Check, Columns2, Eye, Link2, Maximize2, Pin, Search, Shuffle, SlidersHorizontal, X, Zap, ZoomIn, ZoomOut } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Switch } from "@infinite-canvas/plugin-sdk/ui/switch";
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
    return url ? <img alt="" src={url} className="size-9 rounded-md object-contain" /> : <span className="size-9 rounded-md bg-muted" />;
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
    const button = "inline-flex h-8 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 text-xs font-medium transition hover:bg-black/6 disabled:pointer-events-none disabled:opacity-40 dark:hover:bg-white/10";
    const iconBtn = "inline-flex size-8 cursor-pointer items-center justify-center rounded-lg transition hover:bg-black/6 disabled:pointer-events-none disabled:opacity-40 dark:hover:bg-white/10";
    const active = (on: boolean) => on ? { background: theme.toolbar.activeBg, color: theme.toolbar.activeText } : { color: theme.toolbar.item };
    const zoomPercent = Math.round(views[0].zoom * 100);
    const modeItems = [
        { key: "并排", Icon: Columns2 },
        { key: "滑杆", Icon: SlidersHorizontal },
        { key: "闪切", Icon: Zap },
    ] as const;
    const targetActionLabel = order[confirmation ?? 0]?.read ? "向桌面推荐" : items[0].nodeId === items[1].nodeId ? "设为主图" : "定位并选中";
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
        {/* 顶栏：左标题与盲选状态 / 中模式切换 / 右辅助工具 */}
        <header className="relative z-10 flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-2.5 sm:px-4" style={{ background: theme.node.panel, borderColor: theme.toolbar.border }}>
            <div className="flex min-w-0 items-center gap-2">
                <button aria-label="关闭对比" className={iconBtn} onClick={close}><X size={18} /></button>
                <strong className="truncate text-sm font-semibold">图片对比</strong>
                {blind && <span className="shrink-0 rounded-full bg-primary px-2 py-0.5 text-[11px] font-medium text-primary-foreground">盲选 · 已隐去来源</span>}
            </div>
            <div className="flex items-center gap-0.5 rounded-xl border p-0.5" style={{ background: theme.canvas.background, borderColor: theme.toolbar.border }}>
                {modeItems.map(({ key, Icon }) => {
                    const on = mode === key;
                    return <button key={key} type="button" aria-pressed={on}
                        className={`inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[9px] px-3 text-xs font-medium transition ${on ? "bg-primary text-primary-foreground shadow-xs" : "opacity-75 hover:opacity-100"}`}
                        onClick={() => setMode(key)}>
                        <Icon className="size-3.5" />{key}
                    </button>;
                })}
            </div>
            <div className="flex items-center gap-1.5">
                <button type="button" aria-label="交换 A 与 B" title="交换 A 与 B" className={button} style={{ color: theme.toolbar.item }}
                    onClick={() => { setA(b); setB(a); setViews([views[1], views[0]]); }}>
                    <ArrowLeftRight className="size-3.5" /><span className="hidden sm:inline">交换</span>
                </button>
                <span className="h-4 w-px" style={{ background: theme.toolbar.border }} aria-hidden />
                {blind ? (
                    <Button size="sm" className="h-8 rounded-lg px-3 text-xs" disabled={winner == null} onClick={() => {
                        if (winner == null) return;
                        if (winner !== a) setB(winner);
                        setBlind(false);
                        setDetails(true);
                    }}>
                        <Eye className="size-3.5" />{winner == null ? "请先选 A/B" : `揭晓 #${winner + 1}`}
                    </Button>
                ) : <>
                    <button type="button" className={button} style={{ color: theme.toolbar.item }} onClick={shuffle}>
                        <Shuffle className="size-3.5" /><span className="hidden sm:inline">盲选</span>
                    </button>
                    <button type="button" aria-pressed={details} className={button} style={active(details)} onClick={() => setDetails(!details)}>
                        <SlidersHorizontal className="size-3.5" /><span className="hidden sm:inline">参数</span>
                    </button>
                </>}
            </div>
        </header>

        {/* 参数对比抽屉 */}
        {details && !blind && <aside className="thin-scrollbar absolute inset-x-3 bottom-24 z-30 max-h-[62dvh] overflow-auto rounded-2xl border p-4 shadow-2xl md:inset-x-auto md:top-[68px] md:right-4 md:bottom-auto md:w-[400px] md:max-h-[calc(100dvh-160px)]"
            style={{ background: theme.node.panel, borderColor: theme.toolbar.border }}>
            <div className="mb-3 flex items-center justify-between gap-2">
                <strong className="text-sm font-semibold">参数对比</strong>
                <label className="ml-auto inline-flex cursor-pointer items-center gap-1.5 text-xs" style={{ color: theme.node.muted }}>
                    <span>仅看差异</span>
                    <Switch size="sm" checked={different} onCheckedChange={setDifferent} />
                </label>
                <button className={iconBtn} aria-label="关闭参数" onClick={() => setDetails(false)}><X size={16} /></button>
            </div>
            {winner != null && <Button size="sm" className="mb-3 w-full justify-center" disabled={busy} onClick={() => void choose(winner)}>
                <Check className="size-3.5" />应用最佳 #{winner + 1} · {order[winner].title}
            </Button>}
            <div className="grid grid-cols-[4.5rem_1fr_1fr] gap-2 border-b pb-2 text-xs font-semibold" style={{ borderColor: theme.toolbar.border, color: theme.node.muted }}>
                <span>参数</span>
                <span>A · #{a + 1}</span>
                <span>B · #{b + 1}</span>
            </div>
            <div className="divide-y" style={{ borderColor: theme.toolbar.border }}>
                {Object.entries(properties(order[a])).map(([label, left]) => {
                    const right = properties(order[b])[label];
                    if (different && left === right) return null;
                    const diff = left !== right;
                    return <div className="grid grid-cols-[4.5rem_1fr_1fr] gap-2 whitespace-pre-wrap break-all rounded-md px-1.5 py-2 text-xs leading-5" key={label}
                        style={diff ? { background: `color-mix(in srgb, ${theme.toolbar.activeBg} 70%, transparent)` } : undefined}>
                        <span style={{ color: theme.node.muted }}>{label}</span>
                        <span>{left || "未记录"}</span>
                        <span>{right || "未记录"}</span>
                    </div>;
                })}
            </div>
        </aside>}

        {/* 主对比舞台 */}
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
                const itemIndex = i ? b : a;
                const picked = blind && winner === itemIndex;
                return <div key={i} className="absolute inset-y-0 overflow-hidden" style={{
                    left: each ? w * i : 0,
                    width: w,
                    background: theme.canvas.background,
                    borderRight: each && i === 0 ? `1px solid ${theme.toolbar.border}` : undefined,
                    visibility: each || slide || i === Number(flash) ? "visible" : "hidden",
                    clipPath: slide && i ? "inset(0 0 0 " + split + "%)" : undefined }}>
                    {src?.url ? <img alt={i ? "候选图" : "基准图"} draggable={false} src={src.url} className="absolute max-w-none" style={{
                        width: size.width, height: size.height, transform: "translate3d(" + (w / 2 - view.x * size.width) + "px," + (h / 2 - view.y * size.height) + "px,0)" }} />
                        : <span className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full border px-3.5 py-1.5 text-xs" style={{ background: theme.node.panel, borderColor: theme.toolbar.border, color: theme.node.muted }}>{src ? "原图不可用" : "正在读取原图…"}</span>}
                    <div className={`pointer-events-none absolute top-3 flex items-center gap-1.5 ${slide && i ? "right-3" : "left-3"}`}>
                        <span className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold shadow-sm backdrop-blur-md"
                            style={{
                                background: picked ? "var(--primary)" : theme.toolbar.panel,
                                borderColor: picked ? "var(--primary)" : theme.toolbar.border,
                                color: picked ? "var(--primary-foreground)" : theme.node.text,
                            }}>
                            {picked && <Check className="size-3" />}
                            <span>{i ? "B" : "A"} · #{itemIndex + 1}</span>
                            {!blind && order[itemIndex]?.title && <span className="hidden max-w-36 truncate font-normal opacity-70 lg:inline">{order[itemIndex].title}</span>}
                        </span>
                        {picked && <span className="rounded-full bg-primary/90 px-2 py-0.5 text-[11px] font-medium text-primary-foreground">已选最佳</span>}
                    </div>
                </div>;
            })}

            {mode === "滑杆" && !flash && <div className="absolute inset-y-0 w-7 -translate-x-1/2 cursor-ew-resize" role="slider" tabIndex={0} aria-label="分割线" aria-valuenow={split}
                style={{ left: split + "%" }} onPointerDown={e => { e.stopPropagation(); e.currentTarget.setPointerCapture(e.pointerId); }}
                onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) setSplit(Math.max(0, Math.min(100, (e.clientX - stage.current!.getBoundingClientRect().left) / box.w * 100))); }}>
                <div className="mx-auto h-full w-0.5 bg-white/95 shadow-[0_0_0_1px_rgba(0,0,0,0.28)]" />
                <span className="absolute top-1/2 left-1/2 grid size-9 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full border bg-white text-neutral-900 shadow-lg" style={{ borderColor: "rgba(0,0,0,0.12)" }}>
                    <ArrowLeftRight className="size-4" />
                </span>
            </div>}

            {mode === "闪切" && !flash && (
                <div className="pointer-events-none absolute top-3 left-1/2 -translate-x-1/2 rounded-full border px-3 py-1 text-xs shadow-sm backdrop-blur-md"
                    style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.muted }}>
                    按住 <kbd className="mx-0.5 rounded border px-1.5 py-0.5 font-mono text-[10px]" style={{ borderColor: theme.toolbar.border, color: theme.node.text }}>Space</kbd> 或下方「按住闪切」切换至 B
                </div>
            )}

            {lens && sources.map((src, i) => src?.url && <div key={i} className="pointer-events-none absolute bottom-16 size-36 overflow-hidden rounded-full border-2 shadow-xl" style={{
                left: i ? "calc(50% + 8px)" : undefined, right: i ? undefined : "calc(50% + 8px)", background: theme.node.panel, borderColor: theme.node.activeStroke }}>
                <img alt="" src={src.url} className="absolute left-1/2 top-1/2 max-w-none" style={{ width: src.width * 2 / box.dpr, height: src.height * 2 / box.dpr, transform: "translate(" + -100 * lens.x + "%," + -100 * lens.y + "%)" }} />
                <span className="absolute bottom-1.5 left-1/2 -translate-x-1/2 rounded-full bg-black/70 px-2 py-0.5 text-[10px] font-semibold text-white">{i ? "B" : "A"}</span>
            </div>)}

            {/* 悬浮工具胶囊：视图缩放与对比辅助 */}
            <div className="pointer-events-auto absolute bottom-3 left-1/2 z-10 flex max-w-[calc(100%-24px)] -translate-x-1/2 flex-wrap items-center justify-center gap-0.5 rounded-full border p-1 shadow-lg backdrop-blur-md"
                style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border }}
                onPointerDown={e => e.stopPropagation()}>
                <button type="button" aria-label="缩小" title="缩小" className={iconBtn} style={{ color: theme.toolbar.item }} onClick={() => zoom(0, .8)}><ZoomOut size={15} /></button>
                <button type="button" title="切换到 100% 原始像素" className={`${button} rounded-full px-2 tabular-nums`}
                    style={active(views[0].actual && views[0].zoom === 1)}
                    onClick={() => setViews(views.map(v => ({ ...v, actual: true, zoom: 1 })))}>
                    {views[0].actual && views[0].zoom === 1 ? "100%" : `${zoomPercent}%`}
                </button>
                <button type="button" aria-label="放大" title="放大" className={iconBtn} style={{ color: theme.toolbar.item }} onClick={() => zoom(0, 1.25)}><ZoomIn size={15} /></button>
                <button type="button" title="适应窗口" className={`${button} rounded-full`} style={{ color: theme.toolbar.item }} onClick={() => setViews([center, center])}>
                    <Maximize2 className="size-3.5" /><span className="hidden sm:inline">适应</span>
                </button>
                <span className="mx-1 h-4 w-px" style={{ background: theme.toolbar.border }} aria-hidden />
                <button type="button" aria-pressed={linked} title="双图同步缩放和平移" className={`${button} rounded-full`} style={active(linked)}
                    onClick={() => { if (!linked) setViews([views[0], views[0]]); setLinked(!linked); }}>
                    <Link2 className="size-3.5" /><span className="hidden sm:inline">同步</span>
                </button>
                <button type="button" aria-pressed={!!lens} title="局部 2× 放大镜（右键可固定位置）" className={`${button} rounded-full`} style={active(!!lens)}
                    onClick={() => { setLocked(false); setLens(lens ? undefined : views[0]); }}>
                    <Search className="size-3.5" /><span className="hidden sm:inline">放大镜</span>
                </button>
                {lens && <button type="button" aria-pressed={locked} className={`${button} rounded-full`} style={active(locked)} onClick={() => setLocked(!locked)}>
                    <Pin className="size-3.5" /><span className="hidden sm:inline">固定</span>
                </button>}
                <button type="button" className={`${button} touch-none select-none rounded-full`} style={active(flash)}
                    onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId); setFlash(true); }}
                    onLostPointerCapture={() => setFlash(false)}>
                    <Zap className="size-3.5" />按住闪切
                </button>
            </div>
        </div>

        {/* 确认弹窗 */}
        {confirmation != null && <div role="alertdialog" aria-label="应用选择" className="absolute inset-0 z-40 grid place-items-center bg-black/40 p-4 backdrop-blur-[2px]">
            <div className="w-full max-w-sm rounded-2xl border p-5 shadow-2xl" style={{ background: theme.node.panel, borderColor: theme.toolbar.border }}>
                <p className="mb-4 text-sm leading-6">
                    {targetActionLabel} <strong>#{confirmation + 1} · {order[confirmation].title}</strong>？
                </p>
                <div className="flex justify-end gap-2">
                    <Button size="sm" variant="outline" disabled={busy} onClick={() => setConfirmation(undefined)}>取消</Button>
                    <Button size="sm" disabled={busy} onClick={() => void choose(confirmation)}>确认</Button>
                </div>
            </div>
        </div>}

        {/* 底部选择胶片栏 */}
        <footer className="flex shrink-0 items-center justify-between gap-3 border-t px-3 py-2.5 sm:px-4" style={{ background: theme.node.panel, borderColor: theme.toolbar.border }}>
            <Button size="sm" variant={blind && winner === a ? "default" : "outline"} className="h-10 shrink-0 rounded-xl px-4 text-xs font-semibold"
                disabled={busy || !sources[0]?.url} onClick={() => void choose(a)}>
                {blind && winner === a && <Check className="size-3.5" />}
                选 A <span className="opacity-65">#{a + 1}</span>
            </Button>
            <div className="thin-scrollbar flex min-w-0 flex-1 items-center justify-center gap-2 overflow-x-auto py-0.5">
                {order.map((item, i) => {
                    const isA = i === a;
                    const isB = i === b;
                    const picked = isA || isB;
                    return <button key={i} type="button"
                        title={isA ? "当前基准图 A" : isB ? "当前候选图 B" : "点击设为候选图 B"}
                        className={`relative flex shrink-0 cursor-pointer items-center gap-2 rounded-xl border p-1 pr-2.5 text-xs transition ${picked ? "shadow-xs" : "opacity-65 hover:opacity-100"}`}
                        style={{
                            background: picked ? theme.toolbar.activeBg : "transparent",
                            borderColor: picked ? theme.node.activeStroke : theme.toolbar.border,
                        }}
                        onClick={() => { if (i !== a) setB(i); }}>
                        <Thumbnail key={item.nodeId + item.id} item={item} />
                        <span className="flex flex-col items-start leading-tight">
                            <span className="font-semibold">{isA ? "A" : isB ? "B" : `#${i + 1}`}</span>
                            {(isA || isB) && <span className="text-[10px] opacity-65">#{i + 1}</span>}
                        </span>
                    </button>;
                })}
            </div>
            <Button size="sm" variant={blind && winner === b ? "default" : "outline"} className="h-10 shrink-0 rounded-xl px-4 text-xs font-semibold"
                disabled={busy || !sources[1]?.url} onClick={() => void choose(b)}>
                {blind && winner === b && <Check className="size-3.5" />}
                选 B <span className="opacity-65">#{b + 1}</span>
            </Button>
        </footer>
    </dialog>, document.body);
}
