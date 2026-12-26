import { ArrowRight, ChevronRight, SlidersHorizontal, Sparkles, X } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { Dialog } from "radix-ui";
import { useEffect, useRef } from "react";
import { toast } from "sonner";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { requestCloudAccountLogin, useConfigStore } from "@workbench/stores/use-config-store";
import { useTrialStore } from "@workbench/stores/use-trial-store";

const PROMPT_SPRING = { type: "spring", stiffness: 360, damping: 30, mass: 0.8 } as const;

/** 新用户未登录且尚无可用模型时的轻量引导弹窗，优先引导登录领取体验额度，同时保留自有渠道配置入口。 */
export function ModelSetupPromptDialog({ noticeOpen }: { noticeOpen: boolean }) {
    const open = useConfigStore((state) => state.isModelSetupPromptOpen);
    const awaitingTrialLogin = useConfigStore((state) => state.awaitingTrialLogin);
    const setOpen = useConfigStore((state) => state.setModelSetupPromptOpen);
    const openChannelsConfig = useConfigStore((state) => state.openChannelsConfigFromSetup);
    const officialChannelsCount = useTrialStore((state) => state.channels.length);
    const reduced = useReducedMotion();
    const dialog = useRef<HTMLDivElement>(null);
    const returnFocus = useRef<HTMLElement | null>(null);

    useEffect(() => {
        if (!awaitingTrialLogin || officialChannelsCount === 0) return;
        useConfigStore.setState({ awaitingTrialLogin: false, shouldPromptContinue: false });
        toast.success("已登录并就绪官方体验模型，请继续刚才的生成", workbenchMessageOptions.success);
    }, [awaitingTrialLogin, officialChannelsCount]);

    return (
        <Dialog.Root open={open} onOpenChange={(next) => { if (!next && !noticeOpen) setOpen(false); }}>
            <Dialog.Portal>
                <Dialog.Overlay className="fixed inset-0 z-[1000] flex items-center justify-center overflow-y-auto bg-black/45 px-3 py-6">
                    <Dialog.Content
                        ref={dialog}
                        aria-describedby={undefined}
                        className="workbench-dialog relative w-full max-w-[460px] rounded-2xl border border-border bg-(--workbench-elevated-panel) text-(--workbench-elevated-text) shadow-2xl outline-none"
                        onOpenAutoFocus={() => {
                            if (document.activeElement instanceof HTMLElement && !dialog.current?.contains(document.activeElement)) {
                                returnFocus.current = document.activeElement;
                            }
                        }}
                        onCloseAutoFocus={(event) => {
                            event.preventDefault();
                            if (useConfigStore.getState().isConfigOpen) return;
                            const target = returnFocus.current;
                            returnFocus.current = null;
                            if (target?.isConnected) target.focus({ preventScroll: true });
                        }}
                        onEscapeKeyDown={(event) => {
                            if (noticeOpen) event.preventDefault();
                            else event.stopPropagation();
                        }}
                        onPointerDownOutside={(event) => { if (noticeOpen) event.preventDefault(); }}
                    >
                        <motion.div
                            initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.96, y: 8 }}
                            animate={reduced ? { opacity: 1 } : { opacity: 1, scale: 1, y: 0 }}
                            transition={reduced ? { duration: 0.14 } : PROMPT_SPRING}
                            className="p-5 sm:p-6"
                        >
                            <header className="flex items-start justify-between gap-3">
                                <div>
                                    <Dialog.Title className="m-0 text-base font-semibold leading-6">开始创作前，先准备可用模型</Dialog.Title>
                                    <p className="m-0 mt-1 text-xs leading-5 text-muted-foreground">选择一种方式即可立即生成图片、文本或音频。</p>
                                </div>
                                <Dialog.Close
                                    aria-label="关闭"
                                    className="-mr-1.5 -mt-1.5 grid size-8 shrink-0 cursor-pointer place-items-center rounded-lg text-muted-foreground transition hover:bg-muted hover:text-foreground"
                                >
                                    <X aria-hidden className="size-4" />
                                </Dialog.Close>
                            </header>

                            <div className="mt-4 space-y-3">
                                <section className="rounded-xl border border-primary/25 bg-primary/[0.06] p-4">
                                    <div className="inline-flex items-center gap-1.5 rounded-full bg-primary/12 px-2.5 py-0.5 text-xs font-medium text-primary">
                                        <Sparkles aria-hidden className="size-3.5" />
                                        <span>推荐 · 免配置直接用</span>
                                    </div>
                                    <h3 className="m-0 mt-2.5 text-sm font-semibold leading-5">登录领生图体验点与 Token</h3>
                                    <p className="m-0 mt-1 text-xs leading-5 text-muted-foreground">
                                        登录或注册账号即送画图体验点及文本/音频共享 token，无需配置 API Key，马上就能开始创作。
                                    </p>
                                    <div className="mt-3.5 flex justify-end">
                                        <Button
                                            type="button"
                                            size="sm"
                                            className="group/login-cta w-full sm:w-auto"
                                            onClick={() => requestCloudAccountLogin(true)}
                                        >
                                            立即登录 / 注册
                                            <ArrowRight aria-hidden className="size-3.5 transition-transform group-hover/login-cta:translate-x-0.5" />
                                        </Button>
                                    </div>
                                </section>

                                <button
                                    type="button"
                                    onClick={openChannelsConfig}
                                    className="group flex w-full cursor-pointer items-center gap-3 rounded-xl border border-border px-4 py-3 text-left transition hover:bg-muted/60"
                                >
                                    <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground transition group-hover:text-foreground">
                                        <SlidersHorizontal aria-hidden className="size-4" />
                                    </span>
                                    <span className="min-w-0 flex-1">
                                        <span className="block text-sm font-medium leading-5">已有自己的 API Key？</span>
                                        <span className="mt-0.5 block text-xs leading-4 text-muted-foreground">前往配置自定义模型渠道与模型列表</span>
                                    </span>
                                    <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground transition group-hover:translate-x-0.5 group-hover:text-foreground" />
                                </button>
                            </div>
                        </motion.div>
                    </Dialog.Content>
                </Dialog.Overlay>
            </Dialog.Portal>
        </Dialog.Root>
    );
}
