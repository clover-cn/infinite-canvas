import { ArrowRight, CheckCircle2, LoaderCircle, LocateFixed, Lock, Sparkles, Upload, X } from "lucide-react";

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

/** 画布场景模板顶部极简分步引导条：支持按序解锁、人工确认进入下一步与随时退出自由编辑。 */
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

    return (
        <div
            data-canvas-no-zoom
            className="pointer-events-auto absolute left-1/2 top-14 z-[75] w-[min(860px,calc(100%-24px))] -translate-x-1/2 rounded-2xl border px-3.5 py-2.5 shadow-lg backdrop-blur-md"
            style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
        >
            <div className="flex items-center gap-2">
                <span className="hidden shrink-0 text-xs font-semibold opacity-65 sm:inline">{title}</span>
                <div className="thin-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-0.5">
                    {steps.map((item, index) => {
                        const isActive = index === activeIndex;
                        const isLocked = index > activeIndex;
                        return (
                            <div key={item.node.id} className="flex shrink-0 items-center gap-1">
                                {index > 0 ? <span className="text-[11px] opacity-35">→</span> : null}
                                <button
                                    type="button"
                                    disabled={isLocked}
                                    onClick={() => onSelectStep(index)}
                                    className="inline-flex h-6 items-center gap-1 rounded-full px-2 text-xs font-medium transition hover:bg-black/5 disabled:cursor-not-allowed disabled:opacity-45 dark:hover:bg-white/10"
                                    style={isActive ? { background: theme.toolbar.activeBg, color: theme.toolbar.activeText } : undefined}
                                    title={isLocked ? `需先完成第 ${current.step.order} 步` : `定位到第 ${item.step.order} 步：${item.step.label}`}
                                >
                                    {isLocked ? (
                                        <Lock className="size-3 opacity-70" />
                                    ) : item.loading ? (
                                        <LoaderCircle className="size-3 animate-spin" style={{ color: theme.node.activeStroke }} />
                                    ) : item.completed ? (
                                        <CheckCircle2 className="size-3 text-emerald-500" />
                                    ) : (
                                        <span className="grid size-3.5 place-items-center rounded-full border border-current text-[10px] leading-none">{item.step.order}</span>
                                    )}
                                    <span className="max-w-28 truncate">{item.step.label}</span>
                                </button>
                            </div>
                        );
                    })}
                </div>
                <button
                    type="button"
                    className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-xs opacity-65 transition hover:bg-black/5 hover:opacity-100 dark:hover:bg-white/10"
                    onClick={() => onExitGuide(false)}
                    title="退出分步引导，解锁全部节点自由编辑"
                >
                    <X className="size-3.5" />
                    <span className="hidden sm:inline">退出引导</span>
                </button>
            </div>

            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t pt-2" style={{ borderColor: theme.toolbar.border }}>
                <div className="flex min-w-0 flex-1 items-center gap-1.5 text-xs">
                    {current.loading ? (
                        <>
                            <LoaderCircle className="size-3.5 shrink-0 animate-spin" style={{ color: theme.node.activeStroke }} />
                            <span className="truncate opacity-80">{`正在执行第 ${current.step.order} 步「${current.step.label}」…完成后可检查结果再继续`}</span>
                        </>
                    ) : canAdvance ? (
                        <>
                            <CheckCircle2 className="size-3.5 shrink-0 text-emerald-500" />
                            <span className="truncate font-medium">
                                {isLast
                                    ? "全部步骤已完成！可预览效果或点击右侧结束引导，进入自由编辑"
                                    : `第 ${current.step.order} 步已完成！可预览或重新生成，满意后进入「${nextStep?.step.label}」`}
                            </span>
                        </>
                    ) : (
                        <span className="truncate opacity-80">{`第 ${current.step.order}/${steps.length} 步：${current.step.hint}`}</span>
                    )}
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                    <button
                        type="button"
                        className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-xs font-medium opacity-75 transition hover:bg-black/5 hover:opacity-100 dark:hover:bg-white/10"
                        onClick={onFocusCurrent}
                    >
                        <LocateFixed className="size-3.5" />
                        <span>定位当前步</span>
                    </button>

                    {showUploadShortcut ? (
                        <button
                            type="button"
                            className="inline-flex h-7 items-center gap-1 rounded-lg px-2.5 text-xs font-medium transition hover:bg-black/5 dark:hover:bg-white/10"
                            style={{ color: theme.node.activeStroke }}
                            onClick={onUploadCurrent}
                        >
                            <Upload className="size-3.5" />
                            <span>上传图片</span>
                        </button>
                    ) : null}

                    {!isLast && canSkip ? (
                        <button
                            type="button"
                            className="inline-flex h-7 items-center gap-1 rounded-lg px-2.5 text-xs font-medium opacity-75 transition hover:bg-black/5 hover:opacity-100 dark:hover:bg-white/10"
                            onClick={onNextStep}
                        >
                            <span>跳过此步</span>
                            <ArrowRight className="size-3.5" />
                        </button>
                    ) : null}

                    {!isLast && canAdvance ? (
                        <button
                            type="button"
                            className="inline-flex h-7 items-center gap-1.5 rounded-lg px-3 text-xs font-semibold text-white shadow-sm transition hover:brightness-110 active:scale-[0.98]"
                            style={{ background: theme.node.activeStroke }}
                            onClick={onNextStep}
                        >
                            <span>进入下一步</span>
                            <ArrowRight className="size-3.5" />
                        </button>
                    ) : null}

                    {isLast && (canAdvance || canSkip) ? (
                        <button
                            type="button"
                            className="inline-flex h-7 items-center gap-1.5 rounded-lg px-3 text-xs font-semibold transition active:scale-[0.98]"
                            style={canAdvance
                                ? { background: theme.node.activeStroke, color: "#ffffff" }
                                : { background: theme.toolbar.activeBg, color: theme.node.text }}
                            onClick={() => onExitGuide(true)}
                        >
                            <Sparkles className="size-3.5" />
                            <span>{canAdvance ? "完成引导，自由编辑" : "跳过并自由编辑"}</span>
                        </button>
                    ) : null}
                </div>
            </div>
        </div>
    );
}
