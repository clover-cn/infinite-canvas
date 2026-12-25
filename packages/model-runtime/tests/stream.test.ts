import assert from "node:assert/strict";
import { test } from "node:test";
import { builtinCallScripts } from "../src/call-scripts/builtin.js";
import { executeModel } from "../src/execute.js";
import type { ScriptHost } from "../src/script.js";

function text(scriptId: string, response: Response, events: string[] = []) {
    const script = builtinCallScripts.find((item) => item.id === scriptId)!;
    const host: ScriptHost = {
        mapUrl: (url) => url,
        request: async () => response,
        toBlob: async () => new Blob(),
        toDataUrl: async () => "",
        toPublicUrl: async () => "",
    };
    return executeModel({
        action: "text",
        config: { baseUrl: "https://models.invalid", apiKey: "fixture", model: "test", systemPrompt: "", reasoningEffort: "auto" },
        call: { scriptId, script: script.source },
        scripts: { scripts: [], removedBuiltinIds: [], pluginScripts: [] },
        onReasoning: () => events.push("思考"),
        onDelta: value => events.push(value),
    }, host);
}

const eventHeaders = { "content-type": "text/event-stream" };
const chunk = (data: unknown) => "data: " + JSON.stringify(data) + "\n\n";
const partial = chunk({ type: "response.output_text.delta", delta: "半句" });

test("Responses 推理项与连续推理增量只触发一次状态，正文仍是可解析的分镜", async () => {
    const result = JSON.stringify({ title: "分镜" });
    const events: string[] = [];
    const stream = [
        { type: "response.output_item.added", item: { type: "reasoning" } },
        { type: "response.content_part.added", part: { type: "reasoning_text" } },
        { type: "response.reasoning_text.delta", delta: "不可拼入正文" },
        { type: "response.reasoning_text.delta", delta: "仍然在推理" },
        { type: "response.output_text.delta", delta: result },
        { type: "response.completed", response: { status: "completed" } },
    ].map(chunk).join("");
    const answer = await text("openai-text", new Response(stream, { headers: eventHeaders }), events);
    assert.deepEqual(JSON.parse(answer), { title: "分镜" });
    assert.deepEqual([...new Set(events)], ["思考", result]);
    assert.equal(events.filter(v => v === "思考").length, 1);
});

test("无推理事件的 Responses 请求不显示思考", async () => {
    const events: string[] = [];
    const stream = chunk({ type: "response.created", response: { reasoning: { effort: "medium" } } }) +
        partial + chunk({ type: "response.completed", response: { status: "completed" } });
    await text("openai-text", new Response(stream, { headers: eventHeaders }), events);
    assert.deepEqual([...new Set(events)], ["半句"]);
});

for (const [id, reasoning, content, end] of [
    ["openai-chat-text", { choices: [{ delta: { reasoning_content: "推理" } }] }, { choices: [{ delta: { content: "正文" } }] }, { choices: [{ finish_reason: "stop" }] }],
    ["agnes-text", { choices: [{ delta: { reasoning: "推理" } }] }, { choices: [{ delta: { content: "正文" } }] }, { choices: [{ finish_reason: "stop" }] }],
    ["anthropic-text", { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "推理" } }, { type: "content_block_delta", delta: { type: "text_delta", text: "正文" } }, { type: "message_stop" }],
    ["gemini-text", { candidates: [{ content: { parts: [{ thought: true, text: "推理" }] } }] }, { candidates: [{ content: { parts: [{ text: "正文" }] } }] }, { candidates: [{ finishReason: "STOP" }] }],
] as const) {
    test(id + "：推理和正文分开传递", async () => {
        const events: string[] = [];
        const stream = [reasoning, content, end].map(chunk).join("");
        assert.equal(await text(id, new Response(stream, { headers: eventHeaders }), events), "正文");
        assert.deepEqual([...new Set(events)], ["思考", "正文"]);
    });
}

test("Responses 文本流：提前断流不能把半句当成成功结果", async () => {
    await assert.rejects(text("openai-text", new Response(partial, { headers: eventHeaders })), { code: "SCRIPT_TEXT_INCOMPLETE" });
    const full = partial + chunk({ type: "response.completed", response: { status: "completed" } });
    assert.equal(await text("openai-text", new Response(full, { headers: eventHeaders })), "半句");
});

test("Responses 文本：完整 JSON 可读，不接受 incomplete 状态的部分输出", async () => {
    const output = [{ type: "message", content: [{ type: "output_text", text: "完整文本" }] }];
    assert.equal(await text("openai-text", Response.json({ status: "completed", output })), "完整文本");
    await assert.rejects(text("openai-text", Response.json({ status: "incomplete", output })), { code: "SCRIPT_TEXT_INCOMPLETE" });
});

test("聊天流收到 [DONE] 立即释放连接，不再等待网关关闭", async () => {
    let cancelled = false;
    const packet = chunk({ choices: [{ delta: { content: "你好" }, finish_reason: "stop" }] }) + "data: [DONE]\n\n";
    const body = new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode(packet)); },
        pull(controller) { controller.error(new Error("收到结束标记后仍在读取")); },
        cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    assert.equal(await text("openai-chat-text", new Response(body, { headers: eventHeaders })), "你好");
    assert.equal(cancelled, true);
});

for (const [id, delta, cut, stop] of [
    ["gemini-text", { candidates: [{ content: { parts: [{ text: "开头" }] } }] }, { candidates: [{ finishReason: "MAX_TOKENS" }] }, { candidates: [{ finishReason: "STOP" }] }],
    ["agnes-text", { choices: [{ delta: { content: "开头" } }] }, { choices: [{ finish_reason: "length" }] }, { choices: [{ finish_reason: "stop" }] }],
] as const) {
    test(id + "：流提前结束或达到长度上限时不返回部分文本", async () => {
        const stream = (end?: unknown) => new Response(chunk(delta) + (end ? chunk(end) : ""), { headers: eventHeaders });
        await assert.rejects(text(id, stream()), { code: "SCRIPT_TEXT_INCOMPLETE" });
        await assert.rejects(text(id, stream(cut)), { code: "SCRIPT_TEXT_INCOMPLETE" });
        assert.equal(await text(id, stream(stop)), "开头");
    });
}
