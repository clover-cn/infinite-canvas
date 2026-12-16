import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { LoaderCircle, Plus, RefreshCw, Trash2 } from "lucide-react";
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from "@infinite-canvas/plugin-sdk/ui/select";
import { useEffect, useId, useState } from "react";
import { toast } from "sonner";
import type { ModelChannel } from "@infinite-canvas/shared/channels";
import { ModelIcon } from "@workbench/components/model-icon";
import { modelCapabilityLabels } from "@workbench/constant/labels";
import { createModelChannel, createModelGroup, normalizeChannelModels, updateChannels, useConfigStore } from "@workbench/stores/use-config-store";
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
    const trialAccount = useTrialStore((state) => state.account);
    const officialChannels = useTrialStore((state) => state.channels);
    const hasOfficial = officialChannels.length > 0;
    const officialSelected = hasOfficial && requestedSelection.channelId === OFFICIAL_CHANNEL_ID;
    const channels = config.channels;
    const selectedChannel = officialSelected ? undefined : (channels.find((channel) => channel.id === requestedSelection.channelId) ?? channels[0]);
    const groupId = selectedChannel?.groups.find((group) => group.id === requestedSelection.groupId)?.id ?? selectedChannel?.groups[0]?.id;

    useEffect(() => {
        // 打开渠道页时同步一次官方生图池状态，后台关闭「开放官方生成」后自动隐藏入口。
        if (trialAccount) void refreshTrial(trialAccount);
    }, [trialAccount]);
    const saveChannels = (next: ModelChannel[]) => {
        if (signal.aborted) return;
        void updateChannels(next).catch(() => {
            if (!signal.aborted) toast.error("渠道尚未保存，请检查连接后重新修改，或刷新后重试。", { ...workbenchMessageOptions.error, id: "channel-save" });
        });
    };
    const updateChannel = (channel: ModelChannel) => {
        const next = { ...channel, groups: channel.groups.map((group) => ({ ...group, models: normalizeChannelModels(group.models) })) };
        saveChannels(useConfigStore.getState().config.channels.map((item) => item.id === channel.id ? next : item));
    };
    const addChannel = () => {
        const channel = createModelChannel({ name: `渠道 ${channels.length + 1}`, groups: [createModelGroup({ name: "默认分组" })] });
        saveChannels([...channels, channel]);
        useConfigStore.setState({ configSelection: { tab: "builtin:channels", channelId: channel.id, groupId: channel.groups[0]?.id } });
    };
    const addGroup = (channel: ModelChannel) => {
        const group = createModelGroup({ name: `分组 ${channel.groups.length + 1}` });
        updateChannel({ ...channel, groups: [...channel.groups, group] });
        useConfigStore.setState({ configSelection: { tab: "builtin:channels", channelId: channel.id, groupId: group.id } });
    };
    const deleteChannel = (id: string) => {
        if (channels.length <= 1 && channels.some((channel) => channel.id === id)) {
            toast.warning("至少保留一个渠道", workbenchMessageOptions.warning);
            return;
        }
        saveChannels(channels.filter((channel) => channel.id !== id));
        if (selectedChannel?.id === id) useConfigStore.setState({ configSelection: { tab: "builtin:channels" } });
    };
    const deleteGroup = (channel: ModelChannel, id: string) => {
        const groups = channel.groups.filter((group) => group.id !== id);
        updateChannel({ ...channel, groups });
        if (selectedChannel?.id === channel.id && groupId === id) useConfigStore.setState({ configSelection: { tab: "builtin:channels", channelId: channel.id, groupId: groups[0]?.id } });
    };

    const chooseChannel = (id: string) => {
        if (id === OFFICIAL_CHANNEL_ID) {
            useConfigStore.setState({ configSelection: { tab: "builtin:channels", channelId: OFFICIAL_CHANNEL_ID } });
            return;
        }
        useConfigStore.setState({ configSelection: { tab: "builtin:channels", channelId: id, groupId: channels.find((channel) => channel.id === id)!.groups[0]?.id } });
    };
    const chooseGroup = (id: string) => useConfigStore.setState({ configSelection: { tab: "builtin:channels", channelId: selectedChannel!.id, groupId: id } });
    return <div className={`${styles.channels} flex min-h-0 flex-1 flex-col`}>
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
                {selectedChannel && <RemoveNavigationItem key={selectedChannel.id} title="删除渠道" label={`删除渠道 ${selectedChannel.name}`} question={`删除渠道「${selectedChannel.name}」及全部分组？`} onConfirm={() => deleteChannel(selectedChannel.id)} />}
            </div>
        </div>
        <div className="flex min-h-0 flex-1">
            <div data-channel-navigation className="settings-network generation-workspace-controls hidden w-44 shrink-0 flex-col border-r border-(--channel-line) lg:flex">
                <div className="flex h-14 shrink-0 items-center justify-between px-4"><h2 className="m-0 text-sm font-semibold">渠道</h2><Button type="button" variant="ghost" size="xs" className="w-6 px-0!" aria-label="新增渠道" title="新增渠道" onClick={addChannel}><Plus aria-hidden className="size-4" /></Button></div>
                <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain px-2 pb-3">
                    {hasOfficial ? <>
                        <div className={styles.channelOption} data-active={officialSelected}>
                            <button type="button" className={`${styles.channelName} col-span-full flex cursor-pointer items-center justify-between gap-1.5 py-2 text-left text-sm font-medium`} aria-current={officialSelected} title="官方体验" onClick={() => chooseChannel(OFFICIAL_CHANNEL_ID)}>
                                <span className="truncate">官方体验</span>
                                <span className="shrink-0 rounded border border-(--channel-line) px-1.5 py-0.5 text-[10px] leading-none font-normal text-(--channel-secondary)">官方</span>
                            </button>
                        </div>
                        <div className="border-t border-(--channel-line)" role="separator" />
                    </> : null}
                    {channels.map((channel) => <div key={channel.id} className={styles.channelOption} data-active={selectedChannel?.id === channel.id}>
                        <button type="button" className={`${styles.channelName} cursor-pointer py-2 text-left text-sm font-medium`} aria-current={selectedChannel?.id === channel.id} title={channel.name} onClick={() => chooseChannel(channel.id)}>{channel.name}</button>
                        <RemoveNavigationItem compact title="删除渠道" label={`删除渠道 ${channel.name}`} question={`删除渠道「${channel.name}」及全部分组？`} onConfirm={() => deleteChannel(channel.id)} />
                    </div>)}
                </div>
            </div>
            {officialSelected ? <OfficialTrialPanel
                channels={officialChannels}
                hideInPicker={config.hideTrialModels}
                onToggleHide={(checked) => updateConfig("hideTrialModels", checked)}
                signal={signal}
            /> : <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                {selectedChannel ? <div className="settings-network generation-workspace-controls shrink-0 border-b border-(--channel-line) p-4">
                    <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
                        <label className="grid min-w-0 gap-1.5 text-xs font-medium">渠道名称<Input className="settings-network-field text-sm! font-normal!" value={selectedChannel.name} onChange={(event) => updateChannel({ ...selectedChannel, name: event.target.value })} /></label>
                        <label className="grid min-w-0 gap-1.5 text-xs font-medium">服务地址<Input className="settings-network-field text-sm! font-normal!" value={selectedChannel.baseUrl} onChange={(event) => updateChannel({ ...selectedChannel, baseUrl: event.target.value })} placeholder="https://api.example.com" /></label>
                    </div>
                </div> : null}
                <div data-channel-navigation className="settings-network generation-workspace-controls shrink-0 border-b border-(--channel-line) p-3 lg:hidden">
                    <div className="mb-2 flex items-center justify-between text-xs"><span>Key 分组</span><Button type="button" variant="ghost" size="xs" className="w-6 px-0!" aria-label="新增分组" disabled={!selectedChannel} onClick={() => addGroup(selectedChannel!)}><Plus aria-hidden className="size-3.5" /></Button></div>
                    <div className="flex items-center gap-2">
                        <Select value={groupId} onValueChange={chooseGroup} disabled={!selectedChannel}>
                            <SelectTrigger aria-label="选择 Key 分组" className={styles.channelSelect}><SelectValue placeholder="选择分组" /></SelectTrigger>
                            <SelectContent>{(selectedChannel?.groups ?? []).map((group) => <SelectItem key={group.id} value={group.id}>{group.name}</SelectItem>)}</SelectContent>
                        </Select>
                        {selectedChannel && groupId && <RemoveNavigationItem key={groupId} title="删除分组" label="删除当前分组" question="删除此分组及其中的模型？" onConfirm={() => deleteGroup(selectedChannel, groupId)} />}
                    </div>
                </div>
                <div className="flex min-h-0 flex-1">
                    <div data-channel-navigation className="settings-network generation-workspace-controls hidden w-40 shrink-0 flex-col border-r border-(--channel-line) lg:flex">
                        <div className="flex h-14 shrink-0 items-center justify-between px-4"><h2 className="m-0 text-sm font-semibold">Key 分组</h2><Button type="button" variant="ghost" size="xs" className="w-6 px-0!" aria-label="新增分组" title="新增分组" disabled={!selectedChannel} onClick={() => addGroup(selectedChannel!)}><Plus aria-hidden className="size-4" /></Button></div>
                        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain px-2 pb-3">
                            {selectedChannel ? <>
                                {selectedChannel.groups.map((group) => <div key={group.id} className={styles.channelOption} data-active={groupId === group.id}>
                                    <button type="button" className={`${styles.channelName} cursor-pointer py-2 text-left text-sm`} aria-current={groupId === group.id} title={group.name} onClick={() => chooseGroup(group.id)}>{group.name}</button>
                                    <RemoveNavigationItem compact title="删除分组" label={`删除分组 ${group.name}`} question={`删除分组「${group.name}」及其中的模型？`} onConfirm={() => deleteGroup(selectedChannel, group.id)} />
                                </div>)}
                                {!selectedChannel.groups.length ? <p className="px-2 text-xs text-muted-foreground">点击 + 新增分组</p> : null}
                            </> : <p className="px-2 text-xs text-muted-foreground">请先选择渠道</p>}
                        </div>
                    </div>
                    <div className="min-h-0 min-w-0 flex-1">
                        {selectedChannel ? <ChannelEditorPanel key={`${selectedChannel.id}:${groupId ?? ""}`} channel={selectedChannel} groupId={groupId} onChange={updateChannel} /> : <div className="flex h-full flex-col">
                            <h2 className="m-0 flex h-14 shrink-0 items-center border-b border-(--channel-line) px-4 text-sm font-semibold">模型</h2>
                            <div className="flex flex-1 items-center justify-center px-6 text-sm text-muted-foreground">选择渠道和分组，管理模型及调用方式。</div>
                        </div>}
                    </div>
                </div>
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
                由云服务统一提供并转发，成功生成每张消耗 1 体验点。
            </p>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
                <span>剩余 <strong className="font-semibold">{balance?.available ?? "—"}</strong> 点</span>
                {balance ? <span className="text-(--channel-secondary)">冻结 {balance.frozen} 点 · 已用 {balance.spent} 点</span> : null}
                {error ? <span role="alert" className="text-destructive">{error}</span> : null}
            </div>
            <div className="flex items-center justify-between gap-3 rounded-lg border border-(--channel-line) px-3 py-2.5">
                <div className="min-w-0">
                    <label htmlFor={hideSwitchId} className="block cursor-pointer text-xs font-medium">在模型选择器中隐藏官方模型</label>
                    <p id={`${hideSwitchId}-hint`} className="m-0 mt-0.5 text-xs text-(--channel-secondary)">开启后生图模型列表只显示自己的渠道。</p>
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
                        <span className="shrink-0 text-xs text-(--channel-secondary)">{group.models.length} 个模型 · 1 点/张</span>
                    </div>
                    <div className="grid gap-2">
                        {group.models.map((model) => <article key={model.name} className="flex min-w-0 items-center justify-between gap-3 rounded-lg border border-(--channel-line) px-3 py-2.5">
                            <span className="flex min-w-0 items-center gap-2.5">
                                <ModelIcon model={model.name} className="size-5 shrink-0" />
                                <span className="min-w-0 truncate text-sm font-medium" title={model.name}>{model.name}</span>
                            </span>
                            <span className="flex shrink-0 items-center gap-2 text-xs text-(--channel-secondary)">
                                <span className="rounded border border-(--channel-line) px-1.5 py-0.5 text-[11px] leading-none">{modelCapabilityLabels[model.capability]}</span>
                                <span>1 点/张</span>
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
