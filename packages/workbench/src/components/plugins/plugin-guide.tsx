import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { ArrowRight, Puzzle, Sparkles, X } from "lucide-react";
import type { ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Popover, PopoverAnchor, PopoverContent } from "@infinite-canvas/plugin-sdk/ui/popover";
import { cn } from "@infinite-canvas/plugin-sdk/ui/utils";
import { canUseCanvas } from "@workbench/services/workbench-device";
import { useCanvasStore } from "@workbench/stores/canvas/use-canvas-store";
import { useConfigStore } from "@workbench/stores/use-config-store";
import { usePluginGuideStore, type PluginGuideTarget } from "@workbench/stores/use-plugin-guide-store";
import { usePluginStore } from "@workbench/stores/use-plugin-store";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { canvasThemes } from "@workbench/lib/canvas-theme";

const GUIDE_SPRING = { type: "spring", stiffness: 360, damping: 28, mass: 0.75 } as const;
const REDUCED_TRANSITION = { duration: 0.14 } as const;

/** 8px 绿色呼吸脉冲指示点（符合移动端最小图标尺寸规范），用于吸引视线到目标入口。 */
export function GuidePulseDot({ className }: { className?: string }) {
    return (
        <span aria-hidden className={cn("relative inline-flex size-2 shrink-0", className)}>
            <span className="absolute inline-flex size-full rounded-full bg-emerald-400/75 motion-safe:animate-ping" />
            <span className="relative inline-flex size-2 rounded-full bg-emerald-500" />
        </span>
    );
}

function GuideSparkleIcon({ className, color }: { className?: string; color?: string }) {
    const reduced = useReducedMotion();
    return (
        <motion.span
            aria-hidden
            className="inline-flex shrink-0"
            animate={reduced ? undefined : { scale: [1, 1.14, 1], rotate: [0, 8, -4, 0] }}
            transition={reduced ? undefined : { duration: 3.2, repeat: Infinity, repeatDelay: 1.4, ease: "easeInOut" }}
        >
            <Sparkles className={cn("size-3.5 shrink-0", className)} style={color ? { color } : undefined} />
        </motion.span>
    );
}

type GuideBubblePopoverProps = {
    open: boolean;
    side: "right" | "bottom";
    align?: "start" | "center" | "end";
    badge: string;
    title: string;
    description: string;
    actionLabel: string;
    dismissLabel?: string;
    onAction: () => void;
    onDismiss: () => void;
    children: ReactNode;
};

/** 通用非阻断动效锚点引导气泡，兼容浅深主题与自定义主题，可用于插件发现或任意新装插件打开定位。 */
export function GuideBubblePopover({
    open,
    side,
    align = "start",
    badge,
    title,
    description,
    actionLabel,
    dismissLabel = "暂不需要",
    onAction,
    onDismiss,
    children,
}: GuideBubblePopoverProps) {
    const reduced = useReducedMotion();
    const initialOffset = side === "right" ? { x: -10, y: 0 } : { x: 0, y: -8 };

    return (
        <Popover open={open} modal={false}>
            <PopoverAnchor asChild>{children}</PopoverAnchor>
            <PopoverContent
                side={side}
                align={align}
                sideOffset={10}
                collisionPadding={12}
                onOpenAutoFocus={(event) => event.preventDefault()}
                onPointerDownOutside={(event) => event.preventDefault()}
                onFocusOutside={(event) => event.preventDefault()}
                onEscapeKeyDown={onDismiss}
                className="z-50 w-72 border-0 bg-transparent p-0 shadow-none data-[state=closed]:animate-none data-[state=open]:animate-none"
            >
                <motion.div
                    initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.96, ...initialOffset }}
                    animate={reduced ? { opacity: 1 } : { opacity: 1, scale: 1, x: 0, y: 0 }}
                    transition={reduced ? REDUCED_TRANSITION : GUIDE_SPRING}
                    className="rounded-xl border border-border bg-popover p-3.5 text-popover-foreground shadow-lg"
                >
                    <div className="flex items-start justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-primary">
                            <GuideSparkleIcon />
                            <span>{badge}</span>
                        </span>
                        <button
                            type="button"
                            onClick={onDismiss}
                            aria-label="关闭引导"
                            className="-mr-1 -mt-1 grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-muted-foreground transition hover:bg-accent hover:text-accent-foreground"
                        >
                            <X className="size-3.5" aria-hidden />
                        </button>
                    </div>
                    <p className="mt-1.5 text-sm font-semibold leading-5">{title}</p>
                    <p className="mt-1 text-xs leading-5 text-muted-foreground">{description}</p>
                    <div className="mt-3 flex items-center justify-end gap-1.5">
                        <Button type="button" variant="ghost" size="xs" onClick={onDismiss}>
                            {dismissLabel}
                        </Button>
                        <Button type="button" size="xs" className="group/guide-cta" onClick={onAction}>
                            {actionLabel}
                            <ArrowRight className="size-3 transition-transform group-hover/guide-cta:translate-x-0.5" aria-hidden />
                        </Button>
                    </div>
                </motion.div>
            </PopoverContent>
        </Popover>
    );
}

/** 根据新装插件的贡献点类型生成统一文案与动作标签，供弹窗引导条、导航气泡与浮条复用。 */
export function describePluginLaunchTarget(target: PluginGuideTarget) {
    if (target.kind === "page") {
        return {
            title: `「${target.pageTitle}」已安装就绪`,
            modalDescription: "已添加到主导航，可直接点右侧按钮打开，或留在此处继续安装其他插件。",
            floatingDescription: "已添加到导航菜单，点击右侧按钮即可立即打开体验。",
            actionLabel: "立即打开",
        };
    }
    if (target.kind === "appearance") {
        return {
            title: `「${target.pluginName}」已安装就绪`,
            modalDescription: "该插件已扩展主题或布局选项，可立即前往「外观」页签体验。",
            floatingDescription: "可在设置的「外观」页签中切换体验。",
            actionLabel: "前往外观",
        };
    }
    if (target.kind === "settings") {
        return {
            title: `「${target.pluginName}」已安装就绪`,
            modalDescription: `点击右侧按钮可直接打开「${target.tabTitle}」配置并使用。`,
            floatingDescription: `可在插件详情的「${target.tabTitle}」页签中打开使用。`,
            actionLabel: "打开插件设置",
        };
    }
    if (target.kind === "canvas") {
        return {
            title: `「${target.pluginName}」已加入画布扩展`,
            modalDescription: canUseCanvas()
                ? "已加入画布底栏扩展菜单或节点工具，进入画布即可体验。"
                : "该插件用于画布场景，手机端暂未开放画布，可在平板或桌面端画布中使用。",
            floatingDescription: "进入任意画布后，在底部工具栏点击扩展图标即可使用。",
            actionLabel: canUseCanvas() ? "去画布体验" : "我知道了",
        };
    }
    return {
        title: `「${target.pluginName}」已安装生效`,
        modalDescription: "插件已在后台生效，可随时在插件详情中查看使用说明。",
        floatingDescription: "插件已在后台生效，随时可在插件页查看说明。",
        actionLabel: "我知道了",
    };
}

/** 窄屏或画布型插件在主界面使用的底部悬浮动效引导条，不依赖被折叠在抽屉里的锚点。 */
export function PluginGuideFloatingBar({ visible }: { visible: boolean }) {
    const navigate = useNavigate();
    const reduced = useReducedMotion();
    const discoverStep = usePluginGuideStore((state) => state.discoverStep);
    const launchTarget = usePluginGuideStore((state) => state.launchTarget);
    const openPluginsEntry = usePluginGuideStore((state) => state.openPluginsEntry);
    const dismissDiscover = usePluginGuideStore((state) => state.dismissDiscover);
    const clearLaunchTarget = usePluginGuideStore((state) => state.clearLaunchTarget);
    const isConfigOpen = useConfigStore((state) => state.isConfigOpen);

    const showPageOpen = Boolean(visible && !isConfigOpen && launchTarget?.kind === "page");
    const showCanvasOpen = Boolean(visible && !isConfigOpen && launchTarget?.kind === "canvas" && canUseCanvas());
    const showDiscover = Boolean(visible && !isConfigOpen && !showPageOpen && !showCanvasOpen && discoverStep === "discover");
    const active = showPageOpen || showCanvasOpen || showDiscover;

    const openCanvasTarget = () => {
        const recent = useCanvasStore.getState().projects.find((item) => !item.sceneTemplate);
        navigate(recent ? `/canvas/${encodeURIComponent(recent.id)}` : "/canvas?mode=new");
    };

    const launchCopy = launchTarget ? describePluginLaunchTarget(launchTarget) : null;
    const handleDismiss = showDiscover ? dismissDiscover : clearLaunchTarget;

    return (
        <AnimatePresence>
            {active ? (
                <motion.div
                    key={showDiscover ? "discover" : `launch:${launchTarget?.pluginId}`}
                    role="region"
                    aria-label="插件使用引导"
                    initial={reduced ? { opacity: 0 } : { opacity: 0, y: 18, scale: 0.97 }}
                    animate={reduced ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
                    exit={reduced ? { opacity: 0 } : { opacity: 0, y: 12, scale: 0.97 }}
                    transition={reduced ? REDUCED_TRANSITION : GUIDE_SPRING}
                    className="fixed bottom-[max(1rem,env(safe-area-inset-bottom))] left-1/2 z-50 w-[min(420px,calc(100vw-24px))] -translate-x-1/2 rounded-2xl border border-border bg-popover/95 p-3.5 text-popover-foreground shadow-xl backdrop-blur-xl"
                >
                    <div className="flex items-start gap-3">
                        <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
                            {showDiscover ? <Puzzle className="size-4" aria-hidden /> : <GuideSparkleIcon className="size-4" />}
                        </span>
                        <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between gap-2">
                                <span className="text-xs font-medium text-primary">
                                    {showDiscover ? "发现插件" : "新插件已就绪"}
                                </span>
                                <button
                                    type="button"
                                    onClick={handleDismiss}
                                    aria-label="关闭引导"
                                    className="-mr-1 -mt-1 grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-muted-foreground transition hover:bg-accent hover:text-accent-foreground"
                                >
                                    <X className="size-3.5" aria-hidden />
                                </button>
                            </div>
                            <p className="mt-0.5 text-sm font-semibold leading-5">
                                {showDiscover ? "按需开启插件，解锁更多创作玩法" : launchCopy!.title}
                            </p>
                            <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
                                {showDiscover
                                    ? "绘本、表情包工厂、全景图等扩展都放在插件页里，开启后即可直接使用。"
                                    : launchCopy!.floatingDescription}
                            </p>
                            <div className="mt-2.5 flex items-center justify-end gap-1.5">
                                <Button type="button" variant="ghost" size="xs" onClick={handleDismiss}>
                                    {showDiscover ? "暂不需要" : "知道了"}
                                </Button>
                                {showDiscover ? (
                                    <Button type="button" size="xs" className="group/guide-cta" onClick={() => openPluginsEntry("install")}>
                                        去看看插件
                                        <ArrowRight className="size-3 transition-transform group-hover/guide-cta:translate-x-0.5" aria-hidden />
                                    </Button>
                                ) : showPageOpen && launchTarget?.kind === "page" ? (
                                    <Button
                                        type="button"
                                        size="xs"
                                        className="group/guide-cta"
                                        onClick={() => {
                                            clearLaunchTarget();
                                            navigate(launchTarget.to);
                                        }}
                                    >
                                        {launchCopy!.actionLabel}
                                        <ArrowRight className="size-3 transition-transform group-hover/guide-cta:translate-x-0.5" aria-hidden />
                                    </Button>
                                ) : (
                                    <Button type="button" size="xs" className="group/guide-cta" onClick={openCanvasTarget}>
                                        {launchCopy!.actionLabel}
                                        <ArrowRight className="size-3 transition-transform group-hover/guide-cta:translate-x-0.5" aria-hidden />
                                    </Button>
                                )}
                            </div>
                        </div>
                    </div>
                </motion.div>
            ) : null}
        </AnimatePresence>
    );
}

type PluginOpenGuideBannerProps = {
    currentTab: string;
    onSwitchToInstall: () => void;
    onOpenPluginSettings: (pluginId: string, entryId: string) => void;
};

/** 插件设置页顶部通用引导条：支持首次安装提示，以及后续每次安装新插件后的一键打开定位。 */
export function PluginOpenGuideBanner({
    currentTab,
    onSwitchToInstall,
    onOpenPluginSettings,
}: PluginOpenGuideBannerProps) {
    const navigate = useNavigate();
    const reduced = useReducedMotion();
    const discoverStep = usePluginGuideStore((state) => state.discoverStep);
    const launchTarget = usePluginGuideStore((state) => state.launchTarget);
    const dismissDiscover = usePluginGuideStore((state) => state.dismissDiscover);
    const clearLaunchTarget = usePluginGuideStore((state) => state.clearLaunchTarget);
    const plugins = usePluginStore((state) => state.plugins);

    const handleLaunchAction = (item: PluginGuideTarget) => {
        if (item.kind === "page") {
            clearLaunchTarget();
            useConfigStore.getState().setConfigDialogOpen(false);
            navigate(item.to);
            return;
        }
        if (item.kind === "appearance") {
            clearLaunchTarget();
            useConfigStore.setState({ configSelection: { tab: "builtin:appearance" } });
            return;
        }
        if (item.kind === "settings") {
            clearLaunchTarget();
            onOpenPluginSettings(item.pluginId, item.entryId);
            return;
        }
        if (item.kind === "canvas") {
            if (!canUseCanvas()) {
                clearLaunchTarget();
                return;
            }
            useConfigStore.getState().setConfigDialogOpen(false);
            const recent = useCanvasStore.getState().projects.find((project) => !project.sceneTemplate);
            navigate(recent ? `/canvas/${encodeURIComponent(recent.id)}` : "/canvas?mode=new");
            return;
        }
        clearLaunchTarget();
    };

    const showLaunch = Boolean(launchTarget);
    const showEnable = !showLaunch && discoverStep === "enable";
    const empty = plugins.length === 0;
    const launchCopy = launchTarget ? describePluginLaunchTarget(launchTarget) : null;

    return (
        <AnimatePresence mode="wait">
            {showLaunch && launchTarget && launchCopy ? (
                <motion.div
                    key={`launch:${launchTarget.pluginId}`}
                    initial={reduced ? { opacity: 0 } : { opacity: 0, y: -8, scale: 0.985 }}
                    animate={reduced ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
                    exit={reduced ? { opacity: 0 } : { opacity: 0, y: -6, scale: 0.985 }}
                    transition={reduced ? REDUCED_TRANSITION : GUIDE_SPRING}
                    className="flex flex-col gap-2.5 rounded-xl border border-primary/25 bg-primary/[0.06] px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3 sm:px-4 sm:py-3"
                >
                    <div className="flex min-w-0 items-start gap-2 sm:flex-1 sm:gap-2.5">
                        <GuideSparkleIcon className="mt-0.5 size-4 text-primary" />
                        <div className="min-w-0 flex-1">
                            <p className="m-0 text-sm font-semibold leading-5">{launchCopy.title}</p>
                            <p className="m-0 mt-0.5 hidden text-xs leading-5 text-muted-foreground sm:block">{launchCopy.modalDescription}</p>
                        </div>
                        <button
                            type="button"
                            onClick={clearLaunchTarget}
                            aria-label="关闭引导"
                            className="-mr-1 -mt-0.5 grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-muted-foreground transition hover:bg-accent hover:text-accent-foreground sm:hidden"
                        >
                            <X className="size-3.5" aria-hidden />
                        </button>
                    </div>
                    <div className="flex shrink-0 items-center justify-end gap-1.5">
                        <Button type="button" variant="ghost" size="sm" className="hidden sm:inline-flex" onClick={clearLaunchTarget}>关闭</Button>
                        <Button type="button" size="sm" className="group/guide-cta h-8 w-full text-xs sm:h-9 sm:w-auto sm:text-sm" onClick={() => handleLaunchAction(launchTarget)}>
                            {launchCopy.actionLabel}
                            <ArrowRight className="size-3.5 transition-transform group-hover/guide-cta:translate-x-0.5" aria-hidden />
                        </Button>
                    </div>
                </motion.div>
            ) : showEnable ? (
                <motion.div
                    key="discover-enable"
                    initial={reduced ? { opacity: 0 } : { opacity: 0, y: -8, scale: 0.985 }}
                    animate={reduced ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
                    exit={reduced ? { opacity: 0 } : { opacity: 0, y: -6, scale: 0.985 }}
                    transition={reduced ? REDUCED_TRANSITION : GUIDE_SPRING}
                    className="flex flex-col gap-2.5 rounded-xl border border-primary/25 bg-primary/[0.06] px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3 sm:px-4 sm:py-3"
                >
                    <div className="flex min-w-0 items-start gap-2 sm:flex-1 sm:gap-2.5">
                        <GuideSparkleIcon className="mt-0.5 size-4 text-primary" />
                        <div className="min-w-0 flex-1">
                            <p className="m-0 text-sm font-semibold leading-5">安装或开启你的第一个插件</p>
                            <p className="m-0 mt-0.5 hidden text-xs leading-5 text-muted-foreground sm:block">
                                {empty
                                    ? "从下方「插件安装」任选一个插件点击「安装」，装好后会引导你直接打开它。"
                                    : "打开下方任意插件的「启用插件」开关，或切到「插件安装」发现更多扩展。"}
                            </p>
                        </div>
                        <button
                            type="button"
                            onClick={dismissDiscover}
                            aria-label="退出引导"
                            className="-mr-1 -mt-0.5 grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-muted-foreground transition hover:bg-accent hover:text-accent-foreground sm:hidden"
                        >
                            <X className="size-3.5" aria-hidden />
                        </button>
                    </div>
                    <div className="flex shrink-0 items-center justify-end gap-1.5">
                        {empty && currentTab !== "install" ? (
                            <Button type="button" size="sm" className="group/guide-cta h-8 w-full text-xs sm:h-9 sm:w-auto sm:text-sm" onClick={onSwitchToInstall}>
                                去插件安装
                                <ArrowRight className="size-3.5 transition-transform group-hover/guide-cta:translate-x-0.5" aria-hidden />
                            </Button>
                        ) : null}
                        <Button type="button" variant="ghost" size="sm" className="hidden sm:inline-flex" onClick={dismissDiscover}>退出引导</Button>
                    </div>
                </motion.div>
            ) : null}
        </AnimatePresence>
    );
}

/** 画布型插件安装后，在画布底栏上方展示带弹簧动效的定位提示，遵循当前画布主题。 */
export function CanvasPluginGuideHint({
    hasExtensionsPanel,
    onOpenExtensions,
}: {
    hasExtensionsPanel: boolean;
    onOpenExtensions: () => void;
}) {
    const reduced = useReducedMotion();
    const launchTarget = usePluginGuideStore((state) => state.launchTarget);
    const clearLaunchTarget = usePluginGuideStore((state) => state.clearLaunchTarget);
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const visible = launchTarget?.kind === "canvas";

    return (
        <AnimatePresence>
            {visible && launchTarget ? (
                <motion.div
                    key={`canvas:${launchTarget.pluginId}`}
                    data-canvas-no-zoom
                    initial={reduced ? { opacity: 0 } : { opacity: 0, y: 12, scale: 0.97 }}
                    animate={reduced ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
                    exit={reduced ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.97 }}
                    transition={reduced ? REDUCED_TRANSITION : GUIDE_SPRING}
                    className="pointer-events-auto absolute bottom-[72px] left-1/2 z-40 flex w-[min(460px,calc(100vw-24px))] -translate-x-1/2 items-center gap-2.5 rounded-xl border px-3.5 py-2.5 shadow-lg backdrop-blur-xl"
                    style={{
                        background: theme.toolbar.panel,
                        borderColor: theme.toolbar.border,
                        color: theme.node.text,
                    }}
                >
                    <GuideSparkleIcon className="size-4" color={theme.node.activeStroke} />
                    <div className="min-w-0 flex-1 text-xs leading-5">
                        <span className="font-semibold">{`「${launchTarget.pluginName}」已就绪`}</span>
                        <span className="opacity-75">
                            {hasExtensionsPanel
                                ? "，点击底栏拼图图标「扩展节点与工具」即可打开使用。"
                                : "，选中对应画布节点即可在工具栏中使用。"}
                        </span>
                    </div>
                    {hasExtensionsPanel ? (
                        <button
                            type="button"
                            onClick={() => {
                                onOpenExtensions();
                                clearLaunchTarget();
                            }}
                            className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-lg px-2.5 text-xs font-medium text-white transition hover:brightness-110"
                            style={{ background: theme.node.activeStroke }}
                        >
                            打开扩展
                        </button>
                    ) : (
                        <button
                            type="button"
                            onClick={clearLaunchTarget}
                            className="inline-flex h-7 shrink-0 cursor-pointer items-center rounded-lg px-2.5 text-xs font-medium transition hover:bg-black/5 dark:hover:bg-white/10"
                        >
                            知道了
                        </button>
                    )}
                    <button
                        type="button"
                        onClick={clearLaunchTarget}
                        aria-label="关闭引导"
                        className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-md opacity-65 transition hover:bg-black/5 hover:opacity-100 dark:hover:bg-white/10"
                    >
                        <X className="size-3.5" aria-hidden />
                    </button>
                </motion.div>
            ) : null}
        </AnimatePresence>
    );
}
