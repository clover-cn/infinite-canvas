import { readDebugImageLabelOption, writeDebugImageLabelOption } from "@workbench/services/harmony-generated-download";
import { requiresGeneratedExport } from "@workbench/services/workbench-device";
import { Check, Plus, RotateCcw, X } from "lucide-react";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@infinite-canvas/plugin-sdk/ui/select";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@infinite-canvas/plugin-sdk/ui/dialog";
import { Textarea } from "@infinite-canvas/plugin-sdk/ui/textarea";
import { cn } from "@infinite-canvas/plugin-sdk/ui/utils";
import { useId, useRef, useState } from "react";
import type { ModelCapability } from "@infinite-canvas/shared/models";
import { reasoningEfforts, type ReasoningEffort } from "@infinite-canvas/shared/model-execution";
import { generationLevelLabels } from "@workbench/constant/labels";
import { ModelPicker } from "@workbench/components/model-picker";
import { generationOptionCatalog, normalizeGenerationOptions, type GenerationOptionCategory } from "@workbench/lib/generation-options";
import { useConfigStore, useEffectiveConfig } from "@workbench/stores/use-config-store";
import styles from "./app-config-modal.module.css";
import { SettingsNetworkSwitch } from "./settings-network-controls";

const modelGroups: { capability: ModelCapability; modelKey: "imageModel" | "videoModel" | "textModel" | "audioModel"; label: string }[] = [
    { capability: "image", modelKey: "imageModel", label: "默认生图模型" },
    { capability: "video", modelKey: "videoModel", label: "默认视频模型" },
    { capability: "text", modelKey: "textModel", label: "默认文本模型" },
    { capability: "audio", modelKey: "audioModel", label: "默认音频模型" },
];

type OptionGroupTab = "image" | "video" | "audio";

const optionGroupTabs: { id: OptionGroupTab; label: string; categories: GenerationOptionCategory[] }[] = [
    { id: "image", label: "图片", categories: ["quality", "imageScale", "imageRatio", "imageCount"] },
    { id: "video", label: "视频", categories: ["videoResolution", "videoRatio"] },
    { id: "audio", label: "音频", categories: ["audioVoice", "audioFormat", "audioSpeed"] },
];

export function ConfigPreferences() {
    const sectionId = useId();
    const labelSwitchId = `${sectionId}-debug-label`;
    const labelNoticeTitle = useRef<HTMLHeadingElement>(null);
    const [omitLabel, setOmitLabel] = useState(() => requiresGeneratedExport() ? readDebugImageLabelOption() : undefined);
    const [labelNoticeOpen, setLabelNoticeOpen] = useState(false);
    const [labelSaveFailed, setLabelSaveFailed] = useState(false);
    const [optionTab, setOptionTab] = useState<OptionGroupTab>("image");
    const config = useEffectiveConfig();
    const updateConfig = useConfigStore((state) => state.updateConfig);
    const options = normalizeGenerationOptions(config.generationOptions);
    const activeOptionGroup = optionGroupTabs.find((item) => item.id === optionTab) ?? optionGroupTabs[0];

    const saveLabelOption = (enabled: boolean) => {
        const saved = writeDebugImageLabelOption(enabled);
        setLabelSaveFailed(!saved);
        if (saved) setOmitLabel(enabled);
    };
    const updateOptions = (category: GenerationOptionCategory, next: (typeof options)[GenerationOptionCategory]) => updateConfig("generationOptions", { ...options, [category]: next });
    const toggleOption = (category: GenerationOptionCategory, value: string) => {
        const current = options[category];
        const target = current.find((option) => option.value === value);
        if (!target) return;
        if (target.enabled && current.filter((option) => option.enabled).length <= 1) return;
        updateOptions(category, current.map((option) => option.value === value ? { ...option, enabled: !option.enabled } : option));
    };
    const addOption = (category: GenerationOptionCategory, value: string, label: string) => {
        const raw = value.trim();
        if (!raw) return;
        const numeric = category === "imageCount" ? Number(raw) : null;
        if (numeric !== null && (!/^\d+$/.test(raw) || numeric < 1)) return;
        const text = numeric === null ? raw : String(numeric);
        const current = options[category];
        const existing = current.find((option) => option.value === text);
        if (existing) {
            // 同名值再次新增时允许更新中文名称，便于把英文值映射成中文显示。
            const nextLabel = label.trim() || existing.label;
            if (!existing.enabled || nextLabel !== existing.label) updateOptions(category, current.map((option) => option.value === text ? { ...option, enabled: true, label: nextLabel } : option));
        } else updateOptions(category, [...current, { value: text, label: label.trim() || (category === "imageCount" ? `${text} 张` : text), enabled: true, custom: true }]);
    };

    return (
        <div className="space-y-6 pb-2">
            {requiresGeneratedExport() && (
                <section className="space-y-2.5">
                    <h3 className="m-0 text-sm font-semibold">生成内容保存</h3>
                    <div className="rounded-xl border border-(--channel-line) bg-muted/20 px-4 py-3">
                        {omitLabel === undefined ? (
                            <p className="m-0 text-xs leading-relaxed text-(--channel-secondary)">仅保存带「AI生成」标识的副本，预览和原件保持不变。不支持的格式不会导出。</p>
                        ) : (
                            <>
                                <div className={`${styles.debugImageLabelRow} settings-network flex items-center justify-between gap-3`}>
                                    <label htmlFor={labelSwitchId} className="text-sm font-medium">移除水印</label>
                                    <SettingsNetworkSwitch id={labelSwitchId} aria-describedby={`${labelSwitchId}-hint`} checked={omitLabel} onCheckedChange={(enabled) => {
                                        if (enabled) setLabelNoticeOpen(true);
                                        else saveLabelOption(false);
                                    }} />
                                </div>
                                <p id={`${labelSwitchId}-hint`} className="m-0 mt-1 text-xs leading-relaxed text-(--channel-secondary)">开启后，由AI生成的内容在进行保存、分享等操作时，将去除水印。</p>
                                {labelSaveFailed && <p role="alert" className="m-0 mt-1.5 text-xs text-destructive">设置未能保存，请重试。</p>}
                                <Dialog open={labelNoticeOpen} onOpenChange={setLabelNoticeOpen}>
                                    <DialogContent className="workbench-dialog flex max-h-[calc(100dvh_-_2rem)] flex-col gap-5 rounded-xl bg-popover text-popover-foreground sm:max-w-md"
                                        onOpenAutoFocus={(event) => {
                                            event.preventDefault();
                                            labelNoticeTitle.current?.focus({ preventScroll: true });
                                        }}
                                        onCloseAutoFocus={(event) => {
                                            event.preventDefault();
                                            document.getElementById(labelSwitchId)?.focus({ preventScroll: true });
                                        }}>
                                        <DialogTitle ref={labelNoticeTitle} tabIndex={-1} className="shrink-0 px-8 text-center outline-none">AI 生成水印设置</DialogTitle>
                                        <DialogDescription asChild>
                                            <div className="min-h-0 space-y-4 overflow-y-auto overscroll-contain text-sm leading-relaxed text-muted-foreground">
                                                <p>根据法律规定，为提醒用户内容由人工智能生成，星序画布将在人工智能生成合成内容中添加人工智能生成合成显式标识及隐式标识。根据法律规定，如您申请去除水印，平台可以向您提供未添加显式标识（即“AI生成”明水印）的AI生成合成内容。您后续发布相关内容时，请以显著方式标识或提示该内容为人工智能生成合成内容，并自行承担相应责任。</p>
                                                <p>点击「确认」即表示你已了解以上提示。你可以随时在偏好设置中关闭此选项。</p>
                                            </div>
                                        </DialogDescription>
                                        <Button type="button" size="lg" className="w-full shrink-0" onClick={() => {
                                            saveLabelOption(true);
                                            setLabelNoticeOpen(false);
                                        }}>确认</Button>
                                    </DialogContent>
                                </Dialog>
                            </>
                        )}
                    </div>
                </section>
            )}

            {/* 默认模型 */}
            <section aria-labelledby={sectionId} className="space-y-2.5">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                    <h3 id={sectionId} className="m-0 text-sm font-semibold">默认模型</h3>
                    <span className="text-xs text-(--channel-tertiary)">新建画布节点与创作对话时优先选用</span>
                </div>
                <div className="grid gap-x-4 gap-y-3.5 rounded-xl border border-(--channel-line) bg-muted/20 p-4 md:grid-cols-2">
                    {modelGroups.map(({ capability, modelKey, label }) => (
                        <div key={modelKey} className="flex min-w-0 gap-3">
                            <div className="min-w-0 flex-1 space-y-1.5">
                                <label htmlFor={`${sectionId}-${modelKey}`} className="block w-fit text-xs font-medium text-(--channel-secondary)">{label}</label>
                                <ModelPicker
                                    id={`${sectionId}-${modelKey}`}
                                    config={config}
                                    value={config[modelKey]}
                                    onChange={(model) => updateConfig(modelKey, model)}
                                    capability={capability}
                                    className="bg-background dark:bg-background/60"
                                    fullWidth
                                />
                            </div>
                            {capability === "text" && <div className="w-24 shrink-0 space-y-1.5">
                                <label htmlFor={`${sectionId}-reasoning`} className="block text-xs font-medium text-(--channel-secondary)">文本推理强度</label>
                                <Select value={config.reasoningEffort} onValueChange={value => updateConfig("reasoningEffort", value as ReasoningEffort)}>
                                    <SelectTrigger id={`${sectionId}-reasoning`} className="w-full bg-background dark:bg-background/60"><SelectValue /></SelectTrigger>
                                    <SelectContent position="popper" align="end">
                                        {reasoningEfforts.map(value => <SelectItem key={value} value={value}>{value === "medium" ? "中等" : generationLevelLabels[value]}</SelectItem>)}
                                    </SelectContent>
                                </Select>
                            </div>}
                        </div>
                    ))}
                    <p className="m-0 text-xs leading-5 text-(--channel-tertiary) md:col-span-2">提取风格与色卡等文本任务使用默认推理强度，节点和对话的单独设置优先。模型不支持时可选「自动」。</p>
                </div>
            </section>

            {/* 生成可选项：按能力分页收纳，避免 9 组参数平铺堆叠 */}
            <section aria-labelledby={`${sectionId}-options`} className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2.5">
                    <div className="min-w-0 space-y-0.5">
                        <h3 id={`${sectionId}-options`} className="m-0 text-sm font-semibold">生成可选项</h3>
                        <p className="m-0 text-xs text-(--channel-tertiary)">点击标签启用或停用，每组至少保留一项；仅手动新增项可删除。</p>
                    </div>
                    <div role="tablist" aria-label="生成可选项类型" className="inline-flex shrink-0 rounded-lg bg-muted p-0.5 text-xs">
                        {optionGroupTabs.map((item) => {
                            const active = item.id === activeOptionGroup.id;
                            return (
                                <button
                                    key={item.id}
                                    type="button"
                                    role="tab"
                                    aria-selected={active}
                                    className={cn(
                                        "cursor-pointer rounded-md px-3 py-1 font-medium transition-colors",
                                        active ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                                    )}
                                    onClick={() => setOptionTab(item.id)}
                                >
                                    {item.label}
                                </button>
                            );
                        })}
                    </div>
                </div>
                <div className={`${styles.channels} grid gap-3 md:grid-cols-2`}>
                    {activeOptionGroup.categories.map((category) => (
                        <OptionCategoryEditor
                            key={category}
                            category={category}
                            options={options[category]}
                            namePlaceholder={category === "quality" ? "中文名（如 超高）" : "名称（可选）"}
                            valuePlaceholder={optionValuePlaceholder(category)}
                            onToggle={(value) => toggleOption(category, value)}
                            onDelete={(value) => updateOptions(category, options[category].filter((option) => option.value !== value))}
                            onAdd={(value, label) => addOption(category, value, label)}
                            onRestore={() => updateOptions(category, options[category].map((option) => ({ ...option, enabled: true })))}
                        />
                    ))}
                </div>
            </section>

            {/* 画布与交互 */}
            <section aria-labelledby={`${sectionId}-generation`} className={`${styles.channels} generation-preferences settings-network generation-workspace-controls space-y-2.5`}>
                <h3 id={`${sectionId}-generation`} className="m-0 text-sm font-semibold">画布与交互</h3>
                <div className="divide-y divide-(--channel-line) overflow-hidden rounded-xl border border-(--channel-line) bg-muted/20">
                    <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                        <div className="min-w-0 space-y-0.5">
                            <label htmlFor={`${sectionId}-count`} className="block text-sm font-medium text-foreground">画布默认生图张数</label>
                            <p id={`${sectionId}-count-help`} className="m-0 text-xs leading-relaxed text-(--channel-secondary)">新建画布图片节点时使用（1–15 张）；创作页张数可在输入框参数弹窗选择。</p>
                        </div>
                        <Input
                            id={`${sectionId}-count`}
                            className="settings-network-field w-20 shrink-0 bg-background! text-center tabular-nums"
                            type="number"
                            min={1}
                            max={15}
                            aria-describedby={`${sectionId}-count-help`}
                            value={config.canvasImageCount}
                            onChange={(event) => updateConfig("canvasImageCount", event.target.value)}
                            onBlur={(event) => updateConfig("canvasImageCount", normalizeImageCount(event.target.value))}
                        />
                    </div>
                    <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                        <div className="min-w-0 space-y-0.5">
                            <label htmlFor={`${sectionId}-focus`} className="block text-sm font-medium text-foreground">选中自动居中</label>
                            <p className="m-0 text-xs leading-relaxed text-(--channel-secondary)">在画布或侧栏选中节点时，自动将视口平移居中到目标位置。</p>
                        </div>
                        <SettingsNetworkSwitch
                            id={`${sectionId}-focus`}
                            checked={config.autoFocusOnSelect}
                            onCheckedChange={(checked) => updateConfig("autoFocusOnSelect", checked)}
                        />
                    </div>
                </div>
            </section>

            {/* 系统提示词 */}
            <section aria-labelledby={`${sectionId}-prompt-heading`} className="generation-workspace-controls space-y-2.5">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                    <h3 id={`${sectionId}-prompt-heading`} className="m-0 text-sm font-semibold">系统提示词</h3>
                    <span className="text-xs text-(--channel-tertiary)">用于文本生成与创作对话的默认角色设定</span>
                </div>
                <div className="rounded-xl border border-(--channel-line) bg-muted/20 p-3.5">
                    <Textarea
                        id={`${sectionId}-system-prompt`}
                        aria-labelledby={`${sectionId}-prompt-heading`}
                        rows={4}
                        className="min-h-0 bg-background!"
                        value={config.systemPrompt}
                        placeholder="例如：你是一位擅长电影感写实摄影的视觉导演。"
                        onChange={(event) => updateConfig("systemPrompt", event.target.value)}
                    />
                </div>
            </section>
        </div>
    );
}

function optionValuePlaceholder(category: GenerationOptionCategory) {
    return ({
        quality: "英文值（如 xhigh）",
        imageScale: "值（如 6k）",
        imageRatio: "值（如 5:4）",
        imageCount: "数字（如 8）",
        videoResolution: "值（如 1440）",
        videoRatio: "值（如 5:4）",
        audioVoice: "值（如 luna）",
        audioFormat: "值（如 m4a）",
        audioSpeed: "值（如 2）",
    } as Record<GenerationOptionCategory, string>)[category];
}

function OptionCategoryEditor({ category, options, namePlaceholder, valuePlaceholder, onToggle, onDelete, onAdd, onRestore }: {
    category: GenerationOptionCategory;
    options: { value: string; label: string; enabled: boolean }[];
    namePlaceholder: string;
    valuePlaceholder: string;
    onToggle: (value: string) => void;
    onDelete: (value: string) => void;
    onAdd: (value: string, label: string) => void;
    onRestore: () => void;
}) {
    const { label, options: builtins } = generationOptionCatalog[category];
    const addButton = useRef<HTMLButtonElement>(null);
    const [adding, setAdding] = useState(false);
    const [name, setName] = useState("");
    const [value, setValue] = useState("");
    const enabled = options.filter((option) => option.enabled).length;
    const hasDisabled = enabled < options.length;
    const submit = (event: React.FormEvent) => {
        event.preventDefault();
        if (!value.trim()) return;
        onAdd(value, name);
        setAdding(false);
        setName("");
        setValue("");
    };
    return (
        <div className="min-w-0 rounded-xl border border-(--channel-line) bg-muted/20 p-3.5">
            <div className="mb-2.5 flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate text-xs font-semibold text-foreground">{label}</span>
                    <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] leading-none font-medium tabular-nums text-(--channel-secondary)">
                        {enabled}/{options.length}
                    </span>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                    {hasDisabled ? (
                        <Button type="button" variant="ghost" size="xs" className="h-6 px-1.5 text-[11px] text-(--channel-secondary)" onClick={onRestore}>
                            <RotateCcw aria-hidden className="size-3" />恢复
                        </Button>
                    ) : null}
                    <Button ref={addButton} type="button" variant="ghost" size="xs" className="h-6 px-1.5 text-[11px] text-(--channel-secondary)" onClick={() => setAdding((current) => !current)}>
                        {adding ? "取消" : <><Plus aria-hidden className="size-3" />新增</>}
                    </Button>
                </div>
            </div>
            <div className="flex flex-wrap gap-1.5">
                {options.map((option) => {
                    const custom = !builtins.some((item) => item.value === option.value);
                    const last = option.enabled && enabled === 1;
                    const hint = "请先启用本组其他选项";
                    return (
                        <div
                            key={option.value}
                            className={cn(
                                "inline-flex h-7 max-w-full items-center rounded-full border text-xs transition",
                                option.enabled
                                    ? "border-foreground/20 bg-background text-foreground shadow-2xs"
                                    : "border-dashed border-border text-muted-foreground hover:border-foreground/30 hover:text-foreground",
                            )}
                        >
                            <button
                                type="button"
                                aria-pressed={option.enabled}
                                disabled={last}
                                title={last ? hint : option.enabled ? "点击停用" : "点击启用"}
                                className={cn("inline-flex h-full min-w-0 cursor-pointer items-center gap-1 rounded-full pl-2.5 disabled:cursor-not-allowed disabled:opacity-60", custom ? "pr-0.5" : "pr-2.5")}
                                onClick={() => onToggle(option.value)}
                            >
                                {option.enabled && <Check className="size-3 shrink-0 text-foreground/70" aria-hidden />}
                                <span className="truncate">{option.label}</span>
                            </button>
                            {custom && (
                                <button
                                    type="button"
                                    disabled={last}
                                    aria-label={`删除${label}选项「${option.label}」`}
                                    title={last ? hint : `删除「${option.label}」`}
                                    className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-full text-muted-foreground enabled:hover:text-destructive disabled:cursor-not-allowed disabled:opacity-50"
                                    onClick={() => {
                                        onDelete(option.value);
                                        addButton.current?.focus({ preventScroll: true });
                                    }}
                                >
                                    <X className="size-3.5" aria-hidden />
                                </button>
                            )}
                        </div>
                    );
                })}
            </div>
            {adding ? (
                <form className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-(--channel-line) pt-2.5" onSubmit={submit}>
                    <Input className="h-7 min-w-24 flex-1 bg-background text-xs" aria-label={`${label}选项名称`} placeholder={namePlaceholder} value={name} onChange={(event) => setName(event.target.value)} />
                    <Input className="h-7 min-w-24 flex-1 bg-background text-xs" aria-label={`${label}选项值`} placeholder={valuePlaceholder} value={value} onChange={(event) => setValue(event.target.value)} />
                    <Button type="submit" size="xs" className="h-7 shrink-0 px-2.5 text-xs" disabled={!value.trim()}>添加</Button>
                </form>
            ) : null}
        </div>
    );
}

function normalizeImageCount(value: string) {
    return String(Math.max(1, Math.min(15, Math.floor(Math.abs(Number(value)) || 3))));
}
