import assert from "node:assert/strict";
import { test } from "node:test";
import { builtinCallScripts } from "../src/call-scripts/builtin.js";
import { executeModel } from "../src/execute.js";
import type { ScriptHost } from "../src/script.js";

function text(scriptId: string, response: Response) {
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
        onDelta: () => {},
    }, host);
}

const eventHeaders = { "content-type": "text/event-stream" };
const chunk = (data: unknown) => "data: " + JSON.stringify(data) + "\n\n";
const partial = chunk({ type: "response.output_text.delta", delta: "半句" });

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
