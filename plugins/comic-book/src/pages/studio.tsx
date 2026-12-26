import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent } from "react";
import { BookOpenText, Check, ChevronDown, CircleAlert, CircleCheck, Download, FileText, GripVertical, Images, LoaderCircle, Mic, Pencil, PenLine, Plus, Sparkles, Square, Users, WandSparkles } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@infinite-canvas/plugin-sdk/ui/popover";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogTitle } from "@infinite-canvas/plugin-sdk/ui/alert-dialog";
import type { PluginPage, PluginPageProps } from "@infinite-canvas/plugin-sdk";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { Switch } from "@infinite-canvas/plugin-sdk/ui/switch";
import { Textarea } from "@infinite-canvas/plugin-sdk/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@infinite-canvas/plugin-sdk/ui/dialog";
import { dialogueChanged, emptyFrame, layouts, outline, pageId, pages, panel, reading, sizes, storyPacing, validTarget, type Book, type Panel } from "../lib/book";
import { DialogueSettings, StoryPacing, StoryOutline, StoryReview } from "./story";
import { publish, videoFormat, type Format } from "../lib/export";
import { canEditPanel } from "../lib/studio";
import { studio } from "../setup";
import { Cast, Choice, Model, Remove, Voices } from "./controls";
import { Artwork } from "./artwork";
import { PanelEditor } from "./panel";

type DragOverlay = {
    id: string;
    width: number;
    height: number;
    offsetX: number;
    offsetY: number;
    x: number;
    y: number;
    snapshot?: HTMLCanvasElement;
};

type DragSession = {
    id: string;
    pointerId: number;
    el: HTMLElement;
    pointerType: string;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    offsetX: number;
    offsetY: number;
    force: boolean;
    started: boolean;
    slotRects: DOMRect[];
    startScrollX: number;
    startScrollY: number;
    startDeskScrollTop: number;
    timer?: number;
    detach: () => void;
};

function ThinkingTime({ since }: { since: number }) {
    const [now, setNow] = useState(Date.now);
    useEffect(() => {
        const timer = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(timer);
    }, []);
    const seconds = Math.floor((now - since) / 1000);
    return seconds > 0 ? <span aria-hidden="true">{seconds} 秒</span> : null;
}

function Status({ panelId }: { panelId?: string }) {
    const state = useSyncExternalStore(studio.subscribe, studio.getSnapshot, studio.getSnapshot);
    const { error, busy, status, saving, panelErrors, thinkingSince } = state;
    const failures = panelId && panelErrors[panelId];
    if (saving === "保存失败") return <div role="alert" className="cb-banner" data-tone="error">
        <CircleAlert size={14} /><span>保存失败，请勿刷新。</span>
        <Button className="cb-end" size="sm" variant="outline" onClick={studio.retry}>重试保存</Button>
    </div>;
    if (state.importing) return <div role="status" className="cb-banner"><LoaderCircle className="size-3.5 animate-spin" />正在导入素材…</div>;
    if (busy && panelId && canEditPanel(state, panelId)) return <div role="status" className="cb-banner" data-tone={error ? "error" : "info"}>
        <LoaderCircle className="size-3.5 animate-spin" />
        <span>{error || `正在${busy}，本格可编辑。绘制结束后可生成插画和配音。`}</span>
    </div>;
    if (busy) return <div role="status" className="cb-banner cb-banner-running">
        <LoaderCircle className="size-3.5 animate-spin" />
        <span>{busy}</span>
        {thinkingSince !== undefined && <ThinkingTime since={thinkingSince} />}
        <Button className="cb-end" size="sm" variant="destructive" onClick={studio.stop}><Square size={12} fill="currentColor" />停止</Button>
    </div>;
    if (error) return <div role="alert" className="cb-banner" data-tone="error">
        <CircleAlert size={14} /><span>{error}</span>
    </div>;
    if (failures) return <div role="alert" className="cb-banner" data-tone="error">
        <CircleAlert size={14} />
        <div>
            {failures.image && <div>插画生成失败：{failures.image}</div>}
            {failures.audio && <div>配音生成失败：{failures.audio}</div>}
        </div>
    </div>;
    return status ? <div role="status" className="cb-banner" data-tone="info">
        <CircleCheck size={14} /><span>{status}</span>
    </div> : null;
}

const tabs = [["故事", FileText], ["角色", Users], ["配音", Mic]] as const;
const presets = ["水彩绘本", "黑白漫画", "彩色漫画", "剪纸拼贴"];

const regenerate = { plan: "重新拆分故事与角色", draw: "重新绘制全部插画", all: "重新创作故事与插画" };
type Regenerate = keyof typeof regenerate;

function RegenerateMenu({ compact, canPlan, canRedraw, choose }: {
    compact?: boolean; canPlan: boolean; canRedraw: boolean; choose: (action: Regenerate) => void;
}) {
    const [shown, setShown] = useState(false);
    return <Popover open={shown} onOpenChange={setShown}>
        <PopoverTrigger asChild>
            <Button variant="outline" size={compact ? "sm" : "default"}>{compact ? "更多操作" : "重新生成"}<ChevronDown /></Button>
        </PopoverTrigger>
        <PopoverContent className="cb-stack" align="end">
            {(Object.keys(regenerate) as Regenerate[]).map(action => <Button key={action} variant="ghost"
                disabled={action === "draw" ? !canRedraw : !canPlan}
                onClick={() => { setShown(false); choose(action); }}>{regenerate[action]}</Button>)}
            {!canRedraw && <p className="cb-hint">全部重绘需要每格都有画面描述或草图。</p>}
        </PopoverContent>
    </Popover>;
}

function Studio({ ctx }: PluginPageProps) {
    const state = useSyncExternalStore(studio.subscribe, studio.getSnapshot, studio.getSnapshot);
    useEffect(studio.enter, []);
    const [tab, select] = useState("故事");
    const [reuse, setReuse] = useState(false);
    const [outlineOpen, setOutlineOpen] = useState(false);
    const [confirm, setConfirm] = useState<Regenerate | null>(null);
    const [editing, open] = useState("");
    const [exporting, showExport] = useState(false);
    const [previewOrder, setPreviewOrder] = useState<string[] | null>(null);
    const [overlay, setOverlay] = useState<DragOverlay | null>(null);
    const dragRef = useRef<DragSession | null>(null);
    const overlayRef = useRef<HTMLDivElement>(null);
    const orderRef = useRef<string[]>([]);
    const flipRef = useRef<Map<string, DOMRect>>(new Map());
    const deskRef = useRef<HTMLDivElement>(null);
    const suppressClickRef = useRef(false);
    const book = studio.current();
    useEffect(() => setReuse(false), [book.id, book.story]);
    useEffect(() => {
        setOutlineOpen(false);
        deskRef.current?.scrollTo({ top: 0 });
    }, [book.id]);
    const { books, busy, drawing, saving } = state;
    const { panels, style, layout, size } = book;
    const selected = panels.find(p => p.id === editing);
    const displayPanels = previewOrder
        ? previewOrder.map(id => panels.find(p => p.id === id)).filter((p): p is Panel => !!p)
        : panels;
    const list = pages({ ...book, panels: displayPanels });
    const [cols, rows] = layouts[layout];
    const [w, h] = sizes[size];
    const perPage = cols * rows;
    const pageCount = Math.max(1, list.length);
    const step = studio.creation();
    const stages = outline(panels);
    const planCount = !validTarget(book) ? "请填写正整数格数" : book.fixedCount ? `指定 ${book.target} 格` : "按剧情安排格数";
    const menuProps = { canPlan: step.canPlan, canRedraw: step.canRedraw, choose: setConfirm };
    function advance() {
        if (step.kind === "start") void studio.plan(true, reuse);
        else if (step.kind === "draw") void step.execute();
        else if (step.kind === "edit") open(step.panelId);
        else showExport(true);
    }
    const voicedCount = panels.filter(p => p.audio).length;
    const blank = panels.filter(p => emptyFrame(book, p)).length;
    const silent = panels.length - voicedCount;
    const locked = !!busy || !!state.importing;
    const pack = ctx.images.canPackGenerated !== false;
    const saveTone = saving === "保存失败" ? "error" : saving ? "saving" : "ok";
    const liftedPanel = overlay ? panels.find(p => p.id === overlay.id) : undefined;
    const liftedIndex = overlay ? displayPanels.findIndex(p => p.id === overlay.id) : -1;

    function download(format: Format) {
        void studio.run("导出", (signal, report) => publish(ctx, book, studio.file, format, signal, report), false);
    }

    // 记录宫格位置并在顺序变化时执行 FLIP 平滑挤开动画。
    useLayoutEffect(() => {
        const previous = flipRef.current;
        if (!previous.size || !deskRef.current) return;
        flipRef.current = new Map();
        const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
        if (reduced) return;
        const nodes = deskRef.current.querySelectorAll<HTMLElement>("[data-panel-id]");
        nodes.forEach(node => {
            const id = node.dataset.panelId;
            if (!id || id === dragRef.current?.id) return;
            const prev = previous.get(id);
            if (!prev) return;
            const next = node.getBoundingClientRect();
            const dx = prev.left - next.left;
            const dy = prev.top - next.top;
            if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;
            node.style.transition = "none";
            node.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
            node.getBoundingClientRect();
            node.style.transition = "transform 240ms cubic-bezier(0.22, 1, 0.36, 1)";
            node.style.transform = "";
            window.setTimeout(() => {
                if (node.isConnected) node.style.transition = "";
            }, 260);
        });
    }, [previewOrder]);

    useEffect(() => {
        if (!overlay) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key === "Escape") cancelDrag();
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [overlay]);

    useEffect(() => () => {
        const session = dragRef.current;
        if (!session) return;
        if (session.timer) window.clearTimeout(session.timer);
        session.detach();
        dragRef.current = null;
    }, []);

    function capturePositions() {
        const map = new Map<string, DOMRect>();
        deskRef.current?.querySelectorAll<HTMLElement>("[data-panel-id]").forEach(node => {
            const id = node.dataset.panelId;
            if (id) map.set(id, node.getBoundingClientRect());
        });
        flipRef.current = map;
    }

    function clearInlineTransforms() {
        deskRef.current?.querySelectorAll<HTMLElement>("[data-panel-id]").forEach(node => {
            node.style.transition = "";
            node.style.transform = "";
        });
    }

    function activateLift(session: DragSession) {
        if (session.started || dragRef.current !== session) return;
        session.started = true;
        if (session.timer) { window.clearTimeout(session.timer); session.timer = undefined; }
        const frameEl = session.el.closest<HTMLElement>("[data-panel-id]") ?? session.el;
        const rect = frameEl.getBoundingClientRect();
        // 拖动开始前一次性记录静态槽位坐标，命中检测不依赖动画中的视觉位置。
        session.slotRects = Array.from(deskRef.current?.querySelectorAll<HTMLElement>("[data-panel-id]") ?? [])
            .map(node => node.getBoundingClientRect());
        session.startScrollX = window.scrollX;
        session.startScrollY = window.scrollY;
        session.startDeskScrollTop = deskRef.current?.scrollTop ?? 0;
        // 同步拷贝当前已渲染的分镜画布，避免悬浮卡片重新异步解码导致瞬时白屏。
        const srcCanvas = frameEl.querySelector("canvas");
        let snapshot: HTMLCanvasElement | undefined;
        if (srcCanvas && srcCanvas.width > 0 && srcCanvas.height > 0) {
            snapshot = document.createElement("canvas");
            snapshot.width = srcCanvas.width;
            snapshot.height = srcCanvas.height;
            snapshot.getContext("2d")?.drawImage(srcCanvas, 0, 0);
        }
        session.offsetX = session.lastX - rect.left;
        session.offsetY = session.lastY - rect.top;
        // 监听挂在 window 上而非分镜节点，避免向后重排 DOM 时触发 lostpointercapture 误复位。
        navigator.vibrate?.(12);
        const ids = studio.current().panels.map(p => p.id);
        orderRef.current = ids;
        setPreviewOrder(ids);
        setOverlay({
            id: session.id,
            width: rect.width,
            height: rect.height,
            offsetX: session.offsetX,
            offsetY: session.offsetY,
            x: session.lastX,
            y: session.lastY,
            snapshot,
        });
    }

    function cancelDrag() {
        const session = dragRef.current;
        if (!session) return;
        if (session.timer) window.clearTimeout(session.timer);
        session.detach();
        dragRef.current = null;
        flipRef.current = new Map();
        clearInlineTransforms();
        setPreviewOrder(null);
        setOverlay(null);
    }

    function moveDrag(e: PointerEvent) {
        const session = dragRef.current;
        if (!session || session.pointerId !== e.pointerId) return;
        session.lastX = e.clientX;
        session.lastY = e.clientY;
        const dist = Math.hypot(e.clientX - session.startX, e.clientY - session.startY);
        if (!session.started) {
            if (session.pointerType === "touch") {
                // 触屏未满长按时间即滑动时让给页面滚动。
                if (dist > 8) cancelDrag();
                return;
            }
            if (dist > 6) activateLift(session);
            else return;
        }
        if (overlayRef.current) {
            overlayRef.current.style.transform = `translate3d(${e.clientX - session.offsetX}px, ${e.clientY - session.offsetY}px, 0)`;
        }
        // 使用拖动开始时的静态槽位矩形判定目标位置，兼容工作台滚动与内部滚动容器。
        const deskScrollTop = deskRef.current?.scrollTop ?? 0;
        const px = e.clientX + (window.scrollX - session.startScrollX);
        const py = e.clientY + (window.scrollY - session.startScrollY) + (deskScrollTop - session.startDeskScrollTop);
        const to = session.slotRects.findIndex(r => px >= r.left && px <= r.right && py >= r.top && py <= r.bottom);
        if (to < 0) return;
        const currentIds = orderRef.current;
        const from = currentIds.indexOf(session.id);
        if (from < 0 || from === to || to >= currentIds.length) return;
        capturePositions();
        const nextIds = [...currentIds];
        const [item] = nextIds.splice(from, 1);
        nextIds.splice(to, 0, item);
        orderRef.current = nextIds;
        setPreviewOrder(nextIds);
    }

    function finishDrag(e: PointerEvent, commit: boolean) {
        const session = dragRef.current;
        if (!session || session.pointerId !== e.pointerId) return;
        if (session.timer) window.clearTimeout(session.timer);
        session.detach();
        dragRef.current = null;
        if (session.started) {
            if (!session.force) {
                suppressClickRef.current = true;
                window.setTimeout(() => { suppressClickRef.current = false; }, 0);
            }
            const nextIds = orderRef.current;
            if (commit) void studio.reorder(nextIds);
        }
        flipRef.current = new Map();
        clearInlineTransforms();
        setPreviewOrder(null);
        setOverlay(null);
    }

    // 宫格长按或拖起排序：悬浮预览实时跟随指针，按静态槽位命中并用 FLIP 动画将其他格子挤开。
    function startDrag(e: ReactPointerEvent<HTMLElement>, id: string, force = false) {
        if (locked || e.button !== 0 || dragRef.current) return;
        if (force) e.stopPropagation();
        const onMove = (event: PointerEvent) => moveDrag(event);
        const onUp = (event: PointerEvent) => finishDrag(event, true);
        const onCancel = (event: PointerEvent) => finishDrag(event, false);
        const detach = () => {
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
            window.removeEventListener("pointercancel", onCancel);
        };
        const session: DragSession = {
            id,
            pointerId: e.pointerId,
            el: e.currentTarget,
            pointerType: e.pointerType,
            startX: e.clientX,
            startY: e.clientY,
            lastX: e.clientX,
            lastY: e.clientY,
            offsetX: 0,
            offsetY: 0,
            force,
            started: false,
            slotRects: [],
            startScrollX: 0,
            startScrollY: 0,
            startDeskScrollTop: 0,
            detach,
        };
        dragRef.current = session;
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onCancel);
        if (force) {
            activateLift(session);
        } else {
            const delay = e.pointerType === "touch" ? 220 : 150;
            session.timer = window.setTimeout(() => activateLift(session), delay);
        }
    }

    if (state.loading) return <main className="cb-studio">
        {state.error ? <div role="alert" className="cb-banner" data-tone="error">
            <CircleAlert size={14} /><span>{state.error}</span>
            <Button className="cb-end" size="sm" variant="outline" onClick={studio.load}>重试</Button>
        </div> : <p>正在读取作品…</p>}
    </main>;
    return <main className="cb-studio">
        <header className="cb-header">
            <div className="cb-brand">
                <div className="cb-mark"><BookOpenText size={20} /></div>
                <div className="cb-brand-text">
                    <h1>漫画与绘本</h1>
                    <span className="cb-save-state">
                        <span className="cb-save-dot" data-state={saveTone} aria-hidden="true" />
                        {saving || "工作区自动保存"}
                    </span>
                </div>
            </div>
            <fieldset disabled={locked} className="cb-header-actions">
                <Choice label="切换作品" value={book.id} options={books.map((b, i) => ({ value: b.id, label: (books.length - i) + " · " + (b.title || "未命名") }))} onChange={studio.open} />
                <Button size="sm" variant="outline" onClick={() => studio.add()}><Plus />新建</Button>
                <Button size="sm" onClick={() => showExport(true)}><Download />导出</Button>
            </fieldset>
        </header>
        <Status />
        <div className="cb-body">
            <fieldset className="cb-sidebar-wrap" disabled={locked}>
                <aside className="cb-sidebar cb-stack">
                <div className="cb-tabs">{tabs.map(([title, Icon]) => {
                    const count = title === "角色" ? book.roles.length : title === "配音" && voicedCount > 0 ? voicedCount + "/" + panels.length : "";
                    return <button key={title} aria-pressed={tab === title} onClick={() => select(title)}>
                        <Icon size={14} />
                        <span>{title}</span>
                        {count !== "" && count !== 0 && <span className="cb-tab-count">{count}</span>}
                    </button>;
                })}</div>
                <div className="cb-sidebar-body">
                {tab === "故事" && <div className="cb-stack">
                    <div className="cb-section cb-section-first">
                        <label className="cb-field">故事原稿
                            <Textarea value={book.story} rows={5} onChange={e => studio.edit({ story: e.target.value })}
                                placeholder="输入故事、作品名或想改编的片段，也可以写明人物和情节……" />
                        </label>
                        {step.modified ? <div className="cb-stack" role="status">
                            <p className="cb-hint">原稿已修改，当前分镜尚未更新。继续绘制仍使用现有分镜。</p>
                            <Button size="sm" variant="outline" disabled={!step.canPlan} onClick={() => setConfirm("plan")}>重新拆分并另存新稿</Button>
                        </div> : step.kind === "start" && <p className="cb-hint">{book.story.trim() ? "拆分会另存新稿。" : "也可根据手绘草图创作。"}</p>}
                        <StoryPacing book={book} perPage={perPage} />
                        <DialogueSettings book={book} />
                        {book.story.trim() && (book.roles.length > 0 || panels.some(p => p.sketch || p.scene.trim())) && (
                            <label className="cb-switch-row">
                                <span className="cb-switch-copy">
                                    <strong>拆分时参考当前角色和分镜</strong>
                                    <span>包含立绘和草图，不影响直接绘制</span>
                                </span>
                                <Switch size="sm" checked={reuse} onCheckedChange={setReuse} />
                            </label>
                        )}
                    </div>
                    <div className="cb-section">
                        <label className="cb-field">画面风格
                            <Input value={style} placeholder="输入自定义画风" onChange={e => studio.edit({ style: e.target.value })} />
                        </label>
                        <div className="cb-presets">{presets.map(s =>
                            <button key={s} aria-pressed={style === s} onClick={() => studio.edit({ style: s })}>
                                {style === s && <Check size={13} />}
                                {s}
                            </button>
                        )}</div>
                    </div>
                    <div className="cb-section">
                        <Model kind="text" ctx={ctx} book={book} />
                        <Model kind="image" ctx={ctx} book={book} />
                        <div className="cb-length">
                            <h3>同时绘制</h3>
                            <div className="cb-tabs" role="group" aria-label="同时绘制" style={{ gridTemplateColumns: "repeat(3, 1fr)" }}>
                                {([1, 2, 3] as const).map(n =>
                                    <button key={n} aria-pressed={state.concurrency === n}
                                        onClick={() => studio.setConcurrency(n)}>{n} 格</button>)}
                            </div>
                            <p>需要角色参考图时会等待首格。渠道限流时可调低并发数。</p>
                        </div>
                        <label className="cb-switch-row">
                            <span className="cb-switch-copy">
                                <strong>沿用角色首次出场造型</strong>
                                <span>无立绘时以首张出场图作参考</span>
                            </span>
                            <Switch size="sm" checked={book.continuity} onCheckedChange={continuity => studio.edit({ continuity })} />
                        </label>
                    </div>
                    <div className="cb-section">
                        {step.kind !== "start" && <div className="cb-between cb-section-title">
                            <span>{step.drawn ? "插画进度" : "当前分镜"}</span>
                            <span>{step.drawn ? `${step.drawn}/${panels.length} 格` : `${book.roles.length} 个角色 · ${panels.length} 格`}</span>
                        </div>}
                        <Button className="cb-btn-lg" disabled={step.kind === "start" && !step.canPlan} onClick={advance}>
                            {step.kind === "export" ? <Download /> : step.kind === "edit" ? <PenLine /> : step.kind === "start" ? <Sparkles /> : <WandSparkles />}
                            {step.label}
                        </Button>
                        {step.kind === "export" ? <RegenerateMenu {...menuProps} /> : !step.modified &&
                            <Button variant="outline" disabled={!step.canPlan} onClick={() => step.kind === "start" ? void studio.plan(false, reuse) : setConfirm("plan")}>
                                <FileText />{step.kind === "start" ? "只拆分故事与角色" : regenerate.plan}
                            </Button>}
                        <p className="cb-hint">{step.hint}{(step.kind === "start" || step.kind === "draw") && "按所选渠道计费。"}</p>
                    </div>
                </div>}
                {tab === "角色" && <Cast key={book.id} book={book} />}
                {tab === "配音" && <div className="cb-stack"><Voices ctx={ctx} book={book} /></div>}
                </div>
                </aside>
            </fieldset>
            <section className={overlay ? "cb-board cb-stack is-sorting" : "cb-board cb-stack"}>
                <fieldset className="cb-board-bar" disabled={locked}>
                    <div className="cb-title-group">
                        <div className="cb-title-wrap">
                            <span className="cb-title-sizer" aria-hidden="true">{book.title || "未命名故事"}</span>
                            <Input aria-label="书名" className="cb-title text-[19px] md:text-[19px]" value={book.title} placeholder="未命名故事" onChange={e => studio.edit({ title: e.target.value })} />
                            <Pencil size={13} className="cb-title-pencil" aria-hidden="true" />
                        </div>
                        <Remove title={"删除作品「" + book.title + "」"} action={studio.remove} />
                    </div>
                    <div className="cb-board-tools">
                        <Choice label="每页排版" value={layout} options={Object.keys(layouts)} onChange={v => studio.edit({ layout: v as Book["layout"] })} />
                        <Choice label="画幅" value={size} options={Object.keys(sizes)} onChange={v => studio.edit({ size: v as Book["size"] })} />
                    </div>
                </fieldset>
                <div className="cb-between" style={{ flexWrap: "wrap" }}>
                    <div className="cb-board-meta">
                        {step.kind === "start" ? <>
                            <span className="cb-meta-pill">草稿 <strong>{panels.length}</strong> 格</span>
                            <span className="cb-section-title">每页 {perPage} 格，{planCount}</span>
                        </> : <>
                            <span className="cb-meta-pill"><strong>{panels.length}</strong> 格</span>
                            <span className="cb-meta-pill"><strong>{pageCount}</strong> 页</span>
                            <span className="cb-meta-pill">已绘 <strong>{step.drawn}/{panels.length}</strong></span>
                        </>}
                        {stages.length > 0 && <Button size="sm" variant="ghost" aria-expanded={outlineOpen}
                            onClick={() => setOutlineOpen(!outlineOpen)}>
                            剧情大纲<ChevronDown style={{ transform: outlineOpen ? "rotate(180deg)" : undefined }} />
                        </Button>}
                    </div>
                    <fieldset className="cb-row" disabled={locked}>
                        <Button size="sm" variant="outline" onClick={() => {
                            void studio.edit({ panels: [...panels, panel()] });
                            window.requestAnimationFrame(() => deskRef.current?.scrollTo({ top: deskRef.current.scrollHeight, behavior: "smooth" }));
                        }}><Plus />加一格</Button>
                        {step.kind === "export" ? <RegenerateMenu compact {...menuProps} /> :
                            step.kind !== "start" && <Button size="sm" variant="secondary" onClick={advance}>
                                {step.kind === "edit" ? <PenLine /> : <WandSparkles />}{step.label}
                            </Button>}
                    </fieldset>
                </div>
                {outlineOpen && stages.length > 0 && <StoryOutline rows={stages} jump={index => {
                    const frame = deskRef.current?.querySelectorAll<HTMLButtonElement>("[data-panel-id]")[index];
                    frame?.focus({ preventScroll: true });
                    frame?.scrollIntoView({ block: "center", behavior: "auto" });
                }} />}
                <div className="cb-desk" ref={deskRef}>
                    {list.map((group, i) => <section key={i} className="cb-paper">
                        <div className="cb-grid" style={{ gridTemplateColumns: "repeat(" + cols + ", minmax(0,1fr))" }}>
                            {group.map((p, j) => {
                                const number = i * perPage + j + 1;
                                const empty = emptyFrame(book, p);
                                const isSlot = overlay?.id === p.id;
                                const isWorking = drawing?.kind === "image" ? drawing.running.has(p.id) : drawing?.id === p.id;
                                const queued = drawing?.kind === "image" && drawing.queued.has(p.id);
                                const editable = canEditPanel(state, p.id);
                                const failure = state.panelErrors[p.id];
                                const failed = failure?.image ? (failure.audio ? "插画和配音失败" : "插画失败") : failure?.audio ? "配音失败" : "";
                                const frameClass = [
                                    "cb-frame",
                                    isSlot && "is-drag-slot",
                                    isWorking && "is-working",
                                ].filter(Boolean).join(" ");
                                return <button
                                    key={p.id}
                                    type="button"
                                    data-panel-id={p.id}
                                    className={frameClass}
                                    disabled={!editable}
                                    data-edit-only={locked && editable}
                                    style={{ aspectRatio: w + "/" + h }}
                                    draggable={false}
                                    aria-label={"编辑第 " + number + " 格" + (failed ? "，" + failed : "")}
                                    onPointerDown={e => startDrag(e, p.id)}
                                    onClick={() => {
                                        if (suppressClickRef.current) { suppressClickRef.current = false; return; }
                                        open(p.id);
                                    }}
                                >
                                    {!isSlot && <>
                                        {empty ? <div className="cb-empty"><PenLine /><span>{p.scene || "手绘或编辑"}</span></div> :
                                            <Artwork panel={p} book={book} />}
                                        <span className="cb-number">{String(number).padStart(2, "0")}</span>
                                        {!locked && <span
                                            className="cb-grip"
                                            aria-hidden="true"
                                            title="拖动调整顺序"
                                            onPointerDown={e => startDrag(e, p.id, true)}
                                            onClick={e => e.stopPropagation()}
                                        >
                                            <GripVertical size={12} />
                                        </span>}
                                        {editable && <span className="cb-frame-hover" aria-hidden="true">编辑</span>}
                                        {p.audio && <span className="cb-sound" aria-label="已配音"><Mic size={12} /></span>}
                                        {queued && <span className="cb-working-badge">等待绘制</span>}
                                        {!isWorking && !queued && failed && <span className="cb-working-badge cb-failed-badge" role="alert">
                                            <CircleAlert size={14} />{failed}
                                        </span>}
                                        {isWorking && <span className="cb-working-badge" aria-live="polite">
                                            <LoaderCircle className="size-3.5 animate-spin" />
                                            <span>{drawing?.kind === "audio" ? "配音中…" : "绘制中…"}</span>
                                        </span>}
                                    </>}
                                    {isSlot && <span className="cb-slot-hint" aria-hidden="true">{String(number).padStart(2, "0")}</span>}
                                </button>;
                            })}
                        </div>
                        <footer>— 第 {i + 1} 页 —</footer>
                    </section>)}
                </div>
                <p className="cb-hint">点选分镜可手绘、换图或编辑对白。长按或拖动分镜可跨页排序，切换版面自动重新分页。</p>
            </section>
        </div>
        {overlay && liftedPanel && <div
            ref={overlayRef}
            className="cb-drag-overlay"
            style={{
                width: overlay.width,
                height: overlay.height,
                transform: `translate3d(${overlay.x - overlay.offsetX}px, ${overlay.y - overlay.offsetY}px, 0)`,
            }}
            aria-hidden="true"
        >
            <div className="cb-drag-card">
                {overlay.snapshot
                    ? <canvas ref={node => {
                        if (!node || !overlay.snapshot) return;
                        node.width = overlay.snapshot.width;
                        node.height = overlay.snapshot.height;
                        node.getContext("2d")?.drawImage(overlay.snapshot, 0, 0);
                    }} />
                    : emptyFrame(book, liftedPanel)
                        ? <div className="cb-empty"><PenLine /><span>{liftedPanel.scene || "手绘或编辑"}</span></div>
                        : <Artwork panel={liftedPanel} book={book} />}
                {liftedIndex >= 0 && <span className="cb-number">{String(liftedIndex + 1).padStart(2, "0")}</span>}
                {liftedPanel.audio && <span className="cb-sound"><Mic size={12} /></span>}
            </div>
        </div>}
        {state.reviewId === book.id && step.kind === "draw" &&
            <StoryReview book={book} pageCount={pageCount} draw={step.execute} />}
        <AlertDialog open={!!confirm} onOpenChange={value => { if (!value) setConfirm(null); }}>
            <AlertDialogContent>
                <AlertDialogTitle>{confirm && regenerate[confirm]}？</AlertDialogTitle>
                <AlertDialogDescription>
                    {confirm === "draw"
                        ? `沿用当前角色、分镜和画风，预计调用插画模型 ${panels.length} 次。逐格成功后替换原图，失败的格子保留原图。不会重新编剧。`
                        : `叙事节奏「${storyPacing(book)}」，${planCount}。将重新生成角色、分镜${book.wordless ? "和朗读旁白，不生成对白" : "、对白和旁白"}，保留当前作品并另存新稿。预计调用编剧模型 1 次，${confirm === "all" ? "拆分后请确认数量再开始绘制" : "不生成插画"}。`}
                    按所选渠道计费。
                </AlertDialogDescription>
                <AlertDialogFooter>
                    <AlertDialogCancel>取消</AlertDialogCancel>
                    <AlertDialogAction disabled={locked} onClick={() => {
                        if (confirm === "draw") void studio.draw(panels);
                        else if (confirm) void studio.plan(confirm === "all", reuse);
                    }}>{confirm === "draw" ? "确认重绘" : confirm === "plan" ? "确认拆分" : "确认重新创作"}</AlertDialogAction>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
        <Dialog open={!!selected || exporting} onOpenChange={value => { if (!value) { open(""); showExport(false); } }}>
            <DialogContent className="cb-dialog">
                <div className="cb-dialog-head">
                    <div className="cb-dialog-title-row">
                        <DialogTitle>{selected ? "第 " + (panels.indexOf(selected) + 1) + " 格" : "导出作品"}</DialogTitle>
                        {selected?.image && <span className="cb-chip-badge" data-tone="strong">已绘制</span>}
                        {selected?.sketch && <span className="cb-chip-badge">含草稿</span>}
                        {selected?.audio && <span className="cb-chip-badge" data-tone="strong">已配音</span>}
                    </div>
                    <DialogDescription>{selected ? "插画与配音生成成功后替换本格对应内容，按所选渠道计费。" :
                        "按当前画面导出，可编辑气泡会合入图片，未绘制的格子保留草稿。"}</DialogDescription>
                </div>
                <Status panelId={selected?.id} />
                <fieldset disabled={selected ? !canEditPanel(state, selected.id) : locked}>
                    {selected && <PanelEditor key={selected.id} book={book} panel={selected} busy={locked} close={() => open("")} />}
                    {exporting && <div className="cb-stack">
                        <div className="cb-pane-card">
                            <span className="cb-section-title">图片与文档导出</span>
                            {panels.some(p => dialogueChanged(book, p)) && <p role="alert">部分原生对白已修改，导出仍使用重绘前的图片。</p>}
                            {blank > 0 && <p className="cb-hint">还有 {blank} 格为空白，导出时会保留空位。</p>}
                            <div className="cb-export-grid">
                                <Button onClick={() => download("长图")}><Images />长图 PNG</Button>
                                {pack && <>
                                    <Button variant="outline" onClick={() => download("分页")}><Download />分页 PNG · ZIP</Button>
                                    <Button variant="outline" onClick={() => download("PDF")}><FileText />多页 PDF</Button>
                                </>}
                            </div>
                            {!pack && <p className="cb-hint">当前设备需要逐项保存生成媒体，请使用长图或单页保存。</p>}
                            {list.length > 1 && <div className="cb-row">{list.map((_, i) =>
                                <Button size="sm" variant="secondary" key={i} onClick={() => download(i)}>第 {i + 1} 页 PNG</Button>
                            )}</div>}
                        </div>
                        <div className="cb-pane-card">
                            <div className="cb-between">
                                <span className="cb-section-title">有声绘本</span>
                                <span className="cb-chip-badge" data-tone={silent ? undefined : "strong"}>
                                    配音 {voicedCount}/{panels.length}
                                </span>
                            </div>
                            <p className="cb-hint">按每格音轨时长依次播放，合成期间请保持工作台在前台。{silent ? "还需补齐 " + silent + " 格配音。" : ""}</p>
                            {panels.some(p => p.audio && p.spoken !== reading(p)) && <p className="cb-hint">部分文字已修改，导出将沿用现有音轨。</p>}
                            {videoFormat() ? <Button disabled={!!silent} onClick={() => download("有声绘本")}><Mic />合成有声视频</Button> :
                                <p className="cb-hint">当前设备缺少视频录制能力，请在支持录制的浏览器或桌面端操作。</p>}
                        </div>
                    </div>}
                </fieldset>
            </DialogContent>
        </Dialog>
    </main>;
}

function StudioIcon() {
    const status = () => {
        const { busy, unread } = studio.getSnapshot();
        return busy ? "running" : unread;
    };
    const value = useSyncExternalStore(studio.subscribe, status, status);
    if (value === "running") return <LoaderCircle className="size-4 animate-spin" aria-label="生成中" />;
    if (value === "success") return <CircleCheck className="size-4" style={{ color: "var(--workbench-message-success)" }} aria-label="生成完成" />;
    if (value === "error") return <CircleAlert className="size-4 text-destructive" aria-label="任务失败" />;
    return <BookOpenText className="size-4" />;
}

export const comicPage: PluginPage = {
    id: pageId, title: "漫画与绘本", navigation: true, icon: <StudioIcon />, Content: Studio,
};
