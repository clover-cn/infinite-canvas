import assert from "node:assert/strict";
import { test } from "node:test";
import { builtinCallScripts } from "../src/call-scripts/builtin.js";
import { executeModel, type ModelRun } from "../src/execute.js";
import type { ScriptHost } from "../src/script.js";

test("视频查询缺失远端任务标识时绝不能回落到创建任务", async () => {
    const script = builtinCallScripts.find((item) => item.id === "openai-video")!;
    const run: ModelRun & { action: "video-query" } = {
        action: "video-query",
        config: { baseUrl: "https://models.invalid", apiKey: "fixture", model: "test", systemPrompt: "", reasoningEffort: "auto" },
        call: { scriptId: script.id, script: script.source },
        scripts: { scripts: [], removedBuiltinIds: [], pluginScripts: [] },
    };
    const calls: string[] = [];
    const host: ScriptHost = {
        mapUrl: (url) => url,
        request: async (url, init) => {
            calls.push(init.method + " " + url);
            return Response.json(init.method === "GET" ? { status: "queued" } : { id: "unexpected" });
        },
        toBlob: async () => assert.fail(),
        toDataUrl: async () => assert.fail(),
        toPublicUrl: async () => assert.fail(),
    };
    for (const taskId of [undefined, "", "   "]) {
        await assert.rejects(executeModel({ ...run, taskId }, host), { code: "MODEL_TASK_MISSING" });
        assert.deepEqual(calls, []);
    }
    assert.deepEqual(await executeModel({ ...run, taskId: "task/1" }, host), { status: "pending" });
    assert.deepEqual(calls, ["GET https://models.invalid/v1/videos/task%2F1"]);
});
