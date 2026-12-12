import { ModelExecutionError, type ModelMediaInput } from "@infinite-canvas/shared/model-http";
import { isPublicMediaUrl } from "@infinite-canvas/model-runtime/object-storage";
import { network, type NativeBodyPart, type NativeMediaKey } from "../network/runtime";
import { downloadNativeMedia, importNativeMedia, nativeMediaInfo, nativeMediaUrl, removeNativeMedia, type MediaCollection, type NativeMedia } from "../storage/mobile-media";
import { storage } from "../storage/runtime";
import { putNativePublicMedia } from "../object-storage";

type Reference = NativeMediaKey & { info: NativeMedia };
type ReferenceSource = { collection: MediaCollection; input: ModelMediaInput };

export function createMobileModelMedia(signal?: AbortSignal, binaryType?: "audio" | "video") {
    const references = new Map<string, Promise<Reference>>();
    const sources = new Map<string, ReferenceSource>();
    const inline = new Map<string, Reference>();
    const multipart = new Map<string, { reference: Reference; filename: string }>();
    const temporary: NativeMediaKey[] = [];
    const marker = () => "__canvas_media_" + crypto.randomUUID() + "__";
    const activeSignal = signal ?? new AbortController().signal;

    async function prepare({ collection, input }: ReferenceSource) {
        activeSignal.throwIfAborted();
        if (input.storageKey) {
            const info = await nativeMediaInfo(collection, input.storageKey, activeSignal);
            if (info) return { collection, key: input.storageKey, info };
        }
        const key = "__native_request_ref__:" + crypto.randomUUID();
        temporary.push({ collection, key });
        const url = input.url;
        if (!input.storageKey && url?.startsWith("https://")) {
            return { collection, key, info: await downloadNativeMedia(collection, key, url, activeSignal) };
        }
        const blob = input.storageKey
            ? await storage[collection].getItem<Blob>(input.storageKey)
            : url ? await fetch(url, { signal: activeSignal }).then((response) => response.ok ? response.blob() : null) : null;
        if (!blob) throw new ModelExecutionError("MODEL_REFERENCE_MISSING");
        await importNativeMedia(collection, key, blob, activeSignal);
        const info = await nativeMediaInfo(collection, key, activeSignal);
        if (!info) throw new ModelExecutionError("MODEL_REFERENCE_MISSING");
        return { collection, key, info };
    }

    function useReference(input: ModelMediaInput, collection: MediaCollection) {
        if (!input.storageKey && input.url?.startsWith("https://")) return input.url;
        if (!input.storageKey && input.url?.startsWith("asset:")) return input.url;
        if (!input.storageKey && !/^(blob:|data:)/.test(input.url ?? "")) throw new ModelExecutionError("MODEL_REFERENCE_MISSING");
        const token = "blob:" + marker();
        // 只在脚本决定要内联或上传时取原件。
        sources.set(token, { collection, input });
        return token;
    }
    async function get(source: string | Blob) {
        if (typeof source !== "string") throw new ModelExecutionError("MODEL_MOBILE_REFERENCE_UNAVAILABLE");
        const existing = references.get(source);
        if (existing) return existing;
        const ref = sources.get(source) ?? (/^(https:\/\/|blob:|data:)/.test(source) ? { collection: "media" as const, input: { url: source } } : undefined);
        if (!ref) throw new ModelExecutionError("MODEL_REFERENCE_MISSING");
        const task = prepare(ref);
        references.set(source, task);
        return task;
    }

    function filePart(ref: Reference, base64 = false): NativeBodyPart {
        return { file: { collection: ref.collection, key: ref.key }, base64 };
    }

    function serialize(body: string | FormData, headers: Headers): NativeBodyPart[] | undefined {
        if (typeof body === "string") {
            if ([...sources.keys()].some((source) => body.includes(source))) throw new ModelExecutionError("MODEL_MOBILE_REFERENCE_UNAVAILABLE");
            if (!inline.size) return undefined;
            const parts: NativeBodyPart[] = [];
            let offset = 0;
            for (const found of body.matchAll(/__canvas_media_[0-9a-f-]{36}__/g)) {
                const ref = inline.get(found[0]);
                if (!ref) continue;
                parts.push({ text: body.slice(offset, found.index) }, filePart(ref, true));
                offset = found.index + found[0].length;
            }
            if (!offset) return undefined;
            parts.push({ text: body.slice(offset) });
            return parts;
        }
        const boundary = "Canvas" + crypto.randomUUID();
        const parts: NativeBodyPart[] = [];
        const quote = (value: string) => value.replace(/[\r\n"]/g, (char) => encodeURIComponent(char));
        for (const [name, value] of body) {
            if (typeof value !== "string" || sources.has(value)) throw new ModelExecutionError("MODEL_MOBILE_REFERENCE_UNAVAILABLE");
            const field = "--" + boundary + '\r\nContent-Disposition: form-data; name="' + quote(name) + '"';
            const entry = multipart.get(value);
            if (entry) {
                const { reference, filename } = entry;
                parts.push({ text: field + '; filename="' + quote(filename) + '"\r\nContent-Type: ' + reference.info.mimeType + '\r\n\r\n' });
                parts.push(filePart(reference), { text: "\r\n" });
            } else {
                parts.push({ text: field + "\r\n\r\n" + value + "\r\n" });
            }
        }
        parts.push({ text: "--" + boundary + "--\r\n" });
        headers.set("Content-Type", "multipart/form-data; boundary=" + boundary);
        return parts;
    }

    return {
        useReference,
        base64Length(payload: string) {
            // 原生端请求发送时才编码，脚本校验使用文件真实字节数。
            const ref = inline.get(payload);
            return ref ? Math.ceil(ref.info.bytes / 3) * 4 : payload.length;
        },
        async appendFile(form: FormData, field: string, source: string | Blob, filename: string) {
            const token = marker();
            multipart.set(token, { reference: await get(source), filename });
            form.append(field, token);
        },
        async toDataUrl(source: string | Blob) {
            const ref = await get(source);
            const token = marker();
            inline.set(token, ref);
            // 保留协议脚本拆分 MIME 和 Base64 的用法，实际编码在原生请求中完成。
            return "data:" + ref.info.mimeType + ";base64," + token;
        },
        async toPublicUrl(source: string | Blob) {
            if (typeof source === "string" && isPublicMediaUrl(source)) return source;
            const ref = await get(source);
            return putNativePublicMedia({ collection: ref.collection, key: ref.key }, ref.info.mimeType, activeSignal);
        },
        async request(url: string, init: RequestInit, binary?: boolean) {
            const headers = new Headers(init.headers);
            const parts = typeof init.body === "string" || init.body instanceof FormData ? serialize(init.body, headers) : undefined;
            const destination = binary && binaryType ? { collection: "media" as const, key: binaryType + ":" + crypto.randomUUID() } : undefined;
            const response = await network.request!(url, parts ? { ...init, headers, body: null } : init, "model", { parts, destination });
            if (destination && response.headers.get("x-canvas-native-stored") === "1") {
                await response.body?.cancel();
                const output = nativeMediaUrl(destination.collection, destination.key);
                return new Response(null, { status: response.status, headers: { "x-canvas-stored-media": output } });
            }
            return response;
        },
        async storeAudioUrl(url: string) {
            if (url.startsWith("/_native/media/")) return url;
            const row = await downloadNativeMedia("media", "audio:" + crypto.randomUUID(), url, activeSignal);
            return nativeMediaUrl("media", row.key);
        },
        async dispose() {
            await Promise.allSettled(references.values());
            await Promise.allSettled(temporary.map(({ collection, key }) => removeNativeMedia(collection, key)));
        },
    };
}
