import { z } from "zod";
import type { StorageEntry } from "./storage-inspection.js";

export const fileKinds = {
    image: "图片原件", video: "视频", audio: "音频", media: "其他媒体", preview: "缩略图与封面", plugin: "插件文件",
};

export type StorageFile = StorageEntry & {
    id: string;
    kind: keyof typeof fileKinds;
    sources: string[];
};

export type CleanupResult = { files: number; bytes: number; failed: number };
export const retentionDays = 7;
export const retentionSchema = z.object({ since: z.record(z.number().finite().nonnegative()) });
export type Retention = z.infer<typeof retentionSchema>;

/** 未设置时默认开启并从首次盘点计时，显式关闭单独保存。 */
export function readRetention(value: unknown): Retention | null {
    if (value === false) return null;
    return value == null ? { since: {} } : retentionSchema.parse(value);
}

export function fileKind(collection: string, mime: string | null): StorageFile["kind"] {
    if (collection === "images") return "image";
    if (collection === "previews") return "preview";
    if (collection !== "media") return "plugin";
    if (mime?.startsWith("video/")) return "video";
    if (mime?.startsWith("audio/")) return "audio";
    return "media";
}

function visitKeys(item: unknown, remember: (key: string) => void) {
    if (typeof item === "string") {
        remember(item);
        const url = /^(?:\/(?:api\/assets|_native\/media)\/|asset:\/\/)(?:images|media)\/([^/?#]+)$/.exec(item);
        if (url) {
            try { remember(decodeURIComponent(url[1])); }
            catch { remember(url[1]); }
        }
    } else if (Array.isArray(item)) {
        for (const child of item) visitKeys(child, remember);
    } else if (item && typeof item === "object" && !ArrayBuffer.isView(item)) {
        for (const [key, child] of Object.entries(item)) {
            remember(key);
            visitKeys(child, remember);
        }
    }
}

/** 按原件键同时取消原图和预览的计时，避免两次启动之间先恢复再删除沿用旧期限。 */
export class RetentionIndex {
    private byKey = new Map<string, string[]>();

    reset(policy: Retention | null) {
        this.byKey.clear();
        for (const id of Object.keys(policy?.since ?? {})) {
            const key: string = JSON.parse(id)[1];
            const ids = this.byKey.get(key) ?? [];
            ids.push(id);
            this.byKey.set(key, ids);
        }
    }

    reused(value: unknown) {
        const ids = new Set<string>();
        if (this.byKey.size) visitKeys(value, key => {
            for (const id of this.byKey.get(key) ?? []) ids.add(id);
        });
        return ids;
    }
}

/** 只返回引用来源的业务名称，不暴露任务参数、插件配置和聊天正文。 */
export class FileInventory {
    readonly files: StorageFile[] = [];
    private references = new Map<string, Set<string>>();

    add(collection: string, entry: StorageEntry, revision?: string | number) {
        const id = JSON.stringify([collection, entry.key, entry.bytes, entry.mimeType, revision]);
        this.files.push({ ...entry, id, kind: fileKind(collection, entry.mimeType), sources: [] });
        return id;
    }

    reference(value: unknown, source: string) {
        const remember = (key: string) => {
            if (!key) return;
            let sources = this.references.get(key);
            if (!sources) this.references.set(key, sources = new Set());
            sources.add(source);
        };
        const title = value && typeof value === "object" && "title" in value ? value.title : null;
        if (typeof title === "string" && title && ["画布项目", "独立作品", "助手消息", "生图记录", "视频记录", "音频记录"].includes(source)) {
            source += " · " + title;
        }
        visitKeys(value, remember);
    }

    has(key: string) { return this.references.has(key); }

    resolve() {
        for (const file of this.files) file.sources = [...this.references.get(file.key) ?? []];
        return this.files;
    }
}

/** 仅跟踪连续盘点未被引用的媒体。插件可以自行约定文件键，不自动回收其私有文件。 */
export function planRetention(files: StorageFile[], previous: Retention, now: number) {
    const since: Record<string, number> = {};
    const expired = new Set<string>();
    for (const file of files) {
        if (file.sources.length || file.kind === "plugin") continue;
        const start = previous.since[file.id] ?? now;
        since[file.id] = start > now ? now : start;
        if (now - start >= retentionDays * 86400000) expired.add(file.id);
    }
    return { policy: { since }, expired };
}

export async function cleanSelected(files: StorageFile[], ids: Set<string>, remove: (file: StorageFile) => Promise<void>) {
    const result: CleanupResult = { files: 0, bytes: 0, failed: 0 };
    for (const file of files) {
        if (!ids.has(file.id) || file.sources.length) continue;
        try {
            await remove(file);
            result.files++;
            result.bytes += file.bytes;
        } catch { result.failed++; }
    }
    return result;
}
