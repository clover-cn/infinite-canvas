import type { PluginContext } from "@infinite-canvas/plugin-sdk";
import { labels, sheetPrompt, type Pack } from "./sheet";

export const pageId = "sticker-factory:studio";
export const styles = ["手绘贴纸", "软萌黏土", "夸张漫画", "保留原貌"];
const defaults = {
    model: "", style: styles[0], pack: "日常聊天" as Pack, note: "",
    captions: labels.日常聊天, paper: true, tolerance: 22, text: true,
};
type Settings = typeof defaults;
type State = {
    settings: Settings;
    reference: string;
    sheet?: HTMLImageElement;
    job: "loading" | "importing" | "generating" | "saving" | "clearing" | "idle";
    unread?: "success" | "error";
    error: string;
    message: string;
    saveError: string;
};

function readFile(file: Blob) {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error("读取图片失败。"));
        reader.onload = () => resolve(String(reader.result));
        reader.readAsDataURL(file);
    });
}

async function decode(file: Blob, grid: boolean) {
    const image = new Image();
    image.src = await readFile(file);
    try { await image.decode(); }
    catch { throw new Error("图片无法打开，请检查文件格式或生成结果。"); }
    if (grid && (image.naturalWidth < 3 || image.naturalHeight < 3)) throw new Error("图片不足以切分九格。");
    return image;
}

function warnOnClose(event: BeforeUnloadEvent) {
    event.preventDefault();
    event.returnValue = "";
}

// 模型请求使用插件启用时的工作区上下文，页面只订阅结果，退出页面不会取消请求。
export function createStudio(ctx: PluginContext) {
    let state: State = { settings: defaults, reference: "", job: "loading", message: "", error: "", saveError: "" };
    let opened = false;
    let visible = false;
    let request: AbortController | undefined;
    let writing = Promise.resolve();
    const listeners = new Set<() => void>();
    function update(patch: Partial<State>) {
        if (ctx.signal.aborted) return;
        state = { ...state, ...patch };
        listeners.forEach(listener => listener());
    }

    async function restore() {
        const [settings, reference, sheet] = await Promise.allSettled([
            ctx.storage.get<Settings>("settings"), ctx.files.read("reference"), ctx.files.read("sheet"),
        ]);
        if (ctx.signal.aborted) return;
        const patch: Partial<State> = { job: "idle" };
        const failed = "上次的部分内容读取失败，请检查工作区存储。";
        if (settings.status === "fulfilled") patch.settings = settings.value ?? defaults;
        else patch.error = failed;
        if (reference.status === "fulfilled") {
            if (reference.value) {
                try { patch.reference = (await decode(reference.value, false)).src; }
                catch { patch.error = failed; }
            }
        } else patch.error = failed;
        if (sheet.status === "fulfilled") {
            if (sheet.value) {
                try { patch.sheet = await decode(sheet.value, true); }
                catch { patch.error = failed; }
            }
        } else patch.error = failed;
        update(patch);
    }

    function edit(patch: Partial<Settings>) {
        const settings = { ...state.settings, ...patch };
        update({ settings });
        // 跳过尚未开始写入的旧输入，确保较慢的保存回执不会覆盖新配字。
        writing = writing.then(async () => {
            if (ctx.signal.aborted || state.settings !== settings) return;
            try {
                await ctx.storage.set("settings", settings);
                update({ saveError: "" });
            } catch { update({ saveError: "设置和配字未能保存，刷新后可能丢失。" }); }
        });
    }

    async function keep(file: Blob, grid: boolean, image: HTMLImageElement) {
        update({ job: "saving", ...(grid ? { sheet: image } : { reference: image.src }) });
        try {
            await ctx.files.write(grid ? "sheet" : "reference", file);
        } catch {
            throw new Error(grid ? "九宫格已载入，但未能保存到工作区。请在关闭前下载。" : "参考图未能保存，刷新后需要重新选择。");
        }
    }

    async function upload(file: Blob, grid: boolean) {
        if (state.job !== "idle") return;
        update({ job: "importing", error: "", message: "" });
        try {
            const image = await decode(file, grid);
            ctx.signal.throwIfAborted();
            if (grid) edit({ text: false });
            await keep(file, grid, image);
            if (grid) update({ message: "已导入九宫格，打开配字即可添加文字。" });
        } catch (e) { update({ error: (e as Error).message }); }
        finally { update({ job: "idle" }); }
    }

    async function clear() {
        if (state.job !== "idle") return;
        update({ job: "clearing", error: "", message: "" });
        await writing;
        const [reference, sheet, settings] = await Promise.allSettled([
            ctx.files.remove("reference"), ctx.files.remove("sheet"), ctx.storage.remove("settings"),
        ]);
        const failed = [reference, sheet, settings].some(item => item.status === "rejected");
        update({
            job: "idle", unread: undefined,
            ...(reference.status === "fulfilled" && { reference: "" }),
            ...(sheet.status === "fulfilled" && { sheet: undefined }),
            ...(settings.status === "fulfilled" && { settings: defaults, saveError: "" }),
            error: failed ? "部分内容未能清除，请重试。" : "",
            message: failed ? "" : "已清空当前作品。",
        });
    }

    function finish(type: "success" | "error", message: string) {
        update({ job: "idle", unread: visible ? undefined : type, ...(type === "error" ? { error: message } : { message }) });
        ctx.notify?.({ type, message: type === "success" ? "表情包已生成并保存" : "表情包生成或保存失败，请查看详情", pageId });
    }

    async function generate() {
        const { settings, reference, job } = state;
        if (job !== "idle" || !reference || ctx.signal.aborted) return;
        request = new AbortController();
        const signal = AbortSignal.any([request.signal, ctx.signal]);
        update({ job: "generating", error: "", message: "", unread: undefined });
        window.addEventListener("beforeunload", warnOnClose, { signal: ctx.signal });
        try {
            ctx.notify?.({ type: "info", message: "已开始生成表情包，可以切换页面继续创作。" });
            const { images } = await ctx.models.generateImage({
                model: settings.model || undefined,
                prompt: sheetPrompt(settings.pack, settings.style, settings.note),
                references: [reference],
                count: 1,
                size: "1:1",
                signal,
            });
            signal.throwIfAborted();
            if (!images[0]) throw new Error("模型没有返回图片。");
            const file = images[0].startsWith("data:") ? await (await fetch(images[0], { signal })).blob()
                : await ctx.images.read(undefined, images[0], signal);
            const image = await decode(file, true);
            signal.throwIfAborted();
            await keep(file, true, image);
            if (!ctx.signal.aborted) finish("success", "已生成并保存九宫格，可继续编辑配字。");
        } catch (e) {
            if (ctx.signal.aborted) return;
            if (signal.aborted) update({ job: "idle", message: "已停止生成。" });
            else {
                const problem = e instanceof Error && e.cause instanceof Error ? e.cause : e;
                finish("error", problem instanceof Error ? problem.message : "生成失败，请重试。");
            }
        } finally {
            window.removeEventListener("beforeunload", warnOnClose);
            request = undefined;
        }
    }

    return {
        getSnapshot: () => state,
        subscribe(listener: () => void) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        enter() {
            visible = true;
            if (state.unread) update({ unread: undefined });
            if (!opened) { opened = true; void restore(); }
            return () => { visible = false; };
        },
        edit, upload, generate, clear,
        stop() { if (state.job === "generating") request?.abort(); },
        dispose() {
            request?.abort();
            if (request) window.removeEventListener("beforeunload", warnOnClose);
            listeners.clear();
            return writing;
        },
    };
}
