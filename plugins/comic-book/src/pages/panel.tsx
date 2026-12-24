import { useState } from "react";
import { ArrowLeft, Check, MessageCirclePlus, Mic, PenLine, Sparkles } from "lucide-react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Textarea } from "@infinite-canvas/plugin-sdk/ui/textarea";
import { studio } from "../setup";
import { bubble, reading, type Book, type Bubble, type Panel } from "../lib/book";
import { Artwork, Sketch } from "./artwork";
import { Choice, Import, Remove, Sound } from "./controls";

export function PanelEditor({ book, panel, close }: { book: Book; panel: Panel; close: () => void }) {
    const [draw, setDraw] = useState(false);
    const edit = (patch: Partial<Panel>) => studio.change(panel.id, patch);
    const change = (i: number, patch: Partial<Bubble>) => edit({ bubbles: panel.bubbles.map((b, j) => i === j ? { ...b, ...patch } : b) });
    if (draw) return <div className="cb-stack">
        <div className="cb-row"><Button variant="ghost" size="sm" onClick={() => setDraw(false)}><ArrowLeft />放弃本次笔迹</Button></div>
        <Sketch panel={panel} size={book.size} done={() => setDraw(false)} />
    </div>;
    return <div className="cb-editor">
        <div className="cb-stack">
            <div className="cb-stage-box">
                <div className="cb-preview"><Artwork panel={panel} size={book.size} move={bubbles => edit({ bubbles })} /></div>
            </div>
            <div className="cb-action-bar">
                <div className="cb-row">
                    <Button size="sm" variant="outline" onClick={() => setDraw(true)}><PenLine />{panel.sketch ? "修改草稿" : "手绘分镜"}</Button>
                    <Import action={image => edit({ image })}>导入插画</Import>
                </div>
                <div className="cb-row">
                    {panel.sketch && <Remove title="删除参考草稿" action={() => edit({ sketch: "" })} />}
                    {book.panels.length > 1 && <Remove title="删除本格" action={() => {
                        close();
                        void studio.edit({ panels: book.panels.filter(p => p.id !== panel.id) });
                    }} />}
                </div>
            </div>
            <p className="cb-hint">直接拖动画面中的气泡调整位置；插画不含文字，改对白无需重新出图。</p>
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
                            onClick={() => edit({ cast: on ? panel.cast.filter(id => id !== r.id) : [...panel.cast, r.id] })}>
                            {on && <Check size={12} />}
                            {r.name}
                        </button>;
                    })}
                </div>}
                <Button className="cb-btn-lg" disabled={!panel.scene.trim() && !panel.sketch} onClick={() => studio.draw([panel])}>
                    <Sparkles />{panel.image ? "重绘这一格" : "生成这一格"}{panel.sketch && " · 使用草稿"}
                </Button>
            </div>
            <div className="cb-pane-card">
                <div className="cb-between">
                    <h3>对白与文字</h3>
                    <Button size="sm" variant="ghost" onClick={() => edit({ bubbles: [...panel.bubbles, bubble("", panel.bubbles.length)] })}>
                        <MessageCirclePlus />添加气泡
                    </Button>
                </div>
                {panel.bubbles.length === 0 && <p className="cb-hint">暂无气泡，点击右上角添加对白或旁白框。</p>}
                {panel.bubbles.map((b, i) => <div key={i} className="cb-stack cb-bubble">
                    <Textarea value={b.text} rows={2} aria-label={"文字 " + (i + 1)} placeholder="输入文字" onChange={e => change(i, { text: e.target.value })} />
                    <div className="cb-row">
                        <Choice label="文字样式" value={b.shape} options={["对白", "旁白"]} onChange={shape => change(i, { shape: shape as Bubble["shape"] })} />
                        <div className="cb-range-wrap">
                            <input className="cb-range" aria-label="字号" type="range" min="1" value={b.size} onChange={e => change(i, { size: +e.target.value })} />
                            <span className="cb-range-val">{b.size}</span>
                        </div>
                        <Remove title="删除文字" action={() => edit({ bubbles: panel.bubbles.filter((_, j) => i !== j) })} />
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
                    <Button size="sm" variant="outline" disabled={!reading(panel)} onClick={() => studio.narrate([panel])}><Mic />合成配音</Button>
                    <Import audio action={audio => edit({ audio, spoken: reading(panel) })}>导入音轨</Import>
                    {panel.audio && <Remove title="删除配音" action={() => edit({ audio: "", spoken: "" })} />}
                </div>
            </div>
        </div>
    </div>;
}
