import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { ArrowRight, LoaderCircle, Plus, RefreshCw, Sparkles, Trash2 } from "lucide-react";
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from "@infinite-canvas/plugin-sdk/ui/select";
import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import type { ModelChannel } from "@infinite-canvas/shared/channels";
import { ModelIcon } from "@workbench/components/model-icon";
import { modelCapabilityLabels } from "@workbench/constant/labels";
import { hasCloudService } from "@workbench/services/cloud-service";
import { getLanSyncStatus, subscribeLanSyncStatus } from "@workbench/services/storage/lan-sync";
import { storage } from "@workbench/services/storage/runtime";
import { createModelChannel, createModelGroup, hasConfiguredCustomChannel, normalizeChannelModels, requestCloudAccountLogin, updateChannels, useConfigStore } from "@workbench/stores/use-config-store";
import { refreshTrial, useTrialStore } from "@workbench/stores/use-trial-store";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { ChannelEditorPanel } from "./channel-editor-panel";
import { ChannelRemoveConfirmation } from "./channel-remove-confirmation";
import { SettingsNetworkSwitch } from "./settings-network-controls";
import styles from "./app-config-modal.module.css";
import "./config-network.css";

const OFFICIAL_CHANNEL_ID = "official:trial";

export function ConfigChannels({ signal }: { signal: AbortSignal }) {
    const config = useConfigStore((state) => state.config);
    const updateConfig = useConfigStore((state) => state.updateConfig);
    const requestedSelection = useConfigStore((state) => state.configSelection);
    const shouldPromptContinue = useConfigStore((state) => state.shouldPromptContinue);
    const lanSyncStatus = useSyncExternalStore(subscribeLanSyncStatus, getLanSyncStatus);
    const trialAccount = useTrialStore((state) => state.account);
    const officialChannels = useTrialStore((state) => state.channels);
    const hasOfficial = officialChannels.length > 0;
    const officialSelected = hasOfficial && requestedSelection.channelId === OFFICIAL_CHANNEL_ID;
    const channels = config.channels;
    const selectedChannel = officialSelected ? undefined : (channels.find((channel) => channel.id === requestedSelection.channelId) ?? channels[0]);
    const cloudAvailable = storage.kind === "server" ? Boolean(lanSyncStatus.cloudServiceUrl) : hasCloudService();
    const loggedIn = Boolean(lanSyncStatus.cloudAccount && lanSyncStatus.phase !== "unauthorized");
    const showTrialLoginBanner = cloudAvailable && !loggedIn && !hasConfiguredCustomChannel(config);

    useEffect(() => {
        // 打开渠道页时同步一次官方渠道状态，后台关闭「开放官方生成」后自动隐藏入口。
        if (trialAccount) void refreshTrial(trialAccount);
    }, [trialAccount]);

    const saveChannels = (next: ModelChannel[]) => {
        if (signal.aborted) return;
        void updateChannels(next).catch(() => {
            if (!signal.aborted) toast.error("渠道尚未保存，请检查连接后重新修改，或刷新后重试。", { ...workbenchMessageOptions.error, id: "channel-save" });
        });
    };
    const updateChannel = (channel: ModelChannel) => {
        const primary = channel.groups[0] ?? createModelGroup({ name: "默认分组" });
        const next: ModelChannel = {
            ...channel,
            groups: [{ ...primary, models: normalizeChannelModels(primary.models) }],
        };
        saveChannels(useConfigStore.getState().config.channels.map((item) => item.id === channel.id ? next : item));
    };
    const addChannel = () => {
        const channel = createModelChannel({ name: `渠道 ${channels.length + 1}`, groups: [createModelGroup({ name: "默认分组" })] });
        saveChannels([...channels, channel]);
        useConfigStore.setState({ configSelection: { tab: "builtin:channels", channelId: channel.id, groupId: channel.groups[0]?.id } });
    };
    const deleteChannel = (id: string) => {
        if (channels.length <= 1 && channels.some((channel) => channel.id === id)) {
            toast.warning("至少保留一个渠道", workbenchMessageOptions.warning);
            return;
        }
        saveChannels(channels.filter((channel) => channel.id !== id));
        if (selectedChannel?.id === id) useConfigStore.setState({ configSelection: { tab: "builtin:channels" } });
    };
    const chooseChannel = (id: string) => {
        if (id === OFFICIAL_CHANNEL_ID) {
            useConfigStore.setState({ configSelection: { tab: "builtin:channels", channelId: OFFICIAL_CHANNEL_ID } });
            return;
        }
        useConfigStore.setState({ configSelection: { tab: "builtin:channels", channelId: id, groupId: channels.find((channel) => channel.id === id)?.groups[0]?.id } });
    };

    return <div className={`${styles.channels} flex min-h-0 flex-1 flex-col`}>
        {showTrialLoginBanner ? (
            <div className="shrink-0 border-b border-(--channel-line) px-3 py-2.5 sm:px-4 sm:py-3">
                <button
                    type="button"
                    onClick={() => requestCloudAccountLogin(shouldPromptContinue)}
                    className="group flex w-full cursor-pointer flex-col items-stretch gap-2.5 rounded-xl border border-primary/25 bg-primary/[0.06] px-3 py-2.5 text-left transition hover:border-primary/40 hover:bg-primary/[0.09] sm:flex-row sm:items-center sm:justify-between sm:gap-3 sm:px-4 sm:py-3"
                >
                    <div className="flex min-w-0 items-start gap-2 sm:flex-1 sm:gap-2.5">
                        <Sparkles aria-hidden className="mt-0.5 size-4 shrink-0 text-primary" />
                        <div className="min-w-0 flex-1">
                            <p className="m-0 text-sm font-semibold leading-5 text-foreground">不想手动配置渠道？登录即送生图体验点与 Token</p>
                            <p className="m-0 mt-0.5 hidden text-xs leading-5 text-(--channel-secondary) sm:block">登录或注册账号免费领取画图体验点与文本/音频共享 token，免填 API Key 直接开始创作。</p>
                        </div>
                    </div>
                    <span className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg bg-primary px-3 text-xs font-medium text-primary-foreground transition group-hover:brightness-110">
                        立即登录
                        <ArrowRight aria-hidden className="size-3.5 transition-transform group-hover:translate-x-0.5" />
                    </span>
                </button>
            </div>
        ) : null}
        <div data-channel-navigation className="settings-network generation-workspace-controls shrink-0 border-b border-(--channel-line) p-3 lg:hidden">
            <div className="mb-2 flex items-center justify-between text-xs"><span>渠道</span><Button type="button" variant="ghost" size="xs" aria-label="新增渠道" className="w-6 px-0!" onClick={addChannel}><Plus aria-hidden className="size-3.5" /></Button></div>
            <div className="flex items-center gap-2">
                <Select value={officialSelected ? OFFICIAL_CHANNEL_ID : selectedChannel?.id} onValueChange={chooseChannel}>
                    <SelectTrigger aria-label="选择渠道" className={styles.channelSelect}><SelectValue placeholder="选择渠道" /></SelectTrigger>
                    <SelectContent>
                        {hasOfficial ? <>
                            <SelectItem value={OFFICIAL_CHANNEL_ID}>官方体验（官方）</SelectItem>
                            <SelectSeparator />
                        </> : null}
                        {channels.map((channel) => <SelectItem key={channel.id} value={channel.id}>{channel.name}</SelectItem>)}
                    </SelectContent>
                </Select>
                {selectedChannel && <RemoveNavigationItem key={selectedChannel.id} title="删除渠道" label={`删除渠道 ${selectedChannel.name}`} question={`删除渠道「${selectedChannel.name}」及其中的模型？`} onConfirm={() => deleteChannel(selectedChannel.id)} />}
            </div>
        </div>
        <div className="flex min-h-0 flex-1">
            <div data-channel-navigation className="settings-network generation-workspace-controls hidden w-48 shrink-0 flex-col border-r border-(--channel-line) lg:flex">
                <div className="flex h-13 shrink-0 items-center justify-between px-4"><h2 className="m-0 text-sm font-semibold">渠道</h2><Button type="button" variant="ghost" size="xs" className="w-6 px-0!" aria-label="新增渠道" title="新增渠道" onClick={addChannel}><Plus aria-hidden className="size-4" /></Button></div>
                <div className="thin-scrollbar flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto overscroll-contain px-2 pb-3">
                    {hasOfficial ? <>
                        <div className={styles.channelOption} data-active={officialSelected}>
                            <button type="button" className={`${styles.channelName} col-span-full flex cursor-pointer items-center justify-between gap-1.5 py-2 text-left text-sm font-medium`} aria-current={officialSelected} title="官方体验" onClick={() => chooseChannel(OFFICIAL_CHANNEL_ID)}>
                                <span className="truncate">官方体验</span>
                                <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] leading-none font-normal text-(--channel-secondary)">官方</span>
                            </button>
                        </div>
                        <div className="my-1 border-t border-(--channel-line)" role="separator" />
                    </> : null}
                    {channels.map((channel) => {
                        const group = channel.groups[0];
                        const ready = Boolean(channel.baseUrl && (group?.apiKey || group?.hasApiKey));
                        const count = group?.models.length ?? 0;
                        const active = selectedChannel?.id === channel.id;
                        return <div key={channel.id} className={`${styles.channelOption} group`} data-active={active}>
                            <button type="button" className={`${styles.channelName} flex cursor-pointer items-center gap-2 py-2 text-left text-sm font-medium`} aria-current={active} title={channel.name} onClick={() => chooseChannel(channel.id)}>
                                <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${ready ? "bg-emerald-500" : "bg-muted-foreground/35"}`} />
                                <span className="min-w-0 flex-1 truncate">{channel.name}</span>
                                {count > 0 ? <span className="shrink-0 text-[11px] font-normal tabular-nums text-(--channel-tertiary)">{count}</span> : null}
                            </button>
                            <RemoveNavigationItem compact title="删除渠道" label={`删除渠道 ${channel.name}`} question={`删除渠道「${channel.name}」及其中的模型？`} onConfirm={() => deleteChannel(channel.id)} />
                        </div>;
                    })}
                </div>
            </div>
            {officialSelected ? <OfficialTrialPanel
                channels={officialChannels}
                hideInPicker={config.hideTrialModels}
                onToggleHide={(checked) => updateConfig("hideTrialModels", checked)}
                signal={signal}
            /> : <div className="min-h-0 min-w-0 flex-1">
                {selectedChannel ? <ChannelEditorPanel key={selectedChannel.id} channel={selectedChannel} onChange={updateChannel} /> : <div className="flex h-full flex-col">
                    <h2 className="m-0 flex h-14 shrink-0 items-center border-b border-(--channel-line) px-4 text-sm font-semibold">渠道配置</h2>
                    <div className="flex flex-1 items-center justify-center px-6 text-sm text-muted-foreground">选择或新增渠道，填写密钥并管理模型。</div>
                </div>}
            </div>}
        </div>
    </div>;
}

function OfficialTrialPanel({ channels, hideInPicker, onToggleHide, signal }: {
    channels: ModelChannel[];
    hideInPicker: boolean;
    onToggleHide: (checked: boolean) => void;
    signal: AbortSignal;
}) {
    const account = useTrialStore((state) => state.account);
    const balance = useTrialStore((state) => state.balance);
    const error = useTrialStore((state) => state.error);
    const [refreshing, setRefreshing] = useState(false);
    const hideSwitchId = useId();

    const handleRefresh = async () => {
        if (refreshing || !account) return;
        setRefreshing(true);
        try {
            await refreshTrial(account);
        } finally {
            if (!signal.aborted) setRefreshing(false);
        }
    };

    return <div className="settings-network generation-workspace-controls flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="shrink-0 space-y-3 border-b border-(--channel-line) p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                    <h3 className="m-0 text-sm font-semibold">官方体验</h3>
                    <span className="rounded border border-(--channel-line) px-1.5 py-0.5 text-[11px] leading-none text-(--channel-secondary)">官方 · 只读</span>
                </div>
                <Button type="button" variant="ghost" size="xs" aria-busy={refreshing} disabled={refreshing} onClick={() => void handleRefresh()}>
                    {refreshing ? <LoaderCircle aria-hidden className="size-3.5 animate-spin" /> : <RefreshCw aria-hidden className="size-3.5" />}刷新
                </Button>
            </div>
            <p className="m-0 text-xs leading-5 text-(--channel-secondary)">
                云服务统一转发。图片按张扣体验点。文本和音频共用 token，分别按模型输出和朗读文案扣除。
            </p>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
                <span>剩余 <strong className="font-semibold">{balance?.available ?? "—"}</strong> 生图点 · <strong className="font-semibold">{balance?.tokenBalance?.toLocaleString() ?? "—"}</strong> token</span>
                {balance ? <span className="text-(--channel-secondary)">冻结 {balance.frozen} 点 · 已用 {balance.spent} 点</span> : null}
                {error ? <span role="alert" className="text-destructive">{error}</span> : null}
            </div>
            <div className="flex items-center justify-between gap-3 rounded-lg border border-(--channel-line) px-3 py-2.5">
                <div className="min-w-0">
                    <label htmlFor={hideSwitchId} className="block cursor-pointer text-xs font-medium">在模型选择器中隐藏官方模型</label>
                    <p id={`${hideSwitchId}-hint`} className="m-0 mt-0.5 text-xs text-(--channel-secondary)">开启后图片、音频和文本模型列表只显示自己的渠道。</p>
                </div>
                <SettingsNetworkSwitch id={hideSwitchId} aria-describedby={`${hideSwitchId}-hint`} checked={hideInPicker} onCheckedChange={onToggleHide} />
            </div>
        </div>
        <div className="thin-scrollbar min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-4">
            {channels.map((channel) => {
                const group = channel.groups[0];
                if (!group) return null;
                return <section key={channel.id} className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                        <h4 className="m-0 truncate text-sm font-semibold">{group.name}</h4>
                        <span className="shrink-0 text-xs text-(--channel-secondary)">{group.models.length} 个模型</span>
                    </div>
                    <div className="grid gap-2">
                        {group.models.map((model) => <article key={model.name} className="flex min-w-0 items-center justify-between gap-3 rounded-lg border border-(--channel-line) px-3 py-2.5">
                            <span className="flex min-w-0 items-center gap-2.5">
                                <ModelIcon model={model.name} className="size-5 shrink-0" />
                                <span className="min-w-0 truncate text-sm font-medium" title={model.name}>{model.name}</span>
                            </span>
                            <span className="flex shrink-0 items-center gap-2 text-xs text-(--channel-secondary)">
                                <span className="rounded border border-(--channel-line) px-1.5 py-0.5 text-[11px] leading-none">{modelCapabilityLabels[model.capability]}</span>
                                <span>{model.capability === "text" ? "按输出 token" : model.capability === "audio" ? "按朗读 token" : "1 点/张"}</span>
                            </span>
                        </article>)}
                    </div>
                </section>;
            })}
        </div>
    </div>;
}

function RemoveNavigationItem({ title, label, question, compact, onConfirm }: { title: string; label: string; question: string; compact?: boolean; onConfirm: () => void }) {
    return <ChannelRemoveConfirmation question={question} onConfirm={onConfirm}>
        <Button type="button" variant="ghost" size={compact ? "xs" : "default"} aria-label={label} title={title}
            className={`${styles.channelDelete} ${compact ? "w-6" : "w-8"} px-0!`}><Trash2 aria-hidden className={compact ? "size-3.5" : "size-4"} /></Button>
    </ChannelRemoveConfirmation>;
}
