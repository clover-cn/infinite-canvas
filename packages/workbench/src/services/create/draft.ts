import type { CreateMode } from "@workbench/services/create/logs";
import type { RuntimeOptions } from "@workbench/pages/create/create-runtime-config";

export type PendingCreateRecreate = {
    title: string;
    coverUrl?: string;
    needsReference?: boolean;
};

export type PendingCreateDraft = {
    type: CreateMode;
    files: File[];
    prompt?: string;
    runtimeOptions?: RuntimeOptions;
    recreate?: PendingCreateRecreate;
};

let pending: PendingCreateDraft | undefined;

export function stageCreateDraft(draft: PendingCreateDraft) {
    pending = draft;
}

export function takeCreateDraft() {
    const current = pending;
    pending = undefined;
    return current;
}
