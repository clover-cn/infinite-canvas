import { Trash2, X } from "lucide-react";
import { useRef, useState } from "react";
import { Dialog } from "radix-ui";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { cn } from "@infinite-canvas/plugin-sdk/ui/utils";
import type { CreateSession } from "@workbench/services/create/logs";
import { WorkStatusIndicator } from "@workbench/components/layout/work-status-indicator";
import { clearWorkOutcome, useWorkStatusStore } from "@workbench/stores/use-work-status-store";

export function CreateHistory({ sessions, activeId, loading, onSelect, onDelete, className }: {
    sessions: CreateSession[];
    activeId: string;
    loading?: boolean;
    onSelect: (id: string) => void;
    onDelete: (id: string) => void;
    className?: string;
}) {
    const [deleteId, setDeleteId] = useState<string | null>(null);
    const trigger = useRef<HTMLButtonElement | null>(null);
    const target = sessions.find((session) => session.id === deleteId);
    const workStatuses = useWorkStatusStore((state) => state.statuses);

    return (
        <>
            <div className={cn("flex flex-col gap-1", className)}>
                {sessions.length ? sessions.map((session) => {
                    const active = session.id === activeId;
                    return (
                        <div
                            key={session.id}
                            className={cn(
                                "group relative flex items-center gap-1 rounded-lg transition hover:bg-foreground/[0.045]",
                                active && "bg-foreground/[0.07]",
                            )}
                        >
                            {active ? <span className="pointer-events-none absolute inset-y-2.5 left-0 w-0.5 rounded-full bg-foreground" /> : null}
                            <button
                                type="button"
                                className={cn(
                                    "flex min-h-11 min-w-0 flex-1 items-center gap-2 py-2 pl-3 pr-1 text-left text-muted-foreground transition hover:text-foreground",
                                    active && "text-foreground",
                                )}
                                onClick={() => {
                                    clearWorkOutcome("session", session.id);
                                    onSelect(session.id);
                                }}
                            >
                                <WorkStatusIndicator status={workStatuses[`session:${session.id}`]} />
                                <span className="min-w-0 flex-1 truncate text-sm font-medium">{session.title || "新对话"}</span>
                                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{session.count}</span>
                            </button>
                            <Button
                                type="button"
                                variant="ghost"
                                size="icon-xs"
                                className="mr-1.5 shrink-0 text-muted-foreground/60 hover:text-destructive"
                                aria-label={`删除${session.title || "新对话"}`}
                                onClick={(event) => {
                                    trigger.current = event.currentTarget;
                                    setDeleteId(session.id);
                                }}
                            >
                                <Trash2 className="size-3.5" />
                            </Button>
                        </div>
                    );
                }) : (
                    <div className="flex min-h-40 items-center justify-center rounded-lg border border-dashed border-border px-4 text-center text-sm text-muted-foreground">
                        {loading ? "加载中…" : "暂无创作记录"}
                    </div>
                )}
            </div>
            <Dialog.Root open={Boolean(deleteId)} onOpenChange={(open) => { if (!open) setDeleteId(null); }}>
                <Dialog.Portal>
                    <Dialog.Overlay className="fixed inset-0 z-[1100] bg-black/45" />
                    <Dialog.Content
                        className="fixed left-1/2 top-1/2 z-[1100] w-[min(420px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 rounded-xl border bg-popover p-5 text-popover-foreground shadow-xl outline-none"
                        onCloseAutoFocus={(event) => {
                            event.preventDefault();
                            if (trigger.current?.isConnected) trigger.current.focus({ preventScroll: true });
                        }}
                    >
                        <Dialog.Close aria-label="关闭" className="absolute right-3 top-3 grid size-8 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-accent-foreground"><X className="size-4" /></Dialog.Close>
                        <Dialog.Title className="text-base font-semibold">删除创作记录？</Dialog.Title>
                        <Dialog.Description className="mt-2 text-sm text-muted-foreground">{`“${target?.title || "新对话"}”及其中的全部生成记录将被永久删除，此操作无法撤销。`}</Dialog.Description>
                        <footer className="mt-5 flex justify-end gap-2">
                            <Dialog.Close asChild><Button type="button" variant="outline">取消</Button></Dialog.Close>
                            <Button type="button" variant="destructive" onClick={() => {
                                if (deleteId) onDelete(deleteId);
                                setDeleteId(null);
                            }}>确认删除</Button>
                        </footer>
                    </Dialog.Content>
                </Dialog.Portal>
            </Dialog.Root>
        </>
    );
}
