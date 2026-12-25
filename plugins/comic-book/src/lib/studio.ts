import { createPluginNotifier, type PluginContext, type PluginNoticeUnread } from "@infinite-canvas/plugin-sdk";
import { assets, newBook, pageId, pictureRequest, reading, readScript, replaceRole, scriptPrompt, type Book, type Panel, type Role } from "./book";

type Library = { books: Book[]; active: string };
type State = Library & { loading: boolean; busy: string; thinkingSince?: number; drawingId: string; unread?: PluginNoticeUnread; error: string; status: string; saving: string };
type Task = (signal: AbortSignal, report: (message: string) => void) => Promise<void>;

export function dataUrl(file: Blob) {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error("无法读取文件。"));
        reader.onload = () => resolve(String(reader.result));
        reader.readAsDataURL(file);
    });
}

export async function decode(file: Blob) {
    const image = new Image();
    image.src = URL.createObjectURL(file);
    try { await image.decode(); return image; }
    catch { throw new Error("无法打开图片，请检查格式。"); }
    finally { URL.revokeObjectURL(image.src); }
}

export function createStudio(ctx: PluginContext) {
    const blank = newBook();
    let state: State = { books: [blank], active: blank.id, loading: true, busy: "", drawingId: "", error: "", status: "", saving: "" };
    let pending = Promise.resolve();
    let saved = new Set<string>();
    let task: AbortController | undefined;
    const listeners = new Set<() => void>();
    function update(patch: Partial<State>) {
        if (ctx.signal.aborted) return;
        state = { ...state, ...patch };
        listeners.forEach(fn => fn());
    }
    const notifier = createPluginNotifier(ctx, pageId, unread => update({ unread }));
    const current = () => state.books.find(b => b.id === state.active)!;

    async function load() {
        update({ loading: true, error: "" });
        try {
            const library = await ctx.storage.get<Library>("library");
            if (library) {
                if (!library.books.some(b => b.id === library.active)) throw new Error();
                saved = assets(library.books);
                update({ books: library.books, active: library.active });
            }
            update({ loading: false });
        } catch { update({ error: "无法读取作品，已暂停编辑以保护原稿。请检查工作区后重试。" }); }
    }

    function save(books: Book[], active: string) {
        update({ books, active, saving: "保存中", status: "" });
        pending = pending.then(async () => {
            if (state.books !== books || state.active !== active || ctx.signal.aborted) return;
            try {
                await ctx.storage.set("library", { books, active });
                if (state.books === books && state.active === active) update({ saving: "" });
            } catch { update({ saving: "保存失败" }); return; }
            // 先保存书稿，再清理不再被任何作品引用的插件私有附件。
            const next = assets(books);
            for (const key of saved) {
                if (!next.has(key) && !ctx.signal.aborted) await ctx.files.remove(key).catch(() => next.add(key));
            }
            saved = next;
        });
        return pending;
    }

    function edit(patch: Partial<Book>) {
        return save(state.books.map(b => b.id === state.active ? { ...b, ...patch } : b), state.active);
    }
    function change(id: string, patch: Partial<Panel>) {
        return edit({ panels: current().panels.map(p => p.id === id ? { ...p, ...patch } : p) });
    }
    function role(id: string, patch: Partial<Role>) {
        return edit(replaceRole(current(), id, patch));
    }
    function add(book = newBook()) {
        return save([book, ...state.books], book.id);
    }
    function move(fromId: string, toId: string) {
        if (fromId === toId) return Promise.resolve();
        const panels = [...current().panels];
        const from = panels.findIndex(p => p.id === fromId);
        const to = panels.findIndex(p => p.id === toId);
        if (from < 0 || to < 0) return Promise.resolve();
        const [item] = panels.splice(from, 1);
        panels.splice(to, 0, item);
        return edit({ panels });
    }
    function reorder(ids: string[]) {
        const currentPanels = current().panels;
        const byId = new Map(currentPanels.map(p => [p.id, p]));
        const next = ids.map(id => byId.get(id)).filter((p): p is Panel => !!p);
        if (next.length !== currentPanels.length) return Promise.resolve();
        if (next.every((p, i) => p.id === currentPanels[i].id)) return Promise.resolve();
        return edit({ panels: next });
    }
    async function run(title: string, action: Task, notify = true) {
        if (task || state.loading || ctx.signal.aborted) return false;
        task = new AbortController();
        const signal = AbortSignal.any([task.signal, ctx.signal]);
        if (notify) notifier.clearUnread();
        update({ busy: title, error: "", status: "" });
        const end = notifier.begin(notify ? "已开始" + title + "，可以切换页面继续创作。" : undefined);
        try {
            await action(signal, busy => update({ busy }));
            signal.throwIfAborted();
            if (state.saving === "保存失败") throw new Error("未能保存到工作区，请先重试保存。");
            update({ status: title + "完成" });
            if (notify) notifier.notify("success", "漫画与绘本 · " + title + "完成");
            return true;
        } catch (err) {
            if (signal.aborted) update({ status: "已停止，已完成的内容仍保留。" });
            else {
                const error = err instanceof Error && err.cause instanceof Error ? err.cause : err;
                update({ error: error instanceof Error ? error.message : "操作失败，请重试。" });
                if (notify) notifier.notify("error", "漫画与绘本 · " + title + "失败，请查看详情");
            }
            return false;
        } finally {
            task = undefined;
            end();
            update({ busy: "", drawingId: "", thinkingSince: undefined });
        }
    }

    async function file(key: string) {
        const value = await ctx.files.read(key);
        if (!value) throw new Error("附件读取失败，请重新导入。");
        return value;
    }
    const reference = async (key: string) => dataUrl(await file(key));
    async function put(blob: Blob, signal: AbortSignal, audio = false) {
        if (!blob.size) throw new Error("收到空文件。");
        if (!audio) await decode(blob);
        const key = crypto.randomUUID();
        signal.throwIfAborted();
        await ctx.files.write(key, blob);
        signal.throwIfAborted();
        return key;
    }
    function upload(blob: Blob, assign: (key: string) => Promise<void>, audio = false) {
        return run("导入", async signal => assign(await put(blob, signal, audio)), false);
    }

    async function plan(signal: AbortSignal) {
        const book = current();
        const refs = book.panels.flatMap(p => p.sketch ? [p.sketch] : []);
        update({ busy: "正在连接 AI 编剧…" });
        const { text } = await ctx.models.generateText({
            model: book.textModel || undefined, prompt: scriptPrompt(book),
            ...(refs.length && { references: await Promise.all(refs.map(reference)) }), signal,
            onPhase(phase) {
                if (signal.aborted) return;
                update(phase === "reasoning"
                    ? { busy: "AI 正在思考…", thinkingSince: Date.now() }
                    : { busy: "正在编写分镜脚本…", thinkingSince: undefined });
            },
        });
        signal.throwIfAborted();
        update({ busy: "正在整理分镜…", thinkingSince: undefined });
        await add(readScript(book, text));
    }
    async function image(prompt: string, keys: string[], signal: AbortSignal, size: string) {
        const { images } = await ctx.models.generateImage({
            prompt, references: await Promise.all(keys.map(reference)), model: current().imageModel || undefined, size, count: 1, signal,
        });
        signal.throwIfAborted();
        if (!images[0]) throw new Error("模型没有返回图片。");
        const blob = images[0].startsWith("data:") ? await (await fetch(images[0], { signal })).blob() : await ctx.images.read(undefined, images[0], signal);
        return put(blob, signal);
    }
    async function draw(panels: Panel[], signal: AbortSignal, report: (s: string) => void) {
        const first = new Map<string, string>();
        for (const p of panels) {
            signal.throwIfAborted();
            const book = current();
            update({ drawingId: p.id });
            report("绘制第 " + (book.panels.findIndex(item => item.id === p.id) + 1) + " 格");
            const roles = book.roles.map(r => ({ ...r, portrait: r.portrait || first.get(r.id) || "" }));
            const { prompt, keys } = pictureRequest({ ...book, roles }, p);
            const result = await image(prompt, keys, signal, book.size);
            await change(p.id, { image: result });
            if (book.continuity) {
                for (const id of p.cast) if (!first.has(id)) first.set(id, result);
            }
            if (state.saving === "保存失败") throw new Error("插画未能保存，已暂停绘制。");
        }
    }
    function narrate(panels: Panel[]) {
        return run("合成旁白", async (signal, report) => {
            const book = current();
            if (!ctx.models.generateAudio) throw new Error("请更新工作台以启用音频生成。");
            const sample = book.sample ? await reference(book.sample) : undefined;
            for (const p of panels) {
                signal.throwIfAborted();
                update({ drawingId: p.id });
                report("朗读第 " + (book.panels.indexOf(p) + 1) + " 格");
                const spoken = reading(p);
                const { url } = await ctx.models.generateAudio({
                    prompt: spoken, model: book.audioModel || undefined, voice: book.voice || undefined, referenceAudio: sample, signal,
                });
                const blob = url.startsWith("data:") ? await (await fetch(url, { signal })).blob() : await ctx.media.read(undefined, url, signal);
                await change(p.id, { audio: await put(blob, signal, true), spoken });
                if (state.saving === "保存失败") throw new Error("旁白未能保存，已暂停合成。");
            }
        });
    }

    return {
        getSnapshot: () => state,
        subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
        enter: () => notifier.enter(),
        current, load, edit, change, move, reorder, role, add, run, file, upload, narrate,
        retry: () => save(state.books, state.active),
        open: (id: string) => save(state.books, id),
        remove() {
            const books = state.books.filter(b => b.id !== state.active);
            if (!books.length) books.push(newBook());
            return save(books, books[0].id);
        },
        plan: (auto: boolean) => run(auto ? "创作绘本" : "拆分故事", async (signal, report) => {
            await plan(signal);
            if (auto && state.saving !== "保存失败") await draw(current().panels, signal, report);
        }),
        draw: (panels: Panel[]) => run("绘制插画", (signal, report) => draw(panels, signal, report)),
        portrait: (r: Role) => run("绘制角色", async signal => {
            const prompt = current().style + "，单人全身立绘，纯色背景，清晰展示造型和配色，无文字。" + r.name + "，" + r.look;
            await role(r.id, { portrait: await image(prompt, [], signal, "1:1") });
        }),
        stop: () => task?.abort(),
        dispose() {
            task?.abort();
            notifier.dispose();
            listeners.clear();
            return pending;
        },
    };
}
