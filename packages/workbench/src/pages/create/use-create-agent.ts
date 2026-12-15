import { useCallback, useEffect, useRef, useState } from "react";
import { nanoid } from "nanoid";
import { channelWrites, getModelConfigIssue, resolveModelRequestConfig, type AiConfig } from "@workbench/stores/use-config-store";
import { callScriptsReady } from "@workbench/stores/use-call-script-store";
import type { AgentTokenUsage } from "@workbench/lib/agent/agent-chat-usage";
import { runModelCall } from "@workbench/services/api/model-plugin";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { hasToolCall, type ModelMessage } from "ai";
import type { TextAgentResult } from "@workbench/services/api/text-agent";
import type { ReferenceImage } from "@workbench/types/image";
import type { ImageLog } from "@workbench/services/create/logs";
import { agentTitle, deleteAgentThread, readAgentThreads, saveAgentThread, type CreateAgentItem, type CreateAgentThread } from "@workbench/services/create/agent-logs";
import { buildAgentSystemPrompt, collectAgentImages, describeAgentImages, resolveAgentToolReferences } from "./create-agent-images";
import { createAgentSystemPrompt, createCreateAgentTools } from "./create-agent-tools";
import { finishWorkspaceTurn, startWorkspaceTurn } from "@workbench/services/lan-workspace";
import { storage } from "@workbench/services/storage/runtime";
import { finishWork, removeWork, startWork } from "@workbench/stores/use-work-status-store";
import { toast } from "sonner";

type SendOptions = { references: ReferenceImage[]; carryError?: boolean };
type RunOptions = SendOptions & { visible?: boolean; notice?: string };

function usageOf(usage: { inputTokens?: number; outputTokens?: number; outputTokenDetails?: { reasoningTokens?: number }; inputTokenDetails?: { cacheReadTokens?: number } }): AgentTokenUsage {
    return {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        reasoningTokens: usage.outputTokenDetails?.reasoningTokens,
        cacheReadTokens: usage.inputTokenDetails?.cacheReadTokens,
    };
}

function safeOutput(output: unknown) {
    try {
        const text = JSON.stringify(output);
        return text.length > 24000 ? `${text.slice(0, 24000)}…` : text;
    } catch {
        return String(output);
    }
}

/**
 * 创作页 Agent 会话：复用文本模型的工具循环，生成结果继续写入普通创作记录。
 */
export function useCreateAgent({ config, openConfigDialog }: {
    config: AiConfig;
    openConfigDialog: (shouldPromptContinue?: boolean) => void;
}) {
    const [threads, setThreads] = useState<CreateAgentThread[]>([]);
    const [ready, setReady] = useState(false);
    const [runningSession, setRunningSession] = useState<string | null>(null);
    const [compacting, setCompacting] = useState(false);
    const threadsRef = useRef<CreateAgentThread[]>([]);
    const runRef = useRef<AbortController | null>(null);
    const removedRef = useRef(new Set<string>());

    useEffect(() => {
        const controller = new AbortController();
        let epoch = 0;
        const refresh = () => {
            if (runRef.current) return;
            const read = ++epoch;
            void readAgentThreads(controller.signal).then((loaded) => {
                if (controller.signal.aborted || runRef.current || read !== epoch) return;
                threadsRef.current = loaded;
                setThreads(loaded);
                setReady(true);
            }).catch((error) => {
                if (controller.signal.aborted || read !== epoch) return;
                console.error("[create-agent] read threads", error);
                setReady(true);
            });
        };
        refresh();
        const unsubscribe = storage.agentRecords.subscribe?.(refresh);
        return () => { controller.abort(); unsubscribe?.(); };
    }, []);

    useEffect(() => () => runRef.current?.abort(), []);

    const commit = useCallback((thread: CreateAgentThread) => {
        if (removedRef.current.has(thread.id)) return;
        threadsRef.current = [thread, ...threadsRef.current.filter((item) => item.id !== thread.id)];
        setThreads(threadsRef.current);
    }, []);

    const patchItem = useCallback(async (sessionId: string, itemId: string, updater: (item: CreateAgentItem) => CreateAgentItem) => {
        const current = threadsRef.current.find((thread) => thread.id === sessionId);
        if (!current) return;
        const next = { ...current, items: current.items.map((item) => item.id === itemId ? updater(item) : item), updatedAt: Date.now() };
        const saved = await saveAgentThread(next);
        if (saved) commit(saved);
    }, [commit]);

    const send = useCallback(async (sessionId: string, prompt: string, options: RunOptions, onAccepted?: () => void) => {
        const text = prompt.trim();
        if (!text || runRef.current) return;
        const controller = new AbortController();
        const { signal } = controller;
        runRef.current = controller;
        let turn: Awaited<ReturnType<typeof startWorkspaceTurn>>;
        let current = threadsRef.current.find((item) => item.id === sessionId);
        try {
            turn = await startWorkspaceTurn(sessionId, signal);
            const stored = await storage.agentRecords.getItem<CreateAgentThread>(sessionId);
            if (current && !stored) throw new Error("CREATE_SESSION_DELETED");
            current = stored ?? undefined;
            signal.throwIfAborted();
        } catch (error) {
            if (turn) await finishWorkspaceTurn(turn, signal.aborted ? "cancelled" : "failed");
            runRef.current = null;
            if (!signal.aborted) toast.error(error instanceof Error && error.message === "WORKSPACE_TURN_BUSY" ? "该对话正在其他设备上生成。" : "暂时无法开始对话，请检查工作区连接。");
            return;
        }
        const entry: CreateAgentItem = options.visible === false
            ? { id: nanoid(), role: "notice", text: options.notice || "继续执行后续步骤。", createdAt: Date.now() }
            : { id: nanoid(), role: "user", text, createdAt: Date.now(), ...(options.references.length ? { references: options.references } : {}) };
        const items: CreateAgentItem[] = [...(current?.items ?? []), entry];
        const legacyOutputs = new Map<string, ReferenceImage[]>();
        for (const item of current?.items ?? []) {
            if (item.role !== "tool" || item.toolName !== "generate_image" || !item.logId || item.outputs?.length) continue;
            const log = await storage.imageRecords.getItem<ImageLog>(item.logId).catch(() => null);
            if (!log?.images?.length) continue;
            legacyOutputs.set(item.logId, log.images.map((img, index) => ({
                id: img.id,
                name: log.images.length > 1 ? `生成结果 ${index + 1}.png` : "生成结果.png",
                type: img.mimeType || "image/png",
                storageKey: img.storageKey,
                ...(img.storageKey ? {} : { dataUrl: img.dataUrl }),
            })));
        }
        const availableImages = collectAgentImages(items, legacyOutputs);
        const uploadedLabels = options.visible === false || !options.references.length ? [] : describeAgentImages(options.references, availableImages);
        const modelUserText = uploadedLabels.length ? `[本轮附带参考图：${uploadedLabels.join("、")}]\n${text}` : text;
        const messages: ModelMessage[] = [...(current?.messages ?? []), { role: "user", content: modelUserText }];
        const now = Date.now();
        const thread: CreateAgentThread = {
            id: sessionId,
            title: current?.title || agentTitle(text),
            createdAt: current?.createdAt ?? now,
            updatedAt: now,
            items,
            messages,
            contextTokens: current?.contextTokens,
        };
        let latest = thread;
        const update = (nextItems: CreateAgentItem[], nextMessages = latest.messages) => {
            latest = { ...latest, items: nextItems, messages: nextMessages, updatedAt: Date.now() };
            commit(latest);
        };
        let saves = Promise.resolve();
        const persist = (next: CreateAgentThread, createIfMissing = false) => {
            commit(next);
            saves = saves.then(async () => {
                if (removedRef.current.has(sessionId)) return;
                const saved = await saveAgentThread(next, createIfMissing);
                if (!saved) {
                    removedRef.current.add(sessionId);
                    threadsRef.current = threadsRef.current.filter((item) => item.id !== sessionId);
                    setThreads(threadsRef.current);
                    controller.abort();
                } else if (saved.title !== latest.title) {
                    latest = { ...latest, title: saved.title };
                    commit(latest);
                }
            });
            void saves.catch(() => {});
        };
        persist(thread, !current);
        setRunningSession(sessionId);
        const workKey = `agent:${nanoid()}`;
        startWork("session", sessionId, workKey, { carryError: options.carryError });
        let status: "completed" | "cancelled" | "failed" = "completed";
        const toolItemIds = new Map<string, string>();
        let assistantId = "";
        let pendingReasoning = "";
        try {
            await Promise.all([callScriptsReady, channelWrites.flush(), saves]);
            onAccepted?.();
            signal.throwIfAborted();
            if (getModelConfigIssue(config, config.textModel)) {
                openConfigDialog(true);
                throw new Error("TEXT_CONFIG_MISSING");
            }
            const requestConfig = resolveModelRequestConfig(config, config.textModel);
            requestConfig.reasoningEffort = requestConfig.agentSettings?.reasoningEffort ?? config.reasoningEffort;
            const result = await runModelCall<TextAgentResult>({
                capability: "text",
                script: requestConfig.script,
                config: requestConfig,
                tools: createCreateAgentTools(),
                stopWhen: hasToolCall("generate_image", "generate_video", "generate_audio"),
                messages: [{ role: "system", content: buildAgentSystemPrompt(createAgentSystemPrompt, availableImages) }, ...messages],
                contextTokens: latest.contextTokens,
                signal,
                onAgentCompacting: (value) => setCompacting(value),
                onAgentContextCompacted: (compactedMessages, usage) => {
                    latest = {
                        ...latest,
                        messages: compactedMessages.slice(1),
                        contextTokens: undefined,
                        updatedAt: Date.now(),
                        items: [...latest.items, { id: nanoid(), role: "notice", text: "已压缩较早的对话，保留最近两轮原文。", usage: usageOf(usage), createdAt: Date.now() }],
                    };
                    persist(latest);
                },
                onReasoningDelta: (text) => {
                    if (!assistantId) { pendingReasoning += text; return; }
                    update(latest.items.map((item) => item.id === assistantId && item.role === "assistant" ? { ...item, reasoning: (item.reasoning ?? "") + text } : item));
                },
                onAgentEvent: (event) => {
                    if (event.type === "start-step") {
                        assistantId = nanoid();
                        const reasoning = pendingReasoning || undefined;
                        pendingReasoning = "";
                        update([...latest.items, { id: assistantId, role: "assistant", text: "", reasoning, status: "running", createdAt: Date.now() }]);
                    } else if (event.type === "text-delta") {
                        update(latest.items.map((item) => item.id === assistantId && item.role === "assistant" ? { ...item, text: item.text + event.text } : item));
                    } else if (event.type === "reasoning-delta") {
                        update(latest.items.map((item) => item.id === assistantId && item.role === "assistant" ? { ...item, reasoning: (item.reasoning ?? "") + event.text } : item));
                    } else if (event.type === "tool-call") {
                        // 每次 update_plan 都在当前时间线位置新增一张规划卡片，不回头改写之前的计划。
                        const id = nanoid();
                        const references = resolveAgentToolReferences(event.toolName, event.input, availableImages, options.references);
                        toolItemIds.set(event.toolCallId, id);
                        update([...latest.items, { id, role: "tool", toolName: event.toolName, input: event.input, status: "running", createdAt: Date.now(), ...(references !== undefined ? { references } : {}) }]);
                        persist(latest);
                    } else if (event.type === "tool-result") {
                        const id = toolItemIds.get(event.toolCallId);
                        if (!id) return;
                        const output = event.output && typeof event.output === "object" ? event.output as { ok?: boolean; status?: string } : null;
                        const failed = Boolean(output && output.ok === false);
                        const waiting = output?.status === "awaiting_confirmation";
                        update(latest.items.map((item) => item.id === id && item.role === "tool" ? { ...item, status: failed ? "failed" : waiting ? "waiting" : "done", output: safeOutput(event.output) } : item));
                        persist(latest);
                    } else if (event.type === "tool-error") {
                        const id = toolItemIds.get(event.toolCallId);
                        if (!id) return;
                        update(latest.items.map((item) => item.id === id && item.role === "tool" ? { ...item, status: "failed", output: "工具没有完成，请稍后重试。" } : item));
                        persist(latest);
                    } else if (event.type === "finish-step") {
                        const usage = usageOf(event.usage);
                        latest = {
                            ...latest,
                            contextTokens: event.usage.inputTokens !== undefined && event.usage.outputTokens !== undefined ? event.usage.inputTokens + event.usage.outputTokens : latest.contextTokens,
                        };
                        update(latest.items.map((item) => item.id === assistantId && item.role === "assistant" ? { ...item, status: "done", usage } : item));
                        persist(latest);
                    }
                },
                onAgentStepEnd: (step) => {
                    latest = { ...latest, messages: [...latest.messages, ...step.response.messages], updatedAt: Date.now() };
                    persist(latest);
                },
            });
            if (typeof result === "string" || !result.messages) throw new Error("TEXT_TOOLS_UNSUPPORTED");
            signal.throwIfAborted();
            const lastUser = latest.items.findLastIndex((item) => item.role === "user");
            const responded = latest.items.slice(lastUser + 1).some((item) => item.role === "tool" || item.role === "notice" || item.role === "assistant" && item.text.trim());
            if (!responded) {
                latest = { ...latest, items: [...latest.items, { id: nanoid(), role: "error", text: "模型本次没有返回内容，请重试或更换文本模型。", createdAt: Date.now() }] };
                persist(latest);
            }
        } catch (error) {
            status = signal.aborted ? "cancelled" : "failed";
            if (removedRef.current.has(sessionId)) return;
            const aborted = signal.aborted;
            const message = aborted ? "已停止本次 Agent 运行，已完成的生成保留在记录中。"
                : error instanceof ModelExecutionError ? error.message
                : error instanceof Error && error.message === "TEXT_TOOLS_UNSUPPORTED" ? "当前调用方式不支持工具调用，请在渠道设置中选择支持工具调用的文本模型或调用方式。"
                    : error instanceof Error && error.message === "TEXT_CONFIG_MISSING" ? "请先在渠道设置中选择可用的文本模型。"
                        : error instanceof Error && error.message === "CHAT_COMPACTION_FAILED" ? "上下文压缩没有完成，本次运行已停止。可稍后重试，或新建对话继续。"
                            : error instanceof Error && error.message === "CHAT_CONTEXT_TOO_RECENT" ? "最近两轮内容需要保留，目前没有更早的内容可以压缩，请新建对话后继续。"
                                : "本次 Agent 运行没有完成，请检查模型与渠道设置后重试。";
            const nextItems = latest.items.map((item) => (item.role === "assistant" || item.role === "tool") && item.status === "running" ? { ...item, status: "failed" as const } : item);
            latest = { ...latest, items: [...nextItems, { id: nanoid(), role: "error", text: message, createdAt: Date.now() }] };
            persist(latest);
        } finally {
            try { await saves; } catch { status = "failed"; }
            if (turn) await finishWorkspaceTurn(turn, status);
            finishWork("session", sessionId, workKey, status === "completed" ? "success" : status === "failed" ? "error" : "cancelled");
            runRef.current = null;
            setRunningSession(null);
            setCompacting(false);
        }
    }, [commit, config, openConfigDialog]);

    // 用户确认生成后带着结果继续同一轮对话，让 Agent 接着执行规划里的下一步。
    const continueGeneration = useCallback((sessionId: string, note: string, options: SendOptions) => {
        const current = threadsRef.current.find((thread) => thread.id === sessionId);
        if (!current || runRef.current || current.items.some((item) => item.role === "tool" && (item.status === "waiting" || item.status === "generating"))) return;
        return send(sessionId, note, { ...options, visible: false, notice: options.carryError ? "已将生成失败信息反馈给 Agent。" : "已确认生成，继续执行后续步骤。" });
    }, [send]);

    const stop = useCallback(() => runRef.current?.abort(), []);

    const remove = useCallback(async (sessionId: string) => {
        await deleteAgentThread(sessionId);
        removeWork("session", sessionId);
        removedRef.current.add(sessionId);
        threadsRef.current = threadsRef.current.filter((item) => item.id !== sessionId);
        setThreads(threadsRef.current);
        if (runningSession === sessionId) runRef.current?.abort();
    }, [runningSession]);

    return { threads, ready, runningSession, compacting, send, continueGeneration, stop, remove, patchItem };
}
