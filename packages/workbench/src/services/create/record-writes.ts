const recordWrites = new Map<string, Promise<unknown>>();

export function writeCreateRecord<T>(kind: "image" | "video" | "audio" | "agent", id: string, action: () => Promise<T>) {
    const key = `${kind}:${id}`;
    const write = (recordWrites.get(key) ?? Promise.resolve()).catch(() => {}).then(action);
    recordWrites.set(key, write);
    return write.finally(() => { if (recordWrites.get(key) === write) recordWrites.delete(key); });
}
