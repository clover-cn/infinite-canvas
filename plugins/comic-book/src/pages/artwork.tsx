import { useEffect, useRef, useState, type PointerEvent } from "react";
import { Eraser, PenLine, Undo2 } from "lucide-react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Switch } from "@infinite-canvas/plugin-sdk/ui/switch";
import { sizes, visibleBubbles, type Book, type Bubble, type Panel } from "../lib/book";
import { paint, png, type Rect } from "../lib/render";
import { defaultTail, moveTail } from "../lib/tail";
import { decode } from "../lib/studio";
import { studio } from "../setup";

export function useMedia(key: string) {
    const [url, set] = useState("");
    useEffect(() => {
        let live = true, src = "";
        set("");
        if (key) studio.file(key).then(file => {
            if (live) set(src = URL.createObjectURL(file));
        }).catch(() => { if (live) set("error"); });
        return () => { live = false; if (src) URL.revokeObjectURL(src); };
    }, [key]);
    return url;
}

function position(e: PointerEvent<HTMLCanvasElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    return { x: (e.clientX - rect.left) / rect.width, y: (e.clientY - rect.top) / rect.height };
}

type Handle = "tip" | "base";
type ArtworkProps = {
    panel: Panel; book: Book;
    editor?: { active: number; select: (index: number) => void; move: (bubbles: Bubble[]) => void };
};

export function Artwork({ panel, book, editor }: ArtworkProps) {
    const { size } = book;
    const bubbles = visibleBubbles(book, panel);
    const ref = useRef<HTMLCanvasElement>(null);
    const [image, set] = useState<HTMLImageElement>();
    const [error, fail] = useState(false);
    const rects = useRef<(Rect | null)[]>([]);
    const active = editor?.active ?? -1;
    const [handles, show] = useState<Rect["tail"]>();
    const drag = useRef<{
        id: number; index: number; dx: number; dy: number; bubbles: Bubble[]; box: Rect; handle?: Handle;
    } | null>(null);
    const [w, h] = sizes[size];
    const key = panel.image || panel.sketch;
    useEffect(() => {
        let live = true;
        set(undefined);
        fail(false);
        if (key) studio.file(key).then(decode).then(img => { if (live) set(img); }).catch(() => { if (live) fail(true); });
        return () => { live = false; };
    }, [key]);
    useEffect(() => {
        rects.current = paint(ref.current!, image, bubbles);
        show(rects.current[active]?.tail);
    }, [image, bubbles, size, active]);
    function start(e: PointerEvent<HTMLElement>) {
        if (!editor || drag.current || e.button !== 0) return;
        const canvas = ref.current!;
        const bounds = canvas.getBoundingClientRect();
        const scale = bounds.width / w;
        const x = (e.clientX - bounds.left) / scale, y = (e.clientY - bounds.top) / scale;
        const distance = (p: { x: number; y: number }) => Math.hypot(p.x - x, p.y - y) * scale;
        const reach = e.pointerType === "touch" ? 16 : 9;
        let handle: Handle | undefined;
        let index = active;
        if (handles && Math.min(distance(handles.tip), distance(handles.base)) <= reach) {
            handle = distance(handles.tip) < distance(handles.base) ? "tip" : "base";
        } else {
            index = rects.current.findLastIndex(r => !!r && x >= r.x && x <= r.x+r.w && y >= r.y && y <= r.y+r.h);
            if (index < 0) {
                index = rects.current.findLastIndex(r => !!r?.tail && distance(r.tail.tip) <= reach);
                if (index >= 0) handle = "tip";
            }
            editor.select(index);
        }
        const box = rects.current[index];
        if (!box) return;
        const origin = handle && box.tail ? box.tail[handle] : { x: box.x + box.w / 2, y: box.y + box.h / 2 };
        canvas.setPointerCapture(e.pointerId);
        drag.current = { id: e.pointerId, index, handle, box, dx: origin.x - x, dy: origin.y - y, bubbles };
    }
    function slide(e: PointerEvent<HTMLCanvasElement>) {
        const d = drag.current;
        if (d?.id !== e.pointerId) return;
        const { x, y } = position(e);
        const point = { x: Math.max(0, Math.min(w, x*w + d.dx)), y: Math.max(0, Math.min(h, y*h + d.dy)) };
        const b = bubbles[d.index];
        const patch = d.handle
            ? { tail: moveTail(d.box, b.tail ?? defaultTail, d.handle, point) }
            : { x: point.x / w, y: point.y / h };
        d.bubbles = [...bubbles];
        d.bubbles[d.index] = { ...b, ...patch };
        rects.current = paint(e.currentTarget, image, d.bubbles);
        show(rects.current[d.index]?.tail);
    }
    function end(e: PointerEvent<HTMLCanvasElement>) {
        if (drag.current?.id !== e.pointerId) return;
        if (e.type === "pointercancel") {
            rects.current = paint(e.currentTarget, image, bubbles);
            show(rects.current[active]?.tail);
        } else if (drag.current.bubbles !== bubbles) editor?.move(drag.current.bubbles);
        drag.current = null;
    }
    return <>
        <canvas ref={ref} width={w} height={h} className={editor ? "cb-move" : ""} aria-label="分镜预览"
            onPointerDown={start} onPointerMove={slide} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end} />
        {editor && handles && (["base", "tip"] as const).map(handle => {
            const label = handle === "base" ? "移动箭头根部" : "调整箭头指向和长度";
            const point = handles[handle];
            return <button type="button" key={handle} className="cb-tail-handle" data-handle={handle}
                title={label} aria-label={label + "，方向键微调"}
                style={{ left: point.x / w * 100 + "%", top: point.y / h * 100 + "%" }}
                onPointerDown={start} onKeyDown={e => {
                    const box = rects.current[active];
                    if (!box || !["ArrowUp", "ArrowRight", "ArrowDown", "ArrowLeft"].includes(e.key)) return;
                    e.preventDefault();
                    const step = e.shiftKey ? 10 : 2;
                    const x = point.x + (e.key === "ArrowRight" ? step : e.key === "ArrowLeft" ? -step : 0);
                    const y = point.y + (e.key === "ArrowDown" ? step : e.key === "ArrowUp" ? -step : 0);
                    editor.move(bubbles.map((b, i) => i === active
                        ? { ...b, tail: moveTail(box, b.tail ?? defaultTail, handle, { x, y }) } : b));
                }} />;
        })}
        {error && <p role="alert">插画读取失败</p>}
    </>;
}

type Point = { x: number; y: number; width: number; ink: string };
function line(ctx: CanvasRenderingContext2D, from: Point, to: Point) {
    ctx.lineCap = "round";
    ctx.lineWidth = to.width;
    ctx.strokeStyle = to.ink;
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
    ctx.stroke();
}

export function Sketch({ panel, size, done }: { panel: Panel; size: Book["size"]; done: () => void }) {
    const [w, h] = sizes[size];
    const ref = useRef<HTMLCanvasElement>(null);
    const strokes = useRef<Point[][]>([]);
    const background = useRef<HTMLImageElement | undefined>(undefined);
    const [color, setColor] = useState("#252633");
    const [width, setWidth] = useState(8);
    const [eraser, erase] = useState(false);
    const [base, setBase] = useState(panel.sketch || panel.image);
    const [ready, setReady] = useState(false);
    const [error, fail] = useState("");
    const [penOnly, pen] = useState(false);
    const [saving, setSaving] = useState(false);
    const pointer = useRef<number | null>(null);
    useEffect(() => {
        let live = true;
        setReady(false);
        fail("");
        strokes.current = [];
        pointer.current = null;
        async function load() {
            const img = base ? await decode(await studio.file(base)) : undefined;
            if (!live) return;
            background.current = img;
            paint(ref.current!, img, []);
            setReady(true);
        }
        void load().catch(() => { if (live) fail("底图无法打开，请切换到白纸。"); });
        return () => { live = false; };
    }, [base]);

    function trace(e: PointerEvent<HTMLCanvasElement>, start = false) {
        if (!ready || saving || (penOnly && e.pointerType !== "pen")) return;
        const canvas = e.currentTarget;
        const ctx = canvas.getContext("2d")!;
        const { x, y } = position(e);
        if (start && pointer.current === null) {
            strokes.current.push([]);
            pointer.current = e.pointerId;
            canvas.setPointerCapture(e.pointerId);
        }
        if (pointer.current !== e.pointerId) return;
        const point = { x: x*w, y: y*h, width: width * (e.pointerType === "pen" ? 0.5 + e.pressure : 1), ink: eraser ? "#fffdf8" : color };
        const stroke = strokes.current.at(-1)!;
        line(ctx, stroke.at(-1) ?? point, point);
        stroke.push(point);
    }

    async function save() {
        setSaving(true);
        try {
            const file = await png(ref.current!);
            if (await studio.upload(file, sketch => studio.change(panel.id, { sketch }), false, panel.id)) done();
            else fail(studio.getSnapshot().error || "保存失败");
        } catch { fail("无法保存草稿。"); }
        finally { setSaving(false); }
    }
    return <section className="cb-stack">
        <div className="cb-action-bar">
            <div className="cb-row">
                <span className="cb-section-title">底图</span>
                {[[panel.sketch, "草稿"], [panel.image, "插画"], ["", "白纸"]].map(([key, label]) => (key || label === "白纸") &&
                    <Button key={label} size="sm" variant={base === key ? "secondary" : "ghost"} onClick={() => setBase(key)}>{label}</Button>)}
            </div>
            <label className="cb-row" style={{ cursor: "pointer" }}>
                <span className="cb-hint">仅手写笔</span>
                <Switch size="sm" checked={penOnly} onCheckedChange={pen} />
            </label>
        </div>
        <div className="cb-stage-box">
            <canvas className="cb-draw" ref={ref} width={w} height={h} aria-label="手绘区"
                onPointerDown={e => trace(e, true)} onPointerMove={e => trace(e)}
                onLostPointerCapture={e => { if (e.pointerId === pointer.current) pointer.current = null; }} />
        </div>
        <div className="cb-action-bar">
            <div className="cb-row" style={{ flex: "1 1 260px" }}>
                <Button size="sm" variant={eraser ? "ghost" : "secondary"} onClick={() => erase(false)}><PenLine />画笔</Button>
                <span className="cb-color-swatch" title="画笔颜色">
                    <input type="color" aria-label="画笔颜色" value={color} onChange={e => { setColor(e.target.value); erase(false); }} />
                </span>
                <div className="cb-range-wrap" style={{ maxWidth: 140 }}>
                    <input className="cb-range" type="range" aria-label="笔宽" min="1" value={width} onChange={e => setWidth(+e.target.value)} />
                    <span className="cb-range-val">{width}</span>
                </div>
                <Button size="sm" variant={eraser ? "secondary" : "ghost"} onClick={() => erase(true)}><Eraser />橡皮</Button>
                <Button size="sm" variant="ghost" onClick={() => {
                    if (pointer.current !== null || !strokes.current.pop()) return;
                    paint(ref.current!, background.current, []);
                    const ctx = ref.current!.getContext("2d")!;
                    for (const stroke of strokes.current) stroke.forEach((point, i) => line(ctx, stroke[i - 1] ?? point, point));
                }}><Undo2 />撤销</Button>
            </div>
            <Button size="sm" disabled={!ready || saving} onClick={save}>保存草稿</Button>
        </div>
        <p className="cb-hint">切换底图会重置未保存的笔迹；草稿仅作为生成参考，保留已有插画。</p>
        {error && <p role="alert">{error}</p>}
    </section>;
}
