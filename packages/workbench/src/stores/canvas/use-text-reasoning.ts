import { create } from "zustand";
import type { TextPhase } from "@workbench/services/api/image";

// 只保留正在思考的请求，不写入节点、撤销记录或同步数据。
const useActive = create(() => new Map<string, symbol>());

export function trackTextReasoning(projectId: string, nodeId: string, slotId?: string) {
    const owner = Symbol();
    const key = JSON.stringify([projectId, nodeId, slotId]);
    function clear() {
        if (useActive.getState().get(key) !== owner) return;
        const next = new Map(useActive.getState());
        next.delete(key);
        useActive.setState(next, true);
    }
    function start() {
        useActive.setState(new Map(useActive.getState()).set(key, owner), true);
    }
    return { start, clear, onPhase: (phase: TextPhase) => phase === "reasoning" ? start() : clear() };
}

export function useTextReasoning(projectId: string | undefined, nodeId: string, slotId?: string) {
    const key = JSON.stringify([projectId, nodeId, slotId]);
    return useActive(active => active.has(key));
}
