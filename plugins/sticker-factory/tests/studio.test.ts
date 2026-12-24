import assert from "node:assert/strict";
import test from "node:test";
import type { PluginContext, GenerateImageInput } from "@infinite-canvas/plugin-sdk";
import { createStudio, pageId } from "../src/lib/studio";

const browser = new EventTarget();
Object.assign(globalThis, {
    window: browser,
    FileReader: class {
        result = "";
        onload!: () => void;
        async readAsDataURL(file: Blob) {
            this.result = "data:image/png;base64," + Buffer.from(await file.arrayBuffer()).toString("base64");
            this.onload();
        }
    },
    Image: class {
        src = "";
        naturalWidth = 300;
        naturalHeight = 300;
        async decode() {}
    },
});

function fixture() {
    const owner = new AbortController();
    const files = new Map<string, Blob>();
    const data = new Map<string, unknown>();
    const notices: Parameters<NonNullable<PluginContext["notify"]>>[0][] = [];
    const calls: GenerateImageInput[] = [];
    const pending = Promise.withResolvers<{ images: string[] }>();
    const ctx = {
        signal: owner.signal,
        files: {
            read: async (key: string) => files.get(key) ?? null,
            write: async (key: string, blob: Blob) => { files.set(key, blob); },
            remove: async (key: string) => { files.delete(key); },
        },
        storage: {
            get: async (key: string) => data.get(key),
            set: async (key: string, value: unknown) => { data.set(key, structuredClone(value)); },
            remove: async (key: string) => { data.delete(key); },
        },
        notify: (value: typeof notices[number]) => notices.push(value),
        models: { generateImage(input: GenerateImageInput) { calls.push(input); return pending.promise; } },
    } as unknown as PluginContext;
    const fresh = () => createStudio(ctx);
    return { fresh, owner, files, calls, pending, notices, ctx };
}

type Studio = ReturnType<typeof createStudio>;
async function open(studio: Studio) {
    const leave = studio.enter();
    if (studio.getSnapshot().job === "loading") await new Promise<void>(resolve => {
        const unsubscribe = studio.subscribe(() => {
            if (studio.getSnapshot().job !== "loading") { unsubscribe(); resolve(); }
        });
    });
    return leave;
}

function canClose() {
    return browser.dispatchEvent(new Event("beforeunload", { cancelable: true }));
}

const response = { images: ["data:image/png;base64,bmV3"] };

test("切走并反复返回只提交一次，后台完成后通知，重新打开恢复图和配字", async () => {
    const { fresh, pending, calls, files, notices } = fixture();
    const studio = fresh();
    const leave = await open(studio);
    await studio.upload(new Blob(["cat"]), false);
    studio.edit({ note: "保留围巾", model: "demo", tolerance: 14 });
    studio.edit({ captions: studio.getSnapshot().settings.captions.map((s, i) => i === 0 ? "开心" : s) });
    const result = studio.generate();
    leave();
    assert.equal(canClose(), false);
    const back = await open(studio);
    assert.equal(studio.getSnapshot().job, "generating");
    await studio.generate();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].signal?.aborted, false);
    assert.match(calls[0].prompt, /保留围巾/);
    back();
    pending.resolve(response);
    await result;
    assert.ok(canClose());
    assert.equal(await files.get("sheet")?.text(), "new");
    assert.equal(studio.getSnapshot().unread, "success");
    assert.equal(notices.at(-1)?.pageId, pageId);
    assert.equal(notices.at(-1)?.type, "success");
    const exit = await open(studio);
    assert.equal(studio.getSnapshot().unread, undefined);
    exit();
    await studio.dispose();
    const next = fresh();
    await open(next);
    assert.equal(next.getSnapshot().sheet?.src, response.images[0]);
    assert.equal(next.getSnapshot().reference, calls[0].references?.[0]);
    assert.equal(next.getSnapshot().settings.captions[0], "开心");
    assert.equal(next.getSnapshot().settings.tolerance, 14);
    assert.equal(calls.length, 1);
});

for (const reason of ["停止", "停用", "失败"]) {
    test(reason + "后保留旧图，不重试或写入迟到的结果", async () => {
        const { fresh, pending, calls, files, owner, notices } = fixture();
        const studio = fresh();
        const leave = await open(studio);
        await studio.upload(new Blob(["cat"]), false);
        await studio.upload(new Blob(["old"]), true);
        const result = studio.generate();
        leave();
        if (reason === "失败") pending.reject(new Error("渠道错误"));
        else {
            if (reason === "停止") { await open(studio); studio.stop(); }
            else { owner.abort(); await studio.dispose(); }
            assert.ok(calls[0].signal?.aborted);
            pending.resolve(response);
        }
        await result;
        assert.equal(calls.length, 1);
        assert.equal(await files.get("sheet")?.text(), "old");
        assert.equal(notices.some(n => n.type === "success"), false);
        if (reason === "失败") {
            assert.equal(studio.getSnapshot().error, "渠道错误");
            assert.equal(studio.getSnapshot().unread, "error");
            assert.equal(notices.at(-1)?.type, "error");
        }
        assert.ok(canClose());
    });
}

test("保存失败保留可下载的本次结果并提示，不虚报成功", async () => {
    const { fresh, pending, ctx, notices } = fixture();
    const studio = fresh();
    await open(studio);
    await studio.upload(new Blob(["cat"]), false);
    ctx.files.write = async () => { throw new Error("空间不足"); };
    pending.resolve(response);
    await studio.generate();
    assert.equal(studio.getSnapshot().sheet?.src, response.images[0]);
    assert.match(studio.getSnapshot().error, /下载/);
    assert.equal(notices.at(-1)?.type, "error");
    assert.ok(canClose());
});

test("清空作品等待最后一次配字保存，再移除图片和设置", async () => {
    const { fresh, files } = fixture();
    const studio = fresh();
    await open(studio);
    await studio.upload(new Blob(["cat"]), false);
    await studio.upload(new Blob(["old"]), true);
    studio.edit({ note: "随手记" });
    await studio.clear();
    assert.equal(files.size, 0);
    const next = fresh();
    await open(next);
    assert.equal(next.getSnapshot().sheet, undefined);
    assert.equal(next.getSnapshot().reference, "");
    assert.equal(next.getSnapshot().settings.note, "");
});
