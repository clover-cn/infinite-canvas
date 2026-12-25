import { z } from "zod";
import { mergeLanValue, sameLanRecord, sameLanValue, type LanSyncCollection, type LanSyncRow } from "./lan-sync.js";
import { assetLibrarySchema } from "./sync-records.js";

// 删除 ID 放在既有端到端加密的资产库记录中，不进入本地业务数据或局域网协议。
const libraryDeletesSchema = z.object({ assets: z.array(z.string().min(1)), folders: z.array(z.string().min(1)) });
type LibraryDeletes = z.infer<typeof libraryDeletesSchema>;

export type CloudSyncEntry = Omit<LanSyncRow, "revision"> & { libraryDeletes?: LibraryDeletes };
export type CloudSyncRow = CloudSyncEntry & Pick<LanSyncRow, "revision">;

export function isCloudDeleted(row: Pick<CloudSyncEntry, "collection" | "value"> | null | undefined) {
    if (row?.value !== null) return false;
    return row.collection === "projects" || row.collection === "chats" || row.collection === "agentRecords" || row.collection === "styles" ||
        row.collection === "imageRecords" || row.collection === "videoRecords" || row.collection === "audioRecords";
}

export function sameCloudRecord(entry: CloudSyncEntry, remote: CloudSyncRow | undefined) {
    return sameLanRecord(entry.collection, entry.value, remote?.value ?? null) &&
        sameLanValue(entry.libraryDeletes, remote?.libraryDeletes);
}

function withoutDeletedLibraryItems(value: unknown, deleted: LibraryDeletes | undefined) {
    if (value == null || !deleted) return value;
    const library = assetLibrarySchema.parse(value);
    const assets = new Set(deleted.assets);
    const folders = new Set(deleted.folders);
    const next = {
        ...library,
        state: {
            ...library.state,
            assets: library.state.assets.filter(({ id }) => !assets.has(id)),
            ...(library.state.folders && { folders: library.state.folders.filter(({ id }) => !folders.has(id)) }),
        },
    };
    // 重新规整已删文件夹中的未删条目和子文件夹，不能让它们指向不存在的父级。
    return mergeLanValue("library", null, next, next);
}

export function mergeCloudRecord(entry: CloudSyncEntry, baseline: CloudSyncRow | null | undefined, remote: CloudSyncRow | undefined): CloudSyncEntry {
    // 已存在的空记录是删除；未查到记录则允许真正的首次上传。基线已见的删除也不能被旧客户端覆盖。
    if (isCloudDeleted(remote) || isCloudDeleted(baseline)) return { ...entry, value: null };
    // 删除资产会保存空库快照。单例文件缺失不是删除全部条目的意图。
    const local = entry.collection === "library" && entry.value === null && baseline ? baseline.value : entry.value;
    const value = mergeLanValue(entry.collection, baseline?.value ?? null, local, remote?.value ?? null);
    if (entry.collection !== "library") return { ...entry, value };
    const empty = { assets: [], folders: [] };
    const prior = libraryDeletesSchema.parse(baseline?.libraryDeletes ?? empty);
    const incoming = libraryDeletesSchema.parse(remote?.libraryDeletes ?? empty);
    const oldLibrary = baseline?.value == null ? undefined : assetLibrarySchema.parse(baseline.value).state;
    const merged = value == null ? undefined : assetLibrarySchema.parse(value).state;
    const deleted: LibraryDeletes = { assets: [], folders: [] };
    for (const kind of ["assets", "folders"] as const) {
        const active = new Set(merged?.[kind]?.map(({ id }) => id));
        const removed = oldLibrary?.[kind]?.filter(({ id }) => !active.has(id)).map(({ id }) => id) ?? [];
        deleted[kind] = [...new Set([...prior[kind], ...incoming[kind], ...removed])].sort();
    }
    if (!deleted.assets.length && !deleted.folders.length) return { ...entry, value };
    return { ...entry, value: withoutDeletedLibraryItems(value, deleted), libraryDeletes: deleted };
}

/** 二次合并同步期间的本机修改时，仍须遵守已收到的云端删除。 */
export function applyCloudRecord(entry: Pick<CloudSyncEntry, "value">, current: unknown, remote: CloudSyncEntry) {
    if (isCloudDeleted(remote)) return null;
    const value = mergeLanValue(remote.collection, entry.value, current, remote.value);
    return remote.collection === "library" ? withoutDeletedLibraryItems(value, remote.libraryDeletes) : value;
}
