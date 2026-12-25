import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import Pagination from "@rc-component/pagination";
import { ChevronLeft, ChevronRight, Copy, Ellipsis, Eye, FolderPlus, Inbox, LoaderCircle, RefreshCw, Search, WandSparkles, X } from "lucide-react";
import { Dialog } from "radix-ui";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";

import { PromptDetailDialog } from "@workbench/components/prompts/prompt-detail-dialog";
import { PromptImage } from "@workbench/components/prompts/prompt-image";
import { useCopyText } from "@workbench/hooks/use-copy-text";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { fetchSourcePrompts, refreshSource, type Prompt } from "@workbench/services/api/prompts";
import { savePromptAssets } from "@workbench/services/prompt-assets";
import { stagePromptRecreate } from "@workbench/services/prompt-recreate";
import { useConfigStore } from "@workbench/stores/use-config-store";
import type { PromptSource } from "@workbench/services/api/prompt-source-presets";
import "./prompt-source-content-modal.css";

const pageSize = 10;

export function PromptSourceContentModal({ source, open, signal, trigger, onClose }: { source: PromptSource; open: boolean; signal: AbortSignal; trigger: HTMLButtonElement; onClose: () => void }) {
    const navigate = useNavigate();
    const setConfigDialogOpen = useConfigStore((state) => state.setConfigDialogOpen);
    const [items, setItems] = useState<Prompt[]>([]);
    const [query, setQuery] = useState("");
    const [page, setPage] = useState(1);
    const listRef = useRef<HTMLDivElement>(null);
    const [loading, setLoading] = useState(false);
    const [detail, setDetail] = useState<{ prompt: Prompt; container: HTMLElement | null } | null>(null);
    const copyText = useCopyText();
    const activeView = useRef<AbortSignal | null>(null);
    const reading = useRef<AbortSignal | null>(null);
    const [saving, setSaving] = useState<string[]>([]);

    const load = useCallback(async (force: boolean) => {
        const view = activeView.current;
        if (!view || view.aborted || reading.current === view) return;
        reading.current = view;
        setLoading(true);
        try {
            if (force) await refreshSource(source.id);
            if (view.aborted) return;
            const next = await fetchSourcePrompts(source.id);
            if (!view.aborted) {
                setItems(next);
                setPage((current) => Math.max(1, Math.min(current, Math.ceil(next.length / pageSize))));
            }
        } catch (error) {
            if (!view.aborted) {
                console.error("[prompts] read source content", error);
                toast.error("拉取提示词失败，请重试。", workbenchMessageOptions.error);
            }
        } finally {
            if (reading.current === view) reading.current = null;
            if (!view.aborted) setLoading(false);
        }
    }, [source]);

    useLayoutEffect(() => {
        setDetail(null);
        setSaving([]);
        setItems([]);
        setQuery("");
        setPage(1);
        if (!open) return;
        const controller = new AbortController();
        activeView.current = AbortSignal.any([signal, controller.signal]);
        void load(false);
        return () => controller.abort();
    }, [open, signal, load]);

    const keyword = query.trim().toLowerCase();
    const filtered = useMemo(() => {
        if (!keyword) return items;
        return items.filter((item) =>
            [item.title, item.prompt, ...item.tags].join(" ").toLowerCase().includes(keyword),
        );
    }, [items, keyword]);
    const pageItems = filtered.slice((page - 1) * pageSize, page * pageSize);
    const rangeStart = filtered.length ? (page - 1) * pageSize + 1 : 0;
    const rangeEnd = Math.min(page * pageSize, filtered.length);

    const copyPrompt = (text: string) => {
        const view = activeView.current;
        if (view) void copyText(text, "提示词已复制", view);
    };

    const recreatePrompt = (item: Prompt) => {
        setDetail(null);
        onClose();
        setConfigDialogOpen(false);
        stagePromptRecreate(item);
        navigate("/create");
    };

    const openDetail = (item: Prompt, target: HTMLElement) => {
        setDetail({ prompt: item, container: target.closest<HTMLElement>('[role="dialog"]') });
    };

    const saveAsset = async (item: Prompt) => {
        const view = activeView.current;
        if (!view || view.aborted || item.sourceId !== source.id) return;
        setSaving((current) => [...current, item.id]);
        try {
            const result = await savePromptAssets(item, view);
            if (view.aborted) return;
            if (result.imageFailed) toast.warning("文本已加入，封面图片暂时无法保存。", workbenchMessageOptions.warning);
            else toast.success("已加入我的资产", workbenchMessageOptions.success);
        } catch (error) {
            console.error("[prompts] save source asset", error);
            if (!view.aborted) toast.error("暂时无法保存素材，请重试。", workbenchMessageOptions.error);
        } finally {
            if (!view.aborted) setSaving((current) => current.filter((id) => id !== item.id));
        }
    };

    return (
        <>
            <Dialog.Root open={open} onOpenChange={(next) => {
                if (next) return;
                if (detail) setDetail(null);
                else onClose();
            }}>
                <Dialog.Portal container={trigger.closest<HTMLElement>('[role="dialog"]')}>
                    <Dialog.Overlay className="prompt-content-overlay fixed inset-0 z-[1100] flex items-center justify-center bg-black/45 p-3 backdrop-blur-[2px] sm:p-6">
                        <Dialog.Content className="prompt-content workbench-dialog settings-network generation-workspace-controls relative flex max-h-[84dvh] w-full max-w-[920px] flex-col overflow-hidden rounded-2xl border border-border bg-(--workbench-elevated-panel) shadow-2xl outline-none"
                            onEscapeKeyDown={(event) => event.stopPropagation()} onCloseAutoFocus={(event) => {
                                event.preventDefault();
                                if (!signal.aborted && trigger.isConnected && (document.activeElement === document.body || event.currentTarget instanceof HTMLElement && event.currentTarget.contains(document.activeElement))) trigger.focus({ preventScroll: true });
                            }}>
                            <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-4">
                                <div className="min-w-0">
                                    <div className="flex flex-wrap items-center gap-2">
                                        <Dialog.Title className="truncate text-base font-semibold">{source.name}</Dialog.Title>
                                        <span className="inline-flex h-5 items-center rounded-full bg-muted px-2 text-[11px] font-medium text-muted-foreground tabular-nums">
                                            {keyword ? `${filtered.length} / ${items.length} 条` : `${items.length} 条`}
                                        </span>
                                    </div>
                                    <Dialog.Description className="mt-0.5 text-xs text-muted-foreground">点击任意条目或封面可查看完整提示词与预览</Dialog.Description>
                                </div>
                                <div className="flex shrink-0 items-center gap-2">
                                    <Button type="button" size="sm" variant="outline" className="h-8 rounded-lg px-2.5 text-xs" aria-disabled={loading} aria-busy={loading} onClick={() => void load(true)}>
                                        {loading ? <LoaderCircle aria-hidden className="size-3.5 animate-spin" /> : <RefreshCw aria-hidden className="size-3.5" />}立即更新
                                    </Button>
                                    <Dialog.Close aria-label="关闭" className="grid size-8 cursor-pointer place-items-center rounded-lg text-muted-foreground transition hover:bg-muted hover:text-foreground">
                                        <X aria-hidden className="size-4" />
                                    </Dialog.Close>
                                </div>
                            </header>

                            {items.length > 0 && (
                                <div className="shrink-0 border-b border-border/70 px-5 py-2.5">
                                    <div className="relative">
                                        <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                                        <Input
                                            aria-label="搜索提示词"
                                            value={query}
                                            placeholder="搜索标题、提示词或标签…"
                                            className="h-8 rounded-lg pl-8 pr-8 text-xs"
                                            onChange={(event) => { setQuery(event.target.value); setPage(1); }}
                                        />
                                        {query && (
                                            <button type="button" aria-label="清空搜索" className="absolute right-2 top-1/2 grid size-5 -translate-y-1/2 cursor-pointer place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground" onClick={() => { setQuery(""); setPage(1); }}>
                                                <X className="size-3" />
                                            </button>
                                        )}
                                    </div>
                                </div>
                            )}

                            <div ref={listRef} className="thin-scrollbar relative min-h-0 flex-1 overflow-y-auto px-3 py-2" aria-busy={loading}>
                                {pageItems.length > 0 ? (
                                    <div className="divide-y divide-border/60">
                                        {pageItems.map((item) => {
                                            const isSaving = saving.includes(item.id);
                                            return (
                                                <article key={item.id} className="group flex flex-col gap-2.5 rounded-xl px-2.5 py-3 transition-colors hover:bg-muted/45 sm:flex-row sm:items-center sm:gap-3.5">
                                                    <div className="flex min-w-0 flex-1 items-start gap-3 sm:items-center">
                                                        <button
                                                            type="button"
                                                            aria-label={`查看「${item.title}」详情`}
                                                            className="shrink-0 cursor-pointer overflow-hidden rounded-xl border border-border/70 bg-muted/40 transition hover:opacity-90"
                                                            onClick={(event) => openDetail(item, event.currentTarget)}
                                                        >
                                                            <PromptImage url={item.coverUrl} alt="" className="size-14" lazy />
                                                        </button>
                                                        <div className="min-w-0 flex-1 space-y-1">
                                                            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                                                <button
                                                                    type="button"
                                                                    className="max-w-full cursor-pointer truncate text-left text-sm font-semibold hover:underline"
                                                                    onClick={(event) => openDetail(item, event.currentTarget)}
                                                                >
                                                                    {item.title}
                                                                </button>
                                                                {item.tags.slice(0, 3).map((tag) => (
                                                                    <span key={tag} className="inline-flex h-5 shrink-0 items-center rounded-full bg-muted px-2 text-[11px] text-muted-foreground">
                                                                        {tag}
                                                                    </span>
                                                                ))}
                                                            </div>
                                                            <p className="line-clamp-2 whitespace-normal break-words text-xs leading-5 text-muted-foreground">{item.prompt}</p>
                                                        </div>
                                                    </div>
                                                    <div className="flex shrink-0 items-center gap-1 pl-[68px] sm:pl-0">
                                                        <Button type="button" size="sm" variant="outline" className="h-8 rounded-lg px-2.5 text-xs" onClick={() => recreatePrompt(item)}>
                                                            <WandSparkles aria-hidden className="size-3.5" />做同款
                                                        </Button>
                                                        <Button type="button" size="icon-sm" variant="ghost" className="size-8 rounded-lg text-muted-foreground hover:text-foreground" title="复制提示词" aria-label="复制" onClick={() => copyPrompt(item.prompt)}>
                                                            <Copy aria-hidden className="size-3.5" />
                                                        </Button>
                                                        <Button type="button" size="icon-sm" variant="ghost" className="size-8 rounded-lg text-muted-foreground hover:text-foreground" title="加入我的资产" aria-label="加入我的资产" aria-disabled={isSaving} aria-busy={isSaving} onClick={() => void saveAsset(item)}>
                                                            {isSaving ? <LoaderCircle aria-hidden className="size-3.5 animate-spin" /> : <FolderPlus aria-hidden className="size-3.5" />}
                                                        </Button>
                                                        <Button type="button" size="icon-sm" variant="ghost" className="size-8 rounded-lg text-muted-foreground hover:text-foreground" title="查看详情" aria-label="详情" onClick={(event) => openDetail(item, event.currentTarget)}>
                                                            <Eye aria-hidden className="size-3.5" />
                                                        </Button>
                                                    </div>
                                                </article>
                                            );
                                        })}
                                    </div>
                                ) : (
                                    <div className="grid min-h-40 place-content-center justify-items-center gap-2 text-xs text-muted-foreground">
                                        <Inbox aria-hidden className="size-9 opacity-55" />
                                        <span>{keyword ? "没有匹配的提示词" : "暂无提示词"}</span>
                                    </div>
                                )}
                                {loading && <div className="absolute inset-0 grid place-items-center bg-background/60 backdrop-blur-[1px]" role="status" aria-label="正在拉取提示词"><LoaderCircle aria-hidden className="size-5 animate-spin" /></div>}
                            </div>

                            {filtered.length > 0 && (
                                <footer className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border px-5 py-3">
                                    <span className="text-xs text-muted-foreground tabular-nums">第 {rangeStart}–{rangeEnd} 条，共 {filtered.length} 条</span>
                                    <nav aria-label="提示词内容分页">
                                        <Pagination prefixCls="prompt-content-pages" current={page} pageSize={pageSize} total={filtered.length} showSizeChanger={false}
                                            onChange={(next) => { setPage(next); listRef.current?.scrollTo({ top: 0 }); }}
                                            prevIcon={<button type="button" tabIndex={-1} aria-label="上一页"><ChevronLeft /></button>}
                                            nextIcon={<button type="button" tabIndex={-1} aria-label="下一页"><ChevronRight /></button>}
                                            jumpPrevIcon={<Ellipsis />} jumpNextIcon={<Ellipsis />} />
                                    </nav>
                                </footer>
                            )}
                        </Dialog.Content>
                    </Dialog.Overlay>
                </Dialog.Portal>
            </Dialog.Root>
            <PromptDetailDialog container={detail?.container} prompt={detail?.prompt ?? null} onClose={() => setDetail(null)} onCopy={copyPrompt} onSaveAsset={saveAsset} onRecreate={recreatePrompt} />
        </>
    );
}
