import type { CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import type { CanvasGenerationRequest } from "@workbench/lib/canvas/node-generation-state";
import { uploadMediaFile, type UploadedFile } from "@workbench/services/file-storage";
import { useCanvasStore } from "@workbench/stores/canvas/use-canvas-store";
import { removeWork } from "@workbench/stores/use-work-status-store";

const activeSessions = new Map<string, CanvasSession>();
const projectRequests = new Map<string, Map<string, CanvasGenerationRequest>>();
const deletionControllers = new Map<string, AbortController>();
let storeWatched = false;

function watchProjectDeletions() {
    if (storeWatched) return;
    storeWatched = true;
    useCanvasStore.subscribe((state) => {
        for (const [projectId, controller] of [...deletionControllers.entries()]) {
            if (state.projectDeletions[projectId] || !state.projects.some((project) => project.id === projectId)) {
                controller.abort();
                deletionControllers.delete(projectId);
                projectRequests.delete(projectId);
                removeWork("canvas", projectId);
            }
        }
    });
}

/** 登记当前处于打开状态的画布会话，供后台任务优先写入实时视图。 */
export function registerActiveCanvasSession(session: CanvasSession) {
    watchProjectDeletions();
    activeSessions.set(session.projectId, session);
    return () => {
        if (activeSessions.get(session.projectId) === session) activeSessions.delete(session.projectId);
    };
}

export function getActiveCanvasSession(projectId: string): CanvasSession | undefined {
    const session = activeSessions.get(projectId);
    return session && !session.signal.aborted ? session : undefined;
}

/** 按画布持久保存进行中的生成请求表，切换离开并重进画布时无缝接管。 */
export function getCanvasProjectRequests(projectId: string) {
    watchProjectDeletions();
    let requests = projectRequests.get(projectId);
    if (!requests) {
        requests = new Map();
        projectRequests.set(projectId, requests);
    }
    return requests;
}

/** 仅在画布被删除时触发中止的信号，不因切离画布页面而中止纯 Web 后台生成。 */
export function getCanvasDeletionSignal(projectId: string): AbortSignal {
    watchProjectDeletions();
    let controller = deletionControllers.get(projectId);
    if (!controller || controller.signal.aborted) {
        controller = new AbortController();
        deletionControllers.set(projectId, controller);
        const store = useCanvasStore.getState();
        if (store.projectDeletions[projectId] || !store.projects.some((project) => project.id === projectId)) {
            controller.abort();
        }
    }
    return controller.signal;
}

export function readCanvasProjectNodes(projectId: string): readonly CanvasNodeData[] {
    const active = getActiveCanvasSession(projectId);
    if (active) return active.getSnapshot().nodes;
    return useCanvasStore.getState().openProject(projectId)?.nodes ?? [];
}

/** 活跃画布写入当前会话，已退出的画布直接写回持久化存储。 */
export function updateCanvasProjectNodes(
    projectId: string,
    updater: (nodes: CanvasNodeData[]) => CanvasNodeData[],
    sourceId = "generation",
) {
    const active = getActiveCanvasSession(projectId);
    if (active) {
        active.updateDocument((document) => ({ ...document, nodes: updater(document.nodes) }), { source: { kind: "system", id: sourceId }, history: false });
        return true;
    }
    const store = useCanvasStore.getState();
    const project = store.openProject(projectId);
    if (!project) return false;
    const nextNodes = updater(project.nodes);
    if (nextNodes === project.nodes) return false;
    store.updateProject(projectId, { nodes: nextNodes });
    return true;
}

export async function flushCanvasProject(projectId: string) {
    const active = getActiveCanvasSession(projectId);
    if (active) {
        await active.flush();
        return;
    }
    await useCanvasStore.getState().flush(projectId);
}

/** 兼容活跃画布与后台画布的媒体结果落盘与写回。 */
export async function commitCanvasBackgroundMedia(
    projectId: string,
    source: { input: Blob | string } | { external: UploadedFile },
    signal: AbortSignal,
    apply: (file: UploadedFile) => boolean,
    options?: { onAccepted?: () => void },
) {
    const active = getActiveCanvasSession(projectId);
    if (active) {
        await active.commitMediaResult(source, signal, apply, options);
        return;
    }
    const file = "external" in source ? source.external : await uploadMediaFile(source.input, "file", signal);
    signal.throwIfAborted();
    if (!apply(file)) throw new ModelExecutionError("MODEL_TASK_CONFLICT");
    options?.onAccepted?.();
}
