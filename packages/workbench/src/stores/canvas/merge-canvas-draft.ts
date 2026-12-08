import { mergeLanValue, sameLanValue } from "@infinite-canvas/shared/lan-sync";
import { StorageError } from "@infinite-canvas/shared/storage-data";
import type { CanvasDocument } from "@infinite-canvas/shared/canvas/schema/canvas";

const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

function indexed(rows: unknown[]) {
    const entries = new Map<string, unknown>();
    for (const row of rows) {
        if (!object(row)) return;
        const key = typeof row.id === "string" ? row.id : typeof row.owner === "string" && typeof row.domain === "string" ? JSON.stringify([row.owner, row.domain]) : undefined;
        if (key === undefined || entries.has(key)) return;
        entries.set(key, row);
    }
    return entries;
}

/** 只要求本地实际编辑过的字段被保留；远端独立新增或修改的字段不构成冲突。 */
function keepsEdits(base: unknown, draft: unknown, merged: unknown): boolean {
    if (sameLanValue(base, draft) || sameLanValue(draft, merged)) return true;
    if (object(draft) && object(merged) && (base === undefined || object(base))) {
        const before = base ?? {};
        return [...new Set([...Object.keys(before), ...Object.keys(draft)])].every((key) => keepsEdits(before[key], draft[key], merged[key]));
    }
    if (Array.isArray(draft) && Array.isArray(merged) && (base === undefined || Array.isArray(base))) {
        const before = indexed(base ?? []), ours = indexed(draft), after = indexed(merged);
        if (before && ours && after) {
            const sharedOrder = (items: Map<string, unknown>) => [...items.keys()].filter((id) => before.has(id) && ours.has(id) && after.has(id));
            if (!sameLanValue(sharedOrder(before), sharedOrder(ours)) && !sameLanValue(sharedOrder(ours), sharedOrder(after))) return false;
            return [...new Set([...before.keys(), ...ours.keys()])].every((id) => keepsEdits(before.get(id), ours.get(id), after.get(id)));
        }
        // 无 ID 列表允许两端分别追加；其他交叠修改不能断定已保存。
        const original = base ?? [];
        if (!original.every((v, i) => sameLanValue(v, draft[i]) && sameLanValue(v, merged[i]))) return false;
        let next = original.length;
        for (const item of merged.slice(next)) if (next < draft.length && sameLanValue(item, draft[next])) next++;
        return next === draft.length;
    }
    return false;
}

export function mergeCanvasDraft(base: CanvasDocument | null, draft: CanvasDocument, current: CanvasDocument | null): CanvasDocument {
    if (!current) throw new StorageError("STORAGE_CONFLICT");
    const merged = mergeLanValue("projects", base, draft, current) as CanvasDocument;
    const fields = new Set([...Object.keys(base ?? {}), ...Object.keys(draft)]);
    fields.delete("updatedAt"); // 自动生成的编辑时间，不是用户修改的内容。
    for (const key of fields) if (!keepsEdits(base?.[key], draft[key], merged[key])) throw new StorageError("STORAGE_CONFLICT");
    return merged;
}
