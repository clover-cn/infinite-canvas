import { useEffect, useState, useSyncExternalStore } from "react";
import { useNavigate } from "react-router-dom";
import { Bot, Check, Image as ImageIcon, MessageSquare, Music2, Pencil, Trash2, Video, X } from "lucide-react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { cn } from "@infinite-canvas/plugin-sdk/ui/utils";
import type { CreateKind, CreateSession } from "@workbench/services/create/logs";
import { WorkStatusIndicator } from "@workbench/components/layout/work-status-indicator";
import { clearWorkOutcome, useWorkStatus } from "@workbench/stores/use-work-status-store";
import { getImagePreviewRevision, loadImagePreview, previewUrlFor, subscribeImagePreviews } from "@workbench/services/image-storage";

const KIND_LABELS: Record<CreateKind, string> = {
    image: "图片",
    video: "视频",
    audio: "音频",
};

export function SessionCard({ session, selected, selectMode = false, onToggle, onRename, onDelete }: {
    session: CreateSession;
    selected: boolean;
    selectMode?: boolean;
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

    const previewKeys = session.previewKeys ?? [];
    useSyncExternalStore(subscribeImagePreviews, getImagePreviewRevision);
    useEffect(() => {
        for (const key of previewKeys) void loadImagePreview(key);
    }, [previewKeys]);
    const previewUrls = previewKeys.map((key) => previewUrlFor(key)).filter((url): url is string => Boolean(url));

    const open = () => {
        if (editing) return;
        if (selectMode) {
            onToggle(session.id, !selected);
            return;
        }
        clearWorkOutcome("session", session.id);
        navigate(`/create?session=${encodeURIComponent(session.id)}`);
    };
    const startEditing = () => { setTitle(session.title || "新对话"); setEditing(true); };
    const cancel = () => { setTitle(session.title); setEditing(false); };
    const save = async () => {
        if (saving || !title.trim()) return;
        setSaving(true);
        if (await onRename(session.id, title.trim())) setEditing(false);
        setSaving(false);
    };

    const updatedText = formatTime(session.updatedAt);
    const displayTitle = session.title || "新对话";
    const snippet = session.snippet?.trim();
    const badgeLabels = session.agent
        ? ["Agent"]
        : (session.kinds?.length ? session.kinds.map((kind) => KIND_LABELS[kind]) : ["创作"]);

    return (
        <article
            onClick={open}
            className={cn(
                "group relative flex w-full min-w-0 cursor-pointer flex-col overflow-hidden rounded-2xl border bg-card text-card-foreground transition-all duration-200",
                selected
                    ? "border-foreground/50 ring-2 ring-foreground/20 shadow-sm"
                    : "border-border/75 shadow-[0_1px_2px_rgba(0,0,0,0.03)] hover:-translate-y-0.5 hover:border-foreground/20 hover:shadow-[0_10px_28px_rgba(0,0,0,0.06)] dark:hover:shadow-[0_12px_30px_rgba(0,0,0,0.32)]",
            )}
        >
            {/* 顶部视觉舞台：有生成图片时展示拼贴封面，否则呈现极简对话摘要卡片 */}
            <div className="relative aspect-[16/9] w-full overflow-hidden border-b border-border/60 bg-muted/35 bg-[radial-gradient(color-mix(in_srgb,currentColor_13%,transparent)_1px,transparent_1px)] [background-size:12px_12px]">
                {previewUrls.length > 0 ? (
                    <SessionImageCollage urls={previewUrls} title={displayTitle} />
                ) : (
                    <div className="flex h-full w-full flex-col justify-end p-3.5 pt-10">
                        <div className="rounded-xl border border-border/65 bg-background/80 p-3 shadow-xs backdrop-blur-xs">
                            <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                                <SessionKindIcon session={session} />
                                <span>{session.agent ? "Agent 对话摘要" : "创作提示词"}</span>
                            </div>
                            <p className="mt-1.5 line-clamp-2 text-xs leading-5 text-foreground/85">
                                {snippet || displayTitle}
                            </p>
                        </div>
                    </div>
                )}

                {/* 左上角悬浮/批量选择勾选按钮 */}
                <button
                    type="button"
                    role="checkbox"
                    aria-checked={selected}
                    aria-label={`选择${displayTitle}`}
                    onClick={(event) => {
                        event.stopPropagation();
                        onToggle(session.id, !selected);
                    }}
                    className={cn(
                        "absolute left-2.5 top-2.5 z-10 grid size-6 place-items-center rounded-full border backdrop-blur-md transition",
                        selected
                            ? "border-foreground bg-foreground text-background opacity-100 shadow-sm"
                            : selectMode
                                ? "border-border bg-background/85 text-transparent opacity-100 hover:border-foreground/50"
                                : "border-border/80 bg-background/80 text-transparent opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-90 hover:border-foreground/50",
                    )}
                >
                    <Check className="size-3.5" />
                </button>

                {/* 右上角模式与模态标签 */}
                <div className="pointer-events-none absolute right-2.5 top-2.5 z-10 flex flex-wrap justify-end gap-1">
                    {badgeLabels.slice(0, 2).map((label) => (
                        <span
                            key={label}
                            className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-background/85 px-2 py-0.5 text-[11px] font-medium text-foreground shadow-xs backdrop-blur-md"
                        >
                            {label === "Agent" ? <Bot className="size-3 text-primary" /> : null}
                            <span>{label}</span>
                        </span>
                    ))}
                </div>
            </div>

            {/* 底部标题、统计与悬停快捷操作 */}
            <div className="flex flex-1 flex-col justify-between gap-2.5 p-3.5">
                {editing ? (
                    <div className="flex items-center gap-1.5" onClick={(event) => event.stopPropagation()}>
                        <Input
                            aria-label="对话名称"
                            value={title}
                            autoFocus
                            className="h-8 text-sm"
                            onChange={(event) => setTitle(event.target.value)}
                            onKeyDown={(event) => {
                                if (event.key === "Enter" && !event.nativeEvent.isComposing) void save();
                                if (event.key === "Escape") cancel();
                            }}
                        />
                        <Button variant="ghost" size="icon-xs" disabled={saving || !title.trim()} onClick={() => void save()} aria-label="保存名称"><Check className="size-4" /></Button>
                        <Button variant="ghost" size="icon-xs" disabled={saving} onClick={cancel} aria-label="取消重命名"><X className="size-4" /></Button>
                    </div>
                ) : (
                    <div className="flex min-w-0 items-center gap-1.5">
                        <WorkStatusIndicator status={status} />
                        <h2 className="min-w-0 flex-1 truncate text-[15px] font-semibold tracking-tight text-foreground">{displayTitle}</h2>
                    </div>
                )}

                <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0 truncate text-xs text-muted-foreground">
                        <span className="tabular-nums">{`${session.count} 条记录`}</span>
                        {updatedText ? (
                            <>
                                <span className="mx-1.5 opacity-45">·</span>
                                <span className="tabular-nums">{`更新于 ${updatedText}`}</span>
                            </>
                        ) : null}
                    </div>

                    {!editing ? (
                        <div
                            className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity duration-150 group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100"
                            onClick={(event) => event.stopPropagation()}
                        >
                            <Button variant="ghost" size="icon-xs" onClick={startEditing} aria-label="重命名" title="重命名">
                                <Pencil className="size-3.5" />
                            </Button>
                            <Button variant="ghost" size="icon-xs" className="hover:text-destructive" onClick={() => onDelete(session)} aria-label="删除" title="删除对话">
                                <Trash2 className="size-3.5" />
                            </Button>
                        </div>
                    ) : null}
                </div>
            </div>
        </article>
    );
}

function SessionImageCollage({ urls, title }: { urls: readonly string[]; title: string }) {
    if (urls.length === 1) {
        return <img src={urls[0]} alt={title} loading="lazy" className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]" />;
    }
    if (urls.length === 2) {
        return (
            <div className="grid h-full w-full grid-cols-2 gap-0.5 bg-background/60">
                {urls.map((url, index) => (
                    <img key={url} src={url} alt={`${title} ${index + 1}`} loading="lazy" className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]" />
                ))}
            </div>
        );
    }
    return (
        <div className="grid h-full w-full grid-cols-[1.35fr_1fr] gap-0.5 bg-background/60">
            <img src={urls[0]} alt={`${title} 1`} loading="lazy" className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]" />
            <div className="grid h-full grid-rows-2 gap-0.5">
                <img src={urls[1]} alt={`${title} 2`} loading="lazy" className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]" />
                <img src={urls[2]} alt={`${title} 3`} loading="lazy" className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]" />
            </div>
        </div>
    );
}

function SessionKindIcon({ session }: { session: CreateSession }) {
    if (session.agent) return <Bot className="size-3.5 text-primary" />;
    if (session.kinds?.includes("video")) return <Video className="size-3.5 text-orange-500" />;
    if (session.kinds?.includes("audio")) return <Music2 className="size-3.5 text-purple-500" />;
    if (session.kinds?.includes("image")) return <ImageIcon className="size-3.5 text-emerald-500" />;
    return <MessageSquare className="size-3.5" />;
}

function formatTime(value: number) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "" : date.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
}
