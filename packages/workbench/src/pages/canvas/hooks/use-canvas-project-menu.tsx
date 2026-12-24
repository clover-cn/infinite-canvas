import { useLayoutEffect, useState } from "react";
import { useNavigate, type NavigateFunction } from "react-router-dom";
import { toast } from "sonner";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { Film, History, Home, Images, LayoutTemplate, Network, Redo2, Share2, Undo2 } from "lucide-react";
import { arrangeGraph } from "@infinite-canvas/shared/canvas/ops/layout";
import { fitNodesViewport } from "@infinite-canvas/shared/canvas/templates";
import type { PluginMenuItem } from "@infinite-canvas/plugin-sdk";
import { canvasUndo, canvasRedo, menus } from "@infinite-canvas/plugin-sdk/builtin";
import { PluginError } from "@infinite-canvas/shared/plugins";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import { builtinPlugin } from "@workbench/lib/plugins/registry";

type ProjectDialog = "workflow" | "selection" | "replay" | "milestones" | "template";

export function registerCanvasProjectMenu(session: CanvasSession, navigate: NavigateFunction, feedback: Pick<typeof toast, "error"> = toast, container?: React.RefObject<HTMLDivElement | null>, open?: (dialog: ProjectDialog) => void) {
    let active = true;
    const release = builtinPlugin.extensions.contribute(menus, {
        id: "builtin:canvas-project-menu",
        value: {
            id: "builtin:canvas-project-menu",
            locations: ["canvas.projectMenu"],
            transform: ({ ctx, canvas, target, items }) => {
                if (target.location !== "canvas.projectMenu" || session.signal.aborted || canvas.projectId !== session.projectId) return items;
                const snapshot = canvas.getSnapshot();
                const options = { scope: canvas.scope };
                const report = (error: unknown, text: string) => {
                    console.error("[canvas] project menu", error);
                    if (!active || ctx.signal.aborted || canvas.signal.aborted || session.signal.aborted || error instanceof PluginError && ["PLUGIN_INACTIVE", "PLUGIN_SCOPE_CLOSED", "PLUGIN_PROJECT_CHANGED"].includes(error.code)) return;
                    feedback.error(text, workbenchMessageOptions.error);
                };
                const defaults: PluginMenuItem[] = [
                    { id: "builtin:home", type: "action", icon: <Home />, title: "主页", run: () => navigate("/") },
                    { id: "builtin:projects", type: "action", icon: <Images />, title: "我的画布", run: () => navigate("/canvas") },
                    { id: "builtin:project:separator", type: "separator" },
                    { id: "builtin:save-template", type: "action", icon: <LayoutTemplate />, title: "存为模板", disabled: !snapshot.nodes.length, run: () => open?.("template") },
                    {
                        id: "builtin:arrange", type: "action", icon: <Network />, title: "一键整理画布", disabled: snapshot.nodes.length < 2,
                        run: async () => {
                            const current = session.getSnapshot();
                            const { arranged, items } = arrangeGraph(current);
                            const rect = container?.current?.getBoundingClientRect();
                            const viewport = rect && fitNodesViewport(arranged, rect.width, rect.height);
                            await session.transact(items.length ? [{ type: "move_nodes", items }] : [], { source: { kind: "ui" }, viewport });
                        },
                    },
                    { id: "builtin:replay", type: "action", icon: <Film />, title: "创作过程回放", disabled: !snapshot.nodes.length, run: () => open?.("replay") },
                    { id: "builtin:share", type: "action", icon: <Share2 />, title: "导出分享图", disabled: !snapshot.nodes.length, run: () => open?.("workflow") },
                    { id: "builtin:history:separator", type: "separator" },
                    { id: "builtin:milestones", type: "action", icon: <History />, title: "版本快照", run: () => open?.("milestones") },
                    {
                        id: "builtin:undo", type: "action", disabled: !snapshot.canUndo || !ctx.commands.canExecute(canvasUndo, undefined, options), icon: <Undo2 />, title: "撤销", shortcut: "⌘ Z",
                        run: async () => {
                            try { await ctx.commands.execute(canvasUndo, undefined, options); }
                            catch (error) { report(error, "暂时无法撤销，请重试。"); }
                        },
                    },
                    {
                        id: "builtin:redo", type: "action", disabled: !snapshot.canRedo || !ctx.commands.canExecute(canvasRedo, undefined, options), icon: <Redo2 />, title: "重做", shortcut: "⌘ ⇧ Z / ⌘ Y",
                        run: async () => {
                            try { await ctx.commands.execute(canvasRedo, undefined, options); }
                            catch (error) { report(error, "暂时无法重做，请重试。"); }
                        },
                    },
                ];
                return [...defaults, ...items];
            },
        },
    });
    return () => { active = false; release(); };
}

export function useCanvasProjectMenu(session: CanvasSession, container: React.RefObject<HTMLDivElement | null>) {
    const navigate = useNavigate();
    const [dialog, setDialog] = useState<ProjectDialog>();
    useLayoutEffect(() => registerCanvasProjectMenu(session, navigate, toast, container, setDialog), [session, navigate, container]);
    return { dialog, setDialog };
}
