import { ArrowRight, Check, LoaderCircle, LocateFixed, Lock, Sparkles, Upload, X } from "lucide-react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@infinite-canvas/plugin-sdk/ui/tooltip";

import { CanvasNodeType, type CanvasNodeData, type NodeTemplateStep } from "@infinite-canvas/shared/canvas/schema/canvas";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { useThemeStore } from "@workbench/stores/use-theme-store";

export type GuidedCanvasStep = {
    node: CanvasNodeData;
    step: NodeTemplateStep;
    completed: boolean;
    loading: boolean;
};

type CanvasTemplateGuideBarProps = {
    title: string;
    steps: readonly GuidedCanvasStep[];
    activeIndex: number;
    onSelectStep: (index: number) => void;
    onFocusCurrent: () => void;
    onUploadCurrent: () => void;
    onNextStep: () => void;
    onExitGuide: (completedAll?: boolean) => void;
};

/** 画布场景模板顶部紧凑分步引导条：采用“展开当前步 + 节点进度轨”设计，彻底避免横向溢出与滚动条。 */
export function CanvasTemplateGuideBar({
    title,
    steps,
    activeIndex,
    onSelectStep,
    onFocusCurrent,
    onUploadCurrent,
    onNextStep,
    onExitGuide,
}: CanvasTemplateGuideBarProps) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const current = steps[activeIndex];
    if (!current) return null;

    const isLast = activeIndex >= steps.length - 1;
    const canAdvance = current.completed;
    const canSkip = !current.completed && !current.loading && Boolean(current.step.optional);
    const showUploadShortcut = current.step.role === "input" && current.node.type === CanvasNodeType.Image && !current.completed;
    const nextStep = !isLast ? steps[activeIndex + 1] : null;
    const progressPercent = Math.round(((activeIndex + (canAdvance ? 1 : 0.35)) / Math.max(1, steps.length)) * 100);

    return (
        <TooltipProvider delayDuration={180} skipDelayDuration={0}>
            <div
                data-canvas-no-zoom
                className="pointer-events-auto absolute left-1/2 top-14 z-[75] w-[min(660px,calc(100%-24px))] -translate-x-1/2 overflow-hidden rounded-2xl border backdrop-blur-xl transition-shadow"
                style={{
                    background: `color-mix(in srgb, ${theme.toolbar.panel} 92%, transparent)`,
                    borderColor: theme.toolbar.border,
                    color: theme.node.text,
                    boxShadow: "0 12px 32px -12px rgba(0, 0, 0, 0.16), 0 2px 6px -2px rgba(0, 0, 0, 0.06)",
                }}
                onMouseDown={(event) => event.stopPropagation()}
                onPointerDown={(event) => event.stopPropagation()}
            >
                {/* 顶部 2px 进度细轨 */}
                <div className="h-[2px] w-full" style={{ background: `color-mix(in srgb, ${theme.node.stroke} 50%, transparent)` }}>
                    <div
                        className="h-full transition-all duration-300 ease-out"
                        style={{ width: `${Math.min(100, progressPercent)}%`, background: canAdvance ? "#10b981" : theme.node.activeStroke }}
                    />
                </div>

                <div className="px-4 py-2.5">
                    {/* 第一行：模板名 + 零溢出紧凑步骤进度轨 + 退出引导 */}
                    <div className="flex items-center justify-between gap-3">
                        <div className="flex min-w-0 items-center gap-2.5">
                            <span className="hidden max-w-36 truncate text-xs font-semibold opacity-65 sm:inline">{title}</span>
                            <span className="hidden h-3 w-px opacity-25 sm:inline-block" style={{ background: theme.node.text }} />

                            <div className="flex items-center gap-1" role="list" aria-label="引导步骤进度">
                                {steps.map((item, index) => {
                                    const isActive = index === activeIndex;
                                    const isLocked = index > activeIndex;
                                    const isDone = item.completed && !isActive;

                                    const trigger = isActive ? (
                                        <button
                                            type="button"
                                            onClick={onFocusCurrent}
                                            className="inline-flex h-6 max-w-[200px] items-center gap-1.5 rounded-full px-2.5 text-xs font-semibold transition sm:max-w-[240px]"
                                            style={{
                                                background: `color-mix(in srgb, ${theme.node.activeStroke} 14%, transparent)`,
                                                color: theme.node.activeStroke,
                                            }}
                                        >
                                            {item.loading ? (
                                                <LoaderCircle className="size-3 shrink-0 animate-spin" />
                                            ) : item.completed ? (
                                                <Check className="size-3 shrink-0 text-emerald-500" />
                                            ) : (
                                                <span
                                                    className="grid size-4 shrink-0 place-items-center rounded-full text-[10px] font-bold text-white"
                                                    style={{ background: theme.node.activeStroke }}
                                                >
                                                    {item.step.order}
                                                </span>
                                            )}
                                            <span className="truncate">{item.step.label}</span>
                                        </button>
                                    ) : (
                                        <button
                                            type="button"
                                            disabled={isLocked}
                                            aria-label={`第 ${item.step.order} 步：${item.step.label}`}
                                            onClick={() => onSelectStep(index)}
                                            className="grid size-6 shrink-0 place-items-center rounded-full text-[11px] font-medium transition hover:bg-black/5 disabled:cursor-not-allowed dark:hover:bg-white/10"
                                            style={{
                                                background: isDone ? "rgba(16, 185, 129, 0.14)" : undefined,
                                                color: isDone ? "#10b981" : theme.node.muted,
                                                opacity: isLocked ? 0.45 : 1,
                                            }}
                                        >
                                            {isDone ? <Check className="size-3" /> : isLocked ? <Lock className="size-2.5" /> : item.step.order}
                                        </button>
                                    );

                                    return (
                                        <div key={item.node.id} className="flex items-center gap-1" role="listitem">
                                            {index > 0 ? (
                                                <span
                                                    className="h-px w-2.5 rounded-full transition-colors"
                                                    style={{
                                                        background: index <= activeIndex ? theme.node.activeStroke : theme.node.stroke,
                                                        opacity: index <= activeIndex ? 0.55 : 0.65,
                                                    }}
                                                />
                                            ) : null}
                                            <Tooltip>
                                                <TooltipTrigger asChild>{trigger}</TooltipTrigger>
                                                <TooltipContent side="bottom" className="z-[1100]">
                                                    {`第 ${item.step.order} 步 · ${item.step.label}${isLocked ? "（待解锁）" : item.completed ? "（已完成）" : ""}`}
                                                </TooltipContent>
                                            </Tooltip>
                                        </div>
                                    );
                                })}
                            </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1">
                            <span className="hidden text-[11px] tabular-nums opacity-45 sm:inline">{`${activeIndex + 1}/${steps.length}`}</span>
                            <Tooltip>
                                <TooltipTrigger asChild>
                                    <button
                                        type="button"
                                        aria-label="定位当前步骤"
                                        className="grid size-7 place-items-center rounded-lg opacity-65 transition hover:bg-black/5 hover:opacity-100 dark:hover:bg-white/10"
                                        onClick={onFocusCurrent}
                                    >
                                        <LocateFixed className="size-3.5" />
                                    </button>
                                </TooltipTrigger>
                                <TooltipContent side="bottom" className="z-[1100]">定位当前步骤</TooltipContent>
                            </Tooltip>
                            <button
                                type="button"
                                className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-xs opacity-60 transition hover:bg-black/5 hover:opacity-100 dark:hover:bg-white/10"
                                onClick={() => onExitGuide(false)}
                                title="退出引导并解锁全部节点"
                            >
                                <X className="size-3.5" />
                                <span className="hidden sm:inline">退出</span>
                            </button>
                        </div>
                    </div>

                    {/* 第二行：精简指引语 + 明确主次的操作按钮 */}
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2.5">
                        <div className="flex min-w-0 flex-1 items-center gap-2 text-xs leading-5">
                            {current.loading ? (
                                <>
                                    <LoaderCircle className="size-3.5 shrink-0 animate-spin" style={{ color: theme.node.activeStroke }} />
                                    <span className="truncate opacity-80">{`正在生成「${current.step.label}」…完成后可检查结果再继续`}</span>
                                </>
                            ) : canAdvance ? (
                                <>
                                    <span className="grid size-4 shrink-0 place-items-center rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
                                        <Check className="size-2.5" />
                                    </span>
                                    <span className="truncate font-medium">
                                        {isLast
                                            ? "全部步骤已完成，可以结束引导进入自由编辑"
                                            : `本步已完成，检查满意后可进入「${nextStep?.step.label}」`}
                                    </span>
                                </>
                            ) : (
                                <span className="truncate opacity-75">{current.step.hint}</span>
                            )}
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                            {showUploadShortcut ? (
                                <button
                                    type="button"
                                    className="inline-flex h-7 items-center gap-1.5 rounded-full px-3 text-xs font-semibold text-white shadow-xs transition hover:brightness-110 active:scale-[0.98]"
                                    style={{ background: theme.node.activeStroke }}
                                    onClick={onUploadCurrent}
                                >
                                    <Upload className="size-3.5" />
                                    <span>上传图片</span>
                                </button>
                            ) : null}

                            {!isLast && canSkip ? (
                                <button
                                    type="button"
                                    className="inline-flex h-7 items-center gap-1 rounded-full border px-2.5 text-xs font-medium opacity-80 transition hover:bg-black/5 hover:opacity-100 dark:hover:bg-white/10"
                                    style={{ borderColor: theme.toolbar.border }}
                                    onClick={onNextStep}
                                >
                                    <span>跳过</span>
                                    <ArrowRight className="size-3" />
                                </button>
                            ) : null}

                            {!isLast && canAdvance ? (
                                <button
                                    type="button"
                                    className="group/next inline-flex h-7 items-center gap-1.5 rounded-full px-3.5 text-xs font-semibold text-white shadow-xs transition hover:brightness-110 active:scale-[0.98]"
                                    style={{ background: theme.node.activeStroke }}
                                    onClick={onNextStep}
                                >
                                    <span>进入下一步</span>
                                    <ArrowRight className="size-3.5 transition-transform group-hover/next:translate-x-0.5" />
                                </button>
                            ) : null}

                            {isLast && (canAdvance || canSkip) ? (
                                <button
                                    type="button"
                                    className="inline-flex h-7 items-center gap-1.5 rounded-full px-3.5 text-xs font-semibold transition active:scale-[0.98]"
                                    style={canAdvance
                                        ? { background: theme.node.activeStroke, color: "#ffffff" }
                                        : { border: `1px solid ${theme.toolbar.border}`, color: theme.node.text }}
                                    onClick={() => onExitGuide(true)}
                                >
                                    <Sparkles className="size-3.5" />
                                    <span>{canAdvance ? "完成并自由编辑" : "跳过并自由编辑"}</span>
                                </button>
                            ) : null}
                        </div>
                    </div>
                </div>
            </div>
        </TooltipProvider>
    );
}
