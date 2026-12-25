import stringify from "fast-json-stable-stringify";
import { z } from "zod";
import { canvasDocumentSchema } from "./canvas/schema/canvas.js";
import { assetLibrarySchema, assetResources, generationResources, portableGenerationRecord } from "./sync-records.js";
import { archiveThreadSchema, chatImageKeys } from "./chat.js";
import { canvasDocumentNodes, canvasNodeMedia } from "./canvas/ops/archive-resources.js";
import { serializeCanvasDocument, serializeStorageData, StorageError } from "./storage-data.js";
import { channelsSchema } from "./channels.js";
import { audioReferenceModes, modelCapabilities } from "./models.js";
import { reasoningEfforts } from "./model-execution.js";

export const appPreferencesKey = "app-preferences";
const imageToolbarSchema = z.object({
    order: z.array(z.string()).optional(),
    visibility: z.record(z.string(), z.boolean()),
    showLabels: z.boolean(),
});
export type ImageToolbarPreferences = z.infer<typeof imageToolbarSchema>;

// 图片上的提取结果允许保留未填完的编辑内容，收藏时再校验名称和色值。
const imageStyleSchema = z.object({
    name: z.string(), category: z.string(), subcategory: z.string(), prompt: z.string(),
    colors: z.array(z.object({ label: z.string(), value: z.string() })),
});
const imageStyleRecord = z.union([imageStyleSchema, z.object({ deleted: z.literal(true) })]);
export type ImageStyleRecord = z.infer<typeof imageStyleRecord>;
const styleText = z.string().trim().min(1);
export const canvasStyleSchema = imageStyleSchema.extend({
    name: styleText, prompt: styleText,
    category: z.string().trim().default(""), subcategory: z.string().trim().default(""),
    colors: z.array(z.object({ label: styleText, value: z.string().regex(/^#[0-9a-f]{6}$/i) })),
});
const libraryStyleSchema = canvasStyleSchema.extend({ id: z.string(), updatedAt: z.number() });

export const appPreferencesSchema = z.object({
    imageToolbar: imageToolbarSchema,
    imageModel: z.string(),
    videoModel: z.string(),
    textModel: z.string(),
    reasoningEffort: z.enum(reasoningEfforts),
    audioModel: z.string(),
    canvasImageCount: z.string(),
    autoFocusOnSelect: z.boolean(),
    hideTrialModels: z.boolean(),
    systemPrompt: z.string(),
    generationOptions: z.record(z.string(), z.array(z.object({ value: z.string(), label: z.string(), enabled: z.boolean(), custom: z.boolean().optional() }))),
}).partial();

export const lanSyncCollections = ["scripts", "channels", "appPreferences", "library", "projects", "chats", "agentRecords", "imageRecords", "videoRecords", "audioRecords", "styles", "imageStyles"] as const;
export const lanSyncCollectionSchema = z.enum(lanSyncCollections);
export type LanSyncCollection = z.infer<typeof lanSyncCollectionSchema>;
export const lanSingletonKeys: Partial<Record<LanSyncCollection, string>> = { channels: "channels", appPreferences: "state", scripts: "state", library: "state" };
export type LanSyncRow = { collection: LanSyncCollection; key: string; revision: string; value: unknown };
/** 原件未齐的记录在下次对账时仍需检查，即使双方记录版本一致。 */
export type LanBaseline = LanSyncRow & { missingMedia?: boolean };
export const lanMissingMediaMessage = "部分原件暂时缺失，其他记录已同步。恢复原件后重新连接即可补传。";
export type LanRecordTarget = Pick<LanSyncRow, "collection" | "key">;

/** 对话依赖父画布，单例可能共用存储键，这两类变更仍按集合顺序完整对账。 */
export function lanRecordTarget(collection?: string, key?: string): LanRecordTarget | undefined {
    if (!key || typeof key !== "string" || collection === "chats") return;
    const result = lanSyncCollectionSchema.safeParse(collection);
    if (result.success && !lanSingletonKeys[result.data]) return { collection: result.data, key };
}

export type LanSyncMedia = { collection: "images" | "media"; key: string };
export const lanSyncWriteSchema = z.object({ base: z.unknown(), value: z.unknown(), clientId: z.string().min(1) })
    .strict().refine((row) => row.base !== undefined && row.value !== undefined);
const generationFields = z.object({ generationId: z.string().optional(), sessionId: z.string().optional(), error: z.string().optional(),
    slots: z.array(z.object({ id: z.string(), error: z.string().optional() })).optional() });
const lanScriptsSchema = z.object({ version: z.literal(1), state: z.object({
    scripts: z.array(z.object({ id: z.string(), name: z.string(), description: z.string(), capability: z.enum(modelCapabilities),
        audioReference: z.enum(audioReferenceModes).optional(), source: z.string(), logo: z.string().optional(), invertInDark: z.boolean().optional() })),
    removedBuiltinIds: z.array(z.string()),
}) });

export const sameLanValue = (a: unknown, b: unknown): boolean => stringify(a) === stringify(b);

export function sameLanRecord(collection: LanSyncCollection, a: unknown, b: unknown) {
    if (collection !== "chats" || !object(a) || !object(b)) return sameLanValue(a, b);
    const { updatedAt: _a, ...first } = a, { updatedAt: _b, ...second } = b;
    return sameLanValue(first, second);
}

function object(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function keyed(items: unknown[], field: string) {
    const entries = new Map<string, unknown>();
    for (const item of items) {
        const key = object(item) && item[field];
        if (typeof key !== "string" || entries.has(key)) return;
        entries.set(key, item);
    }
    return entries;
}

/** 同一属性冲突时采用主机已接收的值。删除优先于对同一条记录的编辑。 */
function mergeValue(base: unknown, local: unknown, host: unknown, fieldName?: string): unknown {
    if (sameLanValue(local, base) || sameLanValue(local, host)) return host;
    if (sameLanValue(host, base)) return local;
    if (base !== undefined && (local === undefined || host === undefined)) return undefined;
    if (object(local) && object(host) && (base === undefined || object(base))) {
        const before = base ?? {};
        const keys = new Set([...Object.keys(before), ...Object.keys(host), ...Object.keys(local)]);
        return Object.fromEntries([...keys].flatMap((key) => {
            const get = (row: Record<string, unknown>) => Object.hasOwn(row, key) ? row[key] : undefined;
            const value = mergeValue(get(before), get(local), get(host), fieldName === undefined ? undefined : key);
            return value === undefined ? [] : [[key, value]];
        }));
    }
    if (Array.isArray(local) && Array.isArray(host) && (base === undefined || Array.isArray(base))) {
        const before = base ?? [];
        // 工具顺序和色卡按完整列表解决并发冲突，不能合并成重复的两组。
        if (fieldName === "order" || fieldName === "colors") return host;
        const field = fieldName === "models" ? "name" : "id";
        const old = keyed(before, field), ours = keyed(local, field), theirs = keyed(host, field);
        if (old && ours && theirs) {
            return [...new Set([...theirs.keys(), ...ours.keys()])].flatMap((id) => {
                const value = mergeValue(old.get(id), ours.get(id), theirs.get(id), fieldName);
                return value === undefined ? [] : [value];
            });
        }
        // 模型上下文的并行追加保留两段顺序。同一个回合的重复回执在前面的相等判断中消除。
        if (before.every((item, index) => sameLanValue(item, local[index]) && sameLanValue(item, host[index]))) {
            let common = before.length;
            while (common < local.length && common < host.length && sameLanValue(local[common], host[common])) common++;
            return [...host, ...local.slice(common)];
        }
    }
    if (local === undefined) return host;
    if (host === undefined) return local;
    return host;
}

export function mergeLanValue(collection: LanSyncCollection, base: unknown, local: unknown, host: unknown) {
    // 同一图片重新提取时仍使用原键，已见过删除的设备可以写入新结果。
    if (collection === "imageStyles") {
        if (sameLanValue(local, base)) return host ?? null;
        if (sameLanValue(host, base)) return local ?? null;
        if ((object(local) && local.deleted === true) || (object(host) && host.deleted === true)) return { deleted: true };
        return host ?? local ?? null;
    }
    const field = collection === "channels" || collection === "appPreferences" || collection === "styles" ? collection : undefined;
    const value = mergeValue(base ?? undefined, local ?? undefined, host ?? undefined, field) ?? null;
    if (value === null) return value;
    if (collection === "scripts") {
        const directory = lanScriptsSchema.parse(value);
        const removals = (row: unknown) => new Set((row as z.infer<typeof lanScriptsSchema> | null)?.state.removedBuiltinIds);
        const before = removals(base), ours = removals(local), theirs = removals(host);
        directory.state.removedBuiltinIds = [...new Set([...theirs, ...ours])].filter((id) => !before.has(id) || ours.has(id) && theirs.has(id));
        return directory;
    }
    if (collection === "projects" && object(value)) {
        const document = canvasDocumentSchema.parse(value);
        const ids = new Set(document.nodes.map(({ id }) => id));
        document.connections = document.connections.filter(({ fromNodeId, toNodeId }) => ids.has(fromNodeId) && ids.has(toNodeId));
        return document;
    }
    if (collection === "library") {
        const library = assetLibrarySchema.parse(value);
        const folders = library.state.folders ?? [];
        const parentIds = new Map(folders.map(({ id, parentId }) => [id, parentId]));
        for (const folder of folders) {
            const visited = new Set([folder.id]);
            let parent = folder.parentId;
            while (parent && parent !== "default") {
                if (visited.has(parent) || !parentIds.has(parent)) {
                    folder.parentId = null;
                    parentIds.set(folder.id, null);
                    break;
                }
                visited.add(parent);
                parent = parentIds.get(parent) ?? null;
            }
        }
        for (const asset of library.state.assets) {
            if (asset.folderId && asset.folderId !== "default" && !parentIds.has(asset.folderId)) delete asset.folderId;
        }
        return library;
    }
    if (collection === "chats") {
        const thread = archiveThreadSchema.parse(value);
        const time = (candidate: unknown) => object(candidate) && typeof candidate.updatedAt === "string" ? Date.parse(candidate.updatedAt) : 0;
        return { ...thread, updatedAt: new Date(Math.max(time(thread), time(local), time(host))).toISOString() };
    }
    return value;
}

/** 同步配置和业务数据时去掉设备自己的任务连接与插件贡献。 */
export function portableLanValue(collection: LanSyncCollection, key: string, value: unknown): unknown {
    const expected = lanSingletonKeys[collection];
    if (expected && key !== expected) throw new StorageError("STORAGE_INVALID");
    if (value == null) return null;
    if (collection === "appPreferences") return appPreferencesSchema.parse(value);
    if (collection === "imageStyles") {
        if (!/^[a-f0-9]{64}$/.test(key)) throw new StorageError("STORAGE_INVALID");
        return imageStyleRecord.parse(value);
    }
    if (collection === "channels") {
        const parsed = channelsSchema.safeParse(value);
        if (!parsed.success) throw new StorageError("STORAGE_INVALID");
        return parsed.data.map((channel) => ({ ...channel, groups: channel.groups.map(({ hasApiKey: _status, ...group }) => group) }));
    }
    if (collection === "scripts") {
        const parsed = lanScriptsSchema.safeParse(value);
        if (!parsed.success) throw new StorageError("STORAGE_INVALID");
        return parsed.data;
    }
    if (collection === "projects") {
        const { pluginDomains: _domains, ...doc } = canvasDocumentSchema.parse(value);
        if (doc.id !== key) throw new StorageError("STORAGE_INVALID");
        return serializeCanvasDocument({
            ...doc, nodes: doc.nodes.map((node) => {
                if (!node.metadata) return node;
                const { webVideoTask: _task, webVideoSubmissionId: _submission, tasks: _tasks, ...metadata } = node.metadata;
                return { ...node, metadata };
            }),
        });
    }
    if (collection === "library") return assetLibrarySchema.parse(value);
    if (collection === "chats") {
        const chat = archiveThreadSchema.parse(value);
        if (chat.id !== key) throw new StorageError("STORAGE_INVALID");
        return serializeStorageData(chat);
    }
    if (!object(value) || value.id !== key) throw new StorageError("STORAGE_INVALID");
    if (collection === "styles") return libraryStyleSchema.parse(value);
    if (collection === "agentRecords") return serializeStorageData(value);
    const kind = collection === "imageRecords" ? "image" : collection === "videoRecords" ? "video" : "audio";
    const log = portableGenerationRecord(kind, value);
    const fields = generationFields.parse(value);
    return { ...log, ...fields, kind, ...(kind === "image" && "images" in log && { slots: fields.slots ?? log.images.map(({ id }) => ({ id })) }) };
}

export function lanMediaReferences(collection: LanSyncCollection, value: unknown): LanSyncMedia[] {
    if (collection === "scripts" || collection === "channels" || collection === "appPreferences" || collection === "styles" || collection === "imageStyles") return [];
    if (!object(value)) return [];
    if (collection === "projects") return canvasNodeMedia(canvasDocumentNodes(canvasDocumentSchema.parse(value)))
        .filter((resource): resource is LanSyncMedia => resource.collection === "images" || resource.collection === "media");
    if (collection === "library") return assetLibrarySchema.parse(value).state.assets.flatMap(assetResources);
    if (collection === "chats") return [...chatImageKeys(archiveThreadSchema.parse(value))].map((key) => ({ collection: "images", key }));
    if (collection === "agentRecords") {
        const refs: LanSyncMedia[] = [];
        const scan = (item: unknown) => {
            if (Array.isArray(item)) item.forEach(scan);
            else if (object(item)) {
                if (typeof item.storageKey === "string" && item.storageKey) {
                    const mime = String(item.mimeType ?? item.type ?? "");
                    refs.push({ collection: /^(video|audio)\//.test(mime) ? "media" : "images", key: item.storageKey });
                }
                Object.values(item).forEach(scan);
            }
        };
        scan(value);
        return refs;
    }
    const kind = collection === "imageRecords" ? "image" : collection === "videoRecords" ? "video" : "audio";
    return generationResources(kind, portableGenerationRecord(kind, value))
        .filter((resource): resource is LanSyncMedia => resource.collection === "images" || resource.collection === "media");
}

export function retainLanLocalFields(collection: LanSyncCollection, merged: unknown, current: unknown): unknown {
    if (collection === "scripts") {
        const pluginScripts = object(current) && object(current.state) ? current.state.pluginScripts : undefined;
        if (object(merged) && object(merged.state)) {
            return { ...merged, state: { ...merged.state, pluginScripts: Array.isArray(pluginScripts) ? pluginScripts : [] } };
        }
        if (Array.isArray(pluginScripts) && pluginScripts.length) return { version: 1, state: { scripts: [], removedBuiltinIds: [], pluginScripts } };
    }
    if (!object(merged) || !object(current)) return merged;
    if (collection === "projects" && Array.isArray(merged.nodes) && Array.isArray(current.nodes)) {
        const nodes = new Map(current.nodes.filter(object).map((node) => [node.id, node]));
        return { ...merged, ...(current.pluginDomains !== undefined && { pluginDomains: current.pluginDomains }), nodes: merged.nodes.map((node: unknown) => {
            if (!object(node)) return node;
            const previous = nodes.get(node.id);
            if (!object(previous?.metadata) || previous.type !== node.type) return node;
            const metadata = object(node.metadata) ? { ...node.metadata } : {};
            for (const key of ["webVideoTask", "webVideoSubmissionId", "tasks"]) {
                if (Object.hasOwn(previous.metadata, key)) metadata[key] = previous.metadata[key];
            }
            return { ...node, metadata };
        }) };
    }
    if (collection === "imageRecords" || collection === "videoRecords" || collection === "audioRecords") {
        if (merged.generationId !== current.generationId) return merged;
        const { task, taskId, tasks } = current;
        const status = merged.status === "interrupted" && current.status === "pending" ? "pending" : merged.status;
        return { ...merged, status, ...(task !== undefined && { task }), ...(taskId !== undefined && { taskId }), ...(tasks !== undefined && { tasks }) };
    }
    return merged;
}
