import { useRef, useState, type ReactNode } from "react";
import { ChevronDown, ImagePlus, Mic, Plus, Search, Trash2, Upload, WandSparkles } from "lucide-react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { Textarea } from "@infinite-canvas/plugin-sdk/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@infinite-canvas/plugin-sdk/ui/select";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogTitle, AlertDialogTrigger } from "@infinite-canvas/plugin-sdk/ui/alert-dialog";
import type { PluginContext } from "@infinite-canvas/plugin-sdk";
import { reading, removeFromCast, type Book, type Role } from "../lib/book";
import { studio } from "../setup";
import { useMedia } from "./artwork";

export function Choice({ label, value, options, onChange }: {
    label: string; value: string; options: readonly (string | { value: string; label: string })[]; onChange: (v: string) => void;
}) {
    return <Select value={value} onValueChange={onChange}>
        <SelectTrigger aria-label={label}><SelectValue placeholder={label} /></SelectTrigger>
        <SelectContent>{options.map(o => {
            const v = typeof o === "string" ? o : o.value;
            return <SelectItem key={v} value={v}>{typeof o === "string" ? o : o.label}</SelectItem>;
        })}</SelectContent>
    </Select>;
}

export function Model({ ctx, kind, book }: { ctx: PluginContext; kind: "image" | "text" | "audio"; book: Book }) {
    const key = `${kind}Model` as const;
    const label = { image: "插画模型", audio: "声音模型", text: "编剧模型" }[kind];
    return <label className="cb-field">{label}<Choice label={label} value={book[key] || "default"}
        options={[{ value: "default", label: "工作台默认模型" }, ...ctx.models.listModels({ capability: kind })]}
        onChange={v => studio.edit({ [key]: v === "default" ? "" : v })} /></label>;
}

export function Import({ children, action, audio = false, panelId }: {
    children: ReactNode; action: (key: string) => Promise<void>; audio?: boolean; panelId?: string;
}) {
    const ref = useRef<HTMLInputElement>(null);
    return <>
        <input hidden ref={ref} type="file" accept={audio ? "audio/*" : "image/*"} onChange={e => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void studio.upload(file, action, audio, panelId);
        }} />
        <Button variant="outline" size="sm" onClick={() => ref.current?.click()}>{audio ? <Upload /> : <ImagePlus />}{children}</Button>
    </>;
}

export function Remove({ title, action, disabled }: { title: string; action: () => void; disabled?: boolean }) {
    return <AlertDialog>
        <AlertDialogTrigger asChild>
            <Button size="icon-sm" variant="ghost" className="cb-remove-btn" disabled={disabled} aria-label={title} title={title}><Trash2 /></Button>
        </AlertDialogTrigger>
        <AlertDialogContent>
            <AlertDialogTitle>确认{title}？</AlertDialogTitle>
            <AlertDialogDescription>删除后无法恢复，其他作品不受影响。</AlertDialogDescription>
            <AlertDialogFooter>
                <AlertDialogCancel>取消</AlertDialogCancel>
                <AlertDialogAction variant="destructive" onClick={action}>确认删除</AlertDialogAction>
            </AlertDialogFooter>
        </AlertDialogContent>
    </AlertDialog>;
}

function RoleCard({ role, book, expanded, onToggle, onRemoved }: {
    role: Role;
    book: Book;
    expanded: boolean;
    onToggle: () => void;
    onRemoved: () => void;
}) {
    const src = useMedia(role.portrait);
    const [name, set] = useState(role.name);
    const edit = (patch: Partial<Role>) => studio.role(role.id, patch);
    const duplicate = book.roles.some(r => r.id !== role.id && r.name === name.trim());
    const targets = book.panels.filter(p => p.cast.includes(role.id) && (p.sketch || p.scene));
    const avatar = src && src !== "error"
        ? <img className="cb-role-avatar" src={src} alt={role.name} />
        : <span className="cb-role-avatar cb-role-fallback" aria-hidden="true">{(role.name || "角").slice(0, 1)}</span>;
    return <section className={expanded ? "cb-role is-open" : "cb-role"}>
        <button type="button" className="cb-role-head" aria-expanded={expanded} onClick={onToggle}>
            {avatar}
            <span className="cb-role-summary">
                <strong>{role.name || "未命名角色"}</strong>
                <span>{role.look.trim() || "暂未填写外形设定"}</span>
            </span>
            {targets.length > 0 && <span className="cb-tab-count">{targets.length} 格</span>}
            <ChevronDown size={14} className="cb-role-chevron" aria-hidden="true" />
        </button>
        {expanded && <div className="cb-role-body cb-stack">
            <div className="cb-row">
                <Input aria-label="角色名" value={name} onChange={e => set(e.target.value)} onBlur={() => {
                    if (duplicate || !name.trim()) set(role.name);
                    else if (name.trim() !== role.name) void edit({ name: name.trim() });
                }} />
                <Remove title={"删除角色「" + role.name + "」"} action={() => {
                    onRemoved();
                    void studio.edit({
                        roles: book.roles.filter(r => r.id !== role.id),
                        panels: book.panels.map(p => ({ ...p, ...removeFromCast(p, role.id) })),
                    });
                }} />
            </div>
            {duplicate && <p role="alert">已有同名角色</p>}
            <Textarea aria-label="角色外形" rows={2} placeholder="外形、发型、衣着和配色" value={role.look} onChange={e => edit({ look: e.target.value })} />
            <div className="cb-row">
                <Import action={portrait => edit({ portrait })}>{role.portrait ? "替换参考" : "上传参考"}</Import>
                <Button variant="outline" size="sm" disabled={!role.look.trim()} onClick={() => studio.portrait(role)}>生成立绘</Button>
                {role.portrait && <Button size="sm" variant="ghost" onClick={() => edit({ portrait: "" })}>解除参考</Button>}
            </div>
            <Button size="sm" variant="secondary" disabled={!targets.length} onClick={() => studio.draw(targets)}>
                <WandSparkles />重绘出场画面 · {targets.length} 格
            </Button>
        </div>}
    </section>;
}

export function Cast({ book }: { book: Book }) {
    const [expandedId, setExpandedId] = useState("");
    const [query, setQuery] = useState("");
    const keyword = query.trim().toLowerCase();
    const visible = keyword
        ? book.roles.filter(r => r.name.toLowerCase().includes(keyword) || r.look.toLowerCase().includes(keyword))
        : book.roles;
    return <div className="cb-section cb-section-first cb-role-panel">
        <p className="cb-hint">点开角色可编辑设定或参考图；在分镜中勾选即可出场。</p>
        {book.roles.length > 5 && <div className="cb-role-search">
            <Search size={13} aria-hidden="true" />
            <Input aria-label="搜索角色" value={query} placeholder="搜索角色名或外形…" onChange={e => setQuery(e.target.value)} />
        </div>}
        {book.roles.length > 0 && <div className="cb-role-list">
            {visible.map(role => <RoleCard
                key={role.id}
                role={role}
                book={book}
                expanded={expandedId === role.id}
                onToggle={() => setExpandedId(prev => prev === role.id ? "" : role.id)}
                onRemoved={() => setExpandedId(prev => prev === role.id ? "" : prev)}
            />)}
            {keyword && !visible.length && <p className="cb-hint cb-role-empty">没有匹配的角色。</p>}
        </div>}
        <Button variant="outline" onClick={() => {
            const id = crypto.randomUUID();
            setQuery("");
            setExpandedId(id);
            void studio.edit({ roles: [...book.roles, {
                id, name: "角色" + (book.roles.length + 1), look: "", portrait: "",
            }] });
        }}><Plus />添加角色</Button>
    </div>;
}

export function Sound({ id }: { id: string }) {
    const src = useMedia(id);
    if (src === "error") return <p role="alert">音频读取失败</p>;
    return src ? <audio controls src={src} preload="metadata" /> : null;
}

export function Voices({ ctx, book }: { ctx: PluginContext; book: Book }) {
    const pending = book.panels.filter(p => reading(p) && (!p.audio || p.spoken !== reading(p)));
    const all = book.panels.filter(p => reading(p));
    return <>
        <div className="cb-section cb-section-first">
            <Model ctx={ctx} kind="audio" book={book} />
            <label className="cb-field">音色 ID
                <Input value={book.voice} disabled={!!book.sample} placeholder="留空使用工作台音色" onChange={e => studio.edit({ voice: e.target.value })} />
            </label>
        </div>
        <div className="cb-section">
            <div className="cb-section-head"><h3>声音克隆</h3></div>
            <p className="cb-hint">仅上传本人或获授权的音频，生成时样本将替代普通音色。</p>
            {book.sample && <Sound id={book.sample} />}
            <div className="cb-row">
                <Import audio action={sample => studio.edit({ sample })}>{book.sample ? "更换样本" : "上传声音样本"}</Import>
                {book.sample && <Button variant="ghost" size="sm" onClick={() => studio.edit({ sample: "" })}>移除样本</Button>}
            </div>
        </div>
        <div className="cb-section">
            <Button className="cb-btn-lg" disabled={!pending.length} onClick={() => studio.narrate(pending)}>
                <Mic />补齐或更新配音 · {pending.length} 格
            </Button>
            <Button variant="outline" disabled={!all.length} onClick={() => studio.narrate(all)}>
                重新配音 · {all.length} 格
            </Button>
            <p className="cb-hint">按每格旁白和对白顺序朗读，也可在单格内直接导入录音。</p>
        </div>
    </>;
}
