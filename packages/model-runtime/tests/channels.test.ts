import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchChannelModels } from "../src/channels.js";

test("Gemini 模型列表：翻页先拼上游地址再映射代理，跨页去重排序", async () => {
    const tokens: Array<string | null> = [];
    const seen = await fetchChannelModels("https://models.invalid", "fixture", "gemini",
        (url) => "https://proxy.invalid/?upstream=" + encodeURIComponent(url), undefined,
        async (proxy, init) => {
            assert.equal(new Headers(init.headers).get("x-goog-api-key"), "fixture");
            const url = new URL(new URL(proxy).searchParams.get("upstream")!);
            const token = url.searchParams.get("pageToken");
            tokens.push(token);
            if (tokens.length > 2) throw new Error("unexpected request");
            return Response.json(token === null ? { models: [{ name: "models/z" }], nextPageToken: "+/&=" }
                : { models: [{ name: "models/a" }, { name: "models/z" }] });
        });
    assert.deepEqual(seen, ["a", "z"]);
    assert.deepEqual(tokens, [null, "+/&="]);
});

test("Gemini 模型列表：不能把重复游标或第二页失败当作完整成功", async () => {
    for (const [mode, code] of [["cycle", "MODEL_LIST_FAILED"], ["failure", "MODEL_LIST_LIMITED"]]) {
        let calls = 0;
        await assert.rejects(fetchChannelModels("https://models.invalid", "fixture", "gemini", (url) => url, undefined,
            async () => {
                ++calls;
                if (calls > 2) throw new Error("unexpected request");
                return mode === "failure" && calls === 2 ? Response.json({}, { status: 429 })
                    : Response.json({ models: [{ name: "models/a" }], nextPageToken: "t" });
            }), { code });
        assert.equal(calls, 2);
    }
});

test("OpenAI 列表保持单次请求；取消加载不会返回不完整的模型列表", async () => {
    let calls = 0;
    assert.deepEqual(await fetchChannelModels("https://models.invalid", "fixture", "openai", (url) => url, undefined,
        async (_url, init) => {
            calls++;
            assert.equal(new Headers(init.headers).get("authorization"), "Bearer fixture");
            return Response.json({ data: [{ id: "b" }, { id: "a" }], nextPageToken: "not-for-openai" });
        }), ["a", "b"]);
    assert.equal(calls, 1);
    const controller = new AbortController();
    await assert.rejects(fetchChannelModels("https://models.invalid", "fixture", "gemini", (url) => url, controller.signal,
        async (url) => {
            if (new URL(url).searchParams.has("pageToken")) controller.abort();
            return Response.json({ models: [], nextPageToken: "t" });
        }), { name: "AbortError" });
});
