import { useEffect, useState } from "react";
import { Check, CheckCircle2, Coins, Copy, Gift, Link2, Sparkles, Ticket, X } from "lucide-react";
import { Dialog } from "radix-ui";
import { toast } from "sonner";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { normalizeReferralCode, type TrialReferral } from "@infinite-canvas/shared/trial";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { useCopyText } from "@workbench/hooks/use-copy-text";
import { redeemTrialReferral, trialInfo } from "@workbench/services/storage/lan-sync";
import { storage } from "@workbench/services/storage/runtime";
import { isNativeWorkbench } from "@workbench/services/workbench-device";
import { refreshTrial } from "@workbench/stores/use-trial-store";

const PENDING_REFERRAL_KEY = "infinite-canvas:pending-referral-code";
const REFERRAL_QUERY_PATTERN = /^[A-Z0-9]{4,16}$/;

/** 从当前 Web 地址栏捕获推荐链接中的 invite 参数并暂存，随后清理地址栏参数。 */
export function captureReferralCodeFromUrl() {
    if (typeof window === "undefined" || isNativeWorkbench()) return;
    try {
        const url = new URL(window.location.href);
        const raw = url.searchParams.get("invite");
        if (!raw) return;
        const normalized = normalizeReferralCode(raw);
        if (REFERRAL_QUERY_PATTERN.test(normalized)) {
            window.sessionStorage.setItem(PENDING_REFERRAL_KEY, normalized);
        }
        url.searchParams.delete("invite");
        window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
    } catch {
        // 忽略无效地址或受限存储环境
    }
}

function readPendingReferralCode() {
    if (typeof window === "undefined") return "";
    try {
        return window.sessionStorage.getItem(PENDING_REFERRAL_KEY) ?? "";
    } catch {
        return "";
    }
}

function clearPendingReferralCode() {
    if (typeof window === "undefined") return;
    try {
        window.sessionStorage.removeItem(PENDING_REFERRAL_KEY);
    } catch {
        // 忽略受限存储环境
    }
}

function formatRewardText(points: number, tokens: number) {
    const parts: string[] = [];
    if (points > 0) parts.push(`${points.toLocaleString()} 生图体验点`);
    if (tokens > 0) parts.push(`${tokens.toLocaleString()} token`);
    return parts.join("与");
}

function formatRemainingWindow(deadlineAt?: string | null) {
    if (!deadlineAt) return "";
    const diffMs = Date.parse(deadlineAt) - Date.now();
    if (!Number.isFinite(diffMs) || diffMs <= 0) return "";
    const totalMinutes = Math.ceil(diffMs / 60_000);
    if (totalMinutes < 60) return `剩余 ${totalMinutes} 分钟`;
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return minutes > 0 ? `剩余 ${hours} 小时 ${minutes} 分钟` : `剩余 ${hours} 小时`;
}

function resolveReferralLink(code: string, shareBaseUrl?: string) {
    const configured = shareBaseUrl?.trim().replace(/\/+$/, "");
    if (configured) return `${configured}/?invite=${encodeURIComponent(code)}`;
    if (typeof window === "undefined" || isNativeWorkbench() || storage.kind === "server") return "";
    const { protocol, origin } = window.location;
    if (protocol !== "http:" && protocol !== "https:") return "";
    const base = (import.meta.env?.BASE_URL || "/").replace(/\/+$/, "");
    return `${origin}${base}/?invite=${encodeURIComponent(code)}`;
}

type ReferralDialogProps = {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    accountId: string;
};

/** 好友邀请弹窗：展示专属邀请码、推荐链接复制、累计收益统计及新用户限时填写领奖表单。 */
export function ReferralDialog({ open, onOpenChange, accountId }: ReferralDialogProps) {
    const copyText = useCopyText();
    const [info, setInfo] = useState<TrialReferral | null>(null);
    const [loading, setLoading] = useState(false);
    const [loadError, setLoadError] = useState("");
    const [inputCode, setInputCode] = useState("");
    const [redeeming, setRedeeming] = useState(false);
    const [redeemError, setRedeemError] = useState("");
    const [copiedCode, setCopiedCode] = useState(false);

    useEffect(() => {
        if (!open) {
            setRedeemError("");
            setCopiedCode(false);
            return;
        }
        let active = true;
        setLoading(true);
        setLoadError("");
        void trialInfo<TrialReferral>(accountId, "referral").then((data) => {
            if (!active) return;
            if (!data.enabled) {
                setInfo(null);
                onOpenChange(false);
                void refreshTrial(accountId, true);
                return;
            }
            setInfo(data);
            if (data.canRedeem) {
                const pending = readPendingReferralCode();
                if (pending && pending !== data.code) {
                    setInputCode((current) => current || pending);
                }
            }
        }).catch(() => {
            if (!active) return;
            setLoadError("暂时无法加载好友邀请信息，请稍后重试。");
        }).finally(() => {
            if (active) setLoading(false);
        });
        return () => { active = false; };
    }, [open, accountId, onOpenChange]);

    const code = info?.code ?? "";
    const referralLink = code ? resolveReferralLink(code, info?.shareBaseUrl) : "";
    const pointsReward = info?.pointsReward ?? 0;
    const tokensReward = info?.tokensReward ?? 0;
    const rewardSummary = formatRewardText(pointsReward, tokensReward);
    const earnedSummary = formatRewardText(info?.earnedPoints ?? 0, info?.earnedTokens ?? 0);
    const usedCount = info?.usedCount ?? 0;
    const maxUses = info?.maxUses ?? 0;
    const remainingUses = info?.remainingUses ?? 0;
    const windowHours = info?.windowHours ?? 48;
    const remainingWindowText = formatRemainingWindow(info?.redeemDeadlineAt);

    const handleCopyCode = async () => {
        if (!code) return;
        const ok = await copyText(code, "邀请码已复制");
        if (!ok) return;
        setCopiedCode(true);
        window.setTimeout(() => setCopiedCode(false), 1800);
    };

    const handleCopyLink = async () => {
        if (!referralLink) return;
        await copyText(referralLink, "推荐链接已复制");
    };

    const handleRedeem = async (event: React.FormEvent) => {
        event.preventDefault();
        const normalized = normalizeReferralCode(inputCode);
        if (!normalized) {
            setRedeemError("请输入好友的邀请码。");
            return;
        }
        setRedeeming(true);
        setRedeemError("");
        try {
            const result = await redeemTrialReferral(accountId, normalized);
            clearPendingReferralCode();
            setInputCode("");
            if (!result.referral.enabled) {
                onOpenChange(false);
            } else {
                setInfo(result.referral);
            }
            const reward = formatRewardText(result.pointsGranted, result.tokensGranted);
            toast.success(reward ? `兑换成功，已到账 ${reward}` : "邀请码兑换成功", workbenchMessageOptions.success);
            void refreshTrial(accountId, true);
        } catch (error) {
            setRedeemError(error instanceof Error ? error.message : "兑现邀请码失败，请稍后重试。");
        } finally {
            setRedeeming(false);
        }
    };

    return <Dialog.Root open={open} onOpenChange={onOpenChange}>
        <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-[1200] bg-black/45" />
            <Dialog.Content className="fixed left-1/2 top-1/2 z-[1200] max-h-[90dvh] w-[min(420px,calc(100%_-_24px))] -translate-x-1/2 -translate-y-1/2 overflow-auto rounded-2xl border bg-popover p-5 text-popover-foreground shadow-xl">
                <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-2.5">
                        <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
                            <Gift className="size-4.5" />
                        </span>
                        <div>
                            <Dialog.Title className="text-base font-semibold tracking-tight">邀请好友</Dialog.Title>
                            <Dialog.Description className="text-xs text-muted-foreground">
                                双向共享体验额度，邀请越多赚得越多
                            </Dialog.Description>
                        </div>
                    </div>
                    <Dialog.Close asChild>
                        <Button type="button" size="icon-xs" variant="ghost" aria-label="关闭">
                            <X className="size-4" />
                        </Button>
                    </Dialog.Close>
                </div>

                {loading ? (
                    <p className="py-8 text-center text-sm text-muted-foreground" role="status">正在加载邀请信息…</p>
                ) : loadError ? (
                    <p className="py-6 text-center text-sm text-destructive" role="alert">{loadError}</p>
                ) : info?.enabled ? (
                    <div className="mt-4 space-y-4">
                        <div className="rounded-xl border border-border/60 bg-gradient-to-br from-primary/8 via-muted/40 to-muted/20 px-4 py-3.5">
                            <div className="flex items-center gap-1.5 text-xs font-medium text-primary">
                                <Sparkles className="size-3.5 shrink-0" />
                                <span>好友注册后 {windowHours} 小时内可填写</span>
                            </div>
                            <p className="mt-1.5 text-xs leading-5 text-muted-foreground">
                                {rewardSummary
                                    ? <>邀请好友加入，只要 TA 在注册后 <strong className="font-medium text-foreground">{windowHours} 小时</strong> 内填写你的邀请码，你们就能分别获得 <strong className="font-medium text-foreground">{rewardSummary}</strong>。</>
                                    : <>邀请好友加入，TA 在注册后 {windowHours} 小时内可填写你的邀请码。</>}
                                {" "}
                                {remainingUses > 0
                                    ? <>还可使用 <strong className="font-medium text-foreground tabular-nums">{remainingUses}</strong> 次。</>
                                    : <span className="text-amber-600 dark:text-amber-400">当前邀请次数已用完。</span>}
                            </p>
                        </div>

                        <div className="space-y-2.5">
                            <button
                                type="button"
                                onClick={() => void handleCopyCode()}
                                title="点击复制邀请码"
                                className="group flex w-full cursor-pointer items-center justify-between rounded-xl border border-border/70 bg-muted/50 px-4 py-3 transition-colors hover:bg-muted/80"
                            >
                                <span className="w-5 shrink-0" aria-hidden />
                                <span className="font-mono text-lg font-semibold tracking-[0.22em] text-foreground select-all">
                                    {code}
                                </span>
                                <span className="inline-flex size-5 shrink-0 items-center justify-center text-muted-foreground transition-colors group-hover:text-foreground">
                                    {copiedCode ? <Check className="size-4 text-emerald-600 dark:text-emerald-400" /> : <Copy className="size-4" />}
                                </span>
                            </button>

                            {referralLink ? (
                                <Button type="button" className="w-full" onClick={() => void handleCopyLink()}>
                                    <Link2 className="size-4" />
                                    复制推荐链接
                                </Button>
                            ) : (
                                <Button type="button" className="w-full" onClick={() => void handleCopyCode()}>
                                    <Copy className="size-4" />
                                    复制邀请码
                                </Button>
                            )}
                            <p className="text-center text-[11px] text-muted-foreground">
                                {referralLink
                                    ? "Web 端打开推荐链接将自动填入，点击上方邀请码可单独复制给 App 端好友填写。"
                                    : "将邀请码分享给好友，对方登录后在邀请窗口输入即可领取。"}
                            </p>
                        </div>

                        <div className="flex items-center gap-3 rounded-xl border border-border/60 bg-muted/25 px-3.5 py-3">
                            <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-lg bg-amber-500/12 text-amber-600 dark:text-amber-400">
                                <Coins className="size-4.5" />
                            </span>
                            <div className="min-w-0 flex-1">
                                <p className="truncate text-sm font-medium text-foreground">
                                    {earnedSummary ? `你已赚取 ${earnedSummary}` : "暂未赚取邀请奖励"}
                                </p>
                                <p className="text-xs text-muted-foreground tabular-nums">
                                    {usedCount} 位好友已兑现你的邀请码（已用 {usedCount} / {maxUses} 次）
                                </p>
                            </div>
                        </div>

                        {info.canRedeem ? (
                            <form onSubmit={(event) => void handleRedeem(event)} className="space-y-2.5 border-t border-border/60 pt-4">
                                <div className="flex items-center justify-between gap-2">
                                    <span className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                                        <Ticket className="size-3.5 shrink-0" />
                                        填写好友邀请码
                                    </span>
                                    {remainingWindowText && (
                                        <span className="text-[11px] text-muted-foreground tabular-nums">{remainingWindowText}</span>
                                    )}
                                </div>
                                <div className="flex items-center gap-2">
                                    <Input
                                        value={inputCode}
                                        onChange={(event) => {
                                            setInputCode(normalizeReferralCode(event.target.value).slice(0, 16));
                                            if (redeemError) setRedeemError("");
                                        }}
                                        placeholder="输入好友的邀请码"
                                        autoComplete="off"
                                        spellCheck={false}
                                        className="font-mono uppercase tracking-wider"
                                        disabled={redeeming}
                                    />
                                    <Button type="submit" variant="outline" className="shrink-0" disabled={redeeming || !inputCode.trim()}>
                                        {redeeming ? "领取中…" : "领取奖励"}
                                    </Button>
                                </div>
                                {redeemError && <p role="alert" className="text-xs text-destructive">{redeemError}</p>}
                            </form>
                        ) : info.redeemed ? (
                            <div className="flex items-center gap-2 rounded-xl border border-emerald-500/25 bg-emerald-500/8 px-3.5 py-2.5 text-xs text-emerald-700 dark:text-emerald-400">
                                <CheckCircle2 className="size-4 shrink-0" />
                                <span>你已成功兑现好友邀请码并领取奖励。</span>
                            </div>
                        ) : null}
                    </div>
                ) : null}
            </Dialog.Content>
        </Dialog.Portal>
    </Dialog.Root>;
}
