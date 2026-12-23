import { type UIEvent, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { SlidersHorizontal } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";

import { PromptMasonry } from "@workbench/components/prompts/prompt-masonry";
import { FilterGroup, PromptLoading, PromptSearch } from "@workbench/components/prompts/prompt-list-controls";
import { ListEmpty } from "@workbench/components/ui/list-empty";
import { usePromptList } from "@workbench/components/prompts/use-prompt-list";
import { PromptDetailDialog } from "@workbench/components/prompts/prompt-detail-dialog";
import { useCopyText } from "@workbench/hooks/use-copy-text";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { ALL_PROMPTS_OPTION, type Prompt } from "@workbench/services/api/prompts";
import { savePromptAssets } from "@workbench/services/prompt-assets";
import { stagePromptRecreate } from "@workbench/services/prompt-recreate";
import { useConfigStore } from "@workbench/stores/use-config-store";

export default function PromptsPage() {
    const navigate = useNavigate();
    const [titleKeyword, setTitleKeyword] = useState("");
    const [selectedCategory, setSelectedCategory] = useState(ALL_PROMPTS_OPTION);
    const [selectedPrompt, setSelectedPrompt] = useState<Prompt | null>(null);
    const copyText = useCopyText();
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const { query, items: promptItems, categories: promptCategoryOptions, total: totalPrompts } = usePromptList({ keyword: titleKeyword, category: selectedCategory });

    useEffect(() => {
        if (query.isError) {
            console.error("[提示词] 读取列表失败", query.error);
            toast.error("获取提示词失败", workbenchMessageOptions.error);
        }
    }, [query.error, query.isError]);

    const savePromptAsset = async (item: Prompt) => {
        try {
            const result = await savePromptAssets(item);
            if (result.imageFailed) toast.warning("文本已加入，封面图片暂时无法保存。", workbenchMessageOptions.warning);
            else toast.success("已加入我的资产", workbenchMessageOptions.success);
        } catch (error) {
            console.error("[提示词] 加入资产失败", error);
            toast.error("暂时无法保存素材，请重试。", workbenchMessageOptions.error);
        }
    };

    const recreatePrompt = (item: Prompt) => {
        setSelectedPrompt(null);
        stagePromptRecreate(item);
        navigate("/create");
    };

    const handleListScroll = (event: UIEvent<HTMLDivElement>) => {
        const target = event.currentTarget;
        if (query.hasNextPage && !query.isFetchingNextPage && target.scrollTop + target.clientHeight >= target.scrollHeight - 160) void query.fetchNextPage();
    };

    return (
        <div className="flex h-full flex-col overflow-hidden bg-background text-foreground">
            <main
                className="thin-scrollbar min-h-0 flex-1 overflow-y-auto bg-background bg-[radial-gradient(#e5e7eb_1px,transparent_1px)] px-4 py-6 [background-size:16px_16px] sm:px-6 lg:px-8 lg:py-8 dark:bg-[radial-gradient(rgba(245,245,244,.14)_1px,transparent_1px)]"
                onScroll={handleListScroll}
            >
                <div className="mx-auto w-full max-w-[1440px] space-y-5">
                    <header className="space-y-4 border-b border-border/70 pb-5">
                        <div className="flex flex-wrap items-end justify-between gap-3">
                            <div className="min-w-0 space-y-1">
                                <div className="flex flex-wrap items-baseline gap-2.5">
                                    <h1 className="m-0 text-2xl font-semibold tracking-tight text-foreground">提示词中心</h1>
                                    <span className="text-xs tabular-nums text-muted-foreground">{`共 ${totalPrompts} 条`}</span>
                                </div>
                                <p className="m-0 text-xs text-muted-foreground">浏览灵感提示词，一键做同款、复制或保存到我的资产库</p>
                            </div>
                            <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
                                <PromptSearch
                                    value={titleKeyword}
                                    onChange={setTitleKeyword}
                                    placeholder="搜索标题、内容或标签"
                                    className="w-full flex-1 sm:w-72 sm:flex-none md:w-80"
                                />
                                <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    className="h-9 shrink-0 rounded-[10px] px-3 text-xs"
                                    onClick={() => openConfigDialog(false, "builtin:prompt-sources")}
                                >
                                    <SlidersHorizontal aria-hidden className="size-3.5" />
                                    来源管理
                                </Button>
                            </div>
                        </div>

                        {promptCategoryOptions.length > 1 && (
                            <FilterGroup
                                label="分类"
                                hideLabel
                                options={promptCategoryOptions}
                                selected={[selectedCategory]}
                                onChange={setSelectedCategory}
                            />
                        )}
                    </header>

                    <section className="min-w-0">
                        {query.isLoading ? (
                            <PromptLoading className="h-60" />
                        ) : (
                            <>
                                <PromptMasonry
                                    items={promptItems}
                                    onOpen={setSelectedPrompt}
                                    onCopy={(item) => copyText(item.prompt, "提示词已复制")}
                                    onSave={(item) => void savePromptAsset(item)}
                                    onRecreate={recreatePrompt}
                                />
                                {!promptItems.length && <ListEmpty className="py-20" text="没有找到匹配的提示词" />}
                            </>
                        )}
                        {(query.isFetchingNextPage || query.hasNextPage || promptItems.length > 0) && (
                            <div className="flex items-center justify-center gap-3 py-6 text-xs text-muted-foreground">
                                <span className="h-px w-10 bg-border/70" aria-hidden />
                                <span>
                                    {query.isFetchingNextPage
                                        ? "加载中…"
                                        : query.hasNextPage
                                            ? "继续向下滚动加载更多"
                                            : `已显示全部 ${promptItems.length} 条`}
                                </span>
                                <span className="h-px w-10 bg-border/70" aria-hidden />
                            </div>
                        )}
                    </section>
                </div>
            </main>

            <PromptDetailDialog
                prompt={selectedPrompt}
                onClose={() => setSelectedPrompt(null)}
                onCopy={(prompt) => copyText(prompt, "提示词已复制")}
                onSaveAsset={savePromptAsset}
                onRecreate={recreatePrompt}
            />
        </div>
    );
}
