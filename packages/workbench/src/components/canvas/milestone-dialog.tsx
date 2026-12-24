import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { nanoid } from "nanoid";
import { CopyPlus, RotateCcw, Save, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import type { CanvasMilestone } from "@infinite-canvas/shared/canvas/schema/canvas";
import { canvasThemes, type CanvasBackgroundMode } from "@workbench/lib/canvas-theme";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import { cloneNodeForCopy } from "@workbench/lib/canvas/node-copy";
import { paintSheet, readPictures, workflow } from "@workbench/lib/canvas/share-image";
import { useCanvasStore } from "@workbench/stores/canvas/use-canvas-store";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { workbenchMessageOptions } from "../ui/sonner";
import { CanvasDialog } from "./canvas-dialog";

function Preview({ item, mode }: { item: CanvasMilestone; mode: CanvasBackgroundMode }) {
    const canvas = useRef<HTMLCanvasElement>(null);
    const theme = canvasThemes[useThemeStore(state => state.theme)];
    const [status, setStatus] = useState("正在读取快照…");
    useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;
        void readPictures(item.nodes, signal).then(async ({ pictures }) => {
            if (!canvas.current || signal.aborted) return;
            const sheet = workflow(item, pictures, theme, mode);
            await paintSheet(canvas.current, sheet, Math.min(960 / sheet.width, 560 / sheet.height));
            if (!signal.aborted) setStatus("");
        }).catch(() => {
            if (!signal.aborted) setStatus("无法预览，请检查原始素材是否可用。");
        }).finally(() => controller.abort());
        return () => controller.abort();
    }, [item, theme, mode]);
    return <div className="grid min-h-32 place-items-center text-xs">
        {status && <span role="status">{status}</span>}
        <canvas ref={canvas} hidden={!!status} className="max-h-[32dvh] max-w-full rounded-md object-contain" aria-label="快照预览" onContextMenu={event => event.preventDefault()} />
    </div>;
}

export default function MilestoneDialog({ session, isGenerating, close }: {
    session: CanvasSession; isGenerating: (id: string) => boolean; close: () => void;
}) {
    const project = useCanvasStore(state => state.projects.find(p => p.id === session.projectId));
    const navigate = useNavigate();
    const [name, setName] = useState("");
    const [selected, setSelected] = useState<string>();
    const [pending, setPending] = useState<{ action: "restore" | "delete"; item: CanvasMilestone }>();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const items = project?.milestones ?? [];
    const item = items.find(entry => entry.id === selected) ?? items[0];
    const confirm = pending?.item === item ? pending?.action : undefined;

    async function run(action: "save" | "restore" | "copy" | "delete") {
        if (busy || session.signal.aborted) return;
        const store = useCanvasStore.getState();
        const current = store.openProject(session.projectId);
        if (!current) return;
        setBusy(true);
        setError("");
        setPending(undefined);
        try {
            const records = current.milestones ?? [];
            if (action === "save") {
                if (!name.trim() || !current.nodes.length) return;
                const snapshot = { id: nanoid(), createdAt: new Date().toISOString(), title: name.trim(),
                    nodes: current.nodes.map(cloneNodeForCopy), connections: current.connections, viewport: session.getSnapshot().viewport };
                store.updateProject(current.id, { milestones: [snapshot, ...records] });
                setSelected(snapshot.id);
                setName("");
            } else if (!item || !records.includes(item)) {
                setError("快照列表已变化，请重新选择。");
                return;
            } else if (action === "delete") {
                store.updateProject(current.id, { milestones: records.filter(entry => entry.id !== item.id) });
                setSelected(undefined);
            } else if (action === "copy") {
                const nodes = item.nodes.map(node => {
                    if (!node.metadata?.videoEditDraftId) return node;
                    const { videoEditDraftId, videoEditSourceNodeId, ...metadata } = node.metadata;
                    return { ...node, metadata };
                });
                const id = store.importProject({ title: item.title, nodes, connections: item.connections, viewport: item.viewport, backgroundMode: current.backgroundMode });
                await store.flush(id);
                if (!session.signal.aborted) navigate("/canvas/" + id);
                return;
            } else {
                if (current.nodes.some(node => isGenerating(node.id) || node.metadata?.status === "loading" || node.metadata?.tasks?.length || node.metadata?.webVideoTask)) {
                    setError("请先等待生成结束或停止任务，再恢复快照。也可以直接另存为新画布。");
                    return;
                }
                const graph = { nodes: item.nodes.map(cloneNodeForCopy), connections: item.connections };
                await session.transact([{ type: "replace_graph", graph }], {
                    source: { kind: "ui" }, selection: { nodeIds: [], connectionId: null }, viewport: item.viewport,
                });
            }
            await session.flush();
            if (action === "restore") close();
            toast.success(action === "restore" ? "已恢复快照，可撤销" : action === "save" ? "已保存快照" : "已删除快照", workbenchMessageOptions.success);
        } catch {
            if (!session.signal.aborted) setError("操作未确认保存，请检查画布保存状态和存储空间。");
        } finally {
            if (!session.signal.aborted) setBusy(false);
        }
    }

    return <CanvasDialog title="版本快照" open width={760} onClose={() => { if (!busy) close(); }}>
        <p className="text-xs leading-relaxed opacity-70">随画布保存节点、连线与视角，共用原素材。聊天、运行中的任务和剪辑草稿不回退。协作画布的快照对成员可见。</p>
        <fieldset disabled={busy} className="mt-4 min-w-0">
            <form className="flex gap-2" onSubmit={e => { e.preventDefault(); void run("save"); }}>
                <Input value={name} onChange={e => setName(e.target.value)} placeholder="命名当前版本，例如「初稿」" aria-label="快照名称" />
                <Button variant="ghost" type="submit" disabled={!name.trim() || !project?.nodes.length}><Save className="size-4" />存快照</Button>
            </form>
            {item && project ? <div className="mt-4 grid gap-4 sm:grid-cols-[12rem_minmax(0,1fr)]">
                <div className="thin-scrollbar flex max-h-[38dvh] gap-1 overflow-auto sm:flex-col">
                    {items.map(entry => <button type="button" key={entry.id} aria-pressed={entry === item}
                        className="flex w-44 shrink-0 flex-col gap-1 rounded-lg p-2 text-left text-sm hover:bg-black/5 aria-pressed:bg-accent dark:hover:bg-white/10"
                        onClick={() => { setSelected(entry.id); setPending(undefined); setError(""); }}>
                        <span className="w-full truncate font-medium">{entry.title}</span>
                        <span className="text-xs tabular-nums opacity-60">{new Date(entry.createdAt).toLocaleString()}</span>
                    </button>)}
                </div>
                <div className="min-w-0">
                    <Preview key={item.id} item={item} mode={project.backgroundMode} />
                    <p className="my-3 truncate text-xs opacity-70">{item.title} · {item.nodes.length} 个节点 · {item.connections.length} 条连线</p>
                    {confirm ? <div role="alert">
                        <p className="text-sm">{confirm === "restore" ? "用此快照替换当前节点和连线？恢复后可撤销。" : "删除这份快照？删除后无法恢复此版本。"}</p>
                        <div className="mt-2 flex justify-end gap-2">
                            <Button variant="ghost" size="sm" onClick={() => setPending(undefined)}>取消</Button>
                            <Button size="sm" variant={confirm === "restore" ? "ghost" : "destructive"} onClick={() => void run(confirm)}>{confirm === "restore" ? "确认恢复" : "确认删除"}</Button>
                        </div>
                    </div> : <div className="flex flex-wrap items-center gap-1">
                        <Button variant="ghost" size="icon-sm" title="删除快照" aria-label="删除快照" onClick={() => setPending({ action: "delete", item })}><Trash2 className="size-4" /></Button>
                        <Button variant="ghost" size="sm" onClick={() => void run("copy")}><CopyPlus className="size-4" />另存为新画布</Button>
                        <Button variant="ghost" size="sm" onClick={() => setPending({ action: "restore", item })}><RotateCcw className="size-4" />恢复此快照</Button>
                    </div>}
                </div>
            </div> : <p className="py-8 text-center text-sm opacity-60">还没有快照。保存后可在这里预览、恢复或另存。</p>}
        </fieldset>
        {busy && <p role="status" className="mt-2 text-xs">正在保存…</p>}
        {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
    </CanvasDialog>;
}
