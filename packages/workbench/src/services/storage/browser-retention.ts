import { RetentionIndex, retentionSchema } from "@infinite-canvas/shared/storage-files";
import type { StorageCollection } from "@infinite-canvas/shared/storage";
import { assetLibraryKey } from "@infinite-canvas/shared/sync-records";
import { browserStorageTransaction, readIDBRequest } from "@workbench/utils/indexed-db";
import { retentionStore } from "./browser-stores";

export const browserTimers = new RetentionIndex();

/** 仅命中计时中的文件才更新本机记录，不把回收策略写入同步数据。 */
export async function cancelRetention(value: unknown, transaction?: IDBTransaction) {
    const ids = browserTimers.reused(value);
    if (!ids.size) return;
    async function update(tx: IDBTransaction) {
        const store = tx.objectStore(retentionStore);
        const saved = await readIDBRequest(store.get("policy"));
        if (!saved) return;
        const policy = retentionSchema.parse(saved);
        for (const id of ids) delete policy.since[id];
        store.put(policy, "policy");
        browserTimers.reset(policy);
    }
    return transaction ? update(transaction) : browserStorageTransaction([retentionStore], "readwrite", update);
}

export function trackReferences(store: StorageCollection): StorageCollection {
    return {
        getItem: store.getItem.bind(store), iterate: store.iterate.bind(store),
        clear: store.clear.bind(store), removeItem: store.removeItem.bind(store),
        async setItem(key, value) {
            await cancelRetention(key === assetLibraryKey && typeof value === "string" ? JSON.parse(value) : value);
            return store.setItem(key, value);
        },
    };
}
