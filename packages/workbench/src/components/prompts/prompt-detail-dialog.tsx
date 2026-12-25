import { Copy, FolderPlus, WandSparkles, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Dialog } from "radix-ui";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { cn } from "@infinite-canvas/plugin-sdk/ui/utils";

import { formatPromptDate, type Prompt } from "@workbench/services/api/prompts";
import { PromptImage } from "./prompt-image";

type PromptDetailDialogProps = {
    prompt: Prompt | null;
    onClose: () => void;
    onCopy: (prompt: string) => void;
    onSaveAsset?: (prompt: Prompt) => void;
    onRecreate?: (prompt: Prompt) => void;
    recreateLabel?: string;
    container?: HTMLElement | null;
};

export function PromptDetailDialog({ prompt: selected, onClose, onCopy, onSaveAsset, onRecreate, recreateLabel = "做同款", container: parent }: PromptDetailDialogProps) {
    const [closing, setClosing] = useState<{ prompt: Prompt; container?: HTMLElement | null } | null>(null);
    const [activeUrl, setActiveUrl] = useState("");
    const prompt = selected ?? closing?.prompt;
    const container = selected ? parent : closing?.container;
    const trigger = useRef<HTMLElement | null>(null);
    const scrollTop = useRef(0);
    const restoreScroll = useCallback((element: HTMLDivElement | null) => {
        if (element) element.scrollTop = scrollTop.current;
    }, []);
    const layer = { zIndex: container ? 1200 : 1000 };

    // 切换提示词时重置预览图为封面图并回到顶部。
    useEffect(() => {
        setActiveUrl(selected?.coverUrl || selected?.referenceImageUrls[0] || "");
        scrollTop.current = 0;
    }, [selected]);

    const gallery = prompt
        ? Array.from(new Set([prompt.coverUrl, ...prompt.referenceImageUrls].filter(Boolean)))
        : [];
    const currentImage = gallery.includes(activeUrl) ? activeUrl : gallery[0] || "";
    const hasMedia = gallery.length > 0;

    return (
        <Dialog.Root open={Boolean(selected)} onOpenChange={(open) => {
            if (open || !selected) return;
            setClosing({ prompt: selected, container: parent });
            onClose();
        }}>
            {prompt && <Dialog.Portal container={container}>
                <Dialog.Overlay className="fixed inset-0 bg-black/45 backdrop-blur-[2px] duration-300 motion-safe:data-open:animate-in motion-safe:data-open:fade-in-0 motion-safe:data-closed:animate-out motion-safe:data-closed:fade-out-0" style={layer} />
                <Dialog.Content aria-describedby={undefined} style={layer}
                    className={cn(
                        "workbench-dialog prompt-detail fixed top-1/2 left-1/2 w-[calc(100%_-_24px)] max-h-[min(640px,84dvh)] -translate-x-1/2 -translate-y-1/2 overflow-hidden rounded-2xl border border-(--prompt-card-border) bg-(--workbench-elevated-panel) p-0 text-(--workbench-elevated-text) outline-none duration-300 motion-safe:data-open:animate-in motion-safe:data-open:fade-in-0 motion-safe:data-open:zoom-in-95 motion-safe:data-closed:animate-out motion-safe:data-closed:fade-out-0 motion-safe:data-closed:zoom-out-95",
                        hasMedia ? "max-w-[920px]" : "max-w-[600px]",
                    )}
                    onOpenAutoFocus={() => {
                        trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
                    }}
                    onEscapeKeyDown={(event) => event.stopPropagation()}
                    onCloseAutoFocus={(event) => {
                        event.preventDefault();
                        setClosing(null);
                        if (trigger.current?.isConnected && (document.activeElement === document.body || document.activeElement === container || event.currentTarget instanceof HTMLElement && event.currentTarget.contains(document.activeElement))) {
                            trigger.current.focus({ preventScroll: true });
                        }
                    }}>
                    <Dialog.Close aria-label="关闭" className="absolute right-3.5 top-3.5 z-10 grid size-8 cursor-pointer place-items-center rounded-full text-current/55 transition hover:bg-muted hover:text-current">
                        <X aria-hidden className="size-4" />
                    </Dialog.Close>

                    <div className={cn(
                        "flex max-h-[min(640px,84dvh)] min-h-0 flex-col overflow-hidden",
                        hasMedia && "md:grid md:grid-cols-[minmax(0,1fr)_minmax(340px,1.05fr)] md:grid-rows-[minmax(0,1fr)]",
                    )}>
                        {hasMedia && (
                            <div className="flex shrink-0 flex-col justify-center gap-3 border-b border-(--prompt-card-border) bg-muted/45 p-4 md:max-h-[min(640px,84dvh)] md:min-h-0 md:border-r md:border-b-0 md:p-5">
                                <div className="flex min-h-0 items-center justify-center">
                                    <PromptImage
                                        url={currentImage}
                                        alt={prompt.title}
                                        className="flex min-h-[180px] max-h-[34dvh] w-full items-center justify-center rounded-xl md:min-h-[260px] md:max-h-[calc(min(640px,84dvh)-104px)]"
                                        imageClassName="h-auto max-h-[34dvh] w-auto max-w-full rounded-xl object-contain md:max-h-[calc(min(640px,84dvh)-104px)]"
                                    />
                                </div>
                                {gallery.length > 1 && (
                                    <div className="flex shrink-0 items-center justify-center gap-2 overflow-x-auto pb-0.5">
                                        {gallery.slice(0, 8).map((url, index) => {
                                            const active = url === currentImage;
                                            return (
                                                <button
                                                    key={url}
                                                    type="button"
                                                    aria-label={`查看第 ${index + 1} 张图片`}
                                                    aria-pressed={active}
                                                    className={cn(
                                                        "size-12 shrink-0 cursor-pointer overflow-hidden rounded-lg border p-0.5 transition",
                                                        active ? "border-foreground ring-1 ring-foreground/25" : "border-transparent opacity-65 hover:opacity-100",
                                                    )}
                                                    onClick={() => setActiveUrl(url)}
                                                >
                                                    <PromptImage url={url} alt="" className="size-full rounded-[6px]" lazy />
                                                </button>
                                            );
                                        })}
                                    </div>
                                )}
                            </div>
                        )}

                        <div className="flex min-h-0 max-h-[min(640px,84dvh)] flex-1 flex-col overflow-hidden p-5 md:p-6">
                            <div className="shrink-0 pr-8">
                                <Dialog.Title className="text-lg font-semibold leading-snug tracking-tight">{prompt.title}</Dialog.Title>
                                {prompt.tags.length > 0 && (
                                    <div className="mt-2.5 flex flex-wrap gap-1.5">
                                        {prompt.tags.map((tag) => <span key={tag} className="prompt-detail-tag">{tag}</span>)}
                                    </div>
                                )}
                            </div>

                            <div
                                ref={restoreScroll}
                                onScroll={(event) => { scrollTop.current = event.currentTarget.scrollTop; }}
                                role="region"
                                aria-label="提示词内容"
                                tabIndex={0}
                                className="thin-scrollbar mt-4 min-h-0 min-w-0 flex-1 space-y-3.5 overflow-y-auto pr-1"
                            >
                                {prompt.description && (
                                    <p className="text-sm leading-6 text-muted-foreground">{prompt.description}</p>
                                )}
                                {prompt.preview && (
                                    <pre className="whitespace-pre-wrap break-words rounded-xl border border-(--prompt-card-border) bg-muted/40 p-3 text-xs leading-5 text-muted-foreground">{prompt.preview}</pre>
                                )}
                                <div className="rounded-xl border border-(--prompt-card-border) bg-muted/35 p-3.5">
                                    <div className="mb-2 flex items-center justify-between gap-2">
                                        <span className="text-xs font-medium text-muted-foreground">提示词</span>
                                        <button
                                            type="button"
                                            aria-label="复制提示词"
                                            className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 text-xs text-muted-foreground transition hover:bg-muted hover:text-foreground"
                                            onClick={() => onCopy(prompt.prompt)}
                                        >
                                            <Copy className="size-3.5" />复制
                                        </button>
                                    </div>
                                    <p className="whitespace-pre-wrap break-words text-sm leading-7 text-foreground/90">{prompt.prompt}</p>
                                </div>
                                {(prompt.createdAt || prompt.updatedAt) && (
                                    <div className="text-xs text-muted-foreground">
                                        {prompt.createdAt && `创建：${formatPromptDate(prompt.createdAt)}`}
                                        {prompt.createdAt && prompt.updatedAt && " · "}
                                        {prompt.updatedAt && `更新：${formatPromptDate(prompt.updatedAt)}`}
                                    </div>
                                )}
                            </div>

                            <div className="mt-4 flex shrink-0 flex-wrap items-center gap-2 border-t border-(--prompt-card-border) pt-4">
                                {onRecreate && (
                                    <Button size="sm" type="button" onClick={() => onRecreate(prompt)}>
                                        <WandSparkles className="size-4" />{recreateLabel}
                                    </Button>
                                )}
                                <Button size="sm" type="button" variant={onRecreate ? "outline" : "default"} onClick={() => onCopy(prompt.prompt)}>
                                    <Copy className="size-4" />复制提示词
                                </Button>
                                {onSaveAsset && (
                                    <Button type="button" size="sm" variant="outline" onClick={() => onSaveAsset(prompt)}>
                                        <FolderPlus className="size-4" />加入我的资产
                                    </Button>
                                )}
                            </div>
                        </div>
                    </div>
                </Dialog.Content>
            </Dialog.Portal>}
        </Dialog.Root>
    );
}
