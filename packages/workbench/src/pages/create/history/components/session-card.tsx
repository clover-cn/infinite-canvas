import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Check, Pencil, Trash2, X } from "lucide-react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import type { CreateSession } from "@workbench/services/create/logs";
import { WorkStatusIndicator } from "@workbench/components/layout/work-status-indicator";
import { clearWorkOutcome, useWorkStatus } from "@workbench/stores/use-work-status-store";

export function SessionCard({ session, selected, onToggle, onRename, onDelete }: {
    session: CreateSession;
    selected: boolean;
    onToggle: (id: string, selected: boolean) => void;
    onRename: (id: string, title: string) => Promise<boolean>;
    onDelete: (session: CreateSession) => void;
}) {
    const navigate = useNavigate();
    const status = useWorkStatus("session", session.id);
    const [editing, setEditing] = useState(false);
    const [title, setTitle] = useState(session.title);
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        if (!editing) setTitle(session.title);
    }, [session.title, editing]);

    const open = () => {
        if (editing) return;
        clearWorkOutcome("session", session.id);
        navigate(`/create?session=${encodeURIComponent(session.id)}`);
    };
    const startEditing = () => { setTitle(session.title || "新对话"); setEditing(true); };
    const cancel = () => { setTitle(session.title); setEditing(false); };
    const save = async () => {
        if (saving) return;
        setSaving(true);
        if (await onRename(session.id, title)) setEditing(false);
        setSaving(false);
    };

    const updatedText = formatTime(session.updatedAt);

    return <article
        className={`group flex w-full min-w-0 cursor-pointer flex-col justify-between overflow-hidden rounded-xl bg-[#f1eee8] px-3.5 py-3 transition hover:bg-[#ebe6dc] dark:bg-white/5 dark:hover:bg-white/10 sm:min-h-40 sm:rounded-2xl sm:p-5 ${selected ? "ring-1 ring-primary/40" : ""}`}
        onClick={open}
    >
        <div className="flex min-w-0 items-start gap-2.5 sm:gap-3">
            <input
                type="checkbox"
                checked={selected}
                onClick={(event) => event.stopPropagation()}
                onChange={(event) => onToggle(session.id, event.target.checked)}
                className="mt-1 size-4 shrink-0 accent-stone-950 dark:accent-stone-100 sm:mt-1.5"
                aria-label={`选择${session.title || "新对话"}`}
            />
            <div className="min-w-0 flex-1">
                {editing ? <Input aria-label="对话名称" value={title} autoFocus className="h-8 text-sm sm:h-9" onClick={(event) => event.stopPropagation()} onChange={(event) => setTitle(event.target.value)}
                    onKeyDown={(event) => {
                        if (event.key === "Enter" && !event.nativeEvent.isComposing) void save();
                        if (event.key === "Escape") cancel();
                    }} /> : <div className="flex min-w-0 items-center gap-2">
                        <WorkStatusIndicator status={status} />
                        <h2 className="min-w-0 truncate text-base font-semibold leading-snug sm:text-lg">{session.title || "新对话"}</h2>
                    </div>}
                <p className="mt-2 hidden text-sm leading-6 text-muted-foreground sm:block">{session.count} 条记录</p>
            </div>
        </div>
        <div className="mt-2.5 flex min-w-0 items-center justify-between gap-2 pl-6.5 sm:mt-6 sm:items-end sm:gap-3 sm:pl-0">
            <p className="min-w-0 truncate text-xs text-muted-foreground sm:hidden">
                {`${session.count} 条记录${updatedText ? ` · ${updatedText}` : ""}`}
            </p>
            <p className="hidden min-w-0 truncate text-xs text-muted-foreground sm:block">{`更新于 ${updatedText}`}</p>
            <div className="flex shrink-0 items-center gap-1" onClick={(event) => event.stopPropagation()}>
                {editing ? <>
                    <Button variant="ghost" size="icon-xs" disabled={saving || !title.trim()} onClick={() => void save()} aria-label="保存名称"><Check className="size-4" /></Button>
                    <Button variant="ghost" size="icon-xs" disabled={saving} onClick={cancel} aria-label="取消重命名"><X className="size-4" /></Button>
                </> : <>
                    <Button variant="ghost" size="icon-xs" onClick={startEditing} aria-label="重命名"><Pencil className="size-4" /></Button>
                    <Button variant="ghost" size="icon-xs" onClick={() => onDelete(session)} aria-label="删除"><Trash2 className="size-4" /></Button>
                </>}
            </div>
        </div>
    </article>;
}

function formatTime(value: number) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "" : date.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
}
