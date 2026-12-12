import type { StorageCollection } from "@infinite-canvas/shared/storage";
import { subscribeCreateSessionsChanged } from "@workbench/lib/create-sessions-events";
import { storage } from "@workbench/services/storage/runtime";

type Resource = { readonly kind: string; readonly storageKey?: string; readonly url?: string };
type Proof = { id: string; resource: string };
type Slot = { readonly aiGenerated?: unknown; readonly storageKey?: string; readonly content?: string };
type NodeWithMedia = { readonly metadata?: Slot & { readonly images?: readonly (Slot & { readonly id: string })[] } };
type AssetWithMedia = { readonly kind: string; readonly metadata?: Readonly<Record<string, unknown>>; readonly data: { readonly storageKey?: string; readonly dataUrl?: string; readonly url?: string; readonly content?: string } };

function resourceKey(media: Resource) {
    if (media.kind !== "image" && media.kind !== "video" && media.kind !== "audio") return;
    if (media.storageKey) return `${media.kind}:key:${media.storageKey}`;
    // 外部模型可能只返回远程 URL；临时预览地址不是原件标识。
    if (media.url && /^https?:\/\//i.test(media.url)) return `${media.kind}:url:${media.url}`;
}

function validId(id: unknown): id is string {
    return typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id);
}

/** 只在模型结果落盘，或已验证来源的同一原件转存时调用。 */
export function aiMediaMetadata(media: Resource, id?: string): { aiGenerated?: Proof } {
    const resource = resourceKey(media);
    return resource && validId(id) ? { aiGenerated: { id, resource } } : {};
}

function boundId(proof: unknown, key: string | undefined) {
    if (!key || !proof || typeof proof !== "object" || !("id" in proof) || !("resource" in proof)) return;
    return validId(proof.id) && proof.resource === key ? proof.id : undefined;
}

export function canvasAiContentId(node: NodeWithMedia, media: Resource, slotId?: string): string | undefined {
    const key = resourceKey(media);
    const read = (slot?: Slot) => slot && resourceKey({ kind: media.kind, storageKey: slot.storageKey, url: slot.content }) === key ? boundId(slot.aiGenerated, key) : undefined;
    const metadata = node.metadata;
    if (slotId !== undefined) return read(metadata?.images?.find((slot) => slot.id === slotId));
    const primary = read(metadata);
    if (primary) return primary;
    for (const slot of metadata?.images ?? []) {
        const id = read(slot);
        if (id) return id;
    }
}

export function assetAiContentId(asset: AssetWithMedia, expected?: Resource): string | undefined {
    const key = resourceKey({ kind: asset.kind, storageKey: asset.data.storageKey, url: asset.kind === "image" ? asset.data.dataUrl : asset.data.url });
    if (expected && resourceKey(expected) !== key) return;
    return boundId(asset.metadata?.aiGenerated, key);
}

type Output = { id?: string; storageKey?: string };
type HistoryEntry = { kind?: string; generationId?: string; slots?: Output[]; images?: Output[]; status?: string; video?: Output; audio?: Output };
type HistoryIndex = { current?: Promise<Map<string, string>>; listeners: Set<() => void> };
const history = new WeakMap<StorageCollection, HistoryIndex>();

function historyIndex(collection: StorageCollection) {
    let state = history.get(collection);
    if (!state) {
        const index: HistoryIndex = { listeners: new Set() };
        const invalidate = () => {
            index.current = undefined;
            for (const listener of index.listeners) listener();
        };
        collection.subscribe?.(invalidate);
        subscribeCreateSessionsChanged(invalidate);
        history.set(collection, index);
        state = index;
    }
    return state;
}

function outputRecords(kind: "image" | "video" | "audio") {
    return kind === "image" ? storage.imageRecords : kind === "audio" ? storage.audioRecords : storage.videoRecords;
}

export function observeAiOutputHistory(kind: "image" | "video" | "audio", listener: () => void) {
    const index = historyIndex(outputRecords(kind));
    index.listeners.add(listener);
    return () => { index.listeners.delete(listener); };
}

/** 只核对生成记录里的实际输出，绝不把参考素材、可变远程地址或提示词当作原件证据。 */
export async function resolveStoredAiContentId(media: Resource, signal?: AbortSignal): Promise<string | undefined> {
    signal?.throwIfAborted();
    if (!media.storageKey || (media.kind !== "image" && media.kind !== "video" && media.kind !== "audio")) return;
    const collection = outputRecords(media.kind);
    const index = historyIndex(collection);
    // 同一批预览共用一次读取；读取期间发生同步/删除时不采用旧结果。
    for (;;) {
        const pending = index.current ??= (async () => {
            const outputs = new Map<string, string>();
            await collection.iterate<HistoryEntry, void>((row) => {
                if (row.kind !== media.kind) return;
                const output = row.kind === "audio" ? row.audio : row.video;
                const actual = row.kind === "image" ? (row.images ?? []) : row.status === "success" && output ? [output] : [];
                for (const item of actual) {
                    if (item.storageKey && validId(item.id) && (row.kind === "image" ? row.slots?.some((slot) => slot.id === item.id) : row.generationId === item.id)) outputs.set(item.storageKey, item.id);
                }
            });
            return outputs;
        })();
        let found: Map<string, string>;
        try { found = await pending; }
        catch (error) { if (index.current === pending) index.current = undefined; throw error; }
        signal?.throwIfAborted();
        if (index.current === pending) return found.get(media.storageKey);
    }
}
