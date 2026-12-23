import type { CanvasAgentOp } from "@infinite-canvas/shared/canvas/tools/types";
import type { CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import { audioReferenceError } from "@infinite-canvas/shared/model-http";
import { readNodeResource } from "@workbench/lib/canvas/node-registry";
import { defaultCallScriptId } from "@workbench/lib/model-utils";
import { listCallScripts } from "@workbench/stores/use-call-script-store";
import { findGroupModel, resolveModelForCapability, useConfigStore, type AiConfig } from "@workbench/stores/use-config-store";

export function agentAudioScript(config: AiConfig, id: string) {
    const model = findGroupModel(config, id)?.model;
    if (model?.capability !== "audio") return;
    const scriptId = model.scriptId ?? defaultCallScriptId(model.name, "audio");
    return listCallScripts().find((script) => script.id === scriptId && script.capability === "audio");
}

/** 先按原参考节点排布，再区分配音设置和实际要发送的声音样本。 */
export function prepareAgentAudioFlow(ops: CanvasAgentOp[], nodes: CanvasNodeData[], clone: boolean) {
    const target = ops.find((op) => op.type === "add_node");
    if (!target?.metadata) throw new Error("INVALID_ARGUMENTS");
    const metadata = target.metadata;
    const ids = new Set(ops.flatMap((op) => op.type === "connect_nodes" ? [op.fromNodeId] : []));
    let sampleCount = 0;
    const audioInputs = new Set<string>();
    const groupTexts = new Map<string, string[]>();
    for (const node of nodes) {
        const group = node.metadata?.groupId;
        if (!ids.has(node.id) && !(group && ids.has(group))) continue;
        const resource = readNodeResource(node);
        if (group && ids.has(group) && resource?.kind === "text" && !ids.has(node.id)) {
            const texts = groupTexts.get(group) ?? [];
            texts.push(node.id);
            groupTexts.set(group, texts);
        }
        if (node.type !== "audio" && resource?.kind !== "audio") continue;
        audioInputs.add(node.id);
        if (group) audioInputs.add(group);
        if (resource?.kind === "audio" && (resource.storageKey || resource.url)) sampleCount++;
    }
    const { config } = useConfigStore.getState();
    const source = !clone && ids.size === 1 ? nodes.find((node) => node.type === "audio" && ids.has(node.id))?.metadata : undefined;
    if (source?.model && (!metadata.model || metadata.model === source.model)) {
        const script = agentAudioScript(config, source.model);
        if (script && script.audioReference !== "required") {
            metadata.model = source.model;
            metadata.audioVoice ??= source.audioVoice;
            metadata.audioInstructions ??= source.audioInstructions;
            metadata.audioSpeed ??= source.audioSpeed;
            metadata.audioFormat ??= source.audioFormat;
        }
    }
    if (ops.some((op) => op.type === "run_generation")) {
        if (clone && !sampleCount) throw new Error("AUDIO_SAMPLE_MISSING");
        const script = agentAudioScript(config, metadata.model || resolveModelForCapability(config, undefined, "audio"));
        if (!script) throw new Error("MODEL_CONFIG_MISSING");
        const issue = audioReferenceError(script, clone ? sampleCount : 0);
        if (issue) throw new Error(issue);
    }
    if (clone) {
        delete metadata.audioVoice;
        return ops;
    }
    // 音频连线始终表示克隆，普通配音遇到混合分组时只连入其中的文稿。
    return ops.flatMap((op): CanvasAgentOp[] => {
        if (op.type !== "connect_nodes" || !audioInputs.has(op.fromNodeId)) return [op];
        return (groupTexts.get(op.fromNodeId) ?? []).map((fromNodeId) => ({ ...op, fromNodeId }));
    });
}
