import { network } from "@workbench/services/network/runtime";
import { trialHost, trialTextRequest } from "@infinite-canvas/model-runtime/trial";
import { executeModel, type ModelAction, type ModelResults, type ModelRun } from "@infinite-canvas/model-runtime/execute";
import type { ModelCall } from "@infinite-canvas/shared/model-execution";
import { useCallScriptStore } from "@workbench/stores/use-call-script-store";
import { createBrowserScriptHost } from "../model-plugin";
import type { ModelAdapter, ModelRequestOptions } from "./types";
import { observeModels } from "./observe";
import { ModelExecutionError, modelErrorMessages, type ModelMediaInput } from "@infinite-canvas/shared/model-http";
import { imageToDataUrl } from "@workbench/services/image-storage";
import { readMediaBlob } from "@workbench/services/file-storage";
import { createMobileModelMedia } from "../mobile-model-media";

type ModelReference = { kind: "image"; media: ModelMediaInput } | { kind: "media"; media: ModelMediaInput; temporaryUrls: Map<string, Blob> };

type MobileMedia = ReturnType<typeof createMobileModelMedia>;

async function readReferences(references: ModelReference[], signal?: AbortSignal, mobile?: MobileMedia) {
    signal?.throwIfAborted();
    if (mobile) return references.map(({ media, kind }) => mobile.useReference(media, kind === "image" ? "images" : "media"));
    const results = await Promise.allSettled(references.map(async (reference) => {
        signal?.throwIfAborted();
        const { media } = reference;
        let url = media.url;
        if (media.storageKey) {
            if (reference.kind === "image") url = await imageToDataUrl(media, { signal });
            else {
                const blob = await readMediaBlob(media.storageKey, media.url, { signal });
                signal?.throwIfAborted();
                url = URL.createObjectURL(blob);
                reference.temporaryUrls.set(url, blob);
            }
        }
        signal?.throwIfAborted();
        if (!url) throw new ModelExecutionError("MODEL_REFERENCE_MISSING");
        return url;
    }));
    signal?.throwIfAborted();
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") {
        if (failed.reason instanceof ModelExecutionError) throw failed.reason;
        console.error("[models] read reference", failed.reason);
        throw new ModelExecutionError("MODEL_REFERENCE_MISSING");
    }
    return results.map((result) => (result as PromiseFulfilledResult<string>).value);
}

async function runBrowserModel<A extends ModelAction>(
    run: ModelRun & { action: A },
    inputs?: (signal: AbortSignal | undefined, media: MobileMedia | undefined) => ReturnType<NonNullable<ModelRun["inputs"]>>,
): Promise<ModelResults[A]> {
    const binary = run.action === "audio" ? "audio" : run.action === "video" || run.action === "video-query" ? "video" : undefined;
    const media = network.kind === "mobile" ? createMobileModelMedia(run.signal, binary) : undefined;
    try {
        let host = createBrowserScriptHost(run.signal, media);
        const account = run.config.trialAccount;
        if (account && (run.action === "image" || run.action === "audio" || run.action === "text")) {
            const { trialFetch } = await import("../../storage/lan-sync");
            host = trialHost(host, { ...run.call, model: run.config.model, groupId: run.config.groupId, trialRequestId: run.config.trialRequestId },
                (path, init, binary) => trialFetch(account, path, init, media?.request, binary));
        }
        return await executeModel({ ...run, onUpstream: account ? undefined : run.onUpstream, inputs: inputs ? (signal) => inputs(signal, media) : undefined }, host);
    } finally {
        await media?.dispose();
    }
}

function browserRun(call: ModelCall, options?: ModelRequestOptions) {
    return { call, config: call, scripts: useCallScriptStore.getState(), signal: options?.signal, onUpstream: options?.onUpstream };
}

export function createBrowserModels(): ModelAdapter {
    return observeModels({
        async fetchText(config, protocol, url, init) {
            if (config.trialAccount) {
                const { trialFetch } = await import("../../storage/lan-sync");
                const request = trialTextRequest(config, protocol, url, init);
                return trialFetch(config.trialAccount, request.path, request.init);
            }
            const target = network.url(url);
            try { return await (network.request ? network.request(target, init, "model") : fetch(target, init)); }
            catch (error) {
                if (init?.signal?.aborted) throw error;
                throw new Error(target === url ? "TEXT_NETWORK_FAILED" : "TEXT_PROXY_FAILED", { cause: error });
            }
        },
        async generateImages({ call, images, ...request }, options) {
            return runBrowserModel({ ...browserRun(call, options), ...request, action: "image" }, async (signal, native) => ({
                images: await readReferences(images.map((media) => ({ media, kind: "image" as const })), signal, native),
            }));
        },
        async generateText({ call, messages }, { signal, onEvent }) {
            return runBrowserModel({
                ...browserRun(call, { signal }), action: "text",
                onReasoning: () => onEvent({ type: "reasoning" }),
                onDelta: (text) => onEvent({ type: "text", text }),
            }, async (signal, native) => {
                const images = await readReferences(messages.flatMap((message) => typeof message.content === "string" ? [] : message.content.flatMap((part) => part.type === "image_url" ? [{ media: part.image_url, kind: "image" as const }] : [])), signal, native);
                let index = 0;
                return { messages: messages.map((message) => typeof message.content === "string" ? message : { ...message, content: message.content.map((part) => part.type === "image_url" ? { ...part, image_url: { url: images[index++] } } : part) }) };
            });
        },
        async generateAudio({ call, audios = [], ...request }, options) {
            const temporaryUrls = new Map<string, Blob>();
            try {
                const result = await runBrowserModel({ ...browserRun(call, options), ...request, action: "audio" }, async (signal, native) => ({
                    audios: await readReferences(audios.map((media) => ({ media, kind: "media" as const, temporaryUrls })), signal, native),
                }));
                return typeof result === "string" ? temporaryUrls.get(result) ?? result : result;
            } finally {
                for (const url of temporaryUrls.keys()) URL.revokeObjectURL(url);
            }
        },
        async createVideoTask({ call, images, videos, audios, ...request }, options) {
            const temporaryUrls = new Map<string, Blob>();
            try {
                const submission = await runBrowserModel({ ...browserRun(call, options), ...request, action: "video" }, async (signal, native) => {
                    const sources = await readReferences([
                        ...images.map((media) => ({ media, kind: "image" as const })),
                        ...(videos?.map((media) => ({ media, kind: "media" as const, temporaryUrls })) ?? []),
                        ...(audios?.map((media) => ({ media, kind: "media" as const, temporaryUrls })) ?? []),
                    ], signal, native);
                    const audioIndex = images.length + (videos?.length ?? 0);
                    return { images: sources.slice(0, images.length), videos: videos && sources.slice(images.length, audioIndex), audios: audios && sources.slice(audioIndex) };
                });
                if ("id" in submission) return submission;
                const inputBlob = submission.result.url && temporaryUrls.get(submission.result.url);
                return inputBlob ? { result: { blob: inputBlob } } : submission;
            } finally {
                for (const url of temporaryUrls.keys()) URL.revokeObjectURL(url);
            }
        },
        async queryVideoTask({ call, taskId }, options) {
            const state = await runBrowserModel({ ...browserRun(call, options), action: "video-query", taskId });
            return state.status === "failed" ? { status: "failed", error: state.message ?? modelErrorMessages.MODEL_TASK_FAILED, providerError: state.providerError } : state;
        },
    });
}

