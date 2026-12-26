import localforage from "localforage";
import type { StorageAdapter, StorageCollection } from "@infinite-canvas/shared/storage";
import { canvasDocumentSchema, sameCanvasVideoRun, type CanvasDocument, type PluginStandaloneWork } from "@infinite-canvas/shared/canvas/schema/canvas";
import { pluginSyncStorageKey } from "@infinite-canvas/shared/sync-data";
import { applyAssetEdits, assetLibraryEditsSchema, assetLibraryKey } from "@infinite-canvas/shared/sync-records";
import { canCompareWorkSync, nextRecordUpdatedAt, sameWorkOwner, serializeStandaloneWork, storedWorkSyncRecord, StorageError, workSyncChangeSchema } from "@infinite-canvas/shared/storage-data";
import { appDatabase, browserStorageTransaction, pluginDataDatabase, pluginFilesDatabase, readIDBRequest } from "@workbench/utils/indexed-db";
import { createBrowserChats } from "./browser-chats";
import { browserStores, pluginOwnerStore, pluginVideoTaskStore, prepareBrowserStorage, retentionStore } from "./browser-stores";
import { cancelRetention, trackReferences } from "./browser-retention";
import { readPluginVideoReceipt, savePluginVideoReceipt } from "./browser-plugin-video-tasks";
import { installBrowserArchive } from "./browser-archive";
import { createMobileMediaCollection } from "./mobile-media";
import { isNativeWorkbench } from "../workbench-device";

type StoredWork = PluginStandaloneWork & { updatedAt?: string };
function businessWork({ updatedAt, ...work }: StoredWork): PluginStandaloneWork { return work; }

function removeCanvasTasks(key?: string) {
    return browserStorageTransaction([pluginVideoTaskStore], "readwrite", async (tx) => {
        tx.objectStore(pluginVideoTaskStore).delete(IDBKeyRange.bound(key === undefined ? ["canvas"] : ["canvas", key], key === undefined ? ["canvas", []] : ["canvas", key, []]));
    });
}

export function createBrowserStorage(): StorageAdapter {
    const instances = new Map<string, LocalForage>();
    function open(name: string, storeName: string) {
        const id = name + "/" + storeName;
        if (!instances.has(id)) instances.set(id, localforage.createInstance({ name, storeName, driver: localforage.INDEXEDDB }));
        return instances.get(id)!;
    }
    const app = (name: string) => open(appDatabase, browserStores[name]);
    const pluginData = (owner: string) => trackReferences(open(pluginDataDatabase, pluginOwnerStore(owner)));
    const pluginFiles = (owner: string) => open(pluginFilesDatabase, pluginOwnerStore(owner));
    const projects = app("projects"), works = app("works"), state = trackReferences(app("state")), preferences = app("preferences");
    const chats = app("chats");
    const images = isNativeWorkbench() ? createMobileMediaCollection("images", app("images")) : app("images");
    const media = isNativeWorkbench() ? createMobileMediaCollection("media", app("media")) : app("media");

    async function writeWork(key: string, value: unknown, operation: "create" | "save" | { expected: Parameters<typeof canCompareWorkSync>[1]; updatedAt: string }) {
        const work = serializeStandaloneWork(key, value);
        return browserStorageTransaction([browserStores.works, retentionStore], "readwrite", async (tx) => {
            const store = tx.objectStore(browserStores.works);
            const existing: StoredWork | undefined = await readIDBRequest(store.get(key));
            if (existing && operation === "create") return sameWorkOwner(existing, work) && existing.title === work.title;
            if (typeof operation === "object") {
                const current = existing ? storedWorkSyncRecord(key, businessWork(existing), existing.updatedAt) : null;
                if (!canCompareWorkSync(current, operation.expected, { id: key, work, updatedAt: operation.updatedAt })) return false;
            } else if (existing && !sameWorkOwner(existing, work)) throw new StorageError("STORAGE_INVALID");
            await cancelRetention(work, tx);
            store.put({ ...work, updatedAt: typeof operation === "object" ? operation.updatedAt : nextRecordUpdatedAt(existing?.updatedAt) }, key);
            return true;
        });
    }

    function updateAssetLibrary(update: (current: unknown) => unknown) {
        return browserStorageTransaction([browserStores.state, retentionStore], "readwrite", async (tx) => {
            const store = tx.objectStore(browserStores.state);
            const raw: string | undefined = await readIDBRequest(store.get(assetLibraryKey));
            const current = raw == null ? null : JSON.parse(raw);
            const next = update(current);
            if (next === current) return;
            await cancelRetention(next, tx);
            if (next === null) store.delete(assetLibraryKey);
            else store.put(JSON.stringify(next), assetLibraryKey);
        });
    }

    return {
        kind: "browser",
        pluginVideoTasks: { prepare: prepareBrowserStorage, read: readPluginVideoReceipt, save: savePluginVideoReceipt },
        async canvasVideoConnection(task, identity, originalFingerprint) {
            const key = ["canvas", task.projectId, task.nodeId, task.runId];
            const write = originalFingerprint !== undefined;
            return browserStorageTransaction(write ? [pluginVideoTaskStore, browserStores.projects] : [pluginVideoTaskStore], write ? "readwrite" : "readonly", async (tx) => {
                const proofs = tx.objectStore(pluginVideoTaskStore);
                const proof = await readIDBRequest(proofs.get(key));
                if (proof !== undefined) return proof.identity === identity && typeof proof.fingerprint === "string" && (!write || proof.fingerprint === originalFingerprint) ? proof.fingerprint : null;
                if (!write) return null;
                const doc: CanvasDocument | undefined = await readIDBRequest(tx.objectStore(browserStores.projects).get(task.projectId));
                const bound = doc?.nodes.find((node) => node.id === task.nodeId && node.type === "video")?.metadata?.webVideoTask;
                if (!bound || doc?.id !== task.projectId || !sameCanvasVideoRun(bound, task)) return null;
                proofs.add({ identity, fingerprint: originalFingerprint }, key);
                return originalFingerprint;
            });
        },
        state,
        updateAssetLibrary,
        async editAssetLibrary(edits) {
            const patch = assetLibraryEditsSchema.safeParse(structuredClone(edits));
            if (!patch.success) throw new StorageError("STORAGE_INVALID");
            await updateAssetLibrary((current) => applyAssetEdits(current, patch.data));
        },
        projects: {
            getItem: projects.getItem.bind(projects), iterate: projects.iterate.bind(projects),
            async setItem(key, value) {
                const parsed = canvasDocumentSchema.safeParse(value);
                if (!parsed.success || parsed.data.id !== key) throw new StorageError("STORAGE_INVALID");
                await cancelRetention(value);
                await projects.setItem(key, structuredClone(value));
                return value;
            },
            updateDocument(key, update) {
                return browserStorageTransaction([browserStores.projects, pluginVideoTaskStore, retentionStore], "readwrite", async (tx) => {
                    const store = tx.objectStore(browserStores.projects);
                    const current: CanvasDocument | null = (await readIDBRequest(store.get(key))) ?? null;
                    const next = update(current);
                    if (next === current) return current;
                    if (next === null) {
                        store.delete(key);
                        tx.objectStore(pluginVideoTaskStore).delete(IDBKeyRange.bound(["canvas", key], ["canvas", key, []]));
                    } else {
                        if (next.id !== key || !canvasDocumentSchema.safeParse(next).success) throw new StorageError("STORAGE_INVALID");
                    await cancelRetention(next, tx);
                    store.put(next, key);
                    }
                    return next;
                });
            },
            async removeItem(key) {
                await projects.removeItem(key);
                await removeCanvasTasks(key);
            },
            async clear() {
                await projects.clear();
                await removeCanvasTasks();
            },
        },
        works: {
            async getItem<T>(key: string) {
                const stored = await works.getItem<StoredWork>(key);
                return stored ? businessWork(stored) as T : null;
            },
            iterate<T, R>(iterator: (value: T, key: string, index: number) => R) {
                return works.iterate<StoredWork, R>((stored, key, index) => iterator(businessWork(stored) as T, key, index));
            },
            async syncRecords() {
                const rows: [string, StoredWork][] = [];
                await works.iterate<StoredWork, void>((row, key) => { rows.push([key, row]); });
                return rows.map(([key, row]) => storedWorkSyncRecord(key, businessWork(row), row.updatedAt));
            },
            async compareSync(expected, next) {
                const change = workSyncChangeSchema.safeParse({ expected, next });
                if (!change.success) throw new StorageError("STORAGE_INVALID");
                return writeWork(next.id, next.work, { expected: structuredClone(change.data.expected), updatedAt: next.updatedAt });
            },
            removeItem: (key) => works.removeItem(key),
            clear: () => works.clear(),
            create: (work) => writeWork(work.workId, work, "create"),
            async setItem(key, value) {
                await writeWork(key, value, "save");
                return value;
            },
        },
        preferences,
        styles: app("styles"),
        imageStyles: app("imageStyles"),
        images, previews: app("previews"), media,
        imageRecords: trackReferences(app("imageRecords")), videoRecords: trackReferences(app("videoRecords")), audioRecords: trackReferences(app("audioRecords")),
        agentRecords: trackReferences(app("agentRecords")),
        chats: createBrowserChats(chats),
        installArchive: installBrowserArchive({ projects, works, chats, preferences, images, media, pluginFiles }),
        pluginFiles,
        pluginData,
        async comparePluginSyncData(owner, domainId, expected, next) {
            if (!domainId.startsWith(owner + ":")) throw new StorageError("STORAGE_INVALID");
            const key = pluginSyncStorageKey(domainId), store = pluginData(owner);
            const current = await store.getItem<{ dataVersion?: unknown }>(key);
            if (JSON.stringify(current ?? null) !== JSON.stringify(expected)) return false;
            if (current && current.dataVersion !== next.dataVersion) throw new StorageError("STORAGE_INVALID");
            await store.setItem(key, structuredClone(next));
            return true;
        },
    };
}
