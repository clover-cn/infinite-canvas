import axios from "axios";
import type { ModelListFormat } from "@infinite-canvas/shared/channels";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { buildModelApiUrl } from "./script.js";
import { createFetchAxiosAdapter } from "./fetch-axios.js";

export async function fetchChannelModels(baseUrl: string, apiKey: string, format: ModelListFormat, mapUrl: (url: string) => string, signal?: AbortSignal, send?: (url: string, init: RequestInit) => Promise<Response>): Promise<string[]> {
    const base = baseUrl.replace(/\/+$/, "");
    const root = /\/v1(?:beta)?$/i.test(base) ? base : `${base}/v1beta`;
    const endpoint = format === "gemini" ? `${root}/models` : buildModelApiUrl(baseUrl, "/models");
    const url = mapUrl(endpoint);
    try {
        const getPage = async (target: string) => {
            const response = await axios.get(target, {
                headers: format === "gemini" ? { "x-goog-api-key": apiKey, "Content-Type": "application/json" } : { Authorization: `Bearer ${apiKey}` },
                signal,
                ...(send && { adapter: createFetchAxiosAdapter(send) }),
            });
            if (response.data.error) throw new axios.AxiosError("Model list failed", undefined, response.config, response.request, response);
            return response.data;
        };
        let page = await getPage(url);
        if (format !== "gemini") {
            return (page.data || []).map((item: { id?: string }) => item.id).filter(Boolean).sort((a: string, b: string) => a.localeCompare(b));
        }
        const models = new Set<string>();
        const tokens = new Set<string>();
        for (;;) {
            for (const item of page.models || []) {
                const name = item.name?.replace(/^models\//, "");
                if (name) models.add(name);
            }
            const token = page.nextPageToken;
            if (!token) break;
            if (typeof token !== "string" || tokens.has(token)) throw new ModelExecutionError("MODEL_LIST_FAILED");
            tokens.add(token);
            // 分页参数属于上游模型服务，必须在本地代理包装 URL 之前加入。
            page = await getPage(mapUrl(endpoint + "?" + new URLSearchParams({ pageToken: token })));
        }
        return [...models].sort((a, b) => a.localeCompare(b));
    } catch (error) {
        signal?.throwIfAborted();
        if (axios.isCancel(error)) throw error;
        if (axios.isAxiosError(error)) {
            const status = error.response?.status;
            console.warn("[channels] model list request failed", { status, code: error.code });
            if (status === 401 || status === 403 || error.response?.data?.error?.code === "invalid_api_key") throw new ModelExecutionError("MODEL_LIST_AUTH");
            if (status === 429) throw new ModelExecutionError("MODEL_LIST_LIMITED");
            if (!error.response) throw new ModelExecutionError(url !== endpoint ? "MODEL_PROXY" : "MODEL_LIST_CONNECTION");
        }
        throw new ModelExecutionError("MODEL_LIST_FAILED");
    }
}
