import { readDebugImageLabelOption, writeDebugImageLabelOption } from "@workbench/services/harmony-generated-download";
import { requiresGeneratedExport } from "@workbench/services/workbench-device";
import { Check, X } from "lucide-react";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@infinite-canvas/plugin-sdk/ui/dialog";
import { Textarea } from "@infinite-canvas/plugin-sdk/ui/textarea";
import { cn } from "@infinite-canvas/plugin-sdk/ui/utils";
import { useId, useRef, useState } from "react";
import type { ModelCapability } from "@infinite-canvas/shared/models";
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

export function ConfigPreferences() {
    const sectionId = useId();
    const labelSwitchId = `${sectionId}-debug-label`;
    const labelNoticeTitle = useRef<HTMLHeadingElement>(null);
    const [omitLabel, setOmitLabel] = useState(() => requiresGeneratedExport() ? readDebugImageLabelOption() : undefined);
    const [labelNoticeOpen, setLabelNoticeOpen] = useState(false);
    const [labelSaveFailed, setLabelSaveFailed] = useState(false);
    const config = useEffectiveConfig();
    const updateConfig = useConfigStore((state) => state.updateConfig);
    const options = normalizeGenerationOptions(config.generationOptions);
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
    return <>
        {requiresGeneratedExport() && <section className="mb-4">
            <h3 className="mb-1 text-sm font-semibold">生成内容保存</h3>
            {omitLabel === undefined ? <p className="text-sm text-muted-foreground">仅保存带「AI生成」标识的副本，预览和原件保持不变。不支持的格式不会导出。</p> : <>
                <div className={`${styles.debugImageLabelRow} settings-network flex items-center justify-between gap-3`}>
                    <label htmlFor={labelSwitchId}>移除水印</label>
                    <SettingsNetworkSwitch id={labelSwitchId} aria-describedby={`${labelSwitchId}-hint`} checked={omitLabel} onCheckedChange={(enabled) => {
                        if (enabled) setLabelNoticeOpen(true);
                        else saveLabelOption(false);
                    }} />
                </div>
                <p id={`${labelSwitchId}-hint`} className="mt-1 text-sm text-muted-foreground">开启后，由AI生成的内容在进行保存、分享等操作时，将去除水印。</p>
                {labelSaveFailed && <p role="alert" className="mt-1 text-sm text-destructive">设置未能保存，请重试。</p>}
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
            </>}
        </section>}
        <section aria-labelledby={sectionId} className="mb-4">
            <h3 id={sectionId} className="mb-2 text-sm font-semibold">默认模型</h3>
            <div className="grid gap-4 md:grid-cols-2">
                {modelGroups.map(({ capability, modelKey, label }) => <div key={modelKey} className="mb-6 min-w-0">
                    <label htmlFor={`${sectionId}-${modelKey}`} className="mb-2 block w-fit text-sm leading-[22px]">{label}</label>
                    <ModelPicker id={`${sectionId}-${modelKey}`} config={config} value={config[modelKey]} onChange={(model) => updateConfig(modelKey, model)} capability={capability} fullWidth />
                </div>)}
            </div>
        </section>
        <section aria-labelledby={`${sectionId}-options`} className="mb-8">
            <h3 id={`${sectionId}-options`} className="mb-1 text-sm font-semibold">生成可选项</h3>
            <p className="mb-4 text-sm leading-[22px] text-(--channel-tertiary)">点击标签可启用或停用创作页和画布中的生成选项，每组至少启用一项。只有手动新增的选项可以删除。</p>
            <div className={`${styles.channels} grid gap-x-8 gap-y-6 md:grid-cols-2`}>
                {(Object.keys(generationOptionCatalog) as GenerationOptionCategory[]).map((category) => <OptionCategoryEditor
                    key={category}
                    category={category}
                    options={options[category]}
                    namePlaceholder={category === "quality" ? "中文名（如 超高）" : "名称（可选）"}
                    valuePlaceholder={optionValuePlaceholder(category)}
                    onToggle={(value) => toggleOption(category, value)}
                    onDelete={(value) => updateOptions(category, options[category].filter((option) => option.value !== value))}
                    onAdd={(value, label) => addOption(category, value, label)}
                    onRestore={() => updateOptions(category, options[category].map((option) => ({ ...option, enabled: true })))}
                />)}
            </div>
        </section>
        <section aria-labelledby={`${sectionId}-generation`} className={`${styles.channels} generation-preferences settings-network generation-workspace-controls`}>
            <h3 id={`${sectionId}-generation`} className="mb-2 text-sm font-semibold">画布与交互</h3>
            <div className="mb-6 min-w-0 max-w-[420px]">
                <label htmlFor={`${sectionId}-count`} className="mb-2 block w-fit text-sm leading-[22px]">画布默认生图张数</label>
                <Input id={`${sectionId}-count`} className="settings-network-field" type="number" min={1} max={15} aria-describedby={`${sectionId}-count-help`} value={config.canvasImageCount}
                    onChange={(event) => updateConfig("canvasImageCount", event.target.value)} onBlur={(event) => updateConfig("canvasImageCount", normalizeImageCount(event.target.value))} />
                <p id={`${sectionId}-count-help`} className="min-h-6 text-sm leading-[22px] text-(--channel-tertiary)">新建画布图片节点时使用；创作页张数可在输入框的参数弹窗里选择。</p>
            </div>
        </section>
        <div className="settings-network generation-workspace-controls mb-6 flex min-h-8 items-center justify-between gap-3">
            <label htmlFor={`${sectionId}-focus`} className="text-sm">选中自动居中</label>
            <SettingsNetworkSwitch id={`${sectionId}-focus`} checked={config.autoFocusOnSelect} onCheckedChange={(checked) => updateConfig("autoFocusOnSelect", checked)} />
        </div>
        <div className="generation-workspace-controls">
            <label htmlFor={`${sectionId}-system-prompt`} className="mb-2 block w-fit text-sm leading-[22px]">系统提示词</label>
            <Textarea id={`${sectionId}-system-prompt`} rows={4} className="min-h-0" value={config.systemPrompt} placeholder="例如：你是一位擅长电影感写实摄影的视觉导演。" onChange={(event) => updateConfig("systemPrompt", event.target.value)} />
        </div>
    </>;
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
    const submit = (event: React.FormEvent) => {
        event.preventDefault();
        if (!value.trim()) return;
        onAdd(value, name);
        setAdding(false);
        setName("");
        setValue("");
    };
    return <div className="min-w-0">
        <div className="mb-2 flex items-center justify-between gap-2">
            <span className="min-w-0 truncate text-sm font-medium">{label}<span className="ml-1.5 text-xs font-normal text-(--channel-tertiary)">{enabled}/{options.length}</span></span>
            <div className="flex shrink-0 items-center gap-1">
                <Button ref={addButton} type="button" variant="ghost" size="xs" onClick={() => setAdding((current) => !current)}>{adding ? "取消" : "新增"}</Button>
                <Button type="button" variant="ghost" size="xs" disabled={enabled === options.length} onClick={onRestore}>恢复全部</Button>
            </div>
        </div>
        <div className="flex flex-wrap gap-1.5">
            {options.map((option) => {
                const custom = !builtins.some((item) => item.value === option.value);
                const last = option.enabled && enabled === 1;
                const hint = "请先启用本组其他选项";
                return <div key={option.value} className={cn(
                    "inline-flex h-7 max-w-full items-center rounded-full border text-xs transition",
                    option.enabled ? "border-foreground/25 bg-muted text-foreground" : "border-dashed text-muted-foreground hover:border-foreground/30 hover:text-foreground",
                )}>
                    <button type="button" aria-pressed={option.enabled} disabled={last}
                        title={last ? hint : option.enabled ? "点击停用" : "点击启用"}
                        className={cn("inline-flex h-full min-w-0 items-center gap-1 rounded-full pl-2.5 disabled:cursor-not-allowed disabled:opacity-60", custom ? "pr-0.5" : "pr-2.5")}
                        onClick={() => onToggle(option.value)}>
                        {option.enabled && <Check className="size-3 shrink-0" aria-hidden />}
                        <span className="truncate">{option.label}</span>
                    </button>
                    {custom && <button type="button" disabled={last} aria-label={`删除${label}选项「${option.label}」`}
                        title={last ? hint : `删除「${option.label}」`}
                        className="grid size-6 shrink-0 place-items-center rounded-full text-muted-foreground enabled:hover:text-destructive disabled:cursor-not-allowed disabled:opacity-50"
                        onClick={() => {
                            onDelete(option.value);
                            addButton.current?.focus({ preventScroll: true });
                        }}>
                        <X className="size-3.5" aria-hidden />
                    </button>}
                </div>;
            })}
        </div>
        {adding ? <form className="mt-2 flex flex-wrap items-center gap-1.5" onSubmit={submit}>
            <Input className="h-8 w-32" aria-label={`${label}选项名称`} placeholder={namePlaceholder} value={name} onChange={(event) => setName(event.target.value)} />
            <Input className="h-8 w-32" aria-label={`${label}选项值`} placeholder={valuePlaceholder} value={value} onChange={(event) => setValue(event.target.value)} />
            <Button type="submit" size="xs" disabled={!value.trim()}>添加</Button>
        </form> : null}
    </div>;
}

function normalizeImageCount(value: string) {
    return String(Math.max(1, Math.min(15, Math.floor(Math.abs(Number(value)) || 3))));
}
