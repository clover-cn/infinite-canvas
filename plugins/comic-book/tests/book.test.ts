import test from "node:test";
import assert from "node:assert/strict";
import { PDFDocument } from "pdf-lib";
import type { PluginContext, GenerateImageInput, GenerateTextInput, GenerateAudioInput } from "@infinite-canvas/plugin-sdk";
import { bubble, newBook, pages, panel, pictureRequest, reading, readScript, replaceRole, scriptPrompt } from "../src/lib/book";
import { createStudio } from "../src/lib/studio";
import { pdf } from "../src/lib/export";

const role = { name: "可可", look: "戴黄帽的白兔" };
const scene = { scene: "可可翻过山坡", dialogue: ["快看！"], cast: [role.name], narration: "天亮了。" };
const script = JSON.stringify({ title: "晨光", roles: [role], panels: [scene, scene] });
const image = "data:image/png;base64,AA==";
const audio = "data:audio/wav;base64,AA==";
Object.assign(globalThis, {
    window: new EventTarget(),
    Image: class { async decode() {} },
    FileReader: class {
        result = "";
        onload!: () => void;
        async readAsDataURL(blob: Blob) {
            this.result = "data:" + blob.type + ";base64," + Buffer.from(await blob.arrayBuffer()).toString("base64");
            this.onload();
        }
    },
});

function fixture() {
    const data = new Map<string, unknown>();
    const files = new Map<string, Blob>();
    const text: GenerateTextInput[] = [], images: GenerateImageInput[] = [], voices: GenerateAudioInput[] = [];
    const owner = new AbortController();
    const models = {
        generateText: async (input: GenerateTextInput) => { text.push(input); return { text: script }; },
        generateImage: async (input: GenerateImageInput) => { images.push(input); return { images: [image] }; },
        generateAudio: async (input: GenerateAudioInput) => { voices.push(input); return { url: audio }; },
    };
    const ctx = {
        signal: owner.signal, models,
        storage: { get: async (key: string) => data.get(key), set: async (key: string, value: unknown) => data.set(key, structuredClone(value)) },
        files: {
            read: async (key: string) => files.get(key), write: async (key: string, file: Blob) => files.set(key, file),
            remove: async (key: string) => files.delete(key),
        },
    } as unknown as PluginContext;
    return { data, files, text, images, voices, models, owner, fresh: () => createStudio(ctx) };
}

test("仅在推理阶段计时，编写与结束后清除思考提示", async () => {
    const f = fixture(), studio = f.fresh();
    await studio.load();
    await studio.edit({ story: "一只白兔", panels: [panel(), panel()] });
    f.models.generateText = async input => {
        assert.match(studio.getSnapshot().busy, /正在连接/);
        input.onPhase?.("reasoning");
        assert.match(studio.getSnapshot().busy, /正在思考/);
        assert.ok(studio.getSnapshot().thinkingSince);
        input.onPhase?.("writing");
        assert.match(studio.getSnapshot().busy, /编写分镜/);
        assert.equal(studio.getSnapshot().thinkingSince, undefined);
        return { text: script };
    };
    assert.equal(await studio.plan(false), true);
    assert.equal(studio.getSnapshot().busy, "");
    assert.equal(studio.getSnapshot().status, "拆分故事完成");
});

test("停止后迟到的编剧事件不能恢复提示或替换原稿", async () => {
    const f = fixture(), studio = f.fresh();
    await studio.load();
    await studio.edit({ story: "原稿" });
    f.models.generateText = async input => {
        input.onPhase?.("reasoning");
        studio.stop();
        input.onPhase?.("writing");
        assert.doesNotMatch(studio.getSnapshot().busy, /编写分镜/);
        return { text: script };
    };
    assert.equal(await studio.plan(false), false);
    assert.equal(studio.getSnapshot().thinkingSince, undefined);
    assert.equal(studio.getSnapshot().busy, "");
    assert.equal(studio.getSnapshot().books.length, 1);
});

test("默认六格，换版后按原顺序分页，不遗漏末页", () => {
    const book = newBook();
    assert.deepEqual(pages(book).map(p => p.length), [6]);
    book.panels.push(panel());
    book.layout = "四格漫画";
    assert.deepEqual(pages(book).map(p => p.length), [4, 3]);
    assert.deepEqual(pages(book).flat(), book.panels);
});

test("角色按名字沿用立绘，参考图先角色后草图，对白不发给图片模型", () => {
    const draft = newBook();
    draft.panels = [panel(), { ...panel(), sketch: "sketch" }];
    draft.roles = [{ ...role, id: "hero", portrait: "portrait" }];
    const book = readScript(draft, "以下是分镜\n" + script);
    const p = book.panels[1];
    const req = pictureRequest(book, p);
    assert.deepEqual(req.keys, ["portrait", "sketch"]);
    assert.match(req.prompt, /戴黄帽/);
    assert.doesNotMatch(req.prompt, /快看/);
    assert.equal(reading(p), "天亮了。\n快看！");
    assert.match(scriptPrompt(draft), /草图.*2/);
    const next = replaceRole(book, "hero", { name: "小青", look: "青蛙", portrait: "" });
    assert.match(pictureRequest(next, next.panels[1]).prompt, /小青翻过山坡/);
    assert.deepEqual(pictureRequest(next, next.panels[1]).keys, ["sketch"]);
    assert.equal(book.roles[0].name, "可可");
});

test("异常编剧结果不替换原稿", () => {
    const book = newBook();
    assert.throws(() => readScript(book, "无效响应"), /格式/);
    assert.throws(() => readScript(book, script), /需要 6 格/);
    book.panels = [panel(), panel()];
    assert.throws(() => readScript(book, script.replace('"roles":[', '"roles2":[')), /格式/);
    assert.throws(() => readScript(book, script.replace('"name":"可可"', '"name":"小青"')), /缺少角色/);
});

test("无文字故事也可从手绘开始，一键逐格生成，重开后单格重绘不改其他格", async () => {
    const f = fixture();
    const studio = f.fresh();
    await studio.load();
    const draft = studio.current();
    f.files.set("draft", new Blob([new Uint8Array([0])], { type: "image/png" }));
    await studio.edit({ panels: [{ ...panel(), sketch: "draft" }, panel()] });
    assert.equal(await studio.plan(true), true);
    assert.deepEqual(f.text[0].references, [image]);
    assert.equal(f.images.length, 2);
    assert.deepEqual(f.images[0].references, [image]);
    assert.deepEqual(f.images[1].references, [image]);
    const first = studio.current().panels[0];
    const second = studio.current().panels[1];
    const again = f.fresh();
    await again.load();
    await again.change(first.id, { bubbles: [bubble("回家吧")] });
    assert.equal(f.images.length, 2);
    await again.draw([again.current().panels[0]]);
    assert.notEqual(again.current().panels[0].image, first.image);
    assert.equal(again.current().panels[0].bubbles[0].text, "回家吧");
    assert.deepEqual(again.current().panels[1], second);
    assert.ok(!f.files.has(first.image));
    await again.remove();
    assert.equal(again.current().id, draft.id);
    assert.equal(await f.files.get("draft")?.size, 1);
});

test("批量任务中途失败保留已完成插画，不再继续扣费请求", async () => {
    const f = fixture(), studio = f.fresh();
    await studio.load();
    let count = 0;
    f.models.generateImage = async () => {
        if (++count === 2) throw new Error("渠道异常");
        return { images: [image] };
    };
    await studio.draw(studio.current().panels);
    assert.equal(studio.getSnapshot().error, "渠道异常");
    assert.equal(count, 2);
    assert.ok(studio.current().panels[0].image);
    assert.equal(studio.current().panels[1].image, "");
});

test("停止、停用和重复操作不会写入迟到的图片", async () => {
    for (const disable of [false, true]) {
        const f = fixture(), studio = f.fresh();
        await studio.load();
        const pending = Promise.withResolvers<{ images: string[] }>();
        f.models.generateImage = () => pending.promise;
        const job = studio.draw(studio.current().panels);
        assert.equal(await studio.plan(true), false);
        if (disable) f.owner.abort();
        else studio.stop();
        pending.resolve({ images: [image] });
        assert.equal(await job, false);
        assert.equal(f.files.size, 0);
    }
});

test("声音样本只随配音请求发出，旁白在对白之前，改字保留旧录音", async () => {
    const f = fixture(), studio = f.fresh();
    await studio.load();
    f.files.set("voice", new Blob([new Uint8Array([0])], { type: "audio/wav" }));
    await studio.edit({ sample: "voice", panels: [panel(), panel()] });
    await studio.plan(false);
    await studio.narrate(studio.current().panels);
    assert.equal(f.voices.length, 2);
    assert.equal(f.voices[0].referenceAudio, audio);
    assert.equal(f.voices[0].prompt, "天亮了。\n快看！");
    assert.equal(f.text[0].references, undefined);
    const p = studio.current().panels[0];
    await studio.change(p.id, { narration: "晚安" });
    assert.ok(f.files.has(p.audio));
    assert.notEqual(reading(studio.current().panels[0]), p.spoken);
});

test("工作区读取异常时不能开始创作或覆盖原作品", async () => {
    const f = fixture(), studio = f.fresh();
    f.data.set("library", { books: [], active: "missing" });
    await studio.load();
    assert.ok(studio.getSnapshot().error);
    assert.equal(await studio.plan(true), false);
    assert.equal(f.text.length, 0);
});

test("分页图片生成可重新读取的多页 PDF，每页沿用原尺寸", async () => {
    const pixel = new Blob([Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64")]);
    const out = await pdf((async function* () { yield pixel; yield pixel; })());
    const doc = await PDFDocument.load(await out.arrayBuffer());
    assert.equal(doc.getPageCount(), 2);
    assert.deepEqual(doc.getPage(1).getSize(), { width: 1, height: 1 });
});
