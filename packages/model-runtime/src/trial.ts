import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { trialPath, trialPoolId, trialOrigin } from "@infinite-canvas/shared/trial";
import { builtinCallScripts } from "./call-scripts/builtin.js";
import type { ScriptHost } from "./script.js";

export const trialTextProtocols: ReadonlyMap<string, string> = new Map([
    ["openai-text", "responses"], ["openai-chat-text", "chat-completions"], ["agnes-text", "chat-completions"],
    ["anthropic-text", "anthropic"], ["gemini-text", "gemini"],
]);

export function trialTextRequest(config: { groupId?: string; model?: string }, protocol: string, url: string, init?: RequestInit) {
    const pool = trialPoolId(config.groupId);
    const target = new URL(url);
    if (!pool || !config.model || target.origin !== trialOrigin || init?.method !== "POST" || typeof init.body !== "string") {
        throw new ModelExecutionError("MODEL_CONFIG_MISSING");
    }
    const body = JSON.parse(init.body);
    const stream = protocol === "gemini" ? target.searchParams.get("alt") === "sse" : Boolean(body.stream);
    const headers = new Headers(init.headers);
    const protocolHeaders = Object.fromEntries(["anthropic-version", "anthropic-beta", "openai-beta"]
        .filter(name => headers.has(name)).map(name => [name, headers.get(name)]));
    return { path: "/v1/trial/pools/" + pool + "/text", init: {
        method: "POST", signal: init.signal,
        headers: { "Content-Type": "application/json", "X-Canvas-Request-Id": crypto.randomUUID() },
        body: JSON.stringify({ model: config.model, protocol, protocolHeaders, stream, body }),
    } };
}

export function trialHost(host: ScriptHost, call: { model?: string; groupId?: string; trialRequestId?: string; scriptId: string; script: string },
    send: (path: string, init: RequestInit, binary?: boolean) => Promise<Response>): ScriptHost {
    const protocol = trialTextProtocols.get(call.scriptId);
    const audio = call.scriptId === "openai-audio";
    const builtin = builtinCallScripts.find(item => item.id === (protocol ? call.scriptId : audio ? "openai-audio" : "openai-image"))!;
    const group = call.groupId;
    if (!group || call.scriptId !== builtin.id || call.script !== builtin.source) throw new ModelExecutionError("MODEL_CONFIG_MISSING");
    const id = call.trialRequestId ?? crypto.randomUUID();
    return {
        ...host,
        mapUrl: url => url,
        proxied: () => false,
        request(url, init) {
            if (protocol) {
                const request = trialTextRequest(call, protocol, url, init);
                return send(request.path, request.init);
            }
            const { method, body, signal } = init;
            if (method !== "POST") throw new ModelExecutionError("MODEL_CONFIG_MISSING");
            // 登录凭据仅在宿主发往云服务时注入，不进入脚本、代理或调用日志。
            const headers = new Headers({ "X-Canvas-Request-Id": id });
            if (typeof body === "string") headers.set("Content-Type", "application/json");
            return send(trialPath(group, url, audio), { method, body, headers, signal, credentials: "omit", redirect: "error" }, audio);
        },
    };
}
