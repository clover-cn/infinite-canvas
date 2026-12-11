import type { ModelTask, ModelTaskTarget } from "@infinite-canvas/shared/model-http";
import { applyWorkspaceRunStatus, syncWorkspaceRunStatuses } from "@workbench/stores/use-work-status-store";

export type WorkspaceRun = Pick<ModelTask, "taskId" | "action" | "status" | "revision" | "target"> & { conversationId?: string; sessionId?: string };
type WorkspaceStatus = { runs: WorkspaceRun[] };
let status: WorkspaceStatus = { runs: [] };
export let workspaceClientId = "";
type PostRun = (path: string, body: object) => Promise<Response>;
type Turn = { id: string; token: string; signal: AbortSignal; post: PostRun; local: boolean };
let lanPost: PostRun | undefined;
const turns = new WeakMap<AbortSignal, Turn>();
const listeners = new Set<() => void>();

export function initializeLanWorkspace() {
    workspaceClientId = crypto.randomUUID();
}

export function getLanWorkspace() { return status; }

export function setLanRunTransport(post?: PostRun) {
    lanPost = post;
    if (!post) receiveWorkspaceRuns([]);
}

export function announceLanGeneration(action: ModelTask["action"], target: ModelTaskTarget, sessionId?: string) {
    const post = lanPost;
    const started = post?.("/generation", { action, target, sessionId }).then(async (response) => response.ok ? await response.json() as string : undefined).catch(() => undefined);
    return () => { void started?.then((id) => id ? post?.("/generation/finish", { id }) : undefined).catch(() => {}); };
}

export function subscribeLanWorkspace(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

function publish(next: WorkspaceStatus) {
    status = next;
    listeners.forEach((listener) => listener());
}

export function receiveWorkspaceRuns(runs: WorkspaceRun[]) {
    publish({ runs });
    syncWorkspaceRunStatuses(runs);
}

export function receiveWorkspaceRun(run: WorkspaceRun) {
    const runs = status.runs.filter(({ taskId }) => taskId !== run.taskId);
    if (run.status === "running") runs.push(run);
    publish({ ...status, runs });
    applyWorkspaceRunStatus(run);
}

export async function startWorkspaceTurn(id: string, signal: AbortSignal) {
    const local = Boolean(workspaceClientId);
    const post: PostRun | undefined = local ? (path, body) => fetch("/api/lan" + path, { method: "POST",
        headers: { "content-type": "application/json", "x-canvas-client-id": workspaceClientId }, body: JSON.stringify(body), keepalive: path.endsWith("/finish") }) : lanPost;
    if (!post) return undefined;
    const response = await post("/turn", { id });
    if (response.status === 409) throw new Error("WORKSPACE_TURN_BUSY");
    if (!response.ok) throw new Error("WORKSPACE_TURN_UNAVAILABLE");
    const token = await response.json() as string | null;
    if (!token) return undefined;
    const current = { id, token, signal, post, local };
    turns.set(signal, current);
    if (signal.aborted) await finishWorkspaceTurn(current, "cancelled");
    return current;
}

export function workspaceTurnHeaders(signal?: AbortSignal) {
    const turn = signal && turns.get(signal);
    return turn?.local ? { "x-canvas-client-id": workspaceClientId, "x-canvas-conversation-id": turn.id, "x-canvas-turn": turn.token } : undefined;
}

export async function finishWorkspaceTurn({ id, token, signal, post }: Turn, result: "completed" | "cancelled" | "failed") {
    turns.delete(signal);
    await post("/turn/finish", { id, token, status: result }).catch(() => {});
}
