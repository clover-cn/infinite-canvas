import type { ModelChannel } from "@infinite-canvas/shared/channels";
import { StorageError } from "@infinite-canvas/shared/storage-data";
import type { FsStorage } from "../storage/fs-storage.js";

export function publicChannels(channels: ModelChannel[]): ModelChannel[] {
    return channels.map((channel) => ({ ...channel, groups: channel.groups.map((group) => ({ ...group, apiKey: "", hasApiKey: Boolean(group.apiKey) })) }));
}

export async function saveChannels(storage: FsStorage, channels: ModelChannel[], clientId: string, expectedRevision?: string | null) {
    const previous = await storage.read<ModelChannel[]>("privateChannels", "channels");
    const revision = previous?.revision ?? null;
    if (expectedRevision !== undefined && expectedRevision !== revision) throw new StorageError("STORAGE_CONFLICT");
    const value = channels.map((channel) => ({ ...channel, groups: channel.groups.map((group) => {
        const saved = previous?.value?.find((item) => item.id === channel.id)?.groups.find((item) => item.id === group.id);
        if (!group.apiKey && group.hasApiKey && !saved?.apiKey) throw new StorageError("STORAGE_INVALID");
        return { ...group, apiKey: group.apiKey || (group.hasApiKey ? saved!.apiKey : ""), hasApiKey: undefined };
    }) }));
    const saved = await storage.save("privateChannels", "channels", value, clientId, revision);
    return { channels: publicChannels(value), revision: saved.revision! };
}

export async function findChannelGroup(storage: FsStorage, groupId: string) {
    const record = await storage.read<ModelChannel[]>("privateChannels", "channels");
    for (const channel of record?.value ?? []) {
        const group = channel.groups.find((item) => item.id === groupId);
        if (group) return { channel, group };
    }
    throw new Error("MODEL_CONFIG_MISSING");
}
