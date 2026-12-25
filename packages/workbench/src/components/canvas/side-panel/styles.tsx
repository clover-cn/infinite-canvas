import { useEffect, useRef, useState, type ComponentProps } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, LoaderCircle, Palette, Plus, Trash2, X } from "lucide-react";
import { sha256 } from "@infinite-canvas/shared/utils/sha256";
import { sameLanValue, type ImageStyleRecord } from "@infinite-canvas/shared/lan-sync";
import { nanoid } from "nanoid";
import { toast } from "sonner";
import type { CanvasAssetInput, PluginCanvasSideTab } from "@infinite-canvas/plugin-sdk";
import { canvasInsertAsset } from "@infinite-canvas/plugin-sdk/builtin";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { Textarea } from "@infinite-canvas/plugin-sdk/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@infinite-canvas/plugin-sdk/ui/select";
import { getPluginErrorMessage } from "@infinite-canvas/shared/plugins";
import { useCopyText } from "@workbench/hooks/use-copy-text";
import { storage } from "@workbench/services/storage/runtime";
import { imageToDataUrl } from "@workbench/services/image-storage";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { getModelConfigIssue, modelOptionLabel, selectableModelsByCapability, useEffectiveConfig } from "@workbench/stores/use-config-store";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { CanvasDialog } from "../canvas-dialog";
import { SidePanelSearch } from "./search";
import { extractStyle, hex, libraryKey, loadStyles, styleAsset, styleSchema, styleText, type Entry, type Style } from "./style-library";

const action = "inline-flex items-center justify-center gap-1 rounded px-2 py-1.5 text-xs hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-40";
type Insert = (asset: CanvasAssetInput, signal: AbortSignal) => Promise<void>;

function Swatches({ style }: { style: Style }) {
    const copy = useCopyText();
    return <div className="flex flex-wrap overflow-hidden rounded-lg border border-black/10 dark:border-white/10">
        {style.colors.map(({ label, value }, index) => <button key={index} type="button" title={label + " · " + value + " · 点击复制"}
            aria-label={"复制" + label + " " + value} className="h-9 min-w-6 flex-1 cursor-pointer transition hover:opacity-85 focus-visible:outline-offset-[-3px]"
            style={{ backgroundColor: hex.test(value) ? value : undefined }} disabled={!hex.test(value)}
            onClick={() => void copy(value, "已复制 " + value)} />)}
    </div>;
}

export function CanvasStylesTab({ ctx, view }: ComponentProps<PluginCanvasSideTab["Content"]>) {
    const theme = canvasThemes[useThemeStore(state => state.theme)];
    const [keyword, setKeyword] = useState("");
    const [editing, setEditing] = useState<Entry>();
    const copy = useCopyText();
    const [selection, setSelection] = useState<string[] | null>(null);
    const [removing, setRemoving] = useState<Entry[]>([]);
    const [working, setWorking] = useState(false);
    const query = useQuery({ queryKey: libraryKey, queryFn: loadStyles, refetchOnMount: "always" });
    const client = useQueryClient();
    useEffect(() => storage.styles.subscribe?.(() => {
        void client.invalidateQueries({ queryKey: libraryKey });
    }), [client]);
    const items = query.data?.filter(item => [item.name, item.category, item.subcategory, styleText(item)].join(" ").toLowerCase().includes(keyword.trim().toLowerCase()));
    async function removeStyles() {
        setWorking(true);
        const failed: Entry[] = [];
        for (const item of removing) {
            try { await storage.styles.removeItem(item.id); }
            catch { failed.push(item); }
        }
        await query.refetch();
        setRemoving([]);
        setSelection(failed.length ? failed.map(item => item.id) : null);
        setWorking(false);
        if (failed.length) toast.error(failed.length + " 个风格删除失败，请重试", workbenchMessageOptions.error);
        else toast.success("已从风格库删除", workbenchMessageOptions.success);
    }
    function toggle(id: string) {
        setSelection(current => current?.includes(id) ? current.filter(value => value !== id) : [...(current ?? []), id]);
    }
    const checked = items?.filter(item => selection?.includes(item.id)) ?? [];
    const insert: Insert = async (asset, signal) => {
        signal.throwIfAborted();
        ctx.signal.throwIfAborted();
        await ctx.commands.execute(canvasInsertAsset, { asset, position: view.getCenter() }, { scope: ctx.scope });
    };
    return <div className="flex h-full flex-col px-4">
        <div className="flex py-2"><SidePanelSearch placeholder="搜索风格、分类或色值" value={keyword} onChange={value => { setKeyword(value); if (selection) setSelection([]); }} />
            {!selection && !!query.data?.length && <button className={action} onClick={() => setSelection([])}>批量删除</button>}
        </div>
        {selection && <div className="flex flex-wrap items-center">
            <button className={action} onClick={() => setSelection(checked.length === items?.length ? [] : items?.map(item => item.id) ?? [])}>{checked.length > 0 && checked.length === items?.length ? "取消全选" : "全选"}</button>
            <button className={action} onClick={() => setSelection(null)}>取消</button>
            <button className={action + " ml-auto text-destructive"} disabled={!checked.length} onClick={() => setRemoving(checked)}>删除已选（{checked.length}）</button>
        </div>}
        <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto">
            {query.isError ? <button className={action} onClick={() => void query.refetch()}>风格库加载失败，点击重试</button>
                : query.isPending ? <p role="status" className="py-6 text-center text-xs">正在读取风格库…</p>
                : !items?.length ? <div className="mx-auto max-w-56 py-12 text-center text-sm leading-6 opacity-65">
                    <Palette className="mx-auto mb-3 size-6" />{keyword ? "没有匹配的风格" : "选中画布图片，提取风格后点击「加入风格库」，即可跨项目复用。"}
                </div> : items.map(item => {
                    const selected = selection?.includes(item.id);
                    return <article key={item.id} className={selection ? "relative my-1 space-y-2 rounded-lg border p-2" : "space-y-2 border-b py-3"}
                        style={{ borderColor: selected ? theme.toolbar.activeText : theme.toolbar.border, background: selected ? theme.toolbar.activeBg : undefined }}>
                    <div className="flex items-center gap-2">
                        <button type="button" role={selection ? "checkbox" : undefined} aria-checked={selected}
                            className={selection ? "flex min-w-0 flex-1 items-center gap-2 text-left after:absolute after:inset-0" : "min-w-0 flex-1 text-left"}
                            onClick={() => selection ? toggle(item.id) : setEditing(item)}>
                            {selection && <span aria-hidden className="grid size-5 shrink-0 place-items-center rounded border-2"
                                style={{ borderColor: theme.toolbar.activeText, background: selected ? theme.toolbar.activeText : undefined, color: theme.toolbar.panel }}>
                                {selected && <Check className="size-4" strokeWidth={3} />}
                            </span>}
                            <span className="block min-w-0">
                                <strong className="block truncate text-sm">{item.name}</strong>
                                <span className="block truncate text-xs opacity-60">{[item.category, item.subcategory].filter(Boolean).join(" / ")}</span>
                            </span>
                        </button>
                        {!selection && <button className={action + " text-destructive"} title="从风格库删除" aria-label={"删除" + item.name} onClick={() => setRemoving([item])}><Trash2 className="size-4" /></button>}
                    </div>
                    <div inert={!!selection}><Swatches style={item} /></div>
                    <p className="line-clamp-2 break-words text-xs leading-5 opacity-70">{item.prompt}</p>
                    {!selection && <div className="flex flex-wrap items-center">
                        <button className={action} onClick={() => setEditing(item)}>编辑</button>
                        <button className={action} onClick={() => void copy(styleText(item), "已复制风格与色卡")}><Copy className="size-3.5" />复制</button>
                        <button className={action + " ml-auto"} onClick={() => void insert(styleAsset(item), ctx.signal).catch(error => {
                            if (!ctx.signal.aborted) toast.error(getPluginErrorMessage(error), workbenchMessageOptions.error);
                        })}><Plus className="size-4" />添加到画布</button>
                    </div>}
                </article>;
                })}
        </div>
        {!!removing.length && <CanvasDialog open width={400} title="从风格库删除？" onClose={() => { if (!working) setRemoving([]); }}>
            <p className="break-words text-sm">{removing.length === 1 ? "删除「" + removing[0].name + "」？" : "删除选中的 " + removing.length + " 个风格？"}图片提取结果和画布节点会保留。</p>
            <div className="mt-4 flex justify-end">
                <button data-cancel className={action} disabled={working} onClick={() => setRemoving([])}>取消</button>
                <button className={action + " text-destructive"} disabled={working} onClick={() => void removeStyles()}>{working ? "正在删除…" : "确认删除"}</button>
            </div>
        </CanvasDialog>}
        {editing && <StyleEditor entry={editing} insert={insert} onClose={() => setEditing(undefined)} />}
    </div>;
}

type EditorProps = { source?: { storageKey?: string; url?: string }; entry?: Entry; insert: Insert; onClose: () => void };

async function readImageStyle(key: string) {
    const record = await storage.imageStyles.getItem<ImageStyleRecord>(key);
    return record && !("deleted" in record) ? record : undefined;
}

function StyleFields({ style, change, image }: { style: Style; change: (next: Style) => void; image: string }) {
    const theme = canvasThemes[useThemeStore(state => state.theme)];
    const { colors } = style;
    const update = (index: number, patch: Partial<Style["colors"][number]>) =>
        change({ ...style, colors: colors.map((color, i) => i === index ? { ...color, ...patch } : color) });
    return <div className="thin-scrollbar max-h-[62dvh] space-y-3 overflow-y-auto pr-1 text-xs">
        <div
            className="flex items-center gap-3 rounded-xl border bg-muted/35 p-3"
            style={{ borderColor: theme.node.stroke }}
        >
            {image ? (
                <span
                    className="grid size-20 shrink-0 place-items-center overflow-hidden rounded-lg border bg-background/70 p-1 sm:size-24"
                    style={{ borderColor: theme.node.stroke }}
                >
                    <img src={image} alt="参考原图" className="max-h-full max-w-full rounded object-contain" />
                </span>
            ) : null}
            <div className="min-w-0 flex-1 space-y-2">
                <Input aria-label="风格名称" placeholder="输入风格名称" value={style.name} onChange={e => change({ ...style, name: e.target.value })} />
                <Swatches style={style} />
            </div>
        </div>
        <div className="grid grid-cols-2 gap-2.5">
            <label className="space-y-1">
                <span className="text-[11px] font-medium" style={{ color: theme.node.muted }}>分类</span>
                <Input value={style.category} placeholder="如：摄影 / 插画" onChange={e => change({ ...style, category: e.target.value })} />
            </label>
            <label className="space-y-1">
                <span className="text-[11px] font-medium" style={{ color: theme.node.muted }}>子分类</span>
                <Input value={style.subcategory} placeholder="如：胶片 / 水彩" onChange={e => change({ ...style, subcategory: e.target.value })} />
            </label>
        </div>
        <label className="block space-y-1">
            <span className="text-[11px] font-medium" style={{ color: theme.node.muted }}>风格提示词</span>
            <Textarea className="min-h-24 leading-6" value={style.prompt} onChange={e => change({ ...style, prompt: e.target.value })} />
        </label>
        <div className="space-y-2 rounded-xl border p-3" style={{ borderColor: theme.node.stroke }}>
            <div className="flex items-center justify-between gap-2">
                <span className="font-medium" style={{ color: theme.node.text }}>
                    色卡 <span className="ml-1 font-normal" style={{ color: theme.node.muted }}>点击顶部色块可复制</span>
                </span>
                <Button size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => change({ ...style, colors: [...colors, { label: "", value: colors.at(-1)?.value ?? "#808080" }] })}>
                    <Plus className="size-3.5" />添加颜色
                </Button>
            </div>
            <div className="space-y-1.5">
                {colors.map(({ label, value }, i) => <div key={i} className="flex items-center gap-2">
                    <span
                        className="relative size-8 shrink-0 overflow-hidden rounded-full border-2 shadow-xs"
                        style={{ borderColor: theme.node.panel, boxShadow: `0 0 0 1px ${theme.node.stroke}`, backgroundColor: hex.test(value) ? value : "#808080" }}
                    >
                        <input type="color" className="absolute -inset-2 size-12 cursor-pointer opacity-0" aria-label={"选择颜色 " + (i + 1)} value={hex.test(value) ? value : "#808080"} onChange={e => update(i, { value: e.target.value.toUpperCase() })} />
                    </span>
                    <Input className="h-8 min-w-0 flex-1 text-xs" aria-label={"色名 " + (i + 1)} placeholder="色名或用途" value={label} onChange={e => update(i, { label: e.target.value })} />
                    <Input className="h-8 w-24 font-mono text-xs" aria-label={"色值 " + (i + 1)} aria-invalid={!hex.test(value)} value={value} onChange={e => update(i, { value: e.target.value.toUpperCase() })} />
                    <Button size="icon-sm" variant="ghost" aria-label={"移除颜色 " + (i + 1)} onClick={() => change({ ...style, colors: colors.filter((_, index) => index !== i) })}>
                        <X className="size-3.5" />
                    </Button>
                </div>)}
            </div>
        </div>
    </div>;
}

export function StyleEditor({ source, entry, insert, onClose }: EditorProps) {
    const theme = canvasThemes[useThemeStore(state => state.theme)];
    const client = useQueryClient();
    const config = useEffectiveConfig();
    const options = selectableModelsByCapability(config, "text");
    const [selected, setSelected] = useState("");
    const model = options.includes(selected) ? selected : options.includes(config.textModel) ? config.textModel : options[0] || "";
    const [image, setImage] = useState("");
    const [draft, setDraft] = useState<Style | undefined>(entry);
    const [busy, setBusy] = useState(false);
    const [analysisLabel, setAnalysisLabel] = useState("");
    const [error, setError] = useState("");
    const [deleting, setDeleting] = useState(false);
    const [imageKey, setImageKey] = useState("");
    const [changedElsewhere, setChangedElsewhere] = useState(false);
    const persisted = useRef<Style | undefined>(undefined);
    const owner = useRef<AbortController | null>(null);
    useEffect(() => {
        const controller = new AbortController();
        owner.current = controller;
        const { signal } = controller;
        if (source) void sha256(new TextEncoder().encode(source.storageKey || source.url).buffer).then(async key => {
            const saved = await readImageStyle(key);
            if (signal.aborted) return;
            setImageKey(key);
            if (saved) {
                persisted.current = saved;
                setDraft(saved);
            }
        }).catch(() => { if (!signal.aborted) setError("无法读取图片风格，请重新打开。"); });
        if (source) void imageToDataUrl(source, { signal }).then(value => {
            if (!signal.aborted) setImage(value);
        }).catch(() => { if (!signal.aborted) setError("图片读取失败，请检查原图后重新打开。"); });
        return () => controller.abort();
    }, [source]);

    useEffect(() => {
        if (!imageKey) return;
        let active = true;
        const unsubscribe = storage.imageStyles.subscribe?.(async key => {
            if (key !== null && key !== imageKey) return;
            try {
                const saved = await readImageStyle(imageKey);
                if (!active || sameLanValue(saved, persisted.current)) return;
                setDeleting(false);
                if (busy || draft !== persisted.current) {
                    setChangedElsewhere(true);
                    return;
                }
                persisted.current = saved;
                setDraft(saved);
            } catch {
                if (active) setError("同步后的图片风格读取失败，请重新打开。");
            }
        });
        return () => { active = false; unsubscribe?.(); };
    }, [imageKey, busy, draft]);

    async function analyze() {
        const signal = owner.current!.signal;
        const issue = getModelConfigIssue(config, model);
        if (issue) return setError(issue.message);
        setBusy(true);
        setError("");
        try {
            setAnalysisLabel("正在分析画面风格与配色…");
            const result = await extractStyle({ ...config, model }, image, signal, phase => {
                setAnalysisLabel(phase === "reasoning" ? "AI 正在思考…" : "正在整理风格与色卡…");
            });
            if (signal.aborted) return;
            setDraft(result);
            await persist(result);
        } catch (cause) {
            if (!signal.aborted) setError(cause instanceof Error ? cause.message : "提取失败，请检查文本模型。");
        } finally {
            if (!signal.aborted) setBusy(false);
        }
    }

    async function persist(value: Style) {
        if (!source || changedElsewhere || persisted.current === value) return;
        try {
            const current = await readImageStyle(imageKey);
            if (!sameLanValue(current, persisted.current)) {
                setChangedElsewhere(true);
                return false;
            }
            owner.current?.signal.throwIfAborted();
            await storage.imageStyles.setItem(imageKey, value);
            persisted.current = value;
        } catch {
            throw new Error("图片风格保存失败，请重试。");
        }
    }

    async function finish(action: "close" | "library" | "canvas" | "delete") {
        const signal = owner.current!.signal;
        if (busy && draft) return;
        if (!draft || (action === "close" && entry)) return onClose();
        setBusy(true);
        setError("");
        let failure = "图片风格保存失败，请重试。";
        try {
            if (action === "delete") {
                failure = "删除提取结果失败，请重试。";
                await storage.imageStyles.setItem<ImageStyleRecord>(imageKey, { deleted: true });
            } else {
                if (await persist(draft) === false) return;
                if (signal.aborted) return;
                if (action !== "close") {
                    const result = styleSchema.safeParse(draft);
                    if (!result.success) return setError("请填写名称、风格提示词和各颜色名称，色值使用 #RRGGBB 格式。");
                    if (action === "library") {
                        failure = "风格库写入失败，请重试。";
                        if (entry && !sameLanValue(entry, await storage.styles.getItem<Entry>(entry.id))) {
                            setError("这条风格已在其他设备修改或删除，请重新打开。");
                            return;
                        }
                        signal.throwIfAborted();
                        await storage.styles.setItem(entry?.id ?? nanoid(), { ...result.data, updatedAt: Date.now() });
                        void client.invalidateQueries({ queryKey: libraryKey });
                    } else {
                        failure = "";
                        await insert(styleAsset(result.data), signal);
                    }
                }
            }
            if (!signal.aborted) {
                if (action === "library") toast.success(entry ? "风格已更新" : "已加入风格库", workbenchMessageOptions.success);
                onClose();
            }
        } catch (cause) {
            if (!signal.aborted) setError(failure || getPluginErrorMessage(cause));
        } finally {
            if (!signal.aborted) setBusy(false);
        }
    }

    const title = deleting ? "删除提取结果？" : entry ? "编辑风格" : draft ? "确认风格与色卡" : "提取风格与色卡";
    const saving = busy && Boolean(draft);
    const analyzing = busy && !draft;
    return <CanvasDialog open title={title} hideTitle width={560} onClose={() => { if (!saving) void finish("close"); }}>
        <div className="mb-3 flex items-center gap-2.5 pr-10">
            <span
                className="grid size-8 shrink-0 place-items-center rounded-lg border"
                style={{
                    background: deleting ? "color-mix(in srgb, var(--workbench-message-error) 12%, transparent)" : theme.node.fill,
                    borderColor: deleting ? "color-mix(in srgb, var(--workbench-message-error) 30%, transparent)" : theme.node.stroke,
                    color: deleting ? "var(--workbench-message-error)" : theme.node.text,
                }}
            >
                {deleting ? <Trash2 className="size-4" /> : <Palette className="size-4" />}
            </span>
            <div className="min-w-0">
                <h2 className="truncate text-base font-semibold leading-5">{title}</h2>
                {!deleting && !draft && <p className="mt-0.5 text-xs" style={{ color: theme.node.muted }}>识别画面氛围、质感与主配色，生成可复用色卡</p>}
            </div>
        </div>
        <fieldset disabled={saving} className="min-w-0">
        {deleting ? <p className="break-words rounded-xl border p-3.5 text-sm leading-6" style={{ borderColor: theme.node.stroke, color: theme.node.text }}>
                确定删除这张图片的提取结果「{draft?.name}」？已收藏到风格库和添加到画布的副本会继续保留。
            </p>
            : draft ? <StyleFields style={draft} change={setDraft} image={image} />
            : <div className="space-y-3 text-sm">
                <div
                    className="relative flex min-h-[210px] items-center justify-center overflow-hidden rounded-xl border bg-muted/35 p-4"
                    style={{ borderColor: theme.node.stroke }}
                >
                    {image ? (
                        <img src={image} alt="待分析的图片" className="max-h-[38dvh] max-w-full rounded-lg object-contain shadow-sm" />
                    ) : !error ? (
                        <div className="flex flex-col items-center gap-2 py-8 text-xs" style={{ color: theme.node.muted }}>
                            <LoaderCircle className="size-5 animate-spin" />
                            <span>正在读取图片…</span>
                        </div>
                    ) : (
                        <span className="text-xs" style={{ color: theme.node.muted }}>图片暂不可用</span>
                    )}
                    {analyzing && (
                        <div className="absolute inset-0 flex items-center justify-center bg-black/35 backdrop-blur-[2px]">
                            <div className="inline-flex items-center gap-2 rounded-full border border-white/20 bg-black/75 px-4 py-2 text-xs font-medium text-white shadow-lg">
                                <LoaderCircle className="size-3.5 animate-spin" />
                                <span role="status">{analysisLabel}</span>
                            </div>
                        </div>
                    )}
                </div>
                <div className="space-y-2 rounded-xl border p-3" style={{ borderColor: theme.node.stroke }}>
                    <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium" style={{ color: theme.node.text }}>分析模型</span>
                        <span className="text-[11px]" style={{ color: theme.node.muted }}>需支持识图能力</span>
                    </div>
                    {options.length ? (
                        <Select value={model} onValueChange={setSelected} disabled={busy}>
                            <SelectTrigger aria-label="看图文本模型" className="w-full"><SelectValue /></SelectTrigger>
                            <SelectContent>{options.map(value => <SelectItem key={value} value={value}>{modelOptionLabel(config, value)}</SelectItem>)}</SelectContent>
                        </Select>
                    ) : (
                        <p className="rounded-lg px-3 py-2 text-xs" style={{ background: theme.node.fill, color: theme.node.muted }}>
                            请先在渠道设置中配置支持看图的文本模型。
                        </p>
                    )}
                    <p className="text-[11px] leading-5" style={{ color: theme.node.muted }}>
                        开始提取后会将原图发送给所选文本模型，可能产生调用费用；色值由模型估算，可在保存前自由调整。
                    </p>
                </div>
            </div>}
        </fieldset>
        {changedElsewhere ? <p role="alert" className="mt-2.5 text-xs text-destructive">图片风格已在其他设备更新。可将当前内容加入风格库保留副本，关闭后将使用同步结果。</p>
            : source && draft && !deleting && <p className="mt-2.5 text-[11px]" style={{ color: theme.node.muted }}>提取结果随图片保留；点击「加入风格库」即可跨项目复用。</p>}
        {error && <div role="alert" className="mt-3 break-words rounded-lg border px-3 py-2 text-xs" style={{
            borderColor: "color-mix(in srgb, var(--workbench-message-error) 35%, transparent)",
            background: "color-mix(in srgb, var(--workbench-message-error) 8%, transparent)",
            color: "var(--workbench-message-error)",
        }}>{error}</div>}
        <div className="mt-4 flex flex-wrap items-center justify-end gap-2 border-t pt-3.5" style={{ borderColor: theme.node.stroke }}>
            {source && draft && !deleting && !changedElsewhere && (
                <Button size="sm" variant="ghost" className="mr-auto text-destructive hover:bg-destructive/10 hover:text-destructive" disabled={busy} onClick={() => { setError(""); setDeleting(true); }}>
                    <Trash2 className="size-3.5" />删除结果
                </Button>
            )}
            {saving && <LoaderCircle className="size-4 animate-spin" style={{ color: theme.node.muted }} aria-label="正在保存更改" />}
            <Button size="sm" variant={analyzing ? "destructive" : "outline"} disabled={saving} onClick={() => deleting ? setDeleting(false) : void finish("close")}>
                {analyzing ? "停止提取" : source && draft && !deleting ? "关闭" : "取消"}
            </Button>
            {deleting ? (
                <Button size="sm" variant="destructive" disabled={busy} onClick={() => void finish("delete")}>确认删除</Button>
            ) : draft ? <>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void finish("library")}>{entry ? "保存修改" : "加入风格库"}</Button>
                <Button size="sm" disabled={busy} onClick={() => void finish("canvas")}><Plus className="size-3.5" />添加到画布</Button>
            </> : (
                <Button size="sm" disabled={!imageKey || !image || !options.length || busy} onClick={() => void analyze()}>
                    {busy ? <LoaderCircle className="size-3.5 animate-spin" /> : <Palette className="size-3.5" />}
                    {busy ? "正在提取…" : "开始提取"}
                </Button>
            )}
        </div>
    </CanvasDialog>;
}
