import { randomUUID } from "node:crypto";
import type { ModelTask } from "@infinite-canvas/shared/model-http";
import type { FsStorage } from "../storage/fs-storage.js";

type Run = Pick<ModelTask, "taskId" | "action" | "status" | "revision" | "target"> & { conversationId?: string; sessionId?: string };
type Turn = { run: Run; owner: string; token: string; controller: AbortController; requests: number; finish?: Run["status"] };

export class WorkspaceRuns {
    private active = new Map<string, Run>();
    private turns = new Map<string, Turn>();
    private media = new Map<string, { owner: string; run: Run }>();
    private connections = new Map<string, number>();
    private listeners = new Set<(run: Run) => void>();
    private unwatch: () => void;

    constructor(storage: FsStorage) {
        this.unwatch = storage.subscribe(({ collection, key, task }) => {
            if (collection !== "task" || !task) return;
            if (task.status === "running" && this.active.has(key)) return;
            this.publish({ taskId: key, action: task.action, status: task.status, revision: task.revision, target: task.target });
        });
    }

    private publish(run: Run) {
        if (run.status === "running") this.active.set(run.taskId, run);
        else this.active.delete(run.taskId);
        for (const listener of this.listeners) listener(run);
    }

    snapshot() { return [...this.active.values()]; }
    hasConnection(owner: string) { return this.connections.has(owner); }

    connect(owner: string) {
        this.connections.set(owner, (this.connections.get(owner) ?? 0) + 1);
        return () => {
            const count = (this.connections.get(owner) ?? 1) - 1;
            if (count > 0) this.connections.set(owner, count);
            else {
                this.connections.delete(owner);
                this.disconnect(owner);
            }
        };
    }

    subscribe(listener: (run: Run) => void) {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }

    start(conversationId: string, owner: string) {
        if (this.turns.has(conversationId)) return null;
        const run: Run = { taskId: randomUUID(), action: "text", status: "running", revision: randomUUID(), conversationId };
        const token = randomUUID();
        this.turns.set(conversationId, { run, owner, token, controller: new AbortController(), requests: 0 });
        this.publish(run);
        return token;
    }

    startMedia(owner: string, action: Run["action"], target: Run["target"], sessionId?: string) {
        const run: Run = { taskId: randomUUID(), action, status: "running", revision: randomUUID(), target, sessionId };
        this.media.set(run.taskId, { owner, run });
        this.publish(run);
        return run.taskId;
    }

    finishMedia(owner: string, id: string, status: "completed" | "interrupted") {
        const entry = this.media.get(id);
        if (entry?.owner !== owner) return false;
        this.media.delete(id);
        this.publish({ ...entry.run, status, revision: randomUUID() });
        return true;
    }

    request(conversationId: string, token: string, owner: string) {
        const turn = this.turns.get(conversationId);
        if (turn?.token !== token || turn.owner !== owner || turn.finish) return null;
        turn.requests++;
        return { signal: turn.controller.signal, close: () => { turn.requests--; this.settle(conversationId, turn); } };
    }

    finish(conversationId: string, token: string, owner: string, status: "completed" | "failed" | "cancelled") {
        const turn = this.turns.get(conversationId);
        if (turn?.token !== token || turn.owner !== owner) return false;
        this.stop(conversationId, turn, status);
        return true;
    }

    private disconnect(owner: string) {
        for (const [id, turn] of this.turns) if (turn.owner === owner) this.stop(id, turn, "interrupted");
        for (const [id, entry] of this.media) if (entry.owner === owner) this.finishMedia(owner, id, "interrupted");
    }

    private stop(id: string, turn: Turn, status: Run["status"]) {
        turn.finish ??= status;
        turn.controller.abort();
        this.settle(id, turn);
    }

    private settle(id: string, turn: Turn) {
        if (turn.requests || !turn.finish) return;
        this.turns.delete(id);
        this.publish({ ...turn.run, status: turn.finish, revision: randomUUID() });
    }

    close() {
        this.unwatch();
        for (const [id, turn] of this.turns) this.stop(id, turn, "interrupted");
    }
}
