import { ArrowRight, ArrowUpRight, Check, Film, ImagePlus, LoaderCircle, LocateFixed, Lock, PenTool, ShoppingBag, Sparkles, Upload, UserRound, X } from "lucide-react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@infinite-canvas/plugin-sdk/ui/tooltip";

import { CanvasNodeType, type CanvasNodeData, type NodeTemplateStep } from "@infinite-canvas/shared/canvas/schema/canvas";
import { BUILTIN_SCENE_TEMPLATES, type CanvasSceneTemplate, type SceneTemplateCategory } from "@infinite-canvas/shared/canvas/templates";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { useCanvasProjects, useCanvasStore, type CanvasProject } from "@workbench/stores/canvas/use-canvas-store";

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

const EMPTY_TEMPLATE_ACCENT: Record<SceneTemplateCategory, { bg: string; color: string }> = {
    "电商视觉": { bg: "rgba(245, 158, 11, 0.14)", color: "#d97706" },
    "短片分镜": { bg: "rgba(14, 165, 233, 0.14)", color: "#0284c7" },
    "角色设计": { bg: "rgba(139, 92, 246, 0.14)", color: "#7c3aed" },
    "社媒图文": { bg: "rgba(244, 63, 94, 0.14)", color: "#e11d48" },
    "创意涂鸦": { bg: "rgba(16, 185, 129, 0.14)", color: "#059669" },
};

function EmptyTemplateIcon({ category }: { category: SceneTemplateCategory }) {
    if (category === "电商视觉") return <ShoppingBag className="size-4" />;
    if (category === "短片分镜") return <Film className="size-4" />;
    if (category === "角色设计") return <UserRound className="size-4" />;
    if (category === "创意涂鸦") return <PenTool className="size-4" />;
    return <Sparkles className="size-4" />;
}

/** 空白画布居中欢迎引导：5 套场景模板 + 1 张上传素材入口构成对称 3×2 轻浮玻璃网格，外层不阻挡双击画布新建节点。 */
export function CanvasEmptyTemplates({
    onApplyTemplate,
    onUploadMedia,
}: {
    onApplyTemplate: (template: CanvasSceneTemplate | CanvasProject) => void;
    onUploadMedia: () => void;
}) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const templates = useCanvasProjects(true);
    const deleting = useCanvasStore(state => state.projectDeletions);

    return (
        <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center px-4 pb-24 pt-14">
            <div className="thin-scrollbar pointer-events-auto max-h-full w-full max-w-[780px] overflow-y-auto p-1" data-canvas-no-zoom>
                <div className="mb-5 text-center" style={{ color: theme.node.text }}>
                    <h2 className="text-lg font-semibold tracking-tight">从空白画布开始创作</h2>
                    <p className="mt-1 text-xs opacity-55">双击画布任意位置或直接拖入图片，也可选择引导式场景模板一步步出片</p>
                </div>

                {templates.length > 0 && <div className="thin-scrollbar mb-3 flex items-center gap-2 overflow-x-auto pb-1 text-sm" style={{ color: theme.node.text }}>
                    <span className="shrink-0 text-xs opacity-65">我的模板</span>
                    {templates.map(template => <button key={template.id} type="button" disabled={!!deleting[template.id]}
                        className="max-w-52 shrink-0 truncate rounded-lg px-3 py-2 hover:bg-black/5 disabled:opacity-40 dark:hover:bg-white/10"
                        title={template.title} onClick={() => onApplyTemplate(template)}>{template.title}</button>)}
                </div>}
                <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                    {BUILTIN_SCENE_TEMPLATES.map((template) => {
                        const accent = EMPTY_TEMPLATE_ACCENT[template.category];
                        return (
                            <button
                                key={template.id}
                                type="button"
                                onClick={() => onApplyTemplate(template)}
                                className="group flex flex-col rounded-2xl border p-3.5 text-left backdrop-blur-md transition-all duration-200 hover:-translate-y-0.5 hover:shadow-[0_10px_24px_-10px_rgba(0,0,0,0.16)]"
                                style={{
                                    background: `color-mix(in srgb, ${theme.toolbar.panel} 88%, transparent)`,
                                    borderColor: theme.toolbar.border,
                                    color: theme.node.text,
                                }}
                            >
                                <div className="flex items-center justify-between gap-2">
                                    <span
                                        className="grid size-8 shrink-0 place-items-center rounded-xl"
                                        style={{ background: accent.bg, color: accent.color }}
                                    >
                                        <EmptyTemplateIcon category={template.category} />
                                    </span>
                                    <div className="flex items-center gap-1 text-[11px] opacity-60">
                                        <span>{`${template.nodes.length} 步引导`}</span>
                                        <ArrowUpRight className="size-3.5 opacity-0 transition-opacity group-hover:opacity-100" />
                                    </div>
                                </div>
                                <div className="mt-2.5 truncate text-[13.5px] font-semibold leading-snug">{template.title}</div>
                                <p className="mt-1 line-clamp-2 text-[11.5px] leading-4.5 opacity-60">{template.summary}</p>
                            </button>
                        );
                    })}

                    <button
                        type="button"
                        onClick={onUploadMedia}
                        className="group flex flex-col justify-between rounded-2xl border border-dashed p-3.5 text-left backdrop-blur-xs transition-all duration-200 hover:-translate-y-0.5 hover:bg-black/[0.03] dark:hover:bg-white/[0.05]"
                        style={{
                            borderColor: theme.node.stroke,
                            color: theme.node.text,
                        }}
                    >
                        <div className="flex items-center justify-between gap-2">
                            <span
                                className="grid size-8 shrink-0 place-items-center rounded-xl border border-dashed opacity-70 transition group-hover:opacity-100"
                                style={{ borderColor: theme.node.stroke }}
                            >
                                <ImagePlus className="size-4" />
                            </span>
                            <ArrowUpRight className="size-3.5 opacity-0 transition-opacity group-hover:opacity-70" />
                        </div>
                        <div className="mt-2.5">
                            <div className="text-[13.5px] font-semibold leading-snug">上传素材自由开始</div>
                            <p className="mt-1 text-[11.5px] leading-4.5 opacity-60">导入图片、视频或音频，或随时双击空白处新建节点</p>
                        </div>
                    </button>
                </div>
            </div>
        </div>
    );
}
