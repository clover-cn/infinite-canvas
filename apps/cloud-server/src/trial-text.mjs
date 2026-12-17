import { createParser } from "eventsource-parser";
import { countTokens } from "gpt-tokenizer/encoding/o200k_base";
import { reserveText, settleText, TrialError } from "./credits.mjs";

const protocols = new Map([
    ["openai-text", "responses"], ["openai-chat-text", "chat-completions"],
    ["agnes-text", "chat-completions"], ["anthropic-text", "anthropic"], ["gemini-text", "gemini"],
]);

export function textSettings(capability, models, settings) {
    if (capability !== "text") return {};
    return Object.fromEntries(models.map(name => {
        const { scriptId, contextWindow, maxInput, maxOutput, vision, tools } = settings?.[name] ?? {};
        if (!protocols.has(scriptId) || ![contextWindow, maxInput, maxOutput].every(n => Number.isSafeInteger(n) && n > 0)
            || maxInput > contextWindow || maxOutput > contextWindow) {
            throw new TrialError(400, `请检查「${name}」的协议、上下文窗口与输入输出上限。`);
        }
        return [name, { scriptId, contextWindow, maxInput, maxOutput, vision: vision === true, tools: tools === true }];
    }));
}

const tokens = text => countTokens(text, { disallowedSpecial: new Set() });
const valid = n => Number.isSafeInteger(n) && n >= 0;

function prepare(data, limits) {
    const { model, protocol, stream, body } = data;
    if (!limits || protocols.get(limits.scriptId) !== protocol || typeof stream !== "boolean" ||
        !body || typeof body !== "object" || Array.isArray(body)) throw new TrialError(400, "模型协议不匹配，请刷新官方渠道。");
    const google = protocol === "gemini";
    const chat = protocol === "chat-completions";
    const messages = google ? body.contents : protocol === "responses" ? body.input : body.messages;
    if ((!Array.isArray(messages) && typeof messages !== "string") || !messages.length || body.previous_response_id ||
        body.conversation || body.background || body.cachedContent || body.cached_content || body.prompt || (body.n != null && body.n !== 1)) {
        throw new TrialError(400, "请提交完整的单条文本生成请求。");
    }
    if (body.tools != null && (!Array.isArray(body.tools) || body.tools.some(tool =>
        !limits.tools || !tool || (google ? !Array.isArray(tool.functionDeclarations) || Object.keys(tool).length !== 1
            : protocol === "anthropic" ? !tool.name || tool.type : tool.type !== "function")))) {
        throw new TrialError(400, "此模型不支持所请求的工具，请选择支持工具调用的文本模型。");
    }
    // 文字预估包含历史消息、指令和工具定义，不把图片编码算成文字。
    const input = tokens(JSON.stringify(body, (key, value) => {
        const media = google && ["inlineData", "inline_data", "fileData", "file_data"].includes(key);
        if (["input_audio", "input_file", "document"].includes(value?.type) ||
            media && !String(value?.mimeType ?? value?.mime_type).startsWith("image/")) {
            throw new TrialError(400, "仅支持文本与图片输入。");
        }
        if (media || ["image", "input_image", "image_url"].includes(value?.type)) {
            if (!limits.vision) throw new TrialError(400, "该文本模型未开启图片理解。");
            return undefined;
        }
        return value;
    }));
    if (input > limits.maxInput) throw new TrialError(400, `估算输入 ${input} token，超过模型上限 ${limits.maxInput}，请缩短内容或压缩上下文。`);
    const cap = value => Math.min(valid(value) && value > 0 ? value : limits.maxOutput, limits.maxOutput);
    if (google) {
        const config = body.generationConfig ?? {};
        if (typeof config !== "object" || Array.isArray(config) || body.generation_config || config.max_output_tokens != null || config.candidate_count != null ||
            config.responseModalities?.some(mode => mode !== "TEXT") || config.response_modalities) throw new TrialError(400, "仅支持文本输出。");
        body.generationConfig = { ...config, candidateCount: 1, maxOutputTokens: cap(config.maxOutputTokens) };
        delete body.model;
    } else {
        body.model = model;
        body.stream = stream;
        if (chat) {
            if (body.audio || body.modalities?.some(mode => mode !== "text")) throw new TrialError(400, "仅支持文本输出。");
            if (body.max_completion_tokens != null || /^(o[134]|gpt-5)/.test(model)) {
                body.max_completion_tokens = cap(body.max_completion_tokens ?? body.max_tokens);
                delete body.max_tokens;
            } else body.max_tokens = cap(body.max_tokens);
            if (stream) body.stream_options = { ...body.stream_options, include_usage: true };
        } else if (protocol === "anthropic") body.max_tokens = cap(body.max_tokens);
        else body.max_output_tokens = cap(body.max_output_tokens);
    }
    return input;
}

function upstream(base, key, { protocol, model, stream, protocolHeaders }) {
    const root = base.replace(/\/v1(?:beta)?$/, "");
    const headers = { "Content-Type": "application/json" };
    if (protocol === "gemini") {
        headers["x-goog-api-key"] = key;
        const action = stream ? "streamGenerateContent?alt=sse" : "generateContent";
        return { headers, url: root + "/v1beta/models/" + encodeURIComponent(model.replace(/^models\//, "")) + ":" + action };
    }
    if (protocol === "anthropic") {
        headers["x-api-key"] = key;
        headers["anthropic-version"] = protocolHeaders?.["anthropic-version"] || "2023-06-01";
        if (protocolHeaders?.["anthropic-beta"]) headers["anthropic-beta"] = protocolHeaders["anthropic-beta"];
        return { headers, url: root + "/v1/messages" };
    }
    headers.Authorization = "Bearer " + key;
    if (protocolHeaders?.["openai-beta"]) headers["openai-beta"] = protocolHeaders["openai-beta"];
    return { headers, url: root + (protocol === "responses" ? "/v1/responses" : "/v1/chat/completions") };
}

// 各协议的用量通常是累计快照，不能把每个增量事件重复相加。
function meter(protocol, estimate) {
    let input, output, complete = false, failed = false;
    const parts = [];
    const add = text => { if (typeof text === "string") parts.push(text); };
    function read(event) {
        const response = event.response ?? event;
        const usage = response.usage ?? event.message?.usage;
        if (event.error || response.error || event.type === "error" || event.promptFeedback?.blockReason) failed = true;
        if (protocol === "responses") {
            if (["failed", "cancelled"].includes(response.status) || event.type === "response.failed") failed = true;
            if (["completed", "incomplete"].includes(response.status) || ["response.completed","response.incomplete"].includes(event.type)) complete = true;
            if (event.type?.endsWith(".delta")) add(event.delta);
            if (complete && !parts.length) for (const item of response.output ?? []) {
                add(item.arguments);
                for (const block of item.content ?? []) add(block.text);
            }
            input = usage?.input_tokens ?? input;
            output = usage?.output_tokens ?? output;
        } else if (protocol === "anthropic") {
            if (event.type === "message_stop" || event.type === "message" && event.stop_reason) complete = true;
            if (valid(usage?.input_tokens)) input = Math.max(input ?? 0, usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0));
            output = usage?.output_tokens ?? output;
            add(event.content_block?.text ?? event.content_block?.thinking);
            add(event.delta?.text ?? event.delta?.thinking ?? event.delta?.partial_json);
            for (const block of event.content ?? []) add(block.text ?? block.thinking ?? JSON.stringify(block.input));
        } else if (protocol === "gemini") {
            for (const candidate of event.candidates ?? []) {
                if (candidate.finishReason) complete = true;
                for (const part of candidate.content?.parts ?? []) add(part.text ?? JSON.stringify(part.functionCall));
            }
            const meta = event.usageMetadata;
            input = meta?.promptTokenCount ?? input;
            if (valid(meta?.totalTokenCount) && valid(input)) output = meta.totalTokenCount - input;
            else if (valid(meta?.candidatesTokenCount)) output = meta.candidatesTokenCount + (meta.thoughtsTokenCount ?? 0);
        } else {
            for (const choice of event.choices ?? []) {
                if (choice.finish_reason) complete = true;
                const delta = choice.delta ?? choice.message;
                add(delta?.content);
                add(delta?.reasoning_content);
                for (const tool of delta?.tool_calls ?? []) add(tool.function?.arguments);
            }
            input = usage?.prompt_tokens ?? input;
            output = usage?.completion_tokens ?? output;
        }
    }
    return {
        read,
        get complete() { return complete; },
        finish() {
            if (!complete || failed) throw new TrialError(502, "上游文本响应未正常结束。");
            return { input: valid(input) ? input : estimate, output: valid(output) ? output : tokens(parts.join("")),
                estimated: !valid(input) || !valid(output) };
        },
    };
}

export async function forwardText({ res, pool, transact, timeout, account, id, poolId, data, getKey }) {
    const { model, protocol } = data;
    const { provider, estimate } = await transact(pool, async db => {
        const { rows: [row] } = await db.query(`SELECT p.*,s.input_rate,s.output_rate FROM trial_pools p,trial_settings s
            WHERE p.id=$1 AND p.enabled AND s.enabled AND p.capability='text' AND $2=ANY(p.models) FOR SHARE`, [poolId,model]);
        if (!row) throw new TrialError(403, "官方生成已暂停或模型不可用。");
        const limits = row.text_models[model];
        const estimate = prepare(data, limits);
        await reserveText(db, account, id, poolId, model, limits, { inputRate: Number(row.input_rate), outputRate: Number(row.output_rate) }, timeout);
        return { provider: row, estimate };
    });
    const settle = (usage, reason) => transact(pool, db => settleText(db, account, id, usage, reason));
    let bytes, usage, tail = "";
    try {
        const key = getKey(provider);
        const { url, headers } = upstream(provider.base_url, key, data);
        const signal = AbortSignal.timeout(timeout);
        const result = await fetch(url, { method: "POST", headers, body: JSON.stringify(data.body),
            signal, redirect: "error" });
        if (!result.ok) {
            const detail = await result.text();
            const message = detail.includes(key) ? "上游文本请求失败" : detail;
            await settle(null, "上游 HTTP " + result.status);
            if (!res.destroyed) res.status(result.status).type("application/json").end(message);
            return;
        }
        const bill = meter(protocol, estimate);
        if (result.headers.get("content-type")?.includes("text/event-stream")) {
            let blocked = false;
            const parser = createParser({ onEvent(event) {
                if (event.data.includes(key)) throw new TrialError(502, "上游响应包含渠道凭据，已拦截。");
                if (event.data && event.data !== "[DONE]") bill.read(JSON.parse(event.data));
                const frame = (event.event ? "event: " + event.event + "\n" : "") + "data: " + event.data.replaceAll("\n", "\ndata: ") + "\n\n";
                // 结算完成再交付结束事件，避免下一步工具调用读到旧冻结额。
                if (bill.complete) tail += frame;
                else if (!res.destroyed && !res.write(frame)) blocked = true;
            } });
            const decoder = new TextDecoder();
            res.set({ "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" });
            // 即使下游已经断开，也继续读取上游终态与账单。
            for await (const chunk of result.body) {
                parser.feed(decoder.decode(chunk, { stream: true }));
                if (blocked && !res.destroyed && res.writableNeedDrain) {
                    signal.throwIfAborted();
                    await new Promise(resolve => {
                        const done = () => {
                            res.off("close", done).off("drain", done);
                            signal.removeEventListener("abort", done);
                            resolve();
                        };
                        signal.addEventListener("abort", done);
                        res.once("close", done).once("drain", done);
                    });
                    signal.throwIfAborted();
                }
                blocked = false;
            }
            parser.feed(decoder.decode() + "\n\n");
        } else {
            bytes = Buffer.from(await result.arrayBuffer());
            if (bytes.includes(key)) throw new TrialError(502, "上游响应包含渠道凭据，已拦截。");
            bill.read(JSON.parse(bytes.toString()));
        }
        usage = bill.finish();
    } catch (error) {
        const reason = error.name === "TimeoutError" ? "上游文本请求超时" : "上游文本响应异常";
        await settle(null, reason);
        if (res.destroyed) return;
        if (res.headersSent) return res.destroy();
        throw error instanceof TrialError ? error : new TrialError(error.name === "TimeoutError" ? 504 : 502, reason);
    }
    if (!await settle(usage, usage.estimated ? "用量含估算" : "")) throw new TrialError(409, "本次请求已结束，请查看流水。");
    if (!res.destroyed) {
        if (bytes) res.type("application/json");
        res.end(bytes ?? tail);
    }
}
