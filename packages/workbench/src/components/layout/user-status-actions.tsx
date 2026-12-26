import { Fragment, useEffect, useId, useState, useSyncExternalStore, type CSSProperties, type MouseEvent } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { Ellipsis, Gift, Info, MessageSquarePlus, Moon, Network, Puzzle, Sun } from "lucide-react";
import type { ScopeBinding } from "@infinite-canvas/plugin-sdk/runtime";
import { Popover, PopoverContent, PopoverTrigger } from "@infinite-canvas/plugin-sdk/ui/popover";
import { cn } from "@infinite-canvas/plugin-sdk/ui/utils";
import { getPluginErrorMessage } from "@infinite-canvas/shared/plugins";
import { PluginBoundary } from "@workbench/components/plugins/plugin-contributions";
import { AnimatedThemeToggler } from "@workbench/components/ui/animated-theme-toggler";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { usePluginViewScope } from "@workbench/hooks/use-plugin-view-scope";
import { useMobileWeb } from "@workbench/hooks/use-mobile-web";
import { useVersionCheck } from "@workbench/hooks/use-version-check";
import { canOpenWorkbenchPath, isNativeWorkbench } from "@workbench/services/workbench-device";
import { storage } from "@workbench/services/storage/runtime";
import { AppAnnouncement } from "./app-announcement";
import { CaptureButton } from "./mobile-capture";
import { LanSyncDialog } from "./lan-sync-dialog";
import { CloudSyncDialog } from "./cloud-sync-dialog";
import { CloudAccountDialog } from "./cloud-account-dialog";
import { ReferralDialog } from "./referral-dialog";
import { FeedbackDialog } from "./feedback-dialog";
import { VersionReleaseModal } from "./version-release-modal";
import { hasCloudService } from "@workbench/services/cloud-service";
import { getLanSyncStatus, subscribeLanSyncStatus } from "@workbench/services/storage/lan-sync";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { resolveApplicationActions } from "@workbench/lib/plugins/application-actions";
import { OPEN_CLOUD_ACCOUNT_EVENT } from "@workbench/stores/use-config-store";
import { usePluginStore } from "@workbench/stores/use-plugin-store";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { useTrialStore } from "@workbench/stores/use-trial-store";
import { applicationActionClassName, registerBuiltinApplicationActions } from "./builtin-application-actions";
import { registerBuiltinCanvasLeadingActions } from "./builtin-canvas-leading-actions";

registerBuiltinApplicationActions();
registerBuiltinCanvasLeadingActions();

/** 手机竖屏及窄窗口断点（< 640px），收起次高频顶栏图标避免溢出裁切。 */
const COMPACT_STATUS_QUERY = "(max-width: 39.99rem)";
const COMPACT_DEDICATED_ACTION_IDS = new Set(["builtin:config", "builtin:theme", "builtin:docs", "builtin:feedback", "builtin:version"]);
const compactMenuItemClassName = "flex w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-sm text-popover-foreground transition-colors hover:bg-accent hover:text-accent-foreground disabled:cursor-not-allowed disabled:opacity-40 [&_svg]:size-4 [&_svg]:shrink-0";
const SEEN_REFERRAL_KEY_PREFIX = "infinite-canvas:seen-referral:";

function openDocs(event: MouseEvent<HTMLAnchorElement>) {
    if (!isNativeWorkbench()) return;
    event.preventDefault();
    const bridge = (window as Window & { CanvasNativeDocs?: { postMessage: (url: string) => void } }).CanvasNativeDocs;
    try {
        if (bridge) return bridge.postMessage(event.currentTarget.href);
    } catch (error) {
        console.warn("调用系统浏览器失败", error);
    }
    toast.error("无法打开文档，请检查系统浏览器。", workbenchMessageOptions.error);
}

function readSeenReferralCampaign(accountId?: string) {
    if (!accountId || typeof window === "undefined") return "";
    try {
        return localStorage.getItem(SEEN_REFERRAL_KEY_PREFIX + accountId) ?? "";
    } catch {
        return "";
    }
}

function saveSeenReferralCampaign(accountId: string, campaign: string) {
    if (typeof window === "undefined") return;
    try {
        localStorage.setItem(SEEN_REFERRAL_KEY_PREFIX + accountId, campaign);
    } catch {
        // 本地存储不可写时仅保留当前会话的已读状态
    }
}

function useCompactStatusBar() {
    const [compact, setCompact] = useState(() => (
        typeof window !== "undefined" && typeof window.matchMedia === "function"
            ? window.matchMedia(COMPACT_STATUS_QUERY).matches
            : false
    ));

    useEffect(() => {
        if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
        const media = window.matchMedia(COMPACT_STATUS_QUERY);
        const sync = () => setCompact(media.matches);
        sync();
        media.addEventListener("change", sync);
        return () => media.removeEventListener("change", sync);
    }, []);

    return compact;
}

type ResolvedAction = ReturnType<typeof resolveApplicationActions>[number];

type CompactStatusOverflowProps = {
    style?: CSSProperties;
    showCloudSync: boolean;
    lanSyncStatus: ReturnType<typeof getLanSyncStatus>;
    theme: "light" | "dark";
    visibleActions: ResolvedAction[];
    binding: ScopeBinding | null;
};

/** 窄屏顶栏「更多」浮层菜单：收纳次高频操作并以图标加中文标签展示，弹窗本体挂载在浮层外避免关闭菜单时卸载。 */
function CompactStatusOverflow({ style, showCloudSync, lanSyncStatus, theme, visibleActions, binding }: CompactStatusOverflowProps) {
    const [menuOpen, setMenuOpen] = useState(false);
    const [lanSyncOpen, setLanSyncOpen] = useState(false);
    const [feedbackOpen, setFeedbackOpen] = useState(false);
    const version = useVersionCheck();
    const actionMap = new Map(visibleActions.map((row) => [row.item.id, row]));
    const configRow = actionMap.get("builtin:config");
    const themeRow = actionMap.get("builtin:theme");
    const docsRow = actionMap.get("builtin:docs");
    const feedbackRow = actionMap.get("builtin:feedback");
    const versionRow = actionMap.get("builtin:version");
    const extraRows = visibleActions.filter(({ item }) => !COMPACT_DEDICATED_ACTION_IDS.has(item.id));
    const hostSharing = storage.kind === "server" && Boolean(lanSyncStatus.hostSharing);
    const lanConnected = hostSharing || (lanSyncStatus.kind === "lan" && lanSyncStatus.phase === "online");
    const showBadgeDot = Boolean(versionRow) && version.hasNewVersion;
    const hasPrimaryGroup = showCloudSync || Boolean(configRow) || Boolean(themeRow) || extraRows.length > 0;
    const hasSecondaryGroup = Boolean(docsRow) || Boolean(feedbackRow) || Boolean(versionRow);

    if (!hasPrimaryGroup && !hasSecondaryGroup) return null;

    const handleActionFailure = (row: ResolvedAction, error: unknown) => {
        console.error(`[plugins] ${row.entry.pluginId} ${row.entry.point}/${row.entry.id}/${row.item.id} action`, error);
        if (!binding?.signal.aborted && !row.ctx.scope.signal.aborted) {
            toast.error(getPluginErrorMessage(error), workbenchMessageOptions.error);
        }
    };

    const createGuard = (row: ResolvedAction) => (event: MouseEvent) => {
        try { row.assertActive(); }
        catch (error) { event.preventDefault(); event.stopPropagation(); handleActionFailure(row, error); }
    };

    const runAction = (row: ResolvedAction) => {
        if (row.item.type !== "action") return;
        setMenuOpen(false);
        try { void Promise.resolve(row.item.run()).catch((error) => handleActionFailure(row, error)); }
        catch (error) { handleActionFailure(row, error); }
    };

    return <>
        <Popover open={menuOpen} onOpenChange={setMenuOpen}>
            <PopoverTrigger asChild>
                <button
                    type="button"
                    className={cn(applicationActionClassName, "relative")}
                    style={style}
                    aria-label="更多操作"
                    title="更多操作"
                >
                    <Ellipsis className="size-4" />
                    {showBadgeDot ? <span className="absolute right-1 top-1 size-1.5 rounded-full bg-emerald-500" /> : null}
                </button>
            </PopoverTrigger>
            <PopoverContent align="end" sideOffset={8} className="w-52 rounded-xl p-1.5">
                <div className="flex flex-col gap-0.5">
                    {showCloudSync && (
                        <button
                            type="button"
                            className={compactMenuItemClassName}
                            onClick={() => {
                                setMenuOpen(false);
                                setLanSyncOpen(true);
                            }}
                        >
                            <Network />
                            <span className="flex-1 truncate">局域网同步</span>
                            {lanConnected ? (
                                <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                                    <span className="size-1.5 rounded-full bg-emerald-500" />
                                    {hostSharing ? "共享中" : "已连接"}
                                </span>
                            ) : null}
                        </button>
                    )}

                    {configRow && configRow.item.type === "action" && (
                        <div data-application-action={configRow.item.id} onClickCapture={createGuard(configRow)} onAuxClickCapture={createGuard(configRow)}>
                            <button
                                type="button"
                                disabled={configRow.item.disabled}
                                className={compactMenuItemClassName}
                                onClick={() => runAction(configRow)}
                            >
                                {configRow.item.icon ?? <Puzzle />}
                                <span className="flex-1 truncate">{configRow.item.title}</span>
                            </button>
                        </div>
                    )}

                    {themeRow && (
                        <div data-application-action={themeRow.item.id} onClickCapture={createGuard(themeRow)} onAuxClickCapture={createGuard(themeRow)}>
                            <AnimatedThemeToggler
                                theme={theme}
                                signal={themeRow.ctx.scope.signal}
                                onThemeChange={(next) => {
                                    themeRow.ctx.scope.signal.throwIfAborted();
                                    useThemeStore.getState().setTheme(next);
                                    setMenuOpen(false);
                                }}
                                className={compactMenuItemClassName}
                                aria-label={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
                            >
                                {theme === "dark" ? <Sun /> : <Moon />}
                                <span className="flex-1 truncate">{theme === "dark" ? "浅色主题" : "深色主题"}</span>
                            </AnimatedThemeToggler>
                        </div>
                    )}

                    {extraRows.map((row) => {
                        const { item, ctx, entry } = row;
                        const guard = createGuard(row);
                        const icon = item.type === "content" ? null : item.icon ?? <Puzzle />;
                        return (
                            <div key={`${entry.instanceId}:${item.id}`} data-application-action={item.id} onClickCapture={guard} onAuxClickCapture={guard}>
                                {item.type === "content" ? (
                                    <div className="px-1 py-0.5">
                                        <PluginBoundary resetKey={ctx} pluginId={ctx.id} contributionId={`${entry.point}/${entry.id}/${item.id}`} callbackName="content">
                                            {item.content}
                                        </PluginBoundary>
                                    </div>
                                ) : item.type === "route" ? (
                                    <Link to={item.to} className={compactMenuItemClassName} onClick={() => setMenuOpen(false)}>
                                        {icon}
                                        <span className="flex-1 truncate">{item.title}</span>
                                    </Link>
                                ) : item.type === "external" ? (
                                    <a href={item.href} target="_blank" rel="noopener noreferrer" className={compactMenuItemClassName} onClick={() => setMenuOpen(false)}>
                                        {icon}
                                        <span className="flex-1 truncate">{item.title}</span>
                                    </a>
                                ) : (
                                    <button type="button" disabled={item.disabled} className={compactMenuItemClassName} onClick={() => runAction(row)}>
                                        {icon}
                                        <span className="flex-1 truncate">{item.title}</span>
                                    </button>
                                )}
                            </div>
                        );
                    })}

                    {hasPrimaryGroup && hasSecondaryGroup && <div className="my-1 h-px bg-border" />}

                    {docsRow && docsRow.item.type === "external" && (
                        <div data-application-action={docsRow.item.id} onClickCapture={createGuard(docsRow)} onAuxClickCapture={createGuard(docsRow)}>
                            <a
                                href={docsRow.item.href}
                                target="_blank"
                                rel="noopener noreferrer"
                                className={compactMenuItemClassName}
                                onClick={(event) => { openDocs(event); setMenuOpen(false); }}
                            >
                                {docsRow.item.icon ?? <Puzzle />}
                                <span className="flex-1 truncate">{docsRow.item.title}</span>
                            </a>
                        </div>
                    )}

                    {feedbackRow && (
                        <div data-application-action={feedbackRow.item.id} onClickCapture={createGuard(feedbackRow)} onAuxClickCapture={createGuard(feedbackRow)}>
                            <button
                                type="button"
                                className={compactMenuItemClassName}
                                onClick={() => {
                                    setMenuOpen(false);
                                    setFeedbackOpen(true);
                                }}
                            >
                                <MessageSquarePlus />
                                <span className="flex-1 truncate">意见反馈</span>
                            </button>
                        </div>
                    )}

                    {versionRow && (
                        <div data-application-action={versionRow.item.id} onClickCapture={createGuard(versionRow)} onAuxClickCapture={createGuard(versionRow)}>
                            <button
                                type="button"
                                className={compactMenuItemClassName}
                                onClick={() => {
                                    setMenuOpen(false);
                                    version.openReleaseModal();
                                }}
                            >
                                <Info />
                                <span className="flex-1 truncate">版本更新</span>
                                <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                                    {version.currentVersion}
                                    {version.hasNewVersion ? <span className="size-1.5 rounded-full bg-emerald-500" /> : null}
                                </span>
                            </button>
                        </div>
                    )}
                </div>
            </PopoverContent>
        </Popover>
        {showCloudSync && <LanSyncDialog className={applicationActionClassName} style={style} open={lanSyncOpen} onOpenChange={setLanSyncOpen} hideTrigger />}
        {feedbackRow && <FeedbackDialog open={feedbackOpen} onOpenChange={setFeedbackOpen} hideTrigger />}
        {versionRow && <VersionReleaseModal state={version} hideTrigger />}
    </>;
}

type UserStatusActionsProps = {
    showConfig?: boolean;
    variant?: "default" | "canvas";
    region?: "status" | "canvas-leading";
    canvasScope?: ScopeBinding;
};

export function UserStatusActions({ showConfig = true, variant = "default", region = "status", canvasScope }: UserStatusActionsProps) {
    const viewId = useId();
    const binding = usePluginViewScope(`application-actions:${viewId}:${region}`, undefined, canvasScope?.signal);
    usePluginStore((state) => state.revision);
    const theme = useThemeStore((state) => state.theme);
    const lanSyncStatus = useSyncExternalStore(subscribeLanSyncStatus, getLanSyncStatus);
    const mobileWeb = useMobileWeb();
    const compactStatusBar = useCompactStatusBar();
    const [cloudSyncOpen, setCloudSyncOpen] = useState(false);
    const [cloudAccountOpen, setCloudAccountOpen] = useState(false);
    const [referralOpen, setReferralOpen] = useState(false);
    const trialAccount = useTrialStore((state) => state.account);
    const referralEnabled = useTrialStore((state) => state.balance?.referralEnabled === true);
    const referralCampaign = useTrialStore((state) => state.balance?.referralCampaign ?? 1);
    const style = variant === "canvas" ? { color: canvasThemes[theme].node.text } : undefined;
    const actions = binding ? resolveApplicationActions({ variant, region, showConfig, canvasScope }, binding) : [];
    const showCloudSync = storage.kind === "server" ? Boolean(lanSyncStatus.cloudServiceUrl) : hasCloudService();
    const loggedInAccountId = lanSyncStatus.cloudAccount && lanSyncStatus.phase !== "unauthorized" ? lanSyncStatus.cloudAccount.id : undefined;
    const showReferral = Boolean(region === "status" && showCloudSync && loggedInAccountId && trialAccount === loggedInAccountId && referralEnabled);
    const [seenReferralCampaign, setSeenReferralCampaign] = useState(() => readSeenReferralCampaign(loggedInAccountId));
    const visibleActions = actions.filter(({ item }) => (!mobileWeb || item.id !== "builtin:agent") && (item.type !== "route" || canOpenWorkbenchPath(item.to)));
    const useCompactOverflow = region === "status" && compactStatusBar;

    useEffect(() => {
        setSeenReferralCampaign(readSeenReferralCampaign(loggedInAccountId));
    }, [loggedInAccountId]);

    useEffect(() => {
        if (!showReferral && referralOpen) setReferralOpen(false);
    }, [showReferral, referralOpen]);

    useEffect(() => {
        if (region !== "status" || !showCloudSync) return;
        const openAccount = () => setCloudAccountOpen(true);
        window.addEventListener(OPEN_CLOUD_ACCOUNT_EVENT, openAccount);
        return () => window.removeEventListener(OPEN_CLOUD_ACCOUNT_EVENT, openAccount);
    }, [region, showCloudSync]);

    const currentCampaignKey = String(referralCampaign);
    const referralUnread = showReferral && seenReferralCampaign !== currentCampaignKey;
    const handleOpenReferral = () => {
        if (loggedInAccountId && seenReferralCampaign !== currentCampaignKey) {
            setSeenReferralCampaign(currentCampaignKey);
            saveSeenReferralCampaign(loggedInAccountId, currentCampaignKey);
        }
        setReferralOpen(true);
    };

    const referralButtonNode = showReferral ? (
        <button
            type="button"
            className={cn(applicationActionClassName, "relative")}
            style={style}
            title={referralUnread ? "邀请好友（新活动）" : "邀请好友"}
            aria-label={referralUnread ? "邀请好友（新活动）" : "邀请好友"}
            onClick={handleOpenReferral}
        >
            <Gift className="size-4" />
            {referralUnread ? <span aria-hidden className="absolute right-1 top-1 size-1.5 rounded-full bg-emerald-500" /> : null}
        </button>
    ) : null;

    const referralDialogNode = showReferral && loggedInAccountId ? (
        <ReferralDialog open={referralOpen} onOpenChange={setReferralOpen} accountId={loggedInAccountId} />
    ) : null;

    const accountDialogNode = region === "status" && showCloudSync ? (
        <CloudAccountDialog
            className={applicationActionClassName}
            style={style}
            open={cloudAccountOpen}
            onOpenChange={setCloudAccountOpen}
            onOpenCloudSync={() => setCloudSyncOpen(true)}
            onOpenReferral={showReferral ? handleOpenReferral : undefined}
        />
    ) : null;

    const announcementNode = region === "status" && variant === "default" ? (
        <AppAnnouncement compact={useCompactOverflow} className={applicationActionClassName} style={style} />
    ) : null;

    const captureButtonNode = region === "status" && variant === "default" && isNativeWorkbench() ? (
        <CaptureButton className={applicationActionClassName} style={style} />
    ) : null;

    if (useCompactOverflow) {
        return <div data-slot="user-status-actions" data-region={region} className="inline-flex shrink-0 items-center gap-1">
            {announcementNode}
            {captureButtonNode}
            {referralButtonNode}
            {!showCloudSync && <LanSyncDialog className={applicationActionClassName} style={style} />}
            {showCloudSync && (
                <CloudSyncDialog
                    className={applicationActionClassName}
                    style={style}
                    open={cloudSyncOpen}
                    onOpenChange={setCloudSyncOpen}
                    onOpenAccount={() => setCloudAccountOpen(true)}
                />
            )}
            {accountDialogNode}
            {referralDialogNode}
            <CompactStatusOverflow
                style={style}
                showCloudSync={showCloudSync}
                lanSyncStatus={lanSyncStatus}
                theme={theme}
                visibleActions={visibleActions}
                binding={binding}
            />
        </div>;
    }

    return <div data-slot="user-status-actions" data-region={region} className={region === "canvas-leading" ? "flex min-w-0 items-center gap-2" : "inline-flex shrink-0 items-center gap-1"}>
        {announcementNode}
        {captureButtonNode}
        {referralButtonNode}
        {region === "status" && showCloudSync && (
            <CloudSyncDialog
                className={applicationActionClassName}
                style={style}
                open={cloudSyncOpen}
                onOpenChange={setCloudSyncOpen}
                onOpenAccount={() => setCloudAccountOpen(true)}
            />
        )}
        {accountDialogNode}
        {referralDialogNode}
        {region === "status" && <LanSyncDialog className={applicationActionClassName} style={style} />}
        {visibleActions.map(({ item, ctx, entry, assertActive }) => {
            const failed = (error: unknown) => {
                console.error(`[plugins] ${entry.pluginId} ${entry.point}/${entry.id}/${item.id} action`, error);
                if (!binding!.signal.aborted && !ctx.scope.signal.aborted) toast.error(getPluginErrorMessage(error), workbenchMessageOptions.error);
            };
            const guard = (event: MouseEvent) => {
                try { assertActive(); }
                catch (error) { event.preventDefault(); event.stopPropagation(); failed(error); }
            };
            const icon = item.type === "content" ? null : item.icon ?? <Puzzle className="size-4" />;
            return <Fragment key={`${entry.instanceId}:${item.id}`}>
                <div data-application-action={item.id} className={region === "canvas-leading" && item.type === "content" ? "inline-flex min-w-0 items-center" : "inline-flex shrink-0 items-center"} onClickCapture={guard} onAuxClickCapture={guard}>
                    {item.type === "content" ? <PluginBoundary resetKey={ctx} pluginId={ctx.id} contributionId={`${entry.point}/${entry.id}/${item.id}`} callbackName="content">{item.content}</PluginBoundary> : item.type === "route" ? (
                        <Link to={item.to} className={applicationActionClassName} style={style} aria-label={item.title} title={item.title}>{icon}</Link>
                    ) : item.type === "external" ? (
                        <a href={item.href} target="_blank" rel="noopener noreferrer" className={applicationActionClassName} style={style} aria-label={item.title} title={item.title} onClick={item.id === "builtin:docs" ? openDocs : undefined}>{icon}</a>
                    ) : <button type="button" disabled={item.disabled} className={applicationActionClassName} style={style} aria-label={item.title} title={item.title} onClick={() => {
                        try { void Promise.resolve(item.run()).catch(failed); }
                        catch (error) { failed(error); }
                    }}>{icon}</button>}
                </div>
            </Fragment>;
        })}
    </div>;
}
