import { Copy, FolderPlus, WandSparkles } from "lucide-react";

import type { Prompt } from "@workbench/services/api/prompts";
import { PromptImage } from "./prompt-image";

type PromptCardProps = {
    item: Prompt;
    onOpen: () => void;
    onCopy: () => void;
    onSave?: () => void;
    onRecreate?: () => void;
    compact?: boolean;
};

export function PromptCard({ item, onOpen, onCopy, onSave, onRecreate, compact = false }: PromptCardProps) {
    if (!compact) return (
        <article className="prompt-card group relative overflow-hidden">
            <button type="button" aria-label={item.title} className="block w-full cursor-pointer overflow-hidden text-left" onClick={onOpen}>
                <PromptImage url={item.coverUrl} alt="" imageClassName="transition-transform duration-300 group-hover:scale-[1.025]" lazy fallbackTitle={item.title} />
            </button>
            <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col gap-2.5 bg-gradient-to-t from-black/80 via-black/45 to-transparent p-3.5 pt-12 opacity-0 transition-opacity duration-200 group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100">
                <h2 className="m-0 line-clamp-2 text-sm font-semibold leading-snug text-white drop-shadow-xs">{item.title}</h2>
                <div className="pointer-events-auto flex flex-wrap gap-1.5">
                    {onRecreate ? (
                        <button
                            type="button"
                            className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-full bg-white px-2.5 text-xs font-medium text-neutral-900 shadow-xs transition hover:bg-white/90"
                            onClick={onRecreate}
                        >
                            <WandSparkles className="size-3.5" />做同款
                        </button>
                    ) : null}
                    <button
                        type="button"
                        className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-full bg-white/18 px-2.5 text-xs font-medium text-white backdrop-blur-md transition hover:bg-white/30"
                        onClick={onCopy}
                    >
                        <Copy className="size-3.5" />复制
                    </button>
                    {onSave ? (
                        <button
                            type="button"
                            className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-full bg-white/18 px-2.5 text-xs font-medium text-white backdrop-blur-md transition hover:bg-white/30"
                            onClick={onSave}
                        >
                            <FolderPlus className="size-3.5" />加入资产
                        </button>
                    ) : null}
                </div>
            </div>
        </article>
    );
    return (
        <article className="prompt-card group cursor-pointer overflow-hidden transition-transform duration-200 hover:-translate-y-0.5">
            <button type="button" aria-label={item.title} className="prompt-card-cover block cursor-pointer text-left" onClick={onOpen}>
                <PromptImage url={item.coverUrl} alt="" className="aspect-square w-full" imageClassName="transition-transform duration-300 group-hover:scale-[1.03]" lazy />
            </button>
            <button type="button" className="block w-full cursor-pointer text-left" onClick={onOpen}>
                <div className="px-3 py-2.5"><h2 className="m-0 line-clamp-1 text-sm font-medium text-foreground">{item.title}</h2></div>
            </button>
        </article>
    );
}
