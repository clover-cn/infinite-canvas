import { useEffect, useState } from "react";
import { observeAiOutputHistory, resolveStoredAiContentId } from "@workbench/services/ai-media-provenance";
import { requiresGeneratedExport } from "@workbench/services/workbench-device";

type Media = { kind: string; storageKey?: string; url?: string };

/** 仅鸿蒙预览在画面外展示标识；新生成结果同步判定，历史结果按原件键复核。 */
export function useHarmonyAiMedia(media: Media | undefined, directId?: string): boolean {
    const enabled = requiresGeneratedExport();
    const kind = media?.kind;
    const key = media?.storageKey;
    const [match, setMatch] = useState<{ kind: string; key: string }>();
    useEffect(() => {
        if (!enabled || directId || !key || (kind !== "image" && kind !== "video" && kind !== "audio")) return;
        const controller = new AbortController();
        let version = 0;
        const refresh = () => {
            const ticket = ++version;
            void resolveStoredAiContentId({ kind, storageKey: key }, controller.signal).then((id) => {
                if (!controller.signal.aborted && ticket === version) setMatch(id ? { kind, key } : undefined);
            }).catch(() => {
                if (!controller.signal.aborted && ticket === version) setMatch(undefined);
            });
        };
        const unsubscribe = observeAiOutputHistory(kind, refresh);
        refresh();
        return () => { controller.abort(); unsubscribe(); };
    }, [enabled, directId, kind, key]);
    return enabled && (kind === "image" || kind === "video" || kind === "audio") && (!!directId || (!!key && match?.kind === kind && match.key === key));
}
