import { create } from "zustand";
import type { WorkspaceRun } from "@workbench/services/lan-workspace";

export type WorkKind = "session" | "canvas";
export type WorkIndicatorStatus = "running" | "success" | "error";
export type WorkOutcome = "success" | "error" | "cancelled";

type WorkRuntime = {
    active: Set<string>;
    hadSuccess: boolean;
    hadError: boolean;
    nodes: Map<string, Set<string>>;
};

type WorkStatusStore = {
    statuses: Record<string, WorkIndicatorStatus>;
};

const runtimes = new Map<string, WorkRuntime>();
const viewedTargets = new Map<string, number>();
const recordSessions = new Map<string, string>();
const remoteTargets = new Map<string, { kind: WorkKind; id: string }>();

function keyOf(kind: WorkKind, id: string) {
    return `${kind}:${id}`;
}

function getRuntime(key: string): WorkRuntime {
    let entry = runtimes.get(key);
    if (!entry) {
        entry = { active: new Set(), hadSuccess: false, hadError: false, nodes: new Map() };
        runtimes.set(key, entry);
    }
    return entry;
}

export const useWorkStatusStore = create<WorkStatusStore>(() => ({
    statuses: {},
}));

function setStatus(key: string, next: WorkIndicatorStatus | undefined) {
    useWorkStatusStore.setState((state) => {
        if (state.statuses[key] === next) return state;
        const statuses = { ...state.statuses };
        if (next) statuses[key] = next;
        else delete statuses[key];
        return { statuses };
    });
}

/** 订阅单个创作对话或画布的工作状态（running / success / error）。 */
export function useWorkStatus(kind: WorkKind, id: string): WorkIndicatorStatus | undefined {
    const key = keyOf(kind, id);
    return useWorkStatusStore((state) => state.statuses[key]);
}

/** 记录生成记录 ID 与创作对话 ID 的对应关系，供服务端后台任务事件回查。 */
export function bindRecordSession(recordId: string, sessionId?: string) {
    if (recordId && sessionId) recordSessions.set(recordId, sessionId);
}

/** 登记一项工作开始；同对象存在并发任务时保持 running 直到全部结束。 */
export function startWork(kind: WorkKind, id: string, taskKey: string, options?: { nodeIds?: string[]; carryError?: boolean }) {
    if (!id || !taskKey) return;
    const key = keyOf(kind, id);
    const runtime = getRuntime(key);
    if (runtime.active.size === 0) {
        runtime.hadSuccess = false;
        runtime.hadError = Boolean(options?.carryError);
    } else if (options?.carryError) {
        runtime.hadError = true;
    }
    runtime.active.add(taskKey);
    if (options?.nodeIds?.length) {
        runtime.nodes.set(taskKey, new Set(options.nodeIds));
    }
    setStatus(key, "running");
}

/** 结束一项工作；当该对象所有并发任务都结束时，有失败标红点，全部成功标绿点。 */
export function finishWork(kind: WorkKind, id: string, taskKey: string, outcome: WorkOutcome) {
    if (!id || !taskKey) return;
    const key = keyOf(kind, id);
    const runtime = runtimes.get(key);
    if (!runtime) return;
    const existed = runtime.active.delete(taskKey);
    runtime.nodes.delete(taskKey);
    if (!existed) return;
    if (outcome === "error") runtime.hadError = true;
    else if (outcome === "success") runtime.hadSuccess = true;
    if (runtime.active.size > 0) return;
    const viewing = (viewedTargets.get(key) ?? 0) > 0;
    const finalStatus: WorkIndicatorStatus | undefined = viewing ? undefined : runtime.hadError ? "error" : runtime.hadSuccess ? "success" : undefined;
    runtimes.delete(key);
    if (finalStatus) setStatus(key, finalStatus);
    else if (useWorkStatusStore.getState().statuses[key] === "running") setStatus(key, undefined);
}

/** 标记用户当前正停留在指定对话或画布内：进入时清除已有结果圆点，停留期间作业完成不再弹出圆点。 */
export function enterWorkTarget(kind: WorkKind, id: string): () => void {
    if (!id) return () => {};
    const key = keyOf(kind, id);
    viewedTargets.set(key, (viewedTargets.get(key) ?? 0) + 1);
    clearWorkOutcome(kind, id);
    return () => {
        const next = (viewedTargets.get(key) ?? 0) - 1;
        if (next > 0) viewedTargets.set(key, next);
        else viewedTargets.delete(key);
    };
}

/** 释放本地观察占位（如本地服务端模式切页交由服务端事件接管）。 */
export function releaseWork(kind: WorkKind, id: string, taskKey: string) {
    finishWork(kind, id, taskKey, "cancelled");
}

/** 用户查看已完成/失败的对话或画布后清除结果圆点；正在运行中不受影响。 */
export function clearWorkOutcome(kind: WorkKind, id: string) {
    if (!id) return;
    const key = keyOf(kind, id);
    const current = useWorkStatusStore.getState().statuses[key];
    if (current === "success" || current === "error") setStatus(key, undefined);
}

/** 删除对话或画布时清理全部运行状态。 */
export function removeWork(kind: WorkKind, id: string) {
    if (!id) return;
    const key = keyOf(kind, id);
    runtimes.delete(key);
    setStatus(key, undefined);
}

/** 获取纯 Web 后台仍在生成的画布节点集合，避免重进画布时被误判为刷新中断。 */
export function getRunningCanvasNodeIds(projectId: string): ReadonlySet<string> {
    const runtime = runtimes.get(keyOf("canvas", projectId));
    if (!runtime || !runtime.nodes.size) return new Set();
    const ids = new Set<string>();
    for (const group of runtime.nodes.values()) for (const id of group) ids.add(id);
    return ids;
}

function resolveWorkspaceRunTarget(run: WorkspaceRun): { kind: WorkKind; id: string } | null {
    if (run.target?.page === "canvas" && run.target.projectId) {
        return { kind: "canvas", id: run.target.projectId };
    }
    if (run.conversationId) return { kind: "session", id: run.conversationId };
    if (run.sessionId) return { kind: "session", id: run.sessionId };
    if (run.target && "recordId" in run.target && run.target.recordId) {
        const sessionId = recordSessions.get(run.target.recordId);
        if (sessionId) return { kind: "session", id: sessionId };
    }
    return null;
}

/** 同步本地服务或局域网推送的单条任务状态变更。 */
export function applyWorkspaceRunStatus(run: WorkspaceRun) {
    const remoteKey = `remote:${run.taskId}`;
    const target = resolveWorkspaceRunTarget(run) ?? remoteTargets.get(remoteKey) ?? null;
    if (!target) return;
    if (run.status === "running") {
        remoteTargets.set(remoteKey, target);
        startWork(target.kind, target.id, remoteKey);
        return;
    }
    remoteTargets.delete(remoteKey);
    const outcome: WorkOutcome = run.status === "completed" ? "success" : run.status === "cancelled" ? "cancelled" : "error";
    finishWork(target.kind, target.id, remoteKey, outcome);
}

/** 用最新快照同步本地服务或局域网的运行中任务集合。 */
export function syncWorkspaceRunStatuses(runs: WorkspaceRun[]) {
    const activeKeys = new Set<string>();
    for (const run of runs) {
        if (run.status !== "running") continue;
        const remoteKey = `remote:${run.taskId}`;
        const target = resolveWorkspaceRunTarget(run);
        if (!target) continue;
        activeKeys.add(remoteKey);
        remoteTargets.set(remoteKey, target);
        startWork(target.kind, target.id, remoteKey);
    }
    for (const [remoteKey, target] of [...remoteTargets.entries()]) {
        if (!activeKeys.has(remoteKey)) {
            remoteTargets.delete(remoteKey);
            releaseWork(target.kind, target.id, remoteKey);
        }
    }
}
