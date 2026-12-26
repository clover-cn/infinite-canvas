import test from "node:test";
import assert from "node:assert/strict";
import { PDFDocument } from "pdf-lib";
import type { PluginContext, GenerateImageInput, GenerateTextInput, GenerateAudioInput } from "@infinite-canvas/plugin-sdk";
import { bubble, dialogueChanged, newBook, outline, pages, panel, pictureRequest, reading, readScript, replaceRole, scriptPrompt, visibleBubbles } from "../src/lib/book";
import { paint, sheet } from "../src/lib/render";
import { defaultTail, moveTail, tailGeometry } from "../src/lib/tail";
import { canEditPanel, createStudio } from "../src/lib/studio";
import { pdf } from "../src/lib/export";

const role = { name: "可可", look: "戴黄帽的白兔" };
const scene = { scene: "可可翻过山坡", dialogue: [{ speaker: role.name, emotion: "兴奋", text: "快看！" }], cast: [role.name], narration: "天亮了。" };
const stage = { title: "登山", summary: "可可翻过山坡。", panels: [scene, scene] };
const script = JSON.stringify({ title: "晨光", roles: [role], stages: [stage] });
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

test("六格草稿换版后按原顺序分页，不遗漏末页", () => {
    const book = newBook();
    assert.deepEqual(pages(book).map(p => p.length), [6]);
    book.panels.push(panel());
    book.layout = "四格漫画";
    assert.deepEqual(pages(book).map(p => p.length), [4, 3]);
    assert.deepEqual(pages(book).flat(), book.panels);
});

async function confirmDrawing(studio: ReturnType<typeof createStudio>) {
    assert.equal(studio.getSnapshot().reviewId, studio.current().id);
    const step = studio.creation();
    assert.equal(step.kind, "draw");
    studio.dismissReview();
    assert.equal(await step.execute(), true);
}

test("默认自动节奏拆为多页，保存后等待确认，绘制不再调用编剧", async () => {
    const f = fixture(), studio = f.fresh();
    await studio.load();
    await studio.edit({ story: "聊斋 兰若寺" });
    assert.equal(studio.current().pacing, "自动");
    assert.equal(studio.current().fixedCount, false);
    assert.equal(studio.creation().label, "一键创作");
    f.models.generateText = async input => {
        f.text.push(input);
        return { text: JSON.stringify({ title: "晨光", roles: [role], stages: [
            { ...stage, panels: Array(6).fill(scene) },
            { title: "日出", summary: "可可看到日出。", panels: [scene] },
        ] }) };
    };
    assert.equal(await studio.plan(true), true);
    const book = studio.current();
    assert.match(f.text[0].prompt, /完整主线/);
    assert.doesNotMatch(f.text[0].prompt, /严格输出|选取一个连贯片段/);
    assert.equal(studio.getSnapshot().reviewId, book.id);
    assert.equal(f.images.length, 0);
    assert.deepEqual(pages(book).map(p => p.length), [6, 1]);
    assert.deepEqual(outline(book.panels).map(r => [r.title, r.start, r.end]), [["登山", 1, 6], ["日出", 7, 7]]);
    const again = f.fresh();
    await again.load();
    assert.deepEqual(again.current(), book);
    studio.dismissReview();
    assert.equal(studio.getSnapshot().reviewId, undefined);
    assert.equal(f.images.length, 0);
    const step = studio.creation();
    assert.equal(step.kind, "draw");
    assert.equal(await step.execute(), true);
    assert.equal(f.text.length, 1);
    assert.equal(f.images.length, 7);
    await studio.move(book.panels[6].id, book.panels[1].id);
    assert.deepEqual(outline(studio.current().panels).map(r => [r.start, r.end]), [[1, 1], [2, 2], [3, 7]]);
    await studio.edit({ panels: studio.current().panels.filter(p => p.id !== book.panels[6].id) });
    assert.deepEqual(outline(studio.current().panels).map(r => [r.start, r.end]), [[1, 6]]);
});

test("四种节奏均不暗示格数，单独拆分不弹确认，空大纲拒绝入库", async () => {
    const f = fixture(), studio = f.fresh();
    await studio.load();
    for (const pacing of ["自动", "精简", "标准", "细腻"] as const) {
        await studio.edit({ pacing, story: "晨光", target: 100 });
        assert.equal(await studio.plan(false), true);
        assert.doesNotMatch(f.text.at(-1)!.prompt, /严格输出|\d+\s*格|100/);
        assert.equal(studio.current().panels.length, 2);
        assert.equal(studio.getSnapshot().reviewId, undefined);
    }
    const book = studio.current();
    f.models.generateText = async () => ({ text: JSON.stringify({ title: "晨光", roles: [], stages: [] }) });
    assert.equal(await studio.plan(true), false);
    assert.equal(studio.current(), book);
    assert.equal(studio.getSnapshot().reviewId, undefined);
    assert.equal(f.images.length, 0);
});

test("指定一百格时先保存十七页，关闭确认不绘制，关闭数量开关后按剧情自由拆分", async () => {
    const f = fixture(), studio = f.fresh();
    await studio.load();
    await studio.edit({ story: "一只老鹰抓小鸡", pacing: "细腻", fixedCount: true, target: 100 });
    const generate = f.models.generateText;
    f.models.generateText = async input => {
        f.text.push(input);
        return { text: JSON.stringify({ title: "鹰与小鸡", roles: [role], stages: [{ ...stage, panels: Array(100).fill(scene) }] }) };
    };
    assert.equal(await studio.plan(true), true);
    assert.match(f.text[0].prompt, /严格输出 100 格/);
    assert.match(f.text[0].prompt, /展开人物情绪/);
    assert.equal(pages(studio.current()).length, 17);
    assert.equal(studio.getSnapshot().reviewId, studio.current().id);
    studio.dismissReview();
    const again = f.fresh();
    await again.load();
    assert.equal(again.current().panels.length, 100);
    assert.equal(again.current().fixedCount, true);
    assert.equal(again.current().pacing, "细腻");
    assert.equal(f.text.length, 1);
    assert.equal(f.images.length, 0);
    f.models.generateText = generate;
    await again.edit({ fixedCount: false });
    assert.equal(await again.plan(true), true);
    assert.doesNotMatch(f.text[1].prompt, /严格输出|100/);
    assert.equal(again.current().panels.length, 2);
    assert.equal(f.images.length, 0);
});

test("指定格数独立于画板，输入无效不请求，返回数量不符不绘制", async () => {
    const f = fixture(), studio = f.fresh();
    await studio.load();
    await studio.edit({ story: "晨光", fixedCount: true, target: 1.5 });
    assert.equal(studio.creation().canPlan, false);
    assert.equal(await studio.plan(true), false);
    assert.equal(f.text.length, 0);
    await studio.edit({ target: 8 });
    assert.equal(await studio.plan(true), false);
    assert.match(studio.getSnapshot().error, /需要 8 格/);
    assert.equal(f.images.length, 0);
    await studio.edit({ target: 2, layout: "单页绘本" });
    assert.equal(studio.creation().label, "一键创作 · 2 格");
    assert.equal(await studio.plan(true), true);
    assert.match(f.text[1].prompt, /严格输出 2 格/);
    assert.equal(f.images.length, 0);
    await confirmDrawing(studio);
    assert.equal(f.text.length, 2);
    assert.equal(studio.getSnapshot().reviewId, undefined);
    assert.equal(f.images.length, 2);
    assert.equal(pages(studio.current()).length, 2);
});

test("可编辑气泡不发送台词，预留空间，参考图先角色后草图", () => {
    const draft = newBook();
    draft.dialogueMode = "editable";
    draft.panels = [panel(), { ...panel(), sketch: "sketch" }];
    draft.roles = [{ ...role, id: "hero", portrait: "portrait" }];
    const book = readScript(draft, "以下是分镜\n" + script);
    const p = book.panels[1];
    const req = pictureRequest(book, p);
    assert.deepEqual(req.keys, ["portrait", "sketch"]);
    assert.match(req.prompt, /戴黄帽/);
    assert.doesNotMatch(req.prompt, /快看/);
    assert.match(req.prompt, /预留低细节背景/);
    assert.equal(reading(p), "天亮了。\n快看！");
    assert.match(scriptPrompt(draft), /草图.*2/);
    const next = replaceRole(book, "hero", { name: "小青", look: "青蛙", portrait: "" });
    assert.match(outline(next.panels)[0].summary, /小青/);
    assert.match(pictureRequest(next, next.panels[1]).prompt, /小青翻过山坡/);
    assert.deepEqual(pictureRequest(next, next.panels[1]).keys, ["sketch"]);
    assert.equal(book.roles[0].name, "可可");
});

test("缺少说话人时保留台词，静默分镜不向插画模型请求对白或预留空间", () => {
    const book = readScript(newBook(), JSON.stringify({ title: "晨光", roles: [role], stages: [
        { ...stage, panels: [{ ...scene, dialogue: ["听！"] }, { ...scene, dialogue: [] }] },
    ] }));
    assert.equal(book.panels[0].bubbles[0].speaker, "");
    assert.match(pictureRequest(book, book.panels[0]).prompt, /听！/);
    const quiet = pictureRequest(book, book.panels[1]);
    assert.match(quiet.prompt, /无字插画/);
    assert.doesNotMatch(quiet.prompt, /天亮了|预留|听！/);
});

test("原生对白按发言顺序传递说话人和情绪，保留配音文本，修改后提示重绘", async () => {
    const f = fixture(), studio = f.fresh();
    await studio.load();
    await studio.edit({ story: "晨光" });
    assert.equal(await studio.plan(false), true);
    assert.match(f.text[0].prompt, /speaker.*emotion/);
    const book = studio.current(), p = book.panels[0];
    assert.equal(book.dialogueMode, "native");
    assert.equal(p.bubbles[0].speaker, book.roles[0].id);
    await studio.role(book.roles[0].id, { name: "小青" });
    await studio.change(p.id, { bubbles: [...p.bubbles, bubble("太阳出来了！")] });
    await studio.draw([studio.current().panels[0]]);
    assert.match(f.images[0].prompt, /小青.*兴奋.*快看！.*太阳出来了！/);
    assert.doesNotMatch(f.images[0].prompt, /天亮了。|无字插画/);
    const result = studio.current().panels[0];
    assert.equal(result.imageMode, "native");
    assert.equal(dialogueChanged(studio.current(), result), false);
    assert.deepEqual(visibleBubbles(studio.current(), result), []);
    assert.equal(reading(result), "天亮了。\n快看！\n太阳出来了！");
    await studio.change(p.id, { bubbles: [bubble("晚安")] });
    assert.ok(dialogueChanged(studio.current(), studio.current().panels[0]));
    assert.equal(f.images.length, 1);
    await studio.draw([studio.current().panels[0]]);
    assert.match(f.images[1].prompt, /晚安/);
    assert.equal(dialogueChanged(studio.current(), studio.current().panels[0]), false);
});

test("拆分后关闭对白优先于单格设置，不重复编剧，不删除文字，重开后可恢复", async () => {
    const f = fixture(), studio = f.fresh();
    await studio.load();
    await studio.edit({ story: "晨光" });
    await studio.plan(false);
    await studio.change(studio.current().panels[0].id, { dialogueOverride: "native" });
    await studio.edit({ wordless: true });
    const step = studio.creation();
    assert.equal(step.kind, "draw");
    await step.execute();
    assert.equal(f.text.length, 1);
    for (const request of f.images) {
        assert.match(request.prompt, /无字插画/);
        assert.doesNotMatch(request.prompt, /快看|兴奋|预留|天亮了/);
    }
    const again = f.fresh();
    await again.load();
    const p = again.current().panels[0];
    assert.equal(p.imageMode, "none");
    assert.equal(p.bubbles[0].text, "快看！");
    await again.edit({ wordless: false, dialogueMode: "editable" });
    assert.deepEqual(visibleBubbles(again.current(), p), []);
    await again.draw(again.current().panels);
    assert.match(f.images[2].prompt, /快看/);
    assert.doesNotMatch(f.images[3].prompt, /快看/);
    assert.equal(f.text.length, 1);
    assert.deepEqual(again.current().panels.map(p => p.imageMode), ["native", "editable"]);
});

test("对白箭头可跨四边指向目标，根部沿直边移动，改宽后保持相对位置", () => {
    const box = { x: 100, y: 100, w: 300, h: 100 };
    for (const [side, tip] of [
        ["上", { x: 175, y: 42 }], ["右", { x: 470, y: 137 }],
        ["下", { x: 271, y: 260 }], ["左", { x: 23, y: 165 }],
    ] as const) {
        const tail = moveTail(box, defaultTail, "tip", tip);
        assert.equal(tail.side, side);
        assert.deepEqual(tailGeometry(box, tail, 512, 512).tip, tip);
    }
    const tail = moveTail(box, defaultTail, "base", { x: 151, y: 200 });
    const original = tailGeometry(box, tail, 512, 512);
    assert.deepEqual(original.base, { x: 151, y: 200 });
    assert.equal(original.tip.x - original.base.x, defaultTail.slant);
    const wider = tailGeometry({ ...box, w: 600 }, tail, 1024, 512);
    assert.ok(wider.base.x > original.base.x && wider.base.x < 400);
    const outside = moveTail(box, tail, "tip", { x: -120, y: 150 });
    assert.equal(tailGeometry(box, outside, 512, 512).tip.x, 4);
});

test("箭头随分镜保存，重开可重置，旁白不画箭头，不触发模型请求", async () => {
    const f = fixture(), studio = f.fresh();
    await studio.load();
    const id = studio.current().panels[0].id;
    const tail = { ...defaultTail, side: "上" as const, offset: 0.7, depth: 62 };
    await studio.edit({ dialogueMode: "editable" });
    await studio.change(id, { bubbles: [{ ...bubble("别走！"), y: 0.5, tail }] });
    const again = f.fresh();
    await again.load();
    const b = again.current().panels[0].bubbles[0];
    assert.deepEqual(b.tail, tail);
    const canvas = { width: 512, height: 512, getContext() {
        return new Proxy({ canvas: this, measureText: () => ({ width: 160 }) },
            { get: (ctx, key) => Reflect.get(ctx, key) ?? (() => {}) });
    } } as unknown as HTMLCanvasElement;
    const [speech, aside, reset] = paint(canvas, undefined, [b, { ...b, shape: "旁白" }, { ...b, tail: undefined }]);
    assert.equal(speech?.tail?.side, "上");
    assert.equal(aside?.tail, undefined);
    assert.equal(reset?.tail?.side, "下");
    assert.equal(f.images.length + f.text.length, 0);
});

test("混合模式重绘失败保留原图与显示方式，整页和视频帧只给可编辑插画叠字", async () => {
    const f = fixture(), studio = f.fresh();
    await studio.load();
    await studio.edit({ story: "晨光" });
    await studio.plan(false);
    await studio.change(studio.current().panels[1].id, { dialogueOverride: "editable" });
    await studio.draw(studio.current().panels);
    const panels = studio.current().panels;
    await studio.edit({ wordless: true });
    f.models.generateImage = async () => { throw new Error("模拟重绘失败"); };
    assert.equal(await studio.draw(panels), false);
    const book = studio.current();
    assert.deepEqual(book.panels, panels);
    assert.equal(visibleBubbles(book, panels[0]).length, 0);
    assert.equal(visibleBubbles(book, panels[1]).length, 1);
    const printed: string[] = [];
    const outlinePoints: number[][] = [];
    panels[1].bubbles[0].tail = { ...defaultTail, side: "上", depth: 50, slant: 0 };
    const document = globalThis.document;
    Object.assign(globalThis, { document: { createElement() {
        return { getContext() {
            return new Proxy({
                canvas: this, measureText: () => ({ width: 20 }), fillText: (text: string) => printed.push(text),
                lineTo: (x: number, y: number) => outlinePoints.push([x, y]),
            }, { get: (ctx, key) => Reflect.get(ctx, key) ?? (() => {}) });
        } };
    } } });
    try {
        await sheet(book, panels, studio.file, f.owner.signal);
        assert.deepEqual(printed, ["快看！"]);
        assert.equal(outlinePoints.length, 3);
        assert.equal(outlinePoints[0][1] - outlinePoints[1][1], 50);
        await sheet(book, [panels[0]], studio.file, f.owner.signal, true);
        assert.deepEqual(printed, ["快看！"]);
    } finally {
        Object.assign(globalThis, { document });
    }
});

test("换故事时隔离旧角色、同名立绘、画面和草图，明确开启参考才能沿用", async () => {
    const f = fixture(), studio = f.fresh();
    await studio.load();
    const original = studio.current().id;
    f.files.set("draft", new Blob([new Uint8Array([0])], { type: "image/png" }));
    await studio.edit({
        story: "聊斋 兰若寺", style: "彩色漫画", fixedCount: true, target: 2,
        roles: [{ ...role, id: "old", look: "海边的狐狸", portrait: "old-portrait" }],
        panels: [{ ...panel(), scene: "剪纸拼贴，灯塔和鲸鱼", sketch: "draft" }, panel()],
    });
    assert.equal(await studio.plan(true), true);
    assert.match(f.text[0].prompt, /聊斋 兰若寺/);
    assert.doesNotMatch(f.text[0].prompt, /狐狸|灯塔|鲸鱼|剪纸拼贴/);
    assert.equal(f.text[0].references, undefined);
    assert.equal(studio.current().roles[0].portrait, "");
    assert.equal(studio.current().panels[0].sketch, "");
    await confirmDrawing(studio);
    assert.deepEqual(f.images[0].references, []);
    assert.match(f.images[0].prompt, /彩色漫画/);
    await studio.open(original);
    assert.equal(await studio.plan(false, true), true);
    assert.match(f.text[1].prompt, /海边的狐狸/);
    assert.match(f.text[1].prompt, /灯塔和鲸鱼/);
    assert.deepEqual(f.text[1].references, [image]);
    assert.equal(studio.current().roles[0].portrait, "old-portrait");
});

test("指定格数不能遗漏参考草图，保存失败时不启动绘制", async () => {
    const f = fixture(), studio = f.fresh();
    await studio.load();
    await studio.edit({ story: "晨光", fixedCount: true, target: 2, panels: [panel(), panel(), { ...panel(), sketch: "draft" }] });
    assert.equal(await studio.plan(true, true), false);
    assert.equal(f.text.length, 0);
    f.data.set = () => { throw new Error("模拟保存失败"); };
    assert.equal(await studio.plan(true), false);
    assert.equal(studio.getSnapshot().saving, "保存失败");
    assert.equal(studio.getSnapshot().reviewId, undefined);
    assert.equal(f.images.length, 0);
});

test("异常编剧结果不替换原稿", () => {
    const book = newBook();
    assert.throws(() => readScript(book, "无效响应"), /格式/);
    assert.throws(() => readScript({ ...book, fixedCount: true, target: 6 }, script), /需要 6 格/);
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
    await studio.edit({ fixedCount: true, target: 2, panels: [{ ...panel(), sketch: "draft" }, panel()] });
    assert.equal(await studio.plan(true), true);
    await confirmDrawing(studio);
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

test("无字漫画在拆分和一键创作时过滤模型多给的对白，保留朗读旁白和原稿气泡", async () => {
    const f = fixture();
    const studio = f.fresh();
    await studio.load();
    await studio.edit({ story: "晨光", panels: [panel(), panel()] });
    await studio.plan(false);
    const original = studio.current();
    assert.equal(original.wordless, false);
    assert.equal(original.panels[0].bubbles[0].text, "快看！");
    await studio.edit({ wordless: true });
    assert.equal(studio.current().panels[0].bubbles[0].text, "快看！");
    await studio.plan(false);
    assert.match(f.text[1].prompt, /无字漫画/);
    assert.match(f.text[1].prompt, /"dialogue":\[\]/);
    assert.ok(studio.current().panels.every(p => !p.bubbles.length && reading(p) === scene.narration));
    const again = f.fresh();
    await again.load();
    assert.equal(again.current().wordless, true);
    await again.plan(true);
    await confirmDrawing(again);
    assert.ok(again.current().panels.every(p => p.image && !p.bubbles.length));
    assert.equal(original.panels[0].bubbles[0].text, "快看！");
});

test("拆分后重开和修改原稿只沿用当前分镜生成插画，完成后默认导出", async () => {
    const f = fixture(), studio = f.fresh();
    await studio.load();
    assert.equal(studio.creation().canPlan, false);
    await studio.edit({ story: "晨光", panels: [panel(), panel()] });
    assert.equal(studio.creation().kind, "start");
    assert.equal(await studio.plan(false), true);
    assert.equal(studio.creation().label, "生成插画 · 2 格");
    const book = studio.current();
    await studio.change(book.panels[0].id, { scene: "可可穿过竹林", bubbles: [bubble("天亮啦")] });
    await studio.edit({ story: "晨光，改成夜晚", style: "彩色漫画" });
    const again = f.fresh();
    await again.load();
    const step = again.creation();
    assert.equal(step.modified, true);
    assert.equal(step.kind, "draw");
    assert.equal(await step.execute(), true);
    assert.equal(f.text.length, 1);
    assert.equal(f.images.length, 2);
    assert.match(f.images[0].prompt, /可可穿过竹林/);
    assert.equal(again.current().id, book.id);
    assert.equal(again.current().panels[0].bubbles[0].text, "天亮啦");
    assert.equal(again.creation().kind, "export");
    await again.edit({ story: "晨光", panels: [...again.current().panels, panel()] });
    assert.equal(again.creation().modified, false);
    assert.equal(again.creation().kind, "edit");
    await again.change(again.current().panels[2].id, { scene: "林间日出" });
    const added = again.creation();
    assert.equal(added.kind, "draw");
    assert.equal(await added.execute(), true);
    assert.equal(f.images.length, 3);
    assert.equal(f.text.length, 1);
});

test("继续绘制跳过空白格和已绘插画，失败时只重试缺图", async () => {
    const f = fixture(), studio = f.fresh();
    await studio.load();
    await studio.edit({ story: "晨光", panels: [panel(), panel()] });
    await studio.plan(false);
    const [first, second] = studio.current().panels;
    await studio.edit({ panels: [first, second, panel()] });
    await studio.draw([first]);
    const imageKey = studio.current().panels[0].image;
    const next = studio.creation();
    assert.equal(next.kind, "draw");
    assert.equal(next.label, "继续绘制 · 1 格");
    const generate = f.models.generateImage;
    f.models.generateImage = async () => { throw new Error("渠道异常"); };
    assert.equal(await next.execute(), false);
    const retry = studio.creation();
    assert.equal(retry.kind, "draw");
    assert.equal(retry.label, "重试失败 · 1 格");
    f.models.generateImage = generate;
    assert.equal(await retry.execute(), true);
    assert.equal(studio.current().panels[0].image, imageKey);
    assert.ok(studio.current().panels[1].image);
    assert.equal(studio.creation().kind, "edit");
    assert.equal(f.text.length, 1);
    assert.equal(f.images.length, 2);
});

test("单格重绘期间可编辑另一格并保存手绘，重绘完成和重开后两格结果都保留", async () => {
    const f = fixture(), studio = f.fresh();
    await studio.load();
    const [first, second] = studio.current().panels;
    await studio.draw([first]);
    const previous = studio.current().panels[0];
    const pending = Promise.withResolvers<{ images: string[] }>();
    f.models.generateImage = () => pending.promise;
    const job = studio.draw([previous]);
    assert.equal(canEditPanel(studio.getSnapshot(), first.id), false);
    assert.equal(canEditPanel(studio.getSnapshot(), second.id), true);
    await studio.change(first.id, { scene: "禁止改写当前格" });
    await studio.change(second.id, { scene: "小桥流水", narration: "入夜了", bubbles: [bubble("小心")] });
    const draft = new Blob(["手绘"], { type: "image/png" });
    assert.equal(await studio.upload(draft, sketch => studio.change(second.id, { sketch }), false, second.id), true);
    assert.equal(studio.getSnapshot().drawing?.id, first.id);
    assert.equal(await studio.draw([second]), false);
    assert.equal(await studio.narrate([second]), false);
    const edited = studio.current().panels[1];
    assert.ok(edited.sketch);
    pending.resolve({ images: [image] });
    assert.equal(await job, true);
    assert.equal(canEditPanel(studio.getSnapshot(), first.id), true);
    assert.match(studio.getSnapshot().status, /第 1 格/);
    const again = f.fresh();
    await again.load();
    const [updated, saved] = again.current().panels;
    assert.notEqual(updated.image, previous.image);
    assert.equal(updated.scene, previous.scene);
    assert.deepEqual(saved, edited);
    assert.equal(saved.scene, "小桥流水");
    assert.equal(reading(saved), "入夜了\n小心");
    assert.equal(await (await again.file(saved.sketch)).text(), "手绘");
});

test("重绘先完成时，另一格仍可完成本地导入，两个附件均保留", async () => {
    const f = fixture(), studio = f.fresh();
    await studio.load();
    const [first, second] = studio.current().panels;
    const model = Promise.withResolvers<{ images: string[] }>();
    f.models.generateImage = () => model.promise;
    const job = studio.draw([first]);
    const file = new Blob(["插画"], { type: "image/png" });
    assert.equal(await studio.upload(file, key => studio.change(first.id, { image: key }), false, first.id), false);
    const ready = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    const importing = studio.upload(file, async key => {
        ready.resolve();
        await finish.promise;
        await studio.change(second.id, { image: key });
    }, false, second.id);
    await ready.promise;
    model.resolve({ images: [image] });
    assert.equal(await job, true);
    assert.equal(studio.getSnapshot().importing, true);
    finish.resolve();
    assert.equal(await importing, true);
    const again = f.fresh();
    await again.load();
    const [a, b] = again.current().panels;
    assert.ok(f.files.has(a.image));
    assert.notEqual(a.image, b.image);
    assert.equal(await (await again.file(b.image)).text(), "插画");
});

test("批量绘制保护队列内的格子，停止或失败不影响队列外的修改", async () => {
    for (const stop of [false, true]) {
        const f = fixture(), studio = f.fresh();
        await studio.load();
        const [first, queued, other] = studio.current().panels;
        const pending = Promise.withResolvers<{ images: string[] }>();
        f.models.generateImage = () => pending.promise;
        const job = studio.draw([first, queued]);
        assert.equal(canEditPanel(studio.getSnapshot(), queued.id), false);
        assert.equal(canEditPanel(studio.getSnapshot(), other.id), true);
        await studio.change(other.id, { narration: "夜幕降临" });
        if (stop) studio.stop();
        pending.reject(new Error("插画失败"));
        assert.equal(await job, false);
        assert.equal(canEditPanel(studio.getSnapshot(), queued.id), true);
        assert.equal(studio.current().panels[2].narration, "夜幕降临");
        assert.deepEqual(studio.getSnapshot().panelErrors, stop ? {} : { [first.id]: { image: "插画失败" }, [queued.id]: { image: "插画失败" } });
    }
});

test("批量任务单格失败保留已完成插画，继续绘制其他格且不自动重试", async () => {
    const f = fixture(), studio = f.fresh();
    await studio.load();
    let count = 0;
    f.models.generateImage = async () => {
        if (++count === 2) throw new Error("渠道异常");
        return { images: [image] };
    };
    await studio.draw(studio.current().panels);
    const [first, failed] = studio.current().panels;
    assert.equal(studio.getSnapshot().error, "");
    assert.deepEqual(studio.getSnapshot().panelErrors, { [failed.id]: { image: "渠道异常" } });
    assert.equal(count, studio.current().panels.length);
    assert.ok(studio.current().panels[2].image);
    assert.ok(studio.current().panels[0].image);
    assert.equal(studio.current().panels[1].image, "");
    await studio.move(failed.id, first.id);
    await studio.draw([first]);
    assert.deepEqual(studio.getSnapshot().panelErrors, { [failed.id]: { image: "渠道异常" } });
    await studio.draw([failed]);
    assert.deepEqual(studio.getSnapshot().panelErrors, {});
});

test("重绘和配音失败分别归属当前分镜，保留旧图且独立清除错误", async () => {
    const f = fixture(), studio = f.fresh();
    await studio.load();
    const [first, second] = studio.current().panels;
    await studio.draw([first]);
    const original = studio.current().panels[0].image;
    f.models.generateImage = async () => { throw new Error("插画异常"); };
    f.models.generateAudio = async () => { throw new Error("配音异常"); };
    await studio.draw([first]);
    await studio.draw([second]);
    await studio.narrate([first]);
    assert.equal(studio.current().panels[0].image, original);
    assert.equal(studio.getSnapshot().error, "");
    assert.deepEqual(studio.getSnapshot().panelErrors, {
        [first.id]: { image: "插画异常", audio: "配音异常" },
        [second.id]: { image: "插画异常" },
    });
    f.models.generateAudio = async () => ({ url: audio });
    await studio.narrate([first]);
    assert.deepEqual(studio.getSnapshot().panelErrors[first.id], { image: "插画异常" });
    await studio.change(first.id, { image: "imported" });
    assert.deepEqual(studio.getSnapshot().panelErrors, { [second.id]: { image: "插画异常" } });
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

test("默认三格并发，乱序完成立即补位，停止保留已保存的格子", async () => {
    const f = fixture(), studio = f.fresh();
    await studio.load();
    const panels = studio.current().panels;
    const gates = panels.map(() => Promise.withResolvers<{ images: string[] }>());
    const fourth = Promise.withResolvers<void>();
    f.models.generateImage = input => {
        const i = f.images.push(input) - 1;
        if (i === 3) fourth.resolve();
        return gates[i].promise;
    };
    const job = studio.draw(panels);
    assert.match(studio.getSnapshot().busy, /1、2、3/);
    gates[1].resolve({ images: [image] });
    await fourth.promise;
    assert.equal(f.images.length, 4);
    assert.match(studio.getSnapshot().busy, /1、3、4/);
    studio.stop();
    for (const gate of gates) gate.resolve({ images: [image] });
    assert.equal(await job, false);
    assert.equal(f.images.length, 4);
    assert.ok(f.images.every(input => input.signal?.aborted));
    const again = f.fresh();
    await again.load();
    assert.deepEqual(again.current().panels.filter(p => p.image).map(p => p.id), [panels[1].id]);
});

test("并发偏好跨作品保存，保存失败后停止派发", async () => {
    for (const n of [1, 2] as const) {
        const f = fixture(), studio = f.fresh();
        await studio.load();
        await studio.setConcurrency(n);
        await studio.add();
        const again = f.fresh();
        await again.load();
        assert.equal(again.getSnapshot().concurrency, n);
        f.data.set = () => { throw new Error("写入失败"); };
        assert.equal(await again.draw(again.current().panels), false);
        assert.equal(f.images.length, n);
        assert.equal(again.getSnapshot().saving, "保存失败");
    }
});

test("同一角色只等首格，其他格先画，首格成功后共享参考图", async () => {
    const f = fixture(), studio = f.fresh();
    await studio.load();
    await studio.edit({ story: "晨光" });
    await studio.plan(false);
    const [a, b] = studio.current().panels;
    await studio.edit({ panels: [a, b, { ...b, id: crypto.randomUUID() }, panel()] });
    const job = studio.draw(studio.current().panels);
    assert.match(studio.getSnapshot().busy, /1、4/);
    assert.equal(await job, true);
    assert.deepEqual(f.images.map(input => input.references), [[], [], [image], [image]]);
    const again = f.fresh();
    await again.load();
    assert.equal(new Set(again.current().panels.map(p => p.image)).size, 4);
    assert.ok(again.current().panels.every(p => f.files.has(p.image)));
});

test("首格失败只跳过依赖它的分镜，关闭连续造型后可同时绘制", async () => {
    const f = fixture(), studio = f.fresh();
    await studio.load();
    await studio.edit({ story: "晨光" });
    await studio.plan(false);
    const [a, b] = studio.current().panels;
    await studio.edit({ panels: [a, b, panel()] });
    f.models.generateImage = async input => {
        if (f.images.push(input) === 1) throw new Error("首格失败");
        return { images: [image] };
    };
    assert.equal(await studio.draw(studio.current().panels), false);
    assert.equal(f.images.length, 2);
    assert.match(studio.getSnapshot().panelErrors[b.id].image!, /第 1 格.*跳过/);
    assert.ok(studio.current().panels[2].image);
    await studio.edit({ continuity: false });
    const job = studio.draw([a, b]);
    assert.match(studio.getSnapshot().busy, /1、2/);
    assert.equal(await job, true);
    assert.deepEqual(studio.getSnapshot().panelErrors, {});
});
