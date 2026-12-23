import { memo, useEffect, useState, useSyncExternalStore } from "react";
import { useMatch } from "react-router-dom";
import { Box, Group, ImageIcon, Music2, Type, Video, X } from "lucide-react";
import { toast } from "sonner";
import { canvasFocusNode } from "@infinite-canvas/plugin-sdk/builtin";
import { getPluginErrorMessage, PluginError } from "@infinite-canvas/shared/plugins";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { canvasNodeIndex } from "@workbench/lib/canvas/graph-index";
import { readNodeResource } from "@workbench/lib/canvas/node-registry";
import { executeCommand } from "@workbench/lib/plugins/commands";
import { pluginProjectBinding } from "@workbench/lib/plugins/runtime";
import { loadImagePreview, previewUrlFor, subscribeImagePreviews } from "@workbench/services/image-storage";
import type { AgentChatNodeRef } from "@workbench/stores/use-agent-chat-store";
import { useAgentStore } from "@workbench/stores/use-agent-store";
import { useThemeStore } from "@workbench/stores/use-theme-store";

const icons: Record<string, typeof Box> = { image: ImageIcon, text: Type, video: Video, audio: Music2, group: Group };

function NodeThumbnail({ storageKey }: { storageKey: string }) {
    const url = useSyncExternalStore(subscribeImagePreviews, () => previewUrlFor(storageKey));
    const [failed, setFailed] = useState<string>();
    useEffect(() => {
        void loadImagePreview(storageKey).catch((error) => console.error("[agent] 节点缩略图加载失败", error));
    }, [storageKey]);
    return url && url !== failed
        ? <img className="size-5 shrink-0 rounded-full object-cover" src={url} alt="" onError={() => setFailed(url)} />
        : <ImageIcon className="size-3.5 shrink-0" />;
}

function focusNode(projectId: string, nodeId: string) {
    if (pluginProjectBinding?.projectId !== projectId) return;
    void executeCommand(canvasFocusNode, { nodeId }, { scope: pluginProjectBinding }).catch((error) => {
        if (error instanceof PluginError && (error.code === "PLUGIN_INACTIVE" || error.code === "PLUGIN_NOT_FOUND")) return;
        toast.error(getPluginErrorMessage(error), workbenchMessageOptions.error);
    });
}

type Props = { nodes: AgentChatNodeRef[]; onExclude?: (nodeId: string) => void; disabled?: boolean };

export const AgentSelectedNodes = memo(function AgentSelectedNodes({ nodes, onExclude, disabled }: Props) {
    const projectId = useMatch("/canvas/:id")!.params.id!;
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const liveNodes = useAgentStore(({ canvasContext }) => canvasContext?.snapshot.projectId === projectId ? canvasContext.snapshot.nodes : undefined);
    const index = liveNodes && canvasNodeIndex(liveNodes);
    const visible = onExclude ? nodes.slice(0, 6) : nodes;
    const more = nodes.length - visible.length;
    return (
        <div className={`flex flex-wrap items-center gap-1.5 text-xs leading-5 ${onExclude ? "mb-1" : "justify-end"}`} style={{ color: theme.node.muted }}>
            {onExclude && <span className="px-1">当前选中</span>}
            {visible.map(({ nodeId, type, title }) => {
                const node = index?.get(nodeId)?.node;
                const resource = node?.type === "image" ? readNodeResource(node) : null;
                const Icon = icons[type] ?? Box;
                const label = title || "未命名节点";
                const deleted = index && !node;
                return (
                    <span key={nodeId} className={`inline-flex min-w-0 items-center rounded-full border ${onExclude ? "max-w-[calc(50%_-_0.25rem)]" : "max-w-full"}`} style={{ borderColor: theme.node.stroke }}>
                        <button type="button" disabled={!node} title={deleted ? `${label}（已删除）` : `定位到${label}`} onClick={() => focusNode(projectId, nodeId)}
                            className="flex h-6 min-w-0 items-center gap-1.5 rounded-full px-2 enabled:hover:bg-black/5 dark:enabled:hover:bg-white/10" style={{ color: node ? theme.node.text : theme.node.muted }}>
                            {resource?.kind === "image" && resource.storageKey ? <NodeThumbnail storageKey={resource.storageKey} /> : <Icon className="size-3.5 shrink-0" />}
                            <span className="max-w-28 truncate">{label}</span>
                            {deleted && <span className="shrink-0">已删除</span>}
                        </button>
                        {onExclude && <button type="button" disabled={disabled} className="grid size-6 shrink-0 place-items-center rounded-full hover:bg-black/5 dark:hover:bg-white/10" title="本轮排除，保留画布选中" aria-label={`本轮排除${label}`} onClick={() => onExclude(nodeId)}><X className="size-3.5" /></button>}
                    </span>
                );
            })}
            {more > 0 && <span title={`还有 ${more} 个节点`} className="px-1 tabular-nums">+{more}</span>}
        </div>
    );
});
