import { nanoid } from "nanoid";
import { tool, zodSchema, type ToolSet } from "ai";
import { useAgentStore } from "@workbench/stores/use-agent-store";
import { modelOptionName } from "@workbench/stores/use-config-store";
import { buildCanvasToolRequest } from "@infinite-canvas/shared/canvas/tools/operations";
import { compactCanvasState, readCanvasNodes, summarizeCanvasChanges, parseToolInput } from "@infinite-canvas/shared/canvas/tools/tools";
import { toolDescriptions, toolInputSchemas, toolNames, type ToolName } from "@infinite-canvas/shared/canvas/tools/schemas";
import { canvasToolError } from "@infinite-canvas/shared/canvas/tools/errors";
import type { CanvasAgentOp } from "@infinite-canvas/shared/canvas/tools/types";
import { isSiteTool, readViewImage, runSiteTool } from "./agent-site-tools";
import { prepareAgentAudioFlow } from "./audio-flow";
import { discoverAgentTools } from "./plugin-tools";
import { pluginProjectBinding } from "@workbench/lib/plugins/runtime";
import type { GenerationReport } from "./generation-report";

export async function executeCanvasTool(name: ToolName, input: unknown, projectId: string, signal?: AbortSignal, reports?: GenerationReport[], turnSelection?: string[]) {
    signal?.throwIfAborted();
    const context = useAgentStore.getState().canvasContext;
    if (context?.snapshot.projectId !== projectId) throw new Error("CANVAS_CHANGED");
    const args = parseToolInput(name, input) as Record<string, unknown>;
    const { snapshot } = context;
    // 补查本轮选区时保留发送时的排除结果，不跟随生成或手动切换后的选区。
    if (name === "canvas_get_state") return compactCanvasState(args.selectedOnly && turnSelection ? { ...snapshot, selectedNodeIds: turnSelection } : snapshot, args);
    if (name === "canvas_get_nodes") return readCanvasNodes(snapshot, (args as { ids: string[] }).ids);
    if (isSiteTool(name)) return runSiteTool(name, args, { canvasSnapshot: snapshot, signal });
    const request = buildCanvasToolRequest(name, args, snapshot, nanoid);
    let ops = request.input.ops as CanvasAgentOp[];
    if (name === "canvas_create_generation_flow" && args.mode === "audio" && (reports || args.audioMode)) {
        ops = prepareAgentAudioFlow(ops, snapshot.nodes, args.audioMode === "clone");
    }
    // 内置聊天在回执中展示结果，保留用户选区，避免新节点自动成为下一轮参考。
    if (reports && name === "canvas_create_generation_flow" && args.autoRun) {
        const selection = ops.find((op) => op.type === "select_nodes");
        if (selection) selection.ids = snapshot.selectedNodeIds;
    }
    const next = await context.applyOps(ops, reports ? { signal, reports } : undefined);
    signal?.throwIfAborted();
    if (useAgentStore.getState().canvasContext?.applyOps !== context.applyOps) throw new Error("CANVAS_CHANGED");
    useAgentStore.getState().setCanvasContext({ ...context, snapshot: next });
    return summarizeCanvasChanges(snapshot, next, ops);
}

export async function createCanvasTools(projectId: string, signal?: AbortSignal, turnSelection?: string[]): Promise<ToolSet> {
    const builtins = Object.fromEntries(toolNames.map((name) => [name, tool({
        description: name === "canvas_create_generation_flow"
            ? "创建生成流程，mode 选择 text/image/video/audio。传入 referenceNodeIds 复用已有素材，省略 x、y 时自动在参考节点右侧分叉排布。音频 prompt 只写要念的正文，默认 audioMode=speech，只有 clone 会使用音频样本。autoRun=true 等待生成回执 generations，省略或 false 只创建流程。生成失败也会保留已创建节点。"
            : toolDescriptions[name],
        inputSchema: zodSchema(toolInputSchemas[name]),
        ...(name === "canvas_view_image" && {
            toModelOutput: async ({ output }: { output: unknown }) => {
                const { ok, result } = output as { ok: boolean; result?: { storageKey: string } };
                if (!ok || !result) return { type: "json" as const, value: output as never };
                const image = await readViewImage(result.storageKey);
                return { type: "content" as const, value: [{ type: "file" as const, mediaType: image.mimeType, data: { type: "data" as const, data: image.data } }] };
            },
        }),
        execute: async (input, { abortSignal }) => {
            try {
                const generations: GenerationReport[] = [];
                const current = signal && abortSignal ? AbortSignal.any([signal, abortSignal]) : abortSignal ?? signal;
                const result = await executeCanvasTool(name, input, projectId, current, generations, turnSelection);
                if (!generations.length) return { ok: true, result };
                const failed = generations.filter((item) => item.errors.length);
                if (!failed.length) return { ok: true, result, generations };
                const message = failed.flatMap((item) => item.errors.map((failure) => {
                    const label = [item.model && modelOptionName(item.model), failure.index && `第 ${failure.index} 项`, item.paused && "任务已暂停"].filter(Boolean).join(" · ");
                    return label ? `${label}：${failure.message}` : failure.message;
                })).join("\n");
                return { ok: false, result, generations, error: { code: "GENERATION_INCOMPLETE", message } };
            } catch (error) {
                return { ok: false, error: canvasToolError(error) };
            }
        },
    })]));
    const plugins = await discoverAgentTools(pluginProjectBinding?.projectId === projectId ? projectId : undefined, signal);
    return { ...builtins, ...Object.fromEntries(plugins.map(({ descriptor, inputSchema, execute }) => [descriptor.name, tool({
        description: descriptor.description, inputSchema: zodSchema(inputSchema),
        execute: async (input, { abortSignal }) => {
            try { return { ok: true, result: await execute(input, abortSignal) }; }
            catch (error) { return { ok: false, error: canvasToolError(error) }; }
        },
    })])) };
}
