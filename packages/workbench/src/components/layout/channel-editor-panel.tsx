import { usePluginStore } from "@workbench/stores/use-plugin-store";
import type { ChannelModel, ModelChannel, ModelGroup, ModelListFormat } from "@infinite-canvas/shared/channels";
import { ModelExecutionError, modelErrorMessages } from "@infinite-canvas/shared/model-http";
import { StorageError } from "@infinite-canvas/shared/storage-data";
import { modelCapabilityLabels } from "@workbench/constant/labels";
import { Button as SettingsButton } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input as SettingsInput } from "@infinite-canvas/plugin-sdk/ui/input";
import { ChevronRight, CircleAlert, CircleX, CodeXml, Layers, LoaderCircle, Plus, RefreshCw, Search, Trash2 } from "lucide-react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@infinite-canvas/plugin-sdk/ui/select";
import { useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";

import { ModelIcon } from "@workbench/components/model-icon";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { defaultCallScriptId, detectChannelModel, modelIconUrl } from "@workbench/lib/model-utils";
import { channels } from "@workbench/services/channels/runtime";
import { channelWrites, createModelGroup, useConfigStore } from "@workbench/stores/use-config-store";
import { listCallScripts, useCallScriptStore } from "@workbench/stores/use-call-script-store";
import { modelCapabilities } from "@infinite-canvas/shared/models";
import { ModelCallSelectModal } from "./model-call-select-modal";
import { ModelSelectModal, type FetchedModelList } from "./model-select-modal";
import { ChannelRemoveConfirmation } from "./channel-remove-confirmation";
import { ChannelSegments } from "./channel-segments";
import { SettingsPasswordInput } from "./settings-network-controls";
import styles from "./app-config-modal.module.css";

export function ChannelEditorPanel({ channel, onChange }: { channel: ModelChannel; onChange: (channel: ModelChannel) => void }) {
    usePluginStore((state) => state.revision);
    const savedScripts = useCallScriptStore((state) => state.scripts);
    const removedBuiltinIds = useCallScriptStore((state) => state.removedBuiltinIds);
    const pluginScripts = useCallScriptStore((state) => state.pluginScripts);
    const scripts = listCallScripts(savedScripts, removedBuiltinIds, pluginScripts);
    const [search, setSearch] = useState("");
    const searchInput = useRef<HTMLInputElement>(null);
    const [selected, setSelected] = useState(() => new Set<string>());
    const [manual, setManual] = useState("");
    const [listFormat, setListFormat] = useState<ModelListFormat>("openai");
    const [loading, setLoading] = useState(false);
    const [fetched, setFetched] = useState<FetchedModelList | null>(null);
    const request = useRef<AbortController | null>(null);
    const [callTarget, setCallTarget] = useState<{ model: ChannelModel; trigger: HTMLButtonElement } | null>(null);
    const group = channel.groups[0] ?? createModelGroup({ id: channel.id, name: "默认分组" });
    const keyInputId = useId();
    const [keyDraft, setKeyDraft] = useState<string>();
    const visibleModels = group.models.filter((model) => model.name.toLowerCase().includes(search.toLowerCase()));
    const selectedCount = visibleModels.filter((model) => selected.has(model.name)).length;
    const hasSavedKey = Boolean(group.apiKey || group.hasApiKey);

    useEffect(() => {
        setFetched(null);
        setLoading(false);
        return () => request.current?.abort();
    }, [channel.baseUrl]);

    const fetchButton = useRef<HTMLButtonElement>(null);
    const autoFetch = useConfigStore((state) => state.autoFetchGroupId === group.id);
    useEffect(() => {
        if (!autoFetch || !fetchButton.current) return;
        useConfigStore.setState({ autoFetchGroupId: null });
        void fetchModels(fetchButton.current);
    }, [autoFetch]);

    const patchGroup = (value: Partial<ModelGroup>) => {
        if (value.apiKey !== undefined) {
            request.current?.abort();
            setFetched(null);
            setLoading(false);
        }
        onChange({ ...channel, groups: [{ ...group, ...value }] });
    };
    const updateModel = (model: ChannelModel) => patchGroup({ models: group.models.map((current) => current.name === model.name ? model : current) });
    const selectModels = (names: string[], checked: boolean) => {
        setSelected((current) => {
            const next = new Set(current);
            names.forEach((name) => checked ? next.add(name) : next.delete(name));
            return next;
        });
    };
    const removeModels = (names: Set<string>) => {
        patchGroup({ models: group.models.filter((model) => !names.has(model.name)) });
        setSelected((current) => new Set([...current].filter((name) => !names.has(name))));
    };
    const addModels = (names: string[]) => {
        const current = useConfigStore.getState().config.channels.find((item) => item.id === channel.id)!;
        const currentGroup = current.groups[0] ?? group;
        onChange({
            ...current,
            groups: [{
                ...currentGroup,
                models: [...currentGroup.models, ...names.filter((name) => !currentGroup.models.some((model) => model.name === name)).map(detectChannelModel)],
            }],
        });
        setSearch("");
    };
    const addManual = () => {
        const trimmed = manual.trim();
        if (!trimmed) return;
        addModels([trimmed]);
        setManual("");
    };
    const fetchModels = async (trigger: HTMLButtonElement) => {
        if (!channel.baseUrl || !hasSavedKey) {
            toast.error("请先填写服务地址和 API Key", workbenchMessageOptions.error);
            return;
        }
        request.current?.abort();
        const controller = new AbortController();
        request.current = controller;
        setLoading(true);
        try {
            await channelWrites.flush();
            const models = [...new Set(await channels.listModels(channel, group, listFormat, controller.signal))];
            if (controller.signal.aborted) return;
            if (!models.length) {
                toast.info("未获取到可用模型", workbenchMessageOptions.info);
            } else if (models.length > 5) {
                setFetched({ models, trigger, signal: controller.signal });
            } else {
                addModels(models);
                toast.success(`已拉取 ${models.length} 个模型`, workbenchMessageOptions.success);
            }
        } catch (error) {
            if (!controller.signal.aborted) toast.error(error instanceof ModelExecutionError ? modelErrorMessages[error.code] : error instanceof StorageError ? error.message : modelErrorMessages.MODEL_LIST_FAILED, workbenchMessageOptions.error);
        } finally {
            if (!controller.signal.aborted) setLoading(false);
        }
    };

    return (
        <div className="thin-scrollbar flex h-full min-h-0 flex-col overflow-y-auto overscroll-contain lg:overflow-hidden">
            {/* 渠道基础连接信息卡片 */}
            <div className="channel-connection settings-network generation-workspace-controls shrink-0 border-b border-(--channel-line) p-4">
                <div className="space-y-3 rounded-xl border border-(--channel-line) bg-muted/20 p-3.5">
                    <div className="grid min-w-0 gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
                        <label className="grid min-w-0 gap-1.5 text-xs font-medium text-(--channel-secondary)">
                            渠道名称
                            <SettingsInput
                                className="settings-network-field text-sm! font-normal! text-foreground"
                                value={channel.name}
                                onChange={(event) => onChange({ ...channel, name: event.target.value })}
                                placeholder="例如：OpenAI、DeepSeek"
                            />
                        </label>
                        <label className="grid min-w-0 gap-1.5 text-xs font-medium text-(--channel-secondary)">
                            服务地址
                            <SettingsInput
                                className="settings-network-field font-mono! text-[13px]! font-normal! text-foreground"
                                value={channel.baseUrl}
                                onChange={(event) => onChange({ ...channel, baseUrl: event.target.value })}
                                placeholder="https://api.example.com"
                            />
                        </label>
                    </div>
                    <div className="grid min-w-0 gap-1.5">
                        <div className="flex items-center justify-between gap-2">
                            <label htmlFor={keyInputId} className="text-xs font-medium text-(--channel-secondary)">API Key</label>
                            {hasSavedKey ? (
                                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                                    <span aria-hidden className="size-1.5 rounded-full bg-emerald-500" />已配置
                                </span>
                            ) : null}
                        </div>
                        <SettingsPasswordInput
                            id={keyInputId}
                            label="密钥"
                            value={keyDraft ?? group.apiKey ?? ""}
                            onChange={(event) => setKeyDraft(event.target.value)}
                            onBlur={() => {
                                if (keyDraft !== undefined && keyDraft !== (group.apiKey ?? "")) patchGroup({ apiKey: keyDraft, hasApiKey: Boolean(keyDraft) });
                                setKeyDraft(undefined);
                            }}
                            placeholder={group.hasApiKey ? "已保存，输入新密钥可替换" : "填写此渠道的 API Key"}
                        />
                    </div>
                </div>
            </div>

            {/* 模型管理区 */}
            <div className="flex min-h-0 flex-1 flex-col p-4 lg:overflow-hidden">
                <div className="channel-models settings-network generation-workspace-controls flex min-h-0 flex-1 flex-col gap-3 max-lg:flex-none">
                    {/* 模型标题行与拉取模型操作 */}
                    <div className="flex shrink-0 flex-wrap items-center justify-between gap-2.5">
                        <div className="flex items-center gap-2">
                            <h3 className="m-0 text-sm font-semibold">模型</h3>
                            <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium tabular-nums text-(--channel-secondary)">
                                {group.models.length}
                            </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                            <Select value={listFormat} onValueChange={(value) => setListFormat(value as ModelListFormat)} disabled={loading}>
                                <SelectTrigger aria-label="列表格式" className={`${styles.channelSelect} h-8 w-36 flex-none! font-mono text-xs`}><SelectValue /></SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="openai" className="font-mono text-xs">/v1/models</SelectItem>
                                    <SelectItem value="gemini" className="font-mono text-xs">/v1beta/models</SelectItem>
                                </SelectContent>
                            </Select>
                            <SettingsButton
                                ref={fetchButton}
                                type="button"
                                size="sm"
                                variant="outline"
                                className="h-8 shrink-0 px-3 text-xs!"
                                aria-disabled={loading}
                                aria-busy={loading}
                                onClick={(event) => { if (!loading) void fetchModels(event.currentTarget); }}
                            >
                                {loading ? <LoaderCircle aria-hidden className="size-3.5 animate-spin" /> : <RefreshCw aria-hidden className="size-3.5" />}
                                拉取模型列表
                            </SettingsButton>
                        </div>
                    </div>

                    {/* 手动添加模型 + 搜索过滤 */}
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                        <div className="flex min-w-[200px] flex-1 items-center gap-2">
                            <SettingsInput
                                className="settings-network-field min-w-0 flex-1 text-sm!"
                                aria-label="输入模型名称"
                                value={manual}
                                onChange={(event) => setManual(event.target.value)}
                                onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) addManual(); }}
                                placeholder="输入模型名称，回车添加"
                            />
                            <SettingsButton type="button" size="sm" variant="outline" className="h-8 shrink-0 px-3 text-xs!" disabled={!manual.trim()} onClick={addManual}>
                                <Plus aria-hidden className="size-3.5" />添加
                            </SettingsButton>
                        </div>
                        {group.models.length ? (
                            <div className="settings-network-field flex w-full items-center gap-1.5 sm:w-48">
                                <Search aria-hidden className="size-3.5 shrink-0 text-(--channel-tertiary)" />
                                <SettingsInput ref={searchInput} aria-label="搜索模型" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="搜索模型" />
                                <button type="button" className={search ? undefined : "invisible"} aria-label="清空搜索" onClick={() => { setSearch(""); searchInput.current?.focus(); }}>
                                    <CircleX aria-hidden className="size-3.5" />
                                </button>
                            </div>
                        ) : null}
                    </div>

                    {/* 模型列表容器或空态引导卡片 */}
                    {group.models.length ? (
                        <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-(--channel-line) bg-background/50">
                            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-(--channel-line) bg-muted/25 px-3 py-2 text-xs">
                                <label className="flex cursor-pointer items-center gap-2 text-(--channel-secondary) has-disabled:cursor-not-allowed has-disabled:text-muted-foreground">
                                    <input
                                        type="checkbox"
                                        className="workbench-checkbox size-4"
                                        checked={Boolean(visibleModels.length && selectedCount === visibleModels.length)}
                                        ref={(input) => { if (input) input.indeterminate = Boolean(selectedCount && selectedCount !== visibleModels.length); }}
                                        disabled={!visibleModels.length}
                                        onChange={(event) => selectModels(visibleModels.map((model) => model.name), event.target.checked)}
                                    />
                                    <span>{selected.size ? `已选 ${selected.size} 项` : "全选当前列表"}</span>
                                </label>
                                {selected.size ? (
                                    <div className="flex items-center gap-1">
                                        <SettingsButton type="button" variant="ghost" size="xs" onClick={() => setSelected(new Set())}>取消选择</SettingsButton>
                                        <ChannelRemoveConfirmation question={`移除选中的 ${selected.size} 个模型？`} action="移除" fallbackFocus={searchInput} onConfirm={() => removeModels(selected)}>
                                            <SettingsButton type="button" variant="ghost" size="xs" className="text-destructive! hover:bg-destructive/10!">
                                                <Trash2 aria-hidden className="size-3.5" />批量移除（{selected.size}）
                                            </SettingsButton>
                                        </ChannelRemoveConfirmation>
                                    </div>
                                ) : (
                                    <span className="text-[11px] text-(--channel-tertiary)">点击调用方式可切换协议脚本</span>
                                )}
                            </div>
                            <div className="thin-scrollbar min-h-0 flex-1 divide-y divide-(--channel-line) overflow-auto overscroll-contain">
                                {visibleModels.length ? visibleModels.map((model) => {
                                    const script = scripts.find((item) => item.id === (model.scriptId ?? defaultCallScriptId(model.name, model.capability)) && item.capability === model.capability);
                                    return (
                                        <article key={model.name} className="grid min-w-[30rem] grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)_auto_auto] items-center gap-3 px-3 py-2.5 transition-colors hover:bg-muted/25">
                                            <span className="flex min-w-0 items-center gap-2.5">
                                                <input type="checkbox" className="workbench-checkbox size-4 shrink-0" aria-label={`选择模型 ${model.name}`} checked={selected.has(model.name)} onChange={(event) => selectModels([model.name], event.target.checked)} />
                                                <ModelIcon model={model.name} className="size-5 shrink-0" />
                                                <span className="min-w-0 truncate text-sm font-medium" title={model.name}>{model.name}</span>
                                            </span>
                                            <div className="min-w-0">
                                                <SettingsButton
                                                    type="button"
                                                    size="xs"
                                                    variant="ghost"
                                                    className="max-w-full justify-start gap-1.5 rounded-md px-2 text-(--channel-secondary) hover:text-foreground"
                                                    style={script ? undefined : { color: "var(--channel-warning)" }}
                                                    aria-haspopup="dialog"
                                                    aria-label={`${model.name} 选择调用方式`}
                                                    title={script?.name ?? "选择调用方式"}
                                                    onClick={(event) => setCallTarget({ model, trigger: event.currentTarget })}
                                                >
                                                    {script?.logo ? <img src={modelIconUrl(script.logo)} alt="" className={`size-3.5 shrink-0 object-contain ${script.invertInDark ? "dark:invert" : ""}`} /> : script ? <CodeXml aria-hidden="true" className="size-3.5 shrink-0" /> : <CircleAlert aria-hidden="true" className="size-3.5 shrink-0" />}
                                                    <span className="min-w-0 truncate text-left text-xs">{script?.name ?? "选择调用方式"}</span>
                                                    <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 opacity-60" />
                                                </SettingsButton>
                                            </div>
                                            <ChannelSegments label={`${model.name} 的用途`} options={modelCapabilities} labels={modelCapabilityLabels} value={model.capability} onChange={(capability) => updateModel({ ...model, capability, scriptId: defaultCallScriptId(model.name, capability) })} />
                                            <ChannelRemoveConfirmation question={`移除模型「${model.name}」？`} action="移除" fallbackFocus={searchInput} onConfirm={() => removeModels(new Set([model.name]))}>
                                                <SettingsButton type="button" variant="ghost" size="xs" className={`${styles.channelDelete} w-6 px-0!`} aria-label={`移除模型 ${model.name}`} title={`移除模型 ${model.name}`}>
                                                    <Trash2 aria-hidden className="size-3.5" />
                                                </SettingsButton>
                                            </ChannelRemoveConfirmation>
                                        </article>
                                    );
                                }) : <div className="py-10 text-center text-xs text-(--channel-secondary)">没有匹配的模型，请调整搜索词。</div>}
                            </div>
                        </div>
                    ) : (
                        <div className="flex flex-1 flex-col items-center justify-center gap-2.5 rounded-xl border border-dashed border-(--channel-line) bg-muted/15 px-6 py-10 text-center">
                            <div className="grid size-10 place-items-center rounded-xl border border-(--channel-line) bg-background text-(--channel-secondary) shadow-xs">
                                <Layers aria-hidden className="size-4" />
                            </div>
                            <div className="space-y-1">
                                <p className="m-0 text-sm font-medium">还没有添加模型</p>
                                <p className="m-0 max-w-sm text-xs leading-relaxed text-(--channel-secondary)">
                                    填写服务地址与 API Key 后点击「拉取模型列表」，或直接在上方输入模型名称添加。
                                </p>
                            </div>
                        </div>
                    )}
                </div>
            </div>
            {fetched ? <ModelSelectModal channelName={channel.name} group={group} {...fetched} onConfirm={addModels} onClose={() => setFetched(null)} /> : null}
            {callTarget ? <ModelCallSelectModal {...callTarget} onSelect={updateModel} onClose={() => setCallTarget(null)} /> : null}
        </div>
    );
}
