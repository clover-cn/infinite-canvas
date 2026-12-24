import { nanoid } from "nanoid";
import { fitNodesViewport, materializeSceneTemplate, type CanvasSceneTemplate } from "@infinite-canvas/shared/canvas/templates";
import { PluginError } from "@infinite-canvas/shared/plugins";
import type { CanvasNodeData, CanvasNodeMetadata } from "@infinite-canvas/shared/canvas/schema/canvas";
import { useCanvasStore, type CanvasProject } from "@workbench/stores/canvas/use-canvas-store";
import { cloneNodeForCopy } from "./node-copy";

function templateNode(node: CanvasNodeData, keepImages: boolean) {
    const metadata: CanvasNodeMetadata = { ...cloneNodeForCopy(node).metadata };
    const manualText = node.type === "text" && !metadata.texts?.length && !metadata.primaryTextId;
    const reference = keepImages && (node.type === "sketch" || (
        node.type === "image" && !metadata.images?.length && !metadata.aiGenerated && !metadata.generationType
    ));
    delete metadata.errorDetails;
    delete metadata.videoEditDraftId;
    delete metadata.videoEditSourceNodeId;
    delete metadata.templateStep;
    delete metadata.attachments;
    if (metadata.composerContent !== undefined) metadata.prompt = metadata.composerContent;
    // 重试记录可能引用上次生成的成品，模板的参考素材由保留的节点及连线提供。
    delete metadata.references;
    if (!reference && !manualText && (["image", "text", "video", "audio", "sketch"].includes(node.type) || metadata.mediaKind)) {
        for (const key of ["storageKey", "aiGenerated", "naturalWidth", "naturalHeight", "bytes", "mimeType", "durationMs", "images", "primaryImageId", "texts", "primaryTextId", "sketchStrokes"]) {
            delete metadata[key];
        }
        metadata.content = "";
        metadata.status = "idle";
    } else if (metadata.status === "error") metadata.status = "idle";
    return { ...node, metadata };
}

export async function saveSceneTemplate(projectId: string, title: string, keepImages: boolean) {
    const store = useCanvasStore.getState();
    const source = store.openProject(projectId);
    if (!source?.nodes.length || !title.trim()) throw new PluginError("PLUGIN_OPERATION_FAILED");
    const id = store.importProject({
        title: title.trim(), sceneTemplate: true,
        nodes: source.nodes.map(node => templateNode(node, keepImages)), connections: source.connections,
    });
    await store.flush(id);
}

export function templateGraph(template: CanvasSceneTemplate | CanvasProject) {
    if ("schemaVersion" in template) {
        // 新画布有独立的项目标识，保留图内标识以维持分组、提示词引用和插件节点关系。
        return { nodes: template.nodes.map(cloneNodeForCopy), connections: template.connections };
    }
    return materializeSceneTemplate(template, () => nanoid(8));
}

/** 基于场景模板新建画布项目并等待落盘，自动计算全览居中视口。 */
export async function createProjectFromTemplate(template: CanvasSceneTemplate | CanvasProject) {
    const store = useCanvasStore.getState();
    if (!store.hydrated) throw new PluginError("PLUGIN_OPERATION_FAILED");
    const { nodes, connections } = templateGraph(template);
    const width = typeof window !== "undefined" ? Math.max(640, window.innerWidth - 80) : 1280;
    const height = typeof window !== "undefined" ? Math.max(480, window.innerHeight - 120) : 800;
    const viewport = fitNodesViewport(nodes, width, height);
    const projectId = store.importProject({
        title: template.title,
        nodes,
        connections,
        viewport,
    });
    await store.flush(projectId);
    return projectId;
}
