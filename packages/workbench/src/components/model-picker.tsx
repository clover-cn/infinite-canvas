import { modelCapabilityLabels } from "@workbench/constant/labels";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { ModelIcon } from "@workbench/components/model-icon";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@infinite-canvas/plugin-sdk/ui/popover";
import { cn } from "@infinite-canvas/plugin-sdk/ui/utils";
import type { ModelCapability } from "@infinite-canvas/shared/models";
import { useMobileWeb } from "@workbench/hooks/use-mobile-web";
import { findGroupModel, officialText, isTrialModel, modelOptionLabel, modelOptionName, selectableModelsByCapability, type AiConfig } from "@workbench/stores/use-config-store";
import { refreshTrial, useTrialStore } from "@workbench/stores/use-trial-store";

type ModelPickerProps = {
    id?: string;
    config: AiConfig;
    value?: string;
    onChange: (model: string) => void;
    capability?: ModelCapability;
    agent?: boolean;
    imageCount?: number;
    className?: string;
    fullWidth?: boolean;
    placeholder?: string;
    onMissingConfig?: () => void;
};

export function ModelPicker({ id, config, value, onChange, capability, agent, imageCount, className, fullWidth = false, placeholder, onMissingConfig }: ModelPickerProps) {
    const pickerId = useId();
    const mobile = useMobileWeb();
    const triggerRef = useRef<HTMLButtonElement>(null);
    const popup = useRef<HTMLDivElement>(null);
    const searchInput = useRef<HTMLInputElement>(null);
    const list = useRef<HTMLDivElement>(null);
    const [open, setOpen] = useState(false);
    const [side, setSide] = useState<"top" | "bottom">("bottom");
    const [align, setAlign] = useState<"start" | "end">("start");
    const [search, setSearch] = useState("");
    const [activeIndex, setActiveIndex] = useState(0);
    const official = useTrialStore(state => state.channels);
    const balance = useTrialStore(state => state.balance);
    const available = balance?.available;
    const options = useMemo(() => Array.from(new Set([...(config.channelMode === "local" && !capability ? [value] : []), ...selectableModelsByCapability(config, capability)].filter((model): model is string => !!model && (!agent || !isTrialModel(model) || !!officialText(model)?.tools)))), [agent, capability, config, value, official]);
    const keyword = search.toLowerCase();
    const visibleOptions = useMemo(() => keyword ? options.filter((model) => `${modelOptionName(model)} ${modelProviderLabel(config, model)}`.toLowerCase().includes(keyword)) : options, [config, keyword, options]);
    const current = value || "";
    const selected = current && options.includes(current) ? current : "";
    const pickerPlaceholder = isTrialModel(current)
        ? (config.hideTrialModels && findGroupModel(config, current)?.model ? "官方模型已隐藏，请重选" : agent && officialText(current)?.tools === false ? "模型不支持工具，请重选" : "体验不可用，请检查登录或重选")
        : placeholder || "选择模型";

    useEffect(() => {
        const closeOtherPicker = (event: Event) => {
            if ((event as CustomEvent<string>).detail !== pickerId) setOpen(false);
        };
        window.addEventListener("model-picker-open", closeOtherPicker);
        return () => window.removeEventListener("model-picker-open", closeOtherPicker);
    }, [pickerId]);

    const choose = (model: string) => {
        onChange(model);
        setOpen(false);
    };
    const moveActive = (delta: number) => {
        if (!visibleOptions.length) return;
        const next = Math.min(Math.max(activeIndex + delta, 0), visibleOptions.length - 1);
        setActiveIndex(next);
        (list.current?.children[next] as HTMLElement | undefined)?.scrollIntoView({ block: "nearest" });
    };

    return (
        <Popover
            open={open}
            onOpenChange={(nextOpen) => {
                if (nextOpen && !options.length && config.channelMode === "local") onMissingConfig?.();
                if (nextOpen) {
                    if (capability === "image" || capability === "audio" || capability === "text") void refreshTrial();
                    window.dispatchEvent(new CustomEvent("model-picker-open", { detail: pickerId }));
                    setSearch("");
                    setActiveIndex(Math.max(options.indexOf(current), 0));
                    const rect = triggerRef.current?.getBoundingClientRect();
                    if (rect) {
                        // 打开时确定方向，之后筛选不再触发翻转。
                        const spaceBelow = window.innerHeight - rect.bottom;
                        const width = Math.max(320, rect.width);
                        setSide(spaceBelow >= 360 || spaceBelow >= rect.top ? "bottom" : "top");
                        setAlign(rect.left + width > window.innerWidth - 12 && rect.right - width >= 12 ? "end" : "start");
                    }
                }
                setOpen(nextOpen);
            }}
        >
            <PopoverTrigger asChild>
                <button
                    id={id}
                    ref={triggerRef}
                    type="button"
                    className={cn(
                        "flex h-8 max-w-full items-center justify-between gap-2 rounded-md border border-input bg-transparent px-2.5 text-sm font-normal transition-colors outline-none select-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40 data-[state=open]:border-ring data-[state=open]:ring-2 data-[state=open]:ring-ring/20 dark:bg-input/30 dark:hover:bg-input/50 [&_svg]:shrink-0",
                        fullWidth ? "w-full min-w-0" : "w-fit min-w-[9rem]",
                        className,
                    )}
                    onMouseDown={(event) => event.stopPropagation()}
                    onPointerDown={(event) => event.stopPropagation()}
                    title={selected ? modelOptionLabel(config, selected) : pickerPlaceholder}
                >
                    <ModelIcon model={selected} />
                    <span className="min-w-0 flex-1 truncate text-left">{selected ? modelOptionName(selected) : current && !isTrialModel(current) ? "请先选择模型" : pickerPlaceholder}</span>
                    {isTrialModel(selected) && <span className="shrink-0 text-xs text-muted-foreground">体验{capability === "image" && imageCount ? ` ${imageCount} 点` : ""} · 余 {available ?? "—"}</span>}
                    <ChevronDownIcon className="pointer-events-none size-4 text-muted-foreground" />
                </button>
            </PopoverTrigger>
            <PopoverContent
                ref={popup}
                tabIndex={-1}
                aria-label="选择模型"
                data-canvas-no-zoom
                className="z-[1200] max-w-[calc(100vw-24px)] overflow-hidden rounded-md border bg-popover p-0 shadow-md"
                style={{ width: "max(20rem, var(--radix-popover-trigger-width))" }}
                align={align}
                side={side}
                sideOffset={6}
                avoidCollisions={false}
                onOpenAutoFocus={(event) => {
                    event.preventDefault();
                    (mobile ? popup : searchInput).current?.focus({ preventScroll: true });
                }}
                onPointerDown={(event) => event.stopPropagation()}
                onMouseDown={(event) => event.stopPropagation()}
            >
                <div className="border-b border-border/60 p-1.5">
                    <Input
                        ref={searchInput}
                        value={search}
                        onChange={(event) => {
                            setSearch(event.target.value);
                            setActiveIndex(0);
                            if (list.current) list.current.scrollTop = 0;
                        }}
                        onKeyDown={(event) => {
                            if (event.key === "ArrowDown") {
                                event.preventDefault();
                                moveActive(1);
                            } else if (event.key === "ArrowUp") {
                                event.preventDefault();
                                moveActive(-1);
                            } else if (event.key === "Enter" && visibleOptions[activeIndex]) {
                                event.preventDefault();
                                choose(visibleOptions[activeIndex]);
                            }
                        }}
                        aria-label="搜索模型或渠道"
                        placeholder="搜索模型或渠道"
                        className="h-8 border-0 bg-transparent px-2 shadow-none focus-visible:ring-0 dark:bg-transparent"
                    />
                </div>
                {(capability === "image" || capability === "audio" || capability === "text") && options.some(isTrialModel) && !config.hideTrialModels && <p className="border-b px-3 py-2 text-xs text-muted-foreground">
                    {capability === "text" ? `输入 ${balance?.inputRate ?? "—"}、输出 ${balance?.outputRate ?? "—"} token/点，合并累计。每次推理或压缩单独预留。` : capability === "audio" ? `朗读文案累计每 ${balance?.audioRate ?? "—"} token 扣 1 点，至少需 1 点可用。` : "官方体验每张 1 点。"}剩余 {available ?? "—"} 点。
                </p>}
                <div ref={list} role="listbox" aria-label="模型列表" className="thin-scrollbar max-h-[min(18rem,calc(var(--radix-popover-content-available-height)_-_5rem))] overflow-y-auto overscroll-contain p-1">
                    {visibleOptions.map((model, index) => (
                        <button
                            key={model}
                            type="button"
                            role="option"
                            aria-selected={model === current}
                            className={cn("flex w-full items-center gap-2 rounded-md px-1.5 py-1.5 text-left text-sm outline-none", index === activeIndex ? "bg-accent text-accent-foreground" : "hover:bg-accent hover:text-accent-foreground")}
                            onMouseEnter={() => setActiveIndex(index)}
                            onClick={() => choose(model)}
                        >
                            <ModelIcon model={model} />
                            <span className="min-w-0 flex-1">
                                <span className="block truncate">{modelOptionName(model)}</span>
                                {modelProviderLabel(config, model) ? <span className="block truncate text-xs text-muted-foreground">{modelProviderLabel(config, model)}</span> : null}
                                {officialText(model) && balance && <span className="block text-xs text-muted-foreground">{textTerms(officialText(model)!, balance)}</span>}
                            </span>
                            {model === current ? <CheckIcon className="size-4 shrink-0" /> : null}
                        </button>
                    ))}
                    {visibleOptions.length ? null : <div className="px-2 py-3 text-sm text-muted-foreground">{options.length ? "没有匹配的模型" : emptyModelLabel(config, capability, agent)}</div>}
                </div>
            </PopoverContent>
        </Popover>
    );
}

function emptyModelLabel(config: AiConfig, capability?: ModelCapability, agent?: boolean) {
    if (agent && !config.hideTrialModels && useTrialStore.getState().channels.some(channel => channel.groups[0]?.models[0]?.capability === "text")) return "当前官方文本模型均未开启工具调用，请联系管理员或选择自配模型。";
    if ((capability === "image" || capability === "audio" || capability === "text") && config.hideTrialModels && useTrialStore.getState().channels.length > 0) return "已隐藏官方体验模型，可在渠道设置中恢复或添加自定义渠道。";
    if ((capability === "image" || capability === "audio" || capability === "text") && !useTrialStore.getState().account) return "可添加自定义渠道，或登录云账号查看官方体验模型。";
    const label = capability ? modelCapabilityLabels[capability] : "";
    if (capability && config.models.length) return `请先在渠道里为${label}指定模型`;
    return config.models.length ? `暂无匹配的${label}模型` : "请先到配置里添加渠道和模型";
}

function textTerms(model: NonNullable<ReturnType<typeof officialText>>, balance: { inputRate: number; outputRate: number }) {
    const input = BigInt(balance.inputRate), output = BigInt(balance.outputRate);
    const reserve = (BigInt(model.maxInput) * output + BigInt(model.maxOutput) * input + input * output - BigInt(1)) / (input * output);
    return [`预留 ${reserve} 点`, model.tools && "工具调用", model.vision && "识图"].filter(Boolean).join(" · ");
}

function modelProviderLabel(config: AiConfig, model: string) {
    const found = findGroupModel(config, model);
    if (!found) return "";
    return isTrialModel(model) ? `${found.channel.name} · ${found.group.name}` : found.channel.name;
}
