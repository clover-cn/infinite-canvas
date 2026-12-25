import { WandSparkles } from "lucide-react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@infinite-canvas/plugin-sdk/ui/dialog";
import { Switch } from "@infinite-canvas/plugin-sdk/ui/switch";
import { dialogueLabels, nextMode, outline, pacing, storyPacing, validTarget, type Book } from "../lib/book";
import { studio } from "../setup";

export function StoryPacing({ book, perPage }: { book: Book; perPage: number }) {
    const mode = storyPacing(book);
    return <div className="cb-length">
        <div className="cb-between">
            <h3>叙事节奏</h3>
            {book.plannedStory != null && <p>下次拆分生效</p>}
        </div>
        <div className="cb-tabs" role="group" aria-label="叙事节奏">
            {(Object.keys(pacing) as Book["pacing"][]).map(value =>
                <button key={value} aria-pressed={mode === value}
                    onClick={() => studio.edit({ pacing: value })}>{value}</button>)}
        </div>
        <p>{pacing[mode]}</p>
        <label className="cb-switch-row">
            <span className="cb-switch-copy">
                <strong>指定分镜数量</strong>
                {book.fixedCount
                    ? <span style={{ color: "var(--destructive)" }}>格数过多可能导致情节扩写或重复</span>
                    : <span>由 AI 根据剧情决定总格数</span>}
            </span>
            <Switch size="sm" checked={!!book.fixedCount}
                onCheckedChange={fixedCount => studio.edit({ fixedCount, target: book.target ?? book.panels.length })} />
        </label>
        {book.fixedCount && <label className="cb-row">
            全篇共
            <Input type="number" inputMode="numeric" min={1} step={1} value={book.target ?? ""}
                aria-label="分镜数量" aria-invalid={!validTarget(book)}
                onChange={e => studio.edit({ target: e.target.value ? e.target.valueAsNumber : null })} />
            <span aria-live="polite">{validTarget(book) ? `格，预计 ${Math.ceil(Number(book.target) / perPage)} 页` : "请填写正整数"}</span>
        </label>}
    </div>;
}

export function DialogueSettings({ book }: { book: Book }) {
    const mode = nextMode(book);
    return <>
        <label className="cb-switch-row">
            <span className="cb-switch-copy">
                <strong>生成对白</strong>
                <span>{book.wordless ? "后续绘制无字插画，保留原稿和朗读旁白" : "用于拆分和后续绘制，已有插画保持原样"}</span>
            </span>
            <Switch size="sm" checked={!book.wordless} onCheckedChange={enabled => studio.edit({ wordless: !enabled })} />
        </label>
        {!book.wordless && <div className="cb-length">
            <h3>对白方式</h3>
            <div className="cb-tabs" role="group" aria-label="对白方式" style={{ gridTemplateColumns: "1fr 1fr" }}>
                {(["native", "editable"] as const).map(value =>
                    <button key={value} aria-pressed={mode === value}
                        onClick={() => studio.edit({ dialogueMode: value })}>{dialogueLabels[value]}</button>)}
            </div>
            <p>{mode === "native" ? "AI 将对白画入插画。改字需重绘，按渠道计费。" : "生成纯净插画，气泡可拖动、改字和调整字号。"}</p>
            {book.plannedStory != null && !book.panels.some(p => p.bubbles.some(b => b.text.trim())) &&
                <p role="status">当前分镜没有对白。可点开单格补充，留空将绘制无字插画。</p>}
        </div>}
    </>;
}

export function StoryOutline({ rows, jump }: { rows: ReturnType<typeof outline>; jump?: (index: number) => void }) {
    return <ol className="cb-outline" aria-label="剧情大纲">
        {rows.map(({ start, end, title, summary }) => {
            const content = <>
                <span><strong>{title}</strong><small>{start === end ? start : start + "–" + end} 格</small></span>
                <span>{summary}</span>
            </>;
            return <li key={start}>{jump
                ? <button onClick={() => jump(start - 1)}>{content}</button>
                : <div>{content}</div>}</li>;
        })}
    </ol>;
}

export function StoryReview({ book, pageCount, draw }: { book: Book; pageCount: number; draw: () => void }) {
    const count = book.panels.length;
    return <Dialog open onOpenChange={open => { if (!open) studio.dismissReview(); }}>
        <DialogContent className="cb-dialog cb-review">
            <DialogTitle>故事拆分完成</DialogTitle>
            <DialogDescription>{book.title} · {count} 格 · {book.roles.length} 个角色 · {pageCount} 页</DialogDescription>
            <StoryOutline rows={outline(book.panels)} />
            <p>分镜已保存。{dialogueLabels[nextMode(book)]} · 将生成 {count} 张插画，按所选渠道计费。</p>
            <div className="cb-row">
                <Button className="cb-end" variant="outline" onClick={studio.dismissReview}>先检查分镜</Button>
                <Button onClick={() => { studio.dismissReview(); draw(); }}><WandSparkles />开始绘制 · {count} 格</Button>
            </div>
        </DialogContent>
    </Dialog>;
}
