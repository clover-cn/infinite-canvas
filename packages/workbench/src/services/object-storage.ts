import { network, type NativeMediaKey } from "@workbench/services/network/runtime";
import { signPublicMediaUpload, uploadPublicMedia } from "@infinite-canvas/model-runtime/object-storage";
import { useWorkspaceConfigStore, workspaceConfigWrites } from "@workbench/stores/use-workspace-config-store";

export async function toPublicMediaUrl(source: string | Blob, signal?: AbortSignal) {
    await workspaceConfigWrites.flush();
    return uploadPublicMedia(source, useWorkspaceConfigStore.getState().objectStorage, async (source) => {
        if (source instanceof Blob) return source;
        const response = await fetch(network.url(source), { signal });
        if (!response.ok) throw new Error("SCRIPT_REFERENCE_READ_FAILED");
        return response.blob();
    }, network.url, signal);
}

export async function putNativePublicMedia(file: NativeMediaKey, type: string, signal?: AbortSignal) {
    await workspaceConfigWrites.flush();
    const { url, publicUrl } = await signPublicMediaUpload(useWorkspaceConfigStore.getState().objectStorage, type, signal);
    try {
        const response = await network.request!(url, { method: "PUT", signal, headers: { "Content-Type": type } }, "object-upload", { parts: [{ file }] });
        if (!response.ok) {
            await response.body?.cancel();
            throw new Error("SCRIPT_STORAGE_UPLOAD_FAILED");
        }
        await response.body?.cancel();
        return publicUrl;
    } catch {
        signal?.throwIfAborted();
        throw new Error("SCRIPT_STORAGE_UPLOAD_FAILED");
    }
}
