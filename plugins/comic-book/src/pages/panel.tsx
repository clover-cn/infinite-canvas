import { useState } from "react";
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Check, MessageCirclePlus, Mic, MoveDownLeft, PenLine, RotateCcw, Sparkles } from "lucide-react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { Textarea } from "@infinite-canvas/plugin-sdk/ui/textarea";
import { studio } from "../setup";
import { bubble, dialogueChanged, dialogueLabels, nextMode, reading, removeFromCast, type Book, type Bubble, type Panel } from "../lib/book";
import { Artwork, Sketch } from "./artwork";
import { defaultTail } from "../lib/tail";
import { Choice, Import, Remove, Sound } from "./controls";

export function PanelEditor({ book, panel, busy, close }: { book: Book; panel: Panel; busy: boolean; close: () => void }) {
    const [draw, setDraw] = useState(false);
    const [active, select] = useState(-1);
    const edit = (patch: Partial<Panel>) => studio.change(panel.id, patch);
    const change = (i: number, patch: Partial<Bubble>) => edit({ bubbles: panel.bubbles.map((b, j) => i === j ? { ...b, ...patch } : b) });
    const mode = nextMode(book, panel);
    const current = panel.image ? panel.imageMode ?? "editable" : mode;
    const editable = current === "editable";
    const selected = panel.bubbles[active];
    const tail = selected?.tail ?? defaultTail;
    const speakers = book.roles.filter(r => panel.cast.includes(r.id)).map(r => ({ value: r.id, label: r.name }));
    if (draw) return <div className="cb-stack">
        <div className="cb-row"><Button variant="ghost" size="sm" onClick={() => setDraw(false)}><ArrowLeft />放弃本次笔迹</Button></div>
        <Sketch panel={panel} size={book.size} done={() => setDraw(false)} />
    </div>;
    return <div className="cb-editor">
        <div className="cb-stack">
            <div className="cb-stage-box">
                <div className="cb-preview"><Artwork panel={panel} book={book}
                    editor={editable ? { active, select, move: bubbles => edit({ bubbles }) } : undefined} /></div>
            </div>
            {editable && selected?.shape === "对白" && selected.text.trim() && <div className="cb-row" role="group" aria-label="箭头方向">
                <span className="cb-section-title">箭头</span>
                {([["上", ArrowUp], ["右", ArrowRight], ["下", ArrowDown], ["左", ArrowLeft]] as const).map(([side, Icon]) =>
                    <Button key={side} size="icon-sm" variant={tail.side === side ? "secondary" : "ghost"}
                        aria-label={"箭头向" + side} title={"箭头向" + side} aria-pressed={tail.side === side}
                        onClick={() => change(active, { tail: { ...tail, side, slant: 0 } })}><Icon /></Button>)}
                <Button size="sm" variant="ghost" className="cb-end" onClick={() => change(active, { tail: undefined })}>
                    <RotateCcw />重置箭头
                </Button>
            </div>}
            <div className="cb-action-bar">
                <div className="cb-row">
                    <Button size="sm" variant="outline" onClick={() => setDraw(true)}><PenLine />{panel.sketch ? "修改草稿" : "手绘分镜"}</Button>
                    <Import panelId={panel.id} action={image => edit({ image, imageMode: mode === "editable" ? "editable" : "none", drawnDialogue: "" })}>导入插画</Import>
                </div>
                <div className="cb-row">
                    {panel.sketch && <Remove title="删除参考草稿" action={() => edit({ sketch: "" })} />}
                    {book.panels.length > 1 && <Remove title="删除本格" disabled={busy} action={() => {
                        close();
                        void studio.edit({ panels: book.panels.filter(p => p.id !== panel.id) });
                    }} />}
                </div>
            </div>
            <p className="cb-hint">{editable ? "拖动气泡可移动整句。选中对白后，拖空心点移动箭头根部，拖实心点调整指向和长度。"
                : current === "none" ? "当前画面不叠加气泡。对白仍保留在分镜中。"
                : panel.image ? "对白由 AI 画入图片，请核对文字和说话人。改字需重绘。"
                : "草稿仅供核对台词，绘制时由 AI 安排气泡位置。"}</p>
        </div>
        <div className="cb-stack">
            <div className="cb-pane-card">
                <label className="cb-field">画面描述
                    <Textarea value={panel.scene} rows={3} placeholder="远景，女孩撑着红伞，身后是绵延的山…" onChange={e => edit({ scene: e.target.value })} />
                </label>
                {book.roles.length > 0 && <div className="cb-row">
                    <span className="cb-section-title">出场</span>
                    {book.roles.map(r => {
                        const on = panel.cast.includes(r.id);
                        return <button key={r.id} type="button" className="cb-cast-chip" aria-pressed={on}
                            onClick={() => edit(on ? removeFromCast(panel, r.id) : { cast: [...panel.cast, r.id] })}>
                            {on && <Check size={12} />}
                            {r.name}
                        </button>;
                    })}
                </div>}
                {book.wordless ? <p>作品已关闭生成对白，下次绘制无字插画。</p> :
                    <div className="cb-row">
                        <span className="cb-section-title">下次绘制</span>
                        <Choice label="本格对白方式" value={panel.dialogueOverride || "inherit"} options={[
                            { value: "inherit", label: "跟随作品 · " + dialogueLabels[nextMode(book)] },
                            ...Object.entries(dialogueLabels).map(([value, label]) => ({ value, label })),
                        ]} onChange={value => edit({ dialogueOverride: value === "inherit" ? "" : value as Panel["dialogueOverride"] })} />
                    </div>}
                {current !== mode && <p role="status">当前为{dialogueLabels[current]}，重绘成功后改为{dialogueLabels[mode]}。</p>}
                {dialogueChanged(book, panel) && <p role="alert">对白已修改，当前插画尚未更新。重绘后生效。</p>}
                <Button className="cb-btn-lg" disabled={busy || (!panel.scene.trim() && !panel.sketch)} onClick={() => studio.draw([panel])}>
                    <Sparkles />{panel.image ? "重绘这一格" : "生成这一格"}{panel.sketch && " · 使用草稿"}
                </Button>
            </div>
            <div className="cb-pane-card">
                <div className="cb-between">
                    <h3>对白与文字</h3>
                    <Button size="sm" variant="ghost" onClick={() => edit({ bubbles: [...panel.bubbles, bubble("", panel.bubbles.length)] })}>
                        <MessageCirclePlus />{editable ? "添加气泡" : "添加对白"}
                    </Button>
                </div>
                {!panel.bubbles.some(b => b.text.trim()) && <p className="cb-hint">暂无对白。可手动补充，留空将绘制无字插画。</p>}
                {panel.bubbles.map((b, i) => <div key={i} className="cb-stack cb-bubble" data-active={editable && i === active}>
                    {b.shape === "对白" && <div className="cb-row cb-speaker">
                        <Choice label={"说话人 " + (i + 1)} value={b.speaker || "unknown"}
                            options={[{ value: "unknown", label: "未指定说话人" }, ...speakers]}
                            onChange={id => change(i, { speaker: id === "unknown" ? "" : id })} />
                        <Input aria-label={"情绪 " + (i + 1)} placeholder="情绪（可选）" value={b.emotion || ""}
                            onChange={e => change(i, { emotion: e.target.value })} />
                    </div>}
                    <Textarea value={b.text} rows={2} aria-label={"文字 " + (i + 1)} placeholder="输入文字" onFocus={() => select(i)} onChange={e => change(i, { text: e.target.value })} />
                    <div className="cb-row">
                        <Choice label="文字类型" value={b.shape} options={["对白", "旁白"]} onChange={shape => change(i, { shape: shape as Bubble["shape"] })} />
                        {editable && <div className="cb-range-wrap">
                            <input className="cb-range" aria-label="字号" type="range" min="1" value={b.size} onChange={e => change(i, { size: +e.target.value })} />
                            <span className="cb-range-val">{b.size}</span>
                        </div>}
                        {editable && b.shape === "对白" && <Button variant={active === i ? "secondary" : "ghost"} size="icon-sm"
                            title="调整箭头" aria-label={"调整第 " + (i + 1) + " 个箭头"} aria-pressed={active === i}
                            disabled={!b.text.trim()} onClick={() => select(active === i ? -1 : i)}><MoveDownLeft /></Button>}
                        <Remove title="删除文字" action={() => {
                            select(-1);
                            return edit({ bubbles: panel.bubbles.filter((_, j) => i !== j) });
                        }} />
                    </div>
                </div>)}
            </div>
            <div className="cb-pane-card">
                <label className="cb-field">朗读旁白
                    <Textarea value={panel.narration} rows={2} placeholder="只朗读，不显示在画面上" onChange={e => edit({ narration: e.target.value })} />
                </label>
                {panel.audio && <Sound id={panel.audio} />}
                {panel.audio && reading(panel) !== panel.spoken && <p className="cb-hint">文字已修改，音频仍是上一版。</p>}
                <div className="cb-row">
                    <Button size="sm" variant="outline" disabled={busy || !reading(panel)} onClick={() => studio.narrate([panel])}><Mic />合成配音</Button>
                    <Import audio panelId={panel.id} action={audio => edit({ audio, spoken: reading(panel) })}>导入音轨</Import>
                    {panel.audio && <Remove title="删除配音" action={() => edit({ audio: "", spoken: "" })} />}
                </div>
            </div>
        </div>
    </div>;
}
