import { nanoid } from "nanoid";
import { fitNodesViewport, materializeSceneTemplate, type CanvasSceneTemplate } from "@infinite-canvas/shared/canvas/templates";
import { PluginError } from "@infinite-canvas/shared/plugins";
import { useCanvasStore } from "@workbench/stores/canvas/use-canvas-store";

/** 基于场景模板新建画布项目并等待落盘，自动计算全览居中视口。 */
export async function createProjectFromTemplate(template: CanvasSceneTemplate) {
    const store = useCanvasStore.getState();
    if (!store.hydrated) throw new PluginError("PLUGIN_OPERATION_FAILED");
    const { nodes, connections } = materializeSceneTemplate(template, () => nanoid(8));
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
