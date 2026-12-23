import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Dialog } from "radix-ui";
import { ListChecks, Plus, Search, Trash2, X } from "lucide-react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@infinite-canvas/plugin-sdk/ui/select";
import { cn } from "@infinite-canvas/plugin-sdk/ui/utils";
import { toast } from "sonner";
import { ListEmpty } from "@workbench/components/ui/list-empty";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { useCreateSessionStore } from "@workbench/stores/use-create-session-store";
import { useCreateAgentEnabled } from "@workbench/hooks/use-mobile-web";
import { SessionCard } from "./components/session-card";

type HistoryFilter = "all" | "agent" | "direct";
type HistorySort = "updated" | "count" | "name";

export default function CreateHistoryPage() {
    const navigate = useNavigate();
    const canUseAgent = useCreateAgentEnabled();
    const allSessions = useCreateSessionStore((state) => state.sessions);
    const sessions = useMemo(
        () => (canUseAgent ? allSessions : allSessions.filter((session) => !session.agent)),
        [allSessions, canUseAgent],
    );
    const hydrated = useCreateSessionStore((state) => state.hydrated);
    const renameSession = useCreateSessionStore((state) => state.renameSession);
    const removeSessions = useCreateSessionStore((state) => state.removeSessions);

    const [keyword, setKeyword] = useState("");
    const [modeFilter, setModeFilter] = useState<HistoryFilter>("all");
    const [sort, setSort] = useState<HistorySort>("updated");
    const [selectMode, setSelectMode] = useState(false);
    const [selectedIds, setSelectedIds] = useState<string[]>([]);
    const [deleteIds, setDeleteIds] = useState<string[]>([]);
    const [removing, setRemoving] = useState(false);

    const hasAgentSessions = useMemo(() => sessions.some((session) => session.agent), [sessions]);
    const hasDirectSessions = useMemo(() => sessions.some((session) => !session.agent), [sessions]);
    const showModeTabs = canUseAgent && hasAgentSessions && hasDirectSessions;

    const visibleSessions = useMemo(() => {
        const query = keyword.trim().toLowerCase();
        const filtered = sessions.filter((session) => {
            if (modeFilter === "agent" && !session.agent) return false;
            if (modeFilter === "direct" && session.agent) return false;
            if (!query) return true;
            return [session.title, session.snippet].filter(Boolean).join(" ").toLowerCase().includes(query);
        });
        return [...filtered].sort((left, right) => {
            if (sort === "name") return (left.title || "").localeCompare(right.title || "", "zh-CN");
            if (sort === "count") return right.count - left.count || right.updatedAt - left.updatedAt;
            return right.updatedAt - left.updatedAt;
        });
    }, [keyword, modeFilter, sessions, sort]);

    const selectedSet = new Set(selectedIds);
    const visibleSelectedIds = visibleSessions.filter((session) => selectedSet.has(session.id)).map((session) => session.id);
    const allVisibleSelected = visibleSessions.length > 0 && visibleSelectedIds.length === visibleSessions.length;
    const showBatchBar = selectMode || visibleSelectedIds.length > 0;
    const target = sessions.find((session) => session.id === deleteIds[0]);

    useEffect(() => { void useCreateSessionStore.getState().load(); }, []);

    const rename = async (id: string, title: string) => {
        try {
            await renameSession(id, title);
            toast.success("对话已重命名", workbenchMessageOptions.success);
            return true;
        } catch (error) {
            console.error("[create-history] rename", error);
            toast.error("对话未能重命名，请重试。", workbenchMessageOptions.error);
            return false;
        }
    };
    const toggleSelected = (id: string, selected: boolean) => setSelectedIds((current) => selected ? [...new Set([...current, id])] : current.filter((item) => item !== id));
    const exitSelectMode = () => {
        setSelectMode(false);
        setSelectedIds([]);
    };
    const toggleSelectAll = () => {
        setSelectedIds(allVisibleSelected ? [] : visibleSessions.map((session) => session.id));
    };
    const closeDelete = () => { if (!removing) setDeleteIds([]); };
    const confirmRemove = async () => {
        if (!deleteIds.length || removing) return;
        const ids = deleteIds;
        setRemoving(true);
        try {
            await removeSessions(ids);
            setSelectedIds((current) => current.filter((id) => !ids.includes(id)));
            setDeleteIds([]);
            toast.success(ids.length > 1 ? `已删除 ${ids.length} 条对话` : "对话已删除", workbenchMessageOptions.success);
        } catch (error) {
            console.error("[create-history] remove", error);
            toast.error("部分对话未能删除，请重试。", workbenchMessageOptions.error);
        } finally {
            setRemoving(false);
        }
    };

    return (
        <main className="thin-scrollbar h-full overflow-x-hidden overflow-y-auto bg-background bg-[radial-gradient(#e5e7eb_1px,transparent_1px)] [background-size:16px_16px] text-foreground dark:bg-[radial-gradient(rgba(245,245,244,.14)_1px,transparent_1px)]">
            <div className="mx-auto flex w-full max-w-[1440px] flex-col gap-6 px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
                {/* 两段式页头：与画布库、资产页、提示词中心保持一致 */}
                <header className="space-y-4 border-b border-border/70 pb-5">
                    <div className="flex flex-wrap items-end justify-between gap-3">
                        <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-baseline gap-2.5">
                                <h1 className="m-0 text-2xl font-semibold tracking-tight text-foreground">对话历史</h1>
                                {hydrated ? <span className="text-xs tabular-nums text-muted-foreground">{`共 ${sessions.length} 条对话`}</span> : null}
                            </div>
                            <p className="m-0 text-xs text-muted-foreground">回顾与继续创作对话，支持检索标题摘要和批量整理</p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                            {sessions.length > 0 ? (
                                <Button
                                    type="button"
                                    size="sm"
                                    variant={showBatchBar ? "secondary" : "outline"}
                                    className="h-9 rounded-[10px] px-3 text-xs"
                                    onClick={() => (showBatchBar ? exitSelectMode() : setSelectMode(true))}
                                >
                                    <ListChecks className="size-3.5" />
                                    {showBatchBar ? "退出选择" : "批量管理"}
                                </Button>
                            ) : null}
                            <Button
                                type="button"
                                size="sm"
                                className="h-9 rounded-[10px] px-3.5 text-xs"
                                onClick={() => navigate("/create")}
                            >
                                <Plus className="size-3.5" />新建对话
                            </Button>
                        </div>
                    </div>

                    {hydrated && sessions.length > 0 ? (
                        <div className="flex flex-wrap items-center justify-between gap-2.5">
                            <div className="relative w-full sm:w-72 md:w-80">
                                <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                                <input
                                    type="search"
                                    value={keyword}
                                    onChange={(event) => setKeyword(event.target.value)}
                                    placeholder="搜索对话标题或内容摘要"
                                    aria-label="搜索对话标题或内容摘要"
                                    className="h-9 w-full rounded-[10px] border border-border/80 bg-card/85 pl-8 pr-8 text-xs text-foreground outline-none transition placeholder:text-muted-foreground/75 focus:border-foreground/35 focus:bg-card"
                                />
                                {keyword ? (
                                    <button
                                        type="button"
                                        aria-label="清空搜索"
                                        onClick={() => setKeyword("")}
                                        className="absolute right-2 top-1/2 grid size-5 -translate-y-1/2 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                                    >
                                        <X className="size-3.5" />
                                    </button>
                                ) : null}
                            </div>

                            <div className="flex flex-wrap items-center gap-2">
                                {showModeTabs ? (
                                    <div className="inline-flex items-center rounded-[10px] border border-border/75 bg-card/70 p-0.5 text-xs">
                                        {([
                                            ["all", "全部"],
                                            ["agent", "Agent 对话"],
                                            ["direct", "直接生成"],
                                        ] as const).map(([key, label]) => (
                                            <button
                                                key={key}
                                                type="button"
                                                onClick={() => {
                                                    if (modeFilter === key) return;
                                                    setSelectedIds([]);
                                                    setModeFilter(key);
                                                }}
                                                className={cn(
                                                    "rounded-lg px-2.5 py-1 transition",
                                                    modeFilter === key
                                                        ? "bg-foreground font-medium text-background shadow-xs"
                                                        : "text-muted-foreground hover:text-foreground",
                                                )}
                                            >
                                                {label}
                                            </button>
                                        ))}
                                    </div>
                                ) : null}

                                <Select value={sort} onValueChange={(value) => setSort(value as HistorySort)}>
                                    <SelectTrigger size="sm" aria-label="排序方式" className="h-9 w-32 rounded-[10px] border-border/80 bg-card/85 text-xs">
                                        <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value="updated">最近更新</SelectItem>
                                        <SelectItem value="count">记录最多</SelectItem>
                                        <SelectItem value="name">名称排序</SelectItem>
                                    </SelectContent>
                                </Select>
                            </div>
                        </div>
                    ) : null}
                </header>

                {/* 批量管理操作条 */}
                {showBatchBar && visibleSessions.length > 0 ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-card/90 px-3.5 py-2 text-xs shadow-xs">
                        <div className="flex items-center gap-3">
                            <button
                                type="button"
                                onClick={toggleSelectAll}
                                className="font-medium text-foreground underline-offset-2 hover:underline"
                            >
                                {allVisibleSelected ? "取消全选" : "全选当前列表"}
                            </button>
                            <span className="tabular-nums text-muted-foreground">{`已选 ${visibleSelectedIds.length} / ${visibleSessions.length} 条对话`}</span>
                        </div>
                        <div className="flex items-center gap-1.5">
                            <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                className="text-destructive hover:text-destructive"
                                disabled={!visibleSelectedIds.length}
                                onClick={() => setDeleteIds(visibleSelectedIds)}
                            >
                                <Trash2 className="size-3.5" />删除选中
                            </Button>
                            <Button type="button" size="xs" variant="ghost" onClick={exitSelectMode}>
                                完成
                            </Button>
                        </div>
                    </div>
                ) : null}

                {/* 对话卡片网格 */}
                <section aria-label="创作对话列表" className="min-w-0">
                    {!hydrated ? (
                        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                            {Array.from({ length: 8 }, (_, index) => (
                                <div key={index} className="overflow-hidden rounded-2xl border border-border/60 bg-card/70">
                                    <div className="aspect-[16/9] animate-pulse bg-muted/60" />
                                    <div className="space-y-2 p-3.5">
                                        <div className="h-4 w-2/3 animate-pulse rounded bg-muted/70" />
                                        <div className="h-3 w-1/2 animate-pulse rounded bg-muted/50" />
                                    </div>
                                </div>
                            ))}
                        </div>
                    ) : sessions.length ? (
                        visibleSessions.length ? (
                            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                                {visibleSessions.map((session) => (
                                    <SessionCard
                                        key={session.id}
                                        session={session}
                                        selected={selectedSet.has(session.id)}
                                        selectMode={selectMode}
                                        onToggle={toggleSelected}
                                        onRename={rename}
                                        onDelete={(item) => setDeleteIds([item.id])}
                                    />
                                ))}
                            </div>
                        ) : (
                            <ListEmpty className="py-20" text={keyword.trim() ? "没有找到匹配的对话" : "当前分类暂无对话"} />
                        )
                    ) : (
                        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border/80 bg-card/60 px-6 py-16 text-center">
                            <h2 className="text-base font-semibold text-foreground">还没有创作对话</h2>
                            <p className="mt-1.5 max-w-md text-xs leading-5 text-muted-foreground">开始一次对话或图片、视频、音频创作后，历史记录会自动汇总在这里。</p>
                            <Button size="sm" className="mt-5 rounded-[10px]" onClick={() => navigate("/create")}>
                                <Plus className="size-3.5" />新建对话
                            </Button>
                        </div>
                    )}
                </section>
            </div>

            <Dialog.Root open={deleteIds.length > 0} onOpenChange={(open) => { if (!open) closeDelete(); }}>
                <Dialog.Portal>
                    <Dialog.Overlay className="fixed inset-0 z-[1100] bg-black/45" />
                    <Dialog.Content className="fixed left-1/2 top-1/2 z-[1100] w-[min(420px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 rounded-xl border bg-popover p-5 text-popover-foreground shadow-xl outline-none">
                        <Dialog.Title className="text-base font-semibold">删除对话？</Dialog.Title>
                        <Dialog.Description className="mt-2 text-sm text-muted-foreground">
                            {deleteIds.length > 1
                                ? `将删除 ${deleteIds.length} 条对话及其中的全部记录，此操作无法撤销。`
                                : `“${target?.title || "新对话"}”及其中的全部记录将被永久删除，此操作无法撤销。`}
                        </Dialog.Description>
                        <footer className="mt-5 flex justify-end gap-2">
                            <Button type="button" variant="outline" disabled={removing} onClick={closeDelete}>取消</Button>
                            <Button type="button" variant="destructive" disabled={removing} aria-busy={removing} onClick={() => void confirmRemove()}>
                                {removing ? "删除中…" : "确认删除"}
                            </Button>
                        </footer>
                    </Dialog.Content>
                </Dialog.Portal>
            </Dialog.Root>
        </main>
    );
}
