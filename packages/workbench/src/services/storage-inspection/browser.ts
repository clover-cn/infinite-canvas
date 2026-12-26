import { browserStorageTransaction, readIDBRequest, appDatabase, openDatabase, pluginDataDatabase, pluginFilesDatabase } from "@workbench/utils/indexed-db";
import localforage from "localforage";
import { cleanSelected, FileInventory, planRetention, readRetention } from "@infinite-canvas/shared/storage-files";
import { assetLibraryKey } from "@infinite-canvas/shared/sync-records";
import { isNativeWorkbench } from "../workbench-device";
import { StorageError } from "@infinite-canvas/shared/storage-data";
import { storageCategoryInfo, type StorageCategoryUsage, type StorageEntry } from "@infinite-canvas/shared/storage-inspection";
import type { StorageInspectionAdapter } from "./runtime";
import { browserStores as stores, localforageBlobProbe, pluginVideoTaskStore, retentionStore } from "../storage/browser-stores";
import { browserResourceReferences } from "../storage/browser-references";
import { browserTimers } from "../storage/browser-retention";
import { nativeMediaEntries, removeNativeMedia } from "../storage/mobile-media";
import { storage } from "../storage/runtime";
import { hasVideoEditor, videoEditor } from "../video-editor/runtime";

export function createBrowserStorageInspection(): StorageInspectionAdapter {
    return {
        async usage() {
            const [{ categories, files, automatic }, estimate] = await Promise.all([inspect("read"), readStorageEstimate()]);
            if (hasVideoEditor()) {
                const videoCache = await videoEditor.getCacheUsage().catch(() => null);
                if (videoCache && videoCache.bytes > 0) {
                    categories.push({ id: "videoEditCache", ...storageCategoryInfo.videoEditCache, bytes: videoCache.bytes, records: videoCache.files });
                }
            }
            return {
                scope: "browser", files, automatic, categories, contentBytes: categories.reduce((sum, category) => sum + category.bytes, 0),
                usedBytes: estimate?.usage ?? null, totalBytes: estimate?.quota ?? null,
                availableBytes: estimate?.quota !== undefined && estimate.usage !== undefined ? Math.max(0, estimate.quota - estimate.usage) : null,
            };
        },
        async entries(category) {
            const store = stores[category];
            if (!store) throw new StorageError("STORAGE_INVALID");
            const database = await openDatabase(appDatabase);
            if (!database) return [];
            try {
                const native = category === "images" || category === "media" ? await nativeMediaEntries(category) : [];
                const legacy = database.objectStoreNames.contains(store) ? await scanStore(database.transaction(store, "readonly").objectStore(store)) : [];
                return [...native, ...legacy];
            } finally {
                database.close();
            }
        },
        references: browserResourceReferences,
        async read(category, key) {
            const store = stores[category];
            if (!store) throw new StorageError("STORAGE_INVALID");
            const value = await (category === "images" || category === "media" ? storage[category] : open(appDatabase, store)).getItem<unknown>(key);
            if (value === null) throw new StorageError("STORAGE_UNAVAILABLE");
            return category === "state" && typeof value === "string" ? JSON.parse(value) : value;
        },
        preview: (key) => open(appDatabase, stores.previews).getItem<Blob>(key),
        async cleanup(ids) {
            if (await otherWorkbenchOpen()) throw new StorageError("STORAGE_CONFLICT");
            const run = async () => (await inspect(new Set(ids))).result;
            return navigator.locks ? navigator.locks.request("infinite-canvas-lan-sync", run) : run();
        },
        async setAutomatic(enabled) {
            if (enabled) {
                if (await otherWorkbenchOpen()) throw new StorageError("STORAGE_CONFLICT");
                await inspect("enable");
            } else {
                await open(appDatabase, retentionStore).setItem("policy", false);
                browserTimers.reset(null);
            }
        },
    };
}

function open(database: string, storeName: string) {
    return localforage.createInstance({ name: database, storeName, driver: localforage.INDEXEDDB });
}

async function readStorageEstimate() {
    try { return await navigator.storage?.estimate?.(); }
    catch { return null; }
}

type ScanMode = "read" | "enable" | "startup" | Set<string>;

function categoryOf(name: string) {
    return Object.keys(stores).find((key) => stores[key] === name)
        ?? (["channels", "workspace_config", pluginVideoTaskStore, retentionStore].includes(name) ? "private" : "other");
}

/** 三个数据库分别读取；主库的引用复核和删除在同一个事务内，扫描失败不执行跨库删除。 */
async function inspect(mode: ScanMode) {
    const inventory = new FileInventory();
    const categories: StorageCategoryUsage[] = [];
    const external = new Map<string, () => Promise<void>>();
    const local = new Map<string, string>();
    const result = { files: 0, bytes: 0, failed: 0 };
    function count(id: string, records: number, bytes: number) {
        let category = categories.find((item) => item.id === id);
        if (!category) {
            category = { id, ...storageCategoryInfo[id as keyof typeof storageCategoryInfo], bytes: 0, records: 0 };
            categories.push(category);
        }
        category.bytes += bytes;
        category.records += records;
    }

    for (const name of [pluginDataDatabase, pluginFilesDatabase]) {
        const db = await openDatabase(name);
        if (!db) continue;
        try {
            const names = Array.from(db.objectStoreNames).filter(store => store !== localforageBlobProbe);
            if (!names.length) continue;
            const tx = db.transaction(names, "readonly");
            await Promise.all(names.map(async store => {
                const entries = await scanStore(tx.objectStore(store), (entry, value) => {
                    if (name === pluginDataDatabase) inventory.reference(value, "插件数据");
                    else {
                        const id = inventory.add("plugin:" + store, entry);
                        external.set(id, () => open(name, store).removeItem(entry.key));
                    }
                });
                count("pluginData", entries.length, entries.reduce((sum, entry) => sum + entry.bytes, 0));
            }));
        } finally { db.close(); }
    }
    for (const collection of ["images", "media"] as const) {
        const rows = await nativeMediaEntries(collection);
        for (const row of rows) {
            const id = inventory.add(collection, row, "native");
            external.set(id, () => removeNativeMedia(collection, row.key));
        }
        count(collection, rows.length, rows.reduce((sum, row) => sum + row.bytes, 0));
    }

    const db = await openDatabase(appDatabase);
    if (!db) throw new StorageError("STORAGE_UNAVAILABLE");
    const names = Array.from(db.objectStoreNames).filter(name => name !== localforageBlobProbe);
    db.close();
    if (![...Object.values(stores), pluginVideoTaskStore, retentionStore].every(name => names.includes(name))) throw new StorageError("STORAGE_UNAVAILABLE");

    let selected = mode instanceof Set ? mode : new Set<string>();
    const policy = await browserStorageTransaction(names, mode === "read" ? "readonly" : "readwrite", async tx => {
        const settings = tx.objectStore(retentionStore);
        let timers = readRetention(await readIDBRequest(settings.get("policy")));
        await Promise.all(names.map(async name => {
            const id = categoryOf(name);
            const entries = await scanStore(tx.objectStore(name), (entry, value) => {
                if (id === "images" || id === "previews" || id === "media") {
                    local.set(inventory.add(id, entry), name);
                    return;
                }
                if ((id === "private" && name !== pluginVideoTaskStore) || id === "promptCache") return;
                const library = id === "state" && entry.key === assetLibraryKey;
                const label = library ? "我的资产" : id === "state" && entry.key.startsWith("capture") ? "设备采集" : name === pluginVideoTaskStore ? "视频任务"
                    : storageCategoryInfo[id as keyof typeof storageCategoryInfo].label;
                const json = id === "state" && typeof value === "string" && (library || /^\s*[\[{]/.test(value));
                inventory.reference(json ? JSON.parse(value) : value, label);
            });
            count(id, entries.length, entries.reduce((sum, entry) => sum + entry.bytes, 0));
        }));
        const files = inventory.resolve();
        if (mode === "enable" || (mode === "startup" && timers)) {
            const plan = planRetention(files, mode === "startup" && timers ? timers : { since: {} }, Date.now());
            timers = plan.policy;
            if (mode === "startup") selected = plan.expired;
        }
        for (const file of files) {
            const store = local.get(file.id);
            if (!store || !selected.has(file.id) || file.sources.length) continue;
            tx.objectStore(store).delete(file.key);
            if (timers) delete timers.since[file.id];
            result.files++;
            result.bytes += file.bytes;
        }
        if (timers && mode !== "read") settings.put(timers, "policy");
        return timers;
    });
    browserTimers.reset(policy);

    if (selected.size) {
        const removed = await cleanSelected(inventory.files.filter(file => external.has(file.id)), selected, file => external.get(file.id)!());
        result.files += removed.files;
        result.bytes += removed.bytes;
        result.failed += removed.failed;
    }
    return { categories, files: inventory.files, automatic: !!policy, result };
}

const windowLock = appDatabase + ":workbench";

/** 先登记当前页面，再决定是否可以独占盘点；已有其他标签页时不自动删除。 */
export async function startBrowserRetention() {
    if (navigator.locks) {
        await new Promise<void>((resolve, reject) => {
            void navigator.locks.request(windowLock, { mode: "shared" }, () => {
                resolve();
                return new Promise<void>(release => window.addEventListener("pagehide", () => release(), { once: true }));
            }).catch(reject);
        });
    }
    const policy = readRetention(await open(appDatabase, retentionStore).getItem("policy"));
    if (!policy) return;
    browserTimers.reset(policy);
    if ((!navigator.locks && !isNativeWorkbench()) || await otherWorkbenchOpen()) return;
    const { result } = await inspect("startup");
    if (result.failed) console.warn("部分未使用文件将留待下次启动重试");
}

async function otherWorkbenchOpen() {
    if (!navigator.locks) return false;
    const { held } = await navigator.locks.query();
    return held?.filter(lock => lock.name === windowLock).length !== 1;
}

function scanStore(store: IDBObjectStore, visit?: (entry: StorageEntry, value: unknown) => void) {
    return new Promise<StorageEntry[]>((resolve, reject) => {
        const entries: StorageEntry[] = [];
        const request = store.openCursor();
        store.transaction.addEventListener("abort", () => reject(store.transaction.error), { once: true });
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) return resolve(entries);
            try {
                const value = cursor.value;
                const entry = { key: cursor.key as string, name: value instanceof File ? value.name : cursor.key as string, bytes: valueBytes(value), mimeType: value instanceof Blob ? value.type : null };
                visit?.(entry, value);
                entries.push(entry);
                cursor.continue();
            } catch (error) { reject(error); }
        };
    });
}

function valueBytes(value: unknown): number {
    if (value instanceof Blob) return value.size;
    if (value instanceof ArrayBuffer) return value.byteLength;
    if (ArrayBuffer.isView(value)) return value.byteLength;
    return new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value)).byteLength;
}
