import { createPluginNotifier, type PluginContext, type PluginNoticeUnread } from "@infinite-canvas/plugin-sdk";
import { assets, newBook, pageId, panel, pictureRequest, reading, readScript, replaceRole, scriptPrompt, validTarget, type Book, type Panel, type Role } from "./book";

type Library = { concurrency: 1 | 2 | 3; books: Book[]; active: string };
type PanelTask = "image" | "audio";
type State = Library & {
    loading: boolean; busy: string; unread?: PluginNoticeUnread; error: string; status: string; saving: string;
    drawing?: { id: string; kind: "image"; running: ReadonlySet<string>; queued: ReadonlySet<string>; targets: ReadonlySet<string> } | { id: string; kind: "audio" };
    importing?: boolean;
    thinkingSince?: number;
    reviewId?: string;
    panelErrors: Record<string, Partial<Record<PanelTask, string>>>;
};
type Task = (signal: AbortSignal, report: (message: string) => void) => Promise<void>;

export function canEditPanel(state: State, id: string) {
    return !state.loading && !state.importing &&
        (!state.busy || (state.drawing?.kind === "image" && !state.drawing.targets.has(id)));
}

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
    let state: State = { concurrency: 3, books: [blank], active: blank.id, loading: true, busy: "", panelErrors: {}, error: "", status: "", saving: "" };
    let saveFailures = 0;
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
                update({ concurrency: library.concurrency === 1 || library.concurrency === 2 ? library.concurrency : 3, books: library.books, active: library.active });
            }
            update({ loading: false });
        } catch { update({ error: "无法读取作品，已暂停编辑以保护原稿。请检查工作区后重试。" }); }
    }

    function save(books: Book[], active: string) {
        update({ books, active, saving: "保存中", status: "", reviewId: undefined });
        pending = pending.then(async () => {
            if (state.books !== books || state.active !== active || ctx.signal.aborted) return;
            try {
                await ctx.storage.set("library", { books, active, concurrency: state.concurrency });
                if (state.books === books && state.active === active) update({ saving: "" });
            } catch { saveFailures++; update({ saving: "保存失败" }); return; }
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
        if (state.panelErrors[id] && (patch.image || patch.audio)) {
            const panelErrors = { ...state.panelErrors };
            const remaining = { ...panelErrors[id] };
            if (patch.image) delete remaining.image;
            if (patch.audio) delete remaining.audio;
            if (remaining.image || remaining.audio) panelErrors[id] = remaining;
            else delete panelErrors[id];
            update({ panelErrors });
        }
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
        if (task || state.importing || state.loading || ctx.signal.aborted) return false;
        task = new AbortController();
        const signal = AbortSignal.any([task.signal, ctx.signal]);
        if (notify) notifier.clearUnread();
        update({ busy: title, error: "", status: "" });
        const end = notifier.begin(notify ? "已开始" + title + "，可以切换页面继续创作。" : undefined);
        try {
            await action(signal, busy => update({ busy }));
            signal.throwIfAborted();
            if (state.saving === "保存失败") throw new Error("未能保存到工作区，请先重试保存。");
            const drawing = state.drawing;
            if (drawing?.kind === "image") {
                const failed = [...drawing.targets].filter(id => state.panelErrors[id]?.image);
                if (failed.length) {
                    const message = drawing.targets.size === 1
                        ? "第 " + (current().panels.findIndex(p => p.id === drawing.id) + 1) + " 格插画失败"
                        : failed.length + " 格失败或跳过，请查看对应分镜。";
                    if (notify) notifier.notify("error", "漫画与绘本 · " + message);
                    return false;
                }
            }
            const single = drawing?.kind === "image" && drawing.targets.size === 1;
            update({ status: single ? `第 ${current().panels.findIndex(p => p.id === drawing.id) + 1} 格绘制完成` : title + "完成" });
            if (notify) notifier.notify("success", "漫画与绘本 · " + title + "完成");
            return true;
        } catch (err) {
            if (signal.aborted) update({ status: "已停止，已完成的内容仍保留。" });
            else {
                const error = err instanceof Error && err.cause instanceof Error ? err.cause : err;
                const message = error instanceof Error && error.message || "操作失败，请重试。";
                const target = state.drawing;
                if (target?.kind === "audio" && state.saving !== "保存失败") {
                    const { id, kind } = target;
                    update({ panelErrors: { ...state.panelErrors, [id]: { ...state.panelErrors[id], [kind]: message } } });
                    const number = current().panels.findIndex(p => p.id === id) + 1;
                    if (notify) notifier.notify("error", "漫画与绘本 · 第 " + number + " 格" + "配音失败");
                } else {
                    update({ error: message });
                    if (notify) notifier.notify("error", "漫画与绘本 · " + title + "失败，请查看详情");
                }
            }
            return false;
        } finally {
            task = undefined;
            end();
            update({ busy: "", drawing: undefined, thinkingSince: undefined });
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
    async function upload(blob: Blob, assign: (key: string) => Promise<void>, audio = false, panelId?: string) {
        const write = async (signal: AbortSignal) => assign(await put(blob, signal, audio));
        if (!panelId || !state.drawing) return run("导入", write, false);
        if (!canEditPanel(state, panelId) || ctx.signal.aborted) return false;
        // 其他格的手绘和本地导入独立保存，不占用绘制任务，也不随绘制停止。
        update({ importing: true, error: "" });
        try {
            await write(ctx.signal);
            return !ctx.signal.aborted && state.saving !== "保存失败";
        } catch (err) {
            update({ error: err instanceof Error ? err.message : "导入失败，请重试。" });
            return false;
        } finally {
            update({ importing: false });
        }
    }

    async function plan(signal: AbortSignal, reuse: boolean) {
        const original = current();
        // 编剧输入和分镜解析共用同一份素材，避免同名角色重新关联旧立绘。
        const book = original.story.trim() && !reuse
            ? { ...original, roles: [], panels: original.panels.map(panel) }
            : original;
        if (!validTarget(book)) throw new Error("请填写正整数格数。");
        if (book.fixedCount && book.panels.slice(Number(book.target)).some(p => p.sketch)) {
            throw new Error("指定格数未覆盖全部参考草图，请增加格数或调整草图顺序。");
        }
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
        const references = await Promise.all(keys.map(reference));
        signal.throwIfAborted();
        const { images } = await ctx.models.generateImage({
            prompt, references, model: current().imageModel || undefined, size, count: 1, signal,
        });
        signal.throwIfAborted();
        if (!images[0]) throw new Error("模型没有返回图片。");
        const blob = images[0].startsWith("data:") ? await (await fetch(images[0], { signal })).blob() : await ctx.images.read(undefined, images[0], signal);
        return put(blob, signal);
    }
    async function draw(panels: Panel[], signal: AbortSignal, report: (s: string) => void) {
        const book = current();
        const { concurrency } = state;
        const before = saveFailures;
        const targets = new Set(panels.map(p => p.id));
        const numbers = new Map<string, number>(book.panels.map((p, i) => [p.id, i + 1]));
        const first = new Map<string, string>();
        const results = new Map<string, string>();
        const running = new Map<string, Promise<void>>();
        const failed = new Set<string>();
        // 只等待同批中无立绘角色的首格，其他分镜可以提前绘制。
        const needs = new Set(book.continuity ? book.roles.filter(r => !r.portrait).map(r => r.id) : []);
        const queue = new Map(panels.map(p => {
            const deps = new Set<string>();
            for (const id of p.cast) {
                if (!needs.has(id)) continue;
                const source = first.get(id);
                if (source) deps.add(source);
                else first.set(id, p.id);
            }
            return [p.id, { p, deps }];
        }));
        function fail(id: string, message: string) {
            failed.add(id);
            update({ panelErrors: { ...state.panelErrors, [id]: { ...state.panelErrors[id], image: message } } });
        }
        async function render(p: Panel) {
            try {
                const roles = book.roles.map(r => ({ ...r, portrait: r.portrait || results.get(first.get(r.id) ?? "") || "" }));
                const { prompt, keys, imageMode, drawnDialogue } = pictureRequest({ ...book, roles }, p);
                const result = await image(prompt, keys, signal, book.size);
                signal.throwIfAborted();
                await change(p.id, { image: result, imageMode, drawnDialogue });
                await pending;
                results.set(p.id, result);
            } catch (err) {
                if (signal.aborted) return;
                const error = err instanceof Error && err.cause instanceof Error ? err.cause : err;
                fail(p.id, error instanceof Error && error.message || "插画失败，请重试。");
            }
        }
        while (true) {
            if (signal.aborted || saveFailures !== before) {
                await Promise.all(running.values());
                signal.throwIfAborted();
                throw new Error("插画未能保存，已暂停绘制。请检查工作区并重试保存。");
            }
            for (const [id, { p, deps }] of queue) {
                if (running.size >= concurrency) break;
                const blocked = [...deps].find(source => failed.has(source));
                if (blocked) {
                    queue.delete(id);
                    fail(id, "第 " + numbers.get(blocked) + " 格未能提供角色参考图，已跳过本格。");
                    continue;
                }
                if ([...deps].some(source => !results.has(source))) continue;
                queue.delete(id);
                running.set(id, render(p).finally(() => { running.delete(id); }));
            }
            if (!running.size) break;
            const ids = [...running.keys()];
            update({ drawing: { kind: "image", id: ids[0], targets, running: new Set(ids), queued: new Set(queue.keys()) } });
            const progress = targets.size > 1 ? " · 已处理 " + (results.size + failed.size) + "/" + targets.size : "";
            report("绘制第 " + ids.map(id => numbers.get(id)).join("、") + " 格" + progress);
            await Promise.race(running.values());
        }
    }
    function narrate(panels: Panel[]) {
        return run("合成旁白", async (signal, report) => {
            const book = current();
            if (!ctx.models.generateAudio) throw new Error("请更新工作台以启用音频生成。");
            const sample = book.sample ? await reference(book.sample) : undefined;
            for (const p of panels) {
                signal.throwIfAborted();
                update({ drawing: { id: p.id, kind: "audio" } });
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

    // 侧栏和画板共用同一批待绘分镜，已有插画只在明确重绘时替换。
    function creation() {
        const book = current();
        const panels = book.panels;
        const drawable = panels.filter(p => p.scene.trim() || p.sketch);
        const missing = drawable.filter(p => !p.image);
        const drawn = panels.filter(p => p.image).length;
        const canPlan = validTarget(book) && (!!book.story.trim() || drawable.length > 0);
        const planned = book.plannedStory != null || drawn > 0 || panels.some(p => p.scene.trim() || p.bubbles.length || p.narration.trim());
        const modified = book.plannedStory != null && book.story.trim() !== book.plannedStory;
        const common = { drawn, canPlan, modified, canRedraw: drawable.length === panels.length };
        if (!planned) {
            const count = book.fixedCount && validTarget(book) ? book.target : null;
            return {
                ...common, kind: "start" as const, label: count ? "一键创作 · " + count + " 格" : "一键创作",
                hint: "先拆分并保存新稿，确认后再绘制插画。",
            };
        }
        if (drawn === panels.length) return {
            ...common, kind: "export" as const, label: "导出作品", hint: "插画已完成，可继续编辑分镜、添加配音或导出。",
        };
        if (!missing.length) {
            const index = panels.findIndex(p => !p.image);
            return {
                ...common, kind: "edit" as const, label: "编辑第 " + (index + 1) + " 格", panelId: panels[index].id,
                hint: "先填写画面描述或添加草图，再生成插画。",
            };
        }
        const retry = missing.every(p => state.panelErrors[p.id]?.image);
        const label = retry ? "重试失败" : drawn ? "继续绘制" : "生成插画";
        const skipped = panels.length - drawn - missing.length;
        return {
            ...common, kind: "draw" as const, label: label + " · " + missing.length + " 格",
            hint: "沿用当前角色和分镜，仅绘制缺图。" + (skipped ? "跳过 " + skipped + " 格未填写画面描述或草图的分镜。" : ""),
            execute: () => run("绘制插画", (signal, report) => draw(missing, signal, report)),
        };
    }

    return {
        creation,
        setConcurrency(concurrency: Library["concurrency"]) {
            update({ concurrency });
            return save(state.books, state.active);
        },
        getSnapshot: () => state,
        subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
        enter: () => notifier.enter(),
        current, load, edit, move, reorder, role, add, run, file, upload, narrate,
        change(id: string, patch: Partial<Panel>) {
            if (state.drawing?.kind === "image" && state.drawing.targets.has(id)) return Promise.resolve();
            return change(id, patch);
        },
        retry: () => save(state.books, state.active),
        open: (id: string) => save(state.books, id),
        remove() {
            const books = state.books.filter(b => b.id !== state.active);
            if (!books.length) books.push(newBook());
            return save(books, books[0].id);
        },
        dismissReview: () => update({ reviewId: undefined }),
        async plan(review: boolean, reuse = false) {
            const ok = await run("拆分故事", signal => plan(signal, reuse));
            if (ok && review) update({ reviewId: current().id });
            return ok;
        },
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
