import { createHash, randomUUID } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { mkdir, open, readFile, readdir, rename, rm, stat, statfs, writeFile, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { tryLock } from "fs-native-extensions";
import { pipeline } from "node:stream/promises";
import { isDeepStrictEqual } from "node:util";
import { Readable } from "node:stream";
import { canvasDocumentSchema, type CanvasDocument, type PluginStandaloneWork } from "@infinite-canvas/shared/canvas/schema/canvas";
import {
    canCompareChatSync, canCompareWorkSync, chatSyncBaseline, nextRecordUpdatedAt, ordinaryChatWrite, projectDeletionSchema, sameChatSyncRecord, sameWorkOwner,
    serializeCanvasDocument, serializeStandaloneWork, serializeStorageData, storedChatSyncRecord, storedWorkSyncRecord, StorageError, workSyncBaseline,
    type ChatSyncRecord, type ProjectDeletion, type StorageChange, type StorageRecord, type WorkSyncRecord,
} from "@infinite-canvas/shared/storage-data";
import { storageCategoryInfo, type StorageCategoryUsage, type StorageEntry, type StorageUsage } from "@infinite-canvas/shared/storage-inspection";
import { collectStorageReferences, referenceCollections, type StorageReference } from "@infinite-canvas/shared/resource-references";
import { cleanSelected, FileInventory, planRetention, readRetention, RetentionIndex, type Retention } from "@infinite-canvas/shared/storage-files";
import type { ModelTask } from "@infinite-canvas/shared/model-http";
import { logger } from "../utils/logger.js";
import { archiveResourceSchema, type ArchiveInstall, type ArchiveResource } from "@infinite-canvas/shared/work-archive";
import { applyAssetEdits, assetLibraryEditsSchema, type AssetLibraryEdits } from "@infinite-canvas/shared/sync-records";
import { mergeLanValue, portableLanValue, retainLanLocalFields, sameLanRecord, sameLanValue, type LanSyncCollection } from "@infinite-canvas/shared/lan-sync";
import { applyCloudRecord, type CloudSyncEntry } from "@infinite-canvas/shared/cloud-records";
import { readDiskJson, writeDiskJson } from "./records.js";
import { pluginSyncStorageKey, pluginSyncStoragePrefix, type PluginSyncDomainSnapshot } from "@infinite-canvas/shared/sync-data";
import { applyWorkspaceConfigMutation, defaultWorkspaceConfig, storedWorkspaceConfigSchema, type WorkspaceConfigMutation } from "@infinite-canvas/shared/workspace-config";

const directories: Record<string, string> = {
    projects: "projects", works: "works", library: "library", scripts: "scripts", state: "state", preferences: "preferences", appPreferences: "app-preferences",
    styles: "styles",
    imageStyles: "image-styles",
    imageRecords: "records/image", videoRecords: "records/video", audioRecords: "records/audio", agentRecords: "records/agent", chats: "chats",
    images: "assets/images", previews: "assets/previews", media: "assets/media", privateChannels: "private/channels", privateConfig: "private/config", task: "private/task",
};
export const publicStorageCollections = ["projects", "works", "library", "styles", "imageStyles", "scripts", "state", "preferences", "appPreferences", "imageRecords", "videoRecords", "audioRecords", "agentRecords", "chats", "images", "previews", "media"] as const;
export const lanStorageCollection = (collection: LanSyncCollection) => collection === "channels" ? "privateChannels" : collection;
const pluginData = "plugins/data", pluginFiles = "plugins/files";
const extensions: Record<string, string> = {
    "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "image/avif": "avif", "image/svg+xml": "svg",
    "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov", "audio/mpeg": "mp3", "audio/wav": "wav", "audio/ogg": "ogg", "audio/mp4": "m4a", "audio/webm": "weba",
};

/** 小写字母、数字、下划线和连字符组成的键直接作文件名，其余用哈希，避免非法字符、路径穿越和大小写不敏感文件系统上的冲突。 */
function safeName(key: string) {
    return /^[a-z0-9_-]{1,100}$/.test(key) ? key : createHash("sha256").update(key).digest("hex");
}

function binaryFile(base: string, mime: string) {
    return `${base}.${extensions[mime] ?? "bin"}`;
}

function isBinary(collection: string) {
    return collection === "images" || collection === "previews" || collection === "media" || collection.startsWith("plugin-files:");
}

async function readNames(directory: string) {
    return readdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
    });
}

/** 只把原件不存在视为可恢复的缺件，其他磁盘错误交给调用方处理。 */
async function assetSize(file: string) {
    try { return (await stat(file)).size; }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
    }
}

/** 读取目录中的 .json 记录；二进制集合的 .json 是元数据，同名文件按 mime 后缀保存原件。 */
async function readRows(directory: string) {
    const names = (await readNames(directory)).filter((name) => name.endsWith(".json"));
    return Promise.all(names.map(async (name) => ({ base: path.join(directory, name.slice(0, -5)), row: JSON.parse(await readFile(path.join(directory, name), "utf8")) as StorageRecord })));
}

export class FsStorage {
    private generating = new Set<string>();
    private timers = new RetentionIndex();

    /** 每次生成分配独立的新键，任务回执落盘或请求结束后统一解除保护。 */
    protectGeneratedAssets() {
        const keys: string[] = [];
        return {
            track: (key: string) => {
                keys.push(key);
                this.generating.add(key);
            },
            release: () => {
                for (const key of keys) this.generating.delete(key);
            },
        };
    }

    private queue: Promise<unknown> = Promise.resolve();
    private assetWrites = new Map<string, Promise<void>>();
    private listeners = new Set<(event: StorageChange) => void>();
    private closing = false;
    private constructor(readonly directory: string, private readonly lock: FileHandle) {}

    static async open(directory: string) {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const lock = await open(path.join(directory, ".canvas.lock"), "a+", 0o600);
        try {
            if (!tryLock(lock.fd)) throw new StorageError("WORKSPACE_LOCKED");
            const manifest = path.join(directory, "workspace.json");
            try {
                const data = JSON.parse(await readFile(manifest, "utf8"));
                if (data.schemaVersion !== 1) throw new StorageError("STORAGE_INVALID");
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
                await writeFile(manifest, JSON.stringify({ schemaVersion: 1, id: randomUUID() }, null, 2), { mode: 0o600 });
            }
            return new FsStorage(directory, lock);
        } catch (error) {
            await lock.close();
            throw error;
        }
    }

    private collectionPath(collection: string) {
        const relative = collection.startsWith("plugin:") ? `${pluginData}/${safeName(collection.slice("plugin:".length))}` : collection.startsWith("plugin-files:") ? `${pluginFiles}/${safeName(collection.slice("plugin-files:".length))}` : directories[collection];
        if (!relative) throw new StorageError("STORAGE_INVALID");
        return path.join(this.directory, relative);
    }

    private recordPath(collection: string, key: string) {
        if (collection === "projects" && !/^[\w-]+$/.test(key)) throw new StorageError("STORAGE_INVALID");
        return path.join(this.collectionPath(collection), `${collection === "projects" ? key : safeName(key)}.json`);
    }

    private binaryPath(collection: string, key: string, mime: string) {
        return binaryFile(this.recordPath(collection, key).slice(0, -5), mime);
    }

    read<T = unknown>(collection: string, key: string) {
        return readDiskJson<StorageRecord<T>>(this.recordPath(collection, key));
    }

    async list(collection: string) {
        return (await readRows(this.collectionPath(collection))).map(({ row }) => row);
    }

    async inspectEntries(collection: string) {
        if (!publicStorageCollections.some((name) => name === collection)) throw new StorageError("STORAGE_INVALID");
        const records = (await this.list(collection)).filter((record) => record.value !== null);
        return Promise.all(records.map(async (record): Promise<StorageEntry> => {
            const binary = isBinary(collection);
            const file = binary ? this.binaryPath(collection, record.key, (record.value as { mime: string }).mime) : this.recordPath(collection, record.key);
            const bytes = binary ? await assetSize(file) : (await stat(file)).size;
            return { key: record.key, name: bytes === null ? `${record.key}（原件缺失）` : record.key, bytes: bytes ?? 0, missing: bytes === null, mimeType: binary ? (record.value as { mime: string }).mime : null };
        }));
    }

    inspectImagePreview(key: string) {
        return this.openAsset("previews", key);
    }

    /** 插件设置的正文不参与盘点，只解析以同步域信封开头的记录。 */
    private async listSyncDomains(collection: string) {
        const directory = this.collectionPath(collection), header = `{\n  "key": "${pluginSyncStoragePrefix}`;
        const texts = await Promise.all((await readNames(directory)).filter((name) => name.endsWith(".json")).map((name) => readFile(path.join(directory, name), "utf8")));
        return texts.filter((text) => text.startsWith(header)).map((text) => {
            try { return JSON.parse(text) as StorageRecord; }
            catch { throw new StorageError("STORAGE_INVALID"); }
        });
    }

    async inspectReferences(resource: ArchiveResource, signal?: AbortSignal) {
        if (!archiveResourceSchema.safeParse(resource).success) throw new StorageError("STORAGE_INVALID");
        const references: StorageReference[] = [];
        for (const collection of referenceCollections(resource)) {
            signal?.throwIfAborted();
            const rows = collection === "library" ? [await this.read("library", "state")] : collection.startsWith("plugin:") ? await this.listSyncDomains(collection) : await this.list(collection);
            for (const row of rows) if (row) references.push(...collectStorageReferences(resource, collection, row.key, row.value));
        }
        signal?.throwIfAborted();
        return references;
    }

    inspectUsage(): Promise<StorageUsage> {
        return this.commit(() => this.readUsage());
    }

    private async readUsage(): Promise<StorageUsage> {
        const { entries, counts } = await this.inventory();
        const automatic = !!await this.retention();
        const [files, disk] = await Promise.all([readFileSizes(this.directory), statfs(this.directory)]);
        const categories: StorageCategoryUsage[] = [];
        const takeFiles = (prefix: string) => {
            let bytes = 0;
            let records = 0;
            for (const [name, size] of files) {
                if (!name.startsWith(`${prefix}/`)) continue;
                bytes += size;
                records += 1;
                files.delete(name);
            }
            return { bytes, records };
        };
        for (const id of publicStorageCollections) {
            categories.push({ id, ...storageCategoryInfo[id], bytes: takeFiles(directories[id]).bytes, records: counts.get(id) ?? 0 });
        }
        const pluginDataUsage = [takeFiles(pluginData), takeFiles(pluginFiles)];
        categories.push({ id: "pluginData", ...storageCategoryInfo.pluginData, bytes: pluginDataUsage[0].bytes + pluginDataUsage[1].bytes, records: pluginDataUsage[0].records + pluginDataUsage[1].records });
        for (const [id, directory] of [["videoEditCache", "cache/video-edit"], ["private", "private"], ["pluginPackages", "plugins"]] as const) {
            categories.push({ id, ...storageCategoryInfo[id], ...takeFiles(directory) });
        }
        categories.push({ id: "other", ...storageCategoryInfo.other, bytes: [...files.values()].reduce((sum, size) => sum + size, 0), records: files.size });
        return {
            scope: "workspace", files: entries, automatic, categories, contentBytes: categories.reduce((sum, category) => sum + category.bytes, 0),
            usedBytes: (disk.blocks - disk.bfree) * disk.bsize, totalBytes: disk.blocks * disk.bsize, availableBytes: disk.bavail * disk.bsize,
        };
    }

    private async inventory() {
        const index = new FileInventory();
        const paths = new Map<string, { base: string; file: string }>();
        const counts = new Map<string, number>();
        const deleted = new Set<string>();
        const scan = async (collection: string, directory: string, label: string) => {
            const rows = await readRows(path.join(this.directory, directory));
            counts.set(collection, rows.filter(({ row }) => row.value !== null).length);
            for (const { base, row } of rows) {
                if (row.value === null) {
                    if (row.deletedAt) deleted.add(collection + ":" + row.key);
                    continue;
                }
                if (!isBinary(collection)) {
                    index.reference(row.value, label);
                    continue;
                }
                const mime = (row.value as { mime: string }).mime;
                if (!row.key || !mime || path.basename(base) !== safeName(row.key)) throw new StorageError("STORAGE_INVALID");
                const file = binaryFile(base, mime);
                const info = await stat(file).catch((error: NodeJS.ErrnoException) => {
                    if (error.code !== "ENOENT") throw error;
                });
                if (!info) continue;
                const id = index.add(collection, { key: row.key, name: row.key, bytes: info.size, mimeType: mime }, info.mtimeMs);
                paths.set(id, { base, file });
                if (this.assetWrites.has(base + ".json")) index.reference(row.key, "写入中");
            }
        };
        for (const id of publicStorageCollections) await scan(id, directories[id], storageCategoryInfo[id].label);
        for (const row of await this.list("privateConfig")) {
            if (row.key.startsWith("capture")) index.reference(row.value, "设备采集");
        }
        for (const root of [pluginData, pluginFiles]) {
            const folders = await readdir(path.join(this.directory, root), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
                if (error.code !== "ENOENT") throw error;
                return [];
            });
            for (const folder of folders) {
                if (!folder.isDirectory()) continue;
                const prefix = root === pluginData ? "plugin:" : "plugin-files:";
                await scan(prefix + folder.name, path.join(root, folder.name), "插件数据");
            }
        }
        for (const { value } of await this.list("task")) {
            const snapshot = (value as { snapshot?: ModelTask } | null)?.snapshot;
            const target = snapshot?.target;
            // 已删除画布或创作记录的完成回执不再独自占用原件。其他记录的引用仍然生效。
            if (snapshot?.status === "completed" && target && target.page !== "plugin" && !index.has(snapshot.taskId)) {
                const owner = target.page === "canvas" ? "projects:" + target.projectId : target.page + "Records:" + target.recordId;
                if (deleted.has(owner)) continue;
            }
            index.reference(value, "生成任务");
        }
        for (const key of this.generating) index.reference(key, "生成中");
        return { entries: index.resolve(), paths, counts };
    }

    private get retentionPath() { return path.join(this.directory, "private", "retention.json"); }

    private async retention() {
        return readRetention(await readDiskJson(this.retentionPath));
    }

    private async saveRetention(policy: Retention | null) {
        await writeDiskJson(this.retentionPath, policy ?? false);
        this.timers.reset(policy);
    }

    setAutomatic(enabled: boolean) {
        return this.commit(async () => {
            if (!enabled) return this.saveRetention(null);
            const { entries } = await this.inventory();
            const { policy } = planRetention(entries, { since: {} }, Date.now());
            await this.saveRetention(policy);
        });
    }

    /** 启动时在共享与模型任务恢复前执行，此时工作区仍由本进程独占。 */
    async reclaimOnStartup() {
        const previous = await this.retention();
        if (!previous) return;
        this.timers.reset(previous);
        const inventory = await this.inventory();
        const { policy, expired } = planRetention(inventory.entries, previous, Date.now());
        await this.saveRetention(policy);
        const result = await this.removeFiles(inventory, expired, policy);
        if (result.failed) logger.warn("部分未使用文件将留待下次启动重试", { failed: result.failed });
    }

    cleanup(ids: Set<string>, busy = () => false) {
        return this.commit(async () => {
            const inventory = await this.inventory();
            if (busy()) throw new StorageError("STORAGE_CONFLICT");
            return this.removeFiles(inventory, ids, await this.retention());
        });
    }

    private async removeFiles({ entries, paths }: Awaited<ReturnType<FsStorage["inventory"]>>, ids: Set<string>, policy: Retention | null) {
        const result = await cleanSelected(entries, ids, async ({ id, key }) => {
            const { file, base } = paths.get(id)!;
            if (this.generating.has(key) || this.assetWrites.has(base + ".json")) throw new StorageError("STORAGE_CONFLICT");
            await rm(file);
            await rm(base + ".json");
            if (policy) delete policy.since[id];
        });
        if (policy && result.files) await this.saveRetention(policy);
        return result;
    }

    private commit<T>(operation: () => Promise<T>) {
        if (this.closing) return Promise.reject(new StorageError("STORAGE_UNAVAILABLE"));
        return this.enqueue(operation);
    }

    private enqueue<T>(operation: () => Promise<T>) {
        const pending = this.queue.then(operation);
        this.queue = pending.catch(() => undefined);
        return pending;
    }

    private async replace(collection: string, record: StorageRecord, clientId: string) {
        const reused = this.timers.reused(record.value);
        if (reused.size) {
            const policy = await this.retention();
            if (policy) {
                for (const id of reused) delete policy.since[id];
                await this.saveRetention(policy);
            }
        }
        record.revision = randomUUID();
        await writeDiskJson(this.recordPath(collection, record.key), record);
        this.notify(collection, record.key, clientId, record);
        return record;
    }

    private notify(collection: string, key: string, clientId: string, record?: StorageRecord) {
        const task = collection === "task" ? (record?.value as { snapshot?: StorageChange["task"] } | null)?.snapshot : undefined;
        const event = { collection, key, clientId, revision: record?.revision, task };
        for (const listener of this.listeners) {
            try { listener(event); }
            catch (error) { logger.error("存储变更通知失败", { collection, key, error }); }
        }
    }

    installArchive(install: ArchiveInstall, clientId: string) {
        return this.commit(async () => {
            const { target } = install;
            const [collection, key] = target.kind === "canvas" ? ["projects", target.document.id] : ["works", target.work.workId];
            if ((await this.read(collection, key))?.value) return;
            for (const { resource, blob } of install.files) {
                const owner = resource.collection === "plugin-files" ? `plugin-files:${resource.owner}` : resource.collection;
                await this.writeAsset(owner, resource.key, Readable.from(Buffer.from(await blob.arrayBuffer())), blob.type, clientId, "archive");
            }
            if (target.kind === "canvas") {
                for (const thread of target.threads) await this.replace("chats", { key: thread.id, value: thread }, clientId);
                await this.replace(collection, { key, value: serializeCanvasDocument(target.document) }, clientId);
            } else await this.replace(collection, { key, value: serializeStandaloneWork(key, target.work), updatedAt: nextRecordUpdatedAt() }, clientId);
        });
    }

    createWork(key: string, value: unknown, clientId: string) {
        const work = serializeStandaloneWork(key, value);
        return this.commit(async () => {
            const previous = (await this.read<PluginStandaloneWork>("works", key))?.value;
            if (previous) return sameWorkOwner(previous, work) && previous.title === work.title;
            await this.replace("works", { key, value: work, updatedAt: nextRecordUpdatedAt() }, clientId);
            return true;
        });
    }

    compareWorkSync(key: string, expected: string | null, next: WorkSyncRecord, clientId: string) {
        if (key !== next.id) throw new StorageError("STORAGE_INVALID");
        return this.commit(async () => {
            const record = await this.read<PluginStandaloneWork>("works", key);
            const current = record?.value == null ? null : storedWorkSyncRecord(key, record.value, record.updatedAt);
            const digest = current && createHash("sha256").update(workSyncBaseline(current)).digest("hex");
            if (digest !== expected || !canCompareWorkSync(current, current, next)) return false;
            await this.replace("works", { key, value: next.work, updatedAt: next.updatedAt }, clientId);
            return true;
        });
    }

    writeChat(key: string, next: ChatSyncRecord | null, clientId: string, expected?: string | null, expectedRevision?: string | null) {
        if (next && next.id !== key) throw new StorageError("STORAGE_INVALID");
        return this.commit(async () => {
            const raw = await this.read("chats", key);
            if (expectedRevision !== undefined && (raw?.revision ?? null) !== expectedRevision) throw new StorageError("STORAGE_CONFLICT");
            const current = raw && storedChatSyncRecord(raw);
            let record = next;
            if (expected !== undefined) {
                const digest = current && createHash("sha256").update(chatSyncBaseline(current)).digest("hex");
                if (!next || expected !== digest || !canCompareChatSync(current, current, next)) return false;
                if (next.thread && (await this.read<CanvasDocument>("projects", next.projectId))?.value?.id !== next.projectId) return false;
            } else record = ordinaryChatWrite(current, next);
            if (record && (!current || !sameChatSyncRecord(current, record))) {
                return this.replace("chats", { key, value: record.thread, ...(!record.thread && { projectId: record.projectId, deletedAt: record.updatedAt }) }, clientId);
            }
            return raw ?? { key, value: null };
        });
    }

    updateWorkspaceConfig(change: WorkspaceConfigMutation, clientId: string) {
        return this.commit(async () => {
            const previous = await this.read("privateConfig", "workspace");
            const parsed = storedWorkspaceConfigSchema.safeParse(previous?.value ?? defaultWorkspaceConfig);
            if (!parsed.success) throw new StorageError("STORAGE_INVALID");
            const next = applyWorkspaceConfigMutation(parsed.data, change);
            if (!next) return false;
            await this.replace("privateConfig", { key: "workspace", value: next }, clientId);
            return true;
        });
    }

    comparePluginSyncData(owner: string, domainId: string, expected: string | null, next: PluginSyncDomainSnapshot, clientId: string) {
        return this.commit(async () => {
            if (!domainId.startsWith(owner + ":")) throw new StorageError("STORAGE_INVALID");
            const collection = "plugin:" + owner, key = pluginSyncStorageKey(domainId);
            const current = (await this.read<PluginSyncDomainSnapshot>(collection, key))?.value;
            const digest = current == null ? null : createHash("sha256").update(JSON.stringify(current)).digest("hex");
            if (digest !== expected) return false;
            if (current && current.dataVersion !== next.dataVersion) throw new StorageError("STORAGE_INVALID");
            await this.replace(collection, { key, value: next }, clientId);
            return true;
        });
    }

    deleteProject(key: string, deletion: ProjectDeletion, clientId: string, expectedRevision?: string | null) {
        return this.commit(async () => {
            if (!projectDeletionSchema.safeParse(deletion).success || (deletion.expectedDocument && deletion.expectedDocument.id !== key)) throw new StorageError("STORAGE_INVALID");
            const current = await this.read<CanvasDocument>("projects", key);
            if (expectedRevision !== undefined && (current?.revision ?? null) !== expectedRevision) throw new StorageError("STORAGE_CONFLICT");
            if (deletion.deletedAt !== undefined) {
                if (current && (current.deletedAt === deletion.deletedAt || Date.parse(current.value?.updatedAt ?? current.deletedAt!) > Date.parse(deletion.deletedAt))) return current;
            } else if (current && (current.value === null || (deletion.expectedDocument !== undefined && !isDeepStrictEqual(deletion.expectedDocument, current.value)))) {
                return current;
            }
            return this.replace("projects", { key, value: null, deletedAt: deletion.deletedAt ?? new Date().toISOString() }, clientId);
        });
    }

    save(collection: string, key: string, value: unknown, clientId: string, expectedRevision?: string | null) {
        if (isBinary(collection)) return Promise.reject(new StorageError("STORAGE_INVALID"));
        if (collection === "projects" && value === null) return this.deleteProject(key, {}, clientId, expectedRevision);
        if (collection === "chats") return this.writeChat(key, value === null ? null : storedChatSyncRecord({ key, value: structuredClone(value) }), clientId, undefined, expectedRevision).then((record) => {
            if (!record) throw new StorageError("STORAGE_INVALID");
            return record;
        });
        return this.commit(async () => {
            if (expectedRevision !== undefined && ((await this.read(collection, key))?.revision ?? null) !== expectedRevision) throw new StorageError("STORAGE_CONFLICT");
            let updatedAt: string | undefined;
            if (collection === "projects" && value !== null) {
                const result = canvasDocumentSchema.safeParse(value);
                if (!result.success || result.data.id !== key) throw new StorageError("STORAGE_INVALID");
                value = serializeCanvasDocument(value as CanvasDocument);
            } else if (collection === "works" && value !== null) {
                const work = serializeStandaloneWork(key, value);
                const previous = await this.read<PluginStandaloneWork>(collection, key);
                if (previous?.value && !sameWorkOwner(previous.value, work)) throw new StorageError("STORAGE_INVALID");
                value = work;
                updatedAt = nextRecordUpdatedAt(previous?.updatedAt);
            } else if (collection !== "library" && !collection.startsWith("plugin:") && !(collection === "privateConfig" && key === "workspace")) value = serializeStorageData(value);
            return this.replace(collection, { key, value, ...(updatedAt && { updatedAt }), ...(value === null && { deletedAt: new Date().toISOString() }) }, clientId);
        });
    }

    // 清单读取后文件仍可能消失；只有明确的删除记录才能触发关联聊天清理。
    private async syncProjectDeleted(projectId: string) {
        const project = await this.read("projects", projectId);
        if (!project || (project.value === null && !project.deletedAt)) throw new StorageError("STORAGE_UNAVAILABLE");
        return project.value === null;
    }

    mergeLanRecord(collection: LanSyncCollection, key: string, base: unknown, next: unknown, clientId: string) {
        return this.commit(async () => {
            const name = lanStorageCollection(collection);
            const row = await this.read(name, key);
            const previous = portableLanValue(collection, key, row?.value);
            const before = portableLanValue(collection, key, base), ours = portableLanValue(collection, key, next);
            if (!row && before !== null) throw new StorageError("STORAGE_UNAVAILABLE");
            let merged = row?.value === null && before === null ? null : mergeLanValue(collection, before, ours, previous);
            const chat = collection === "chats" ? (merged ?? previous ?? before) as { projectId?: string } | null : null;
            const projectId = chat?.projectId ?? row?.projectId;
            if (merged && projectId && await this.syncProjectDeleted(projectId)) merged = null;
            if (row && sameLanValue(previous, merged)) return row;
            const value = retainLanLocalFields(collection, merged, row?.value);
            return this.replace(name, {
                key, value, ...(value === null && { deletedAt: new Date().toISOString() }),
                ...(projectId && { projectId }),
            }, clientId);
        });
    }

    /** 将远端主机返回的新记录合并到本地磁盘存储；若同步期间本地有新修改，返回 needsPush 触发下一轮推送。 */
    applyLanSyncRecord(collection: LanSyncCollection, key: string, snapshot: unknown, remote: unknown, clientId: string, cloud?: CloudSyncEntry) {
        return this.commit(async () => {
            const name = lanStorageCollection(collection);
            const row = await this.read(name, key);
            const current = portableLanValue(collection, key, row?.value);
            const before = portableLanValue(collection, key, snapshot);
            const host = portableLanValue(collection, key, remote);
            if (!row && before !== null) throw new StorageError("STORAGE_UNAVAILABLE");
            let merged = cloud
                ? applyCloudRecord({ value: before }, current, { ...cloud, value: collection === "chats" && row?.value === null ? null : host })
                : mergeLanValue(collection, before, current, host);
            const chat = collection === "chats" ? (merged ?? current ?? before) as { projectId?: string } | null : null;
            const projectId = chat?.projectId ?? row?.projectId;
            if (merged && projectId && await this.syncProjectDeleted(projectId)) merged = null;
            if (!sameLanRecord(collection, current, merged)) {
                const value = retainLanLocalFields(collection, merged, row?.value);
                await this.replace(name, {
                    key, value, ...(value === null && { deletedAt: new Date().toISOString() }),
                    ...(projectId && { projectId }),
                }, clientId);
            }
            return { needsPush: !sameLanRecord(collection, merged, host) };
        });
    }

    editAssetLibrary(edits: AssetLibraryEdits, clientId: string) {
        const change = assetLibraryEditsSchema.safeParse(structuredClone(edits));
        if (!change.success) return Promise.reject(new StorageError("STORAGE_INVALID"));
        return this.commit(async () => {
            const current = await this.read("library", "state");
            await this.replace("library", { key: "state", value: applyAssetEdits(current?.value ?? null, change.data) }, clientId);
        });
    }

    /** 同一原件按调用顺序写入或删除，其他记录不等待网络传输。 */
    private orderAsset(collection: string, key: string, operation: () => Promise<void>) {
        if (this.closing) return Promise.reject(new StorageError("STORAGE_UNAVAILABLE"));
        const id = this.recordPath(collection, key);
        const pending = (this.assetWrites.get(id) ?? Promise.resolve()).then(operation);
        const settled = pending.catch(() => {}).finally(() => {
            if (this.assetWrites.get(id) === settled) this.assetWrites.delete(id);
        });
        this.assetWrites.set(id, settled);
        return pending;
    }

    private async writeAsset(collection: string, key: string, source: Readable, mime: string, clientId: string, mode: "upload" | "sync" | "archive") {
        if (!isBinary(collection)) throw new StorageError("STORAGE_INVALID");
        const target = this.binaryPath(collection, key, mime), temporary = `${target}.${randomUUID()}.tmp`;
        const publish = async () => {
            if (mode === "sync") {
                const existing = await this.openAsset(collection, key);
                if (existing) {
                    await existing.handle.close();
                    return;
                }
            }
            const previous = await this.read<{ mime: string }>(collection, key);
            const oldFile = previous?.value ? this.binaryPath(collection, key, previous.value.mime) : undefined;
            await rename(temporary, target);
            await writeDiskJson(this.recordPath(collection, key), { key, value: { mime } });
            if (oldFile && oldFile !== target) {
                await rm(oldFile, { force: true }).catch((error) => logger.warn("清理已替换的旧素材失败", { collection, key, error }));
            }
            this.notify(collection, key, clientId);
        };
        await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        try {
            await pipeline(source, createWriteStream(temporary, { mode: 0o600 }));
            // 作品导入已在整体事务内，不能重复排队。关闭时允许已接收的上传完成提交。
            if (mode === "archive") await publish();
            else await this.enqueue(publish);
        } finally { await rm(temporary, { force: true }); }
    }

    saveAsset(collection: string, key: string, source: Readable, mime: string, clientId: string) {
        return this.orderAsset(collection, key, () => this.writeAsset(collection, key, source, mime, clientId, "upload"));
    }

    saveLanAsset(collection: string, key: string, source: Readable, mime: string, clientId: string) {
        return this.orderAsset(collection, key, async () => {
            const existing = await this.openAsset(collection, key);
            if (existing) {
                await existing.handle.close();
                source.resume();
                return;
            }
            await this.writeAsset(collection, key, source, mime, clientId, "sync");
        });
    }

    removeAsset(collection: string, key: string, clientId: string) {
        return this.orderAsset(collection, key, () => this.enqueue(async () => {
            if (!isBinary(collection)) throw new StorageError("STORAGE_INVALID");
            const record = await this.read<{ mime: string }>(collection, key);
            await rm(this.recordPath(collection, key), { force: true });
            if (record?.value) await rm(this.binaryPath(collection, key, record.value.mime), { force: true });
            this.notify(collection, key, clientId);
        }));
    }

    async openAsset(collection: string, key: string) {
        if (!isBinary(collection)) throw new StorageError("STORAGE_INVALID");
        const record = await this.read<{ mime: string }>(collection, key);
        if (!record?.value) return null;
        try {
            return { handle: await open(this.binaryPath(collection, key, record.value.mime), constants.O_RDONLY | constants.O_NOFOLLOW), mime: record.value.mime };
        } catch (error) {
            // 索引仍在而原件已丢失时，允许同步重新下载并写入原件。
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
            throw error;
        }
    }

    /** 返回已落盘原件的只读磁盘路径，供本地 FFmpeg 零拷贝处理。 */
    async resolveAssetPath(collection: "images" | "media", key: string) {
        const record = await this.read<{ mime: string }>(collection, key);
        if (!record?.value) return null;
        const filePath = this.binaryPath(collection, key, record.value.mime);
        const bytes = await assetSize(filePath);
        if (bytes === null) return null;
        return { filePath, mime: record.value.mime, bytes };
    }

    subscribe(listener: (event: StorageChange) => void) {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }

    async close() {
        this.closing = true;
        try {
            await Promise.all(this.assetWrites.values());
            await this.queue;
        } finally {
            this.listeners.clear();
            await this.lock.close();
        }
    }
}

async function readFileSizes(directory: string, prefix = ""): Promise<Map<string, number>> {
    const files = new Map<string, number>();
    for (const entry of await readdir(path.join(directory, prefix), { withFileTypes: true })) {
        const name = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
            for (const [file, size] of await readFileSizes(directory, name)) files.set(file, size);
        } else if (entry.isFile() && !name.endsWith(".tmp")) {
            const size = await assetSize(path.join(directory, name));
            if (size !== null) files.set(name, size);
        }
    }
    return files;
}
