import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
    VIDEO_EDIT_LIMITS,
    clampTransitionsForClips,
    computeVideoDraftDurationMs,
    layoutVideoTimeline,
    type VideoEditAsset,
    type VideoEditAudioClip,
    type VideoEditClip,
    type VideoEditDraft,
    type VideoEditOutputSettings,
    type VideoEditSubtitle,
    type VideoEditTransition,
    type VideoEditTransitionType,
} from "@infinite-canvas/shared/video-editor";
import { createEditorId } from "./format";

export type EditorSelection =
    | { kind: "video"; id: string }
    | { kind: "subtitle"; id: string }
    | { kind: "audio"; id: string }
    | { kind: "transition"; fromClipId: string; toClipId: string }
    | null;

const MAX_HISTORY = 60;

/**
 * 剪辑草稿独立会话管理：
 * - 维护独立于主画布的撤销/重做栈；
 * - 拖动中仅更新局部预览状态，松手提交历史并防抖持久化；
 * - 保证所有时间线变体自动收敛转场与起止边界。
 */
export function useVideoDraftSession(
    initialDraft: VideoEditDraft,
    onPersist: (draft: VideoEditDraft) => Promise<void> | void,
) {
    const [draft, setDraft] = useState<VideoEditDraft>(initialDraft);
    const [selection, setSelection] = useState<EditorSelection>(() =>
        initialDraft.videoClips[0] ? { kind: "video", id: initialDraft.videoClips[0].id } : null,
    );
    const [saveState, setSaveState] = useState<"saved" | "saving" | "dirty">("saved");
    const pastRef = useRef<VideoEditDraft[]>([]);
    const futureRef = useRef<VideoEditDraft[]>([]);
    const dragBaseRef = useRef<VideoEditDraft | null>(null);
    const latestDraftRef = useRef<VideoEditDraft>(initialDraft);
    const persistTimerRef = useRef<number | null>(null);
    const onPersistRef = useRef(onPersist);
    onPersistRef.current = onPersist;
    latestDraftRef.current = draft;

    // 切换草稿时重置历史栈与默认选中。
    useEffect(() => {
        setDraft(initialDraft);
        latestDraftRef.current = initialDraft;
        pastRef.current = [];
        futureRef.current = [];
        dragBaseRef.current = null;
        setSaveState("saved");
        setSelection(initialDraft.videoClips[0] ? { kind: "video", id: initialDraft.videoClips[0].id } : null);
    }, [initialDraft.id]);

    const flushPersist = useCallback(async (target?: VideoEditDraft) => {
        if (persistTimerRef.current !== null) {
            window.clearTimeout(persistTimerRef.current);
            persistTimerRef.current = null;
        }
        const next = target ?? latestDraftRef.current;
        setSaveState("saving");
        try {
            await onPersistRef.current(next);
            setSaveState("saved");
        } catch {
            setSaveState("dirty");
        }
    }, []);

    const schedulePersist = useCallback((next: VideoEditDraft) => {
        setSaveState("dirty");
        if (persistTimerRef.current !== null) window.clearTimeout(persistTimerRef.current);
        persistTimerRef.current = window.setTimeout(() => {
            persistTimerRef.current = null;
            void flushPersist(next);
        }, 450);
    }, [flushPersist]);

    useEffect(() => () => {
        if (persistTimerRef.current !== null) {
            window.clearTimeout(persistTimerRef.current);
            void onPersistRef.current(latestDraftRef.current);
        }
    }, []);

    const normalizeDraft = useCallback((candidate: VideoEditDraft): VideoEditDraft => ({
        ...candidate,
        transitions: clampTransitionsForClips(candidate.videoClips, candidate.transitions),
        updatedAt: new Date().toISOString(),
    }), []);

    /** 原子提交一次可撤销改动并防抖持久化。 */
    const commit = useCallback((updater: (current: VideoEditDraft) => VideoEditDraft) => {
        setDraft((current) => {
            const next = normalizeDraft(updater(current));
            pastRef.current = [...pastRef.current.slice(-(MAX_HISTORY - 1)), current];
            futureRef.current = [];
            latestDraftRef.current = next;
            schedulePersist(next);
            return next;
        });
    }, [normalizeDraft, schedulePersist]);

    /** 拖动期间仅更新局部状态，不入历史栈也不触发连续持久化。 */
    const previewTransient = useCallback((updater: (current: VideoEditDraft) => VideoEditDraft) => {
        setDraft((current) => {
            if (!dragBaseRef.current) dragBaseRef.current = current;
            const next = {
                ...updater(current),
                transitions: clampTransitionsForClips(updater(current).videoClips, updater(current).transitions),
            };
            latestDraftRef.current = next;
            return next;
        });
    }, []);

    /** 拖动结束时统一将本次操作推入撤销栈并触发保存。 */
    const finishTransient = useCallback(() => {
        const base = dragBaseRef.current;
        if (!base) return;
        dragBaseRef.current = null;
        const current = normalizeDraft(latestDraftRef.current);
        pastRef.current = [...pastRef.current.slice(-(MAX_HISTORY - 1)), base];
        futureRef.current = [];
        setDraft(current);
        latestDraftRef.current = current;
        schedulePersist(current);
    }, [normalizeDraft, schedulePersist]);

    const undo = useCallback(() => {
        const prev = pastRef.current.pop();
        if (!prev) return;
        futureRef.current.push(latestDraftRef.current);
        setDraft(prev);
        latestDraftRef.current = prev;
        schedulePersist(prev);
    }, [schedulePersist]);

    const redo = useCallback(() => {
        const next = futureRef.current.pop();
        if (!next) return;
        pastRef.current.push(latestDraftRef.current);
        setDraft(next);
        latestDraftRef.current = next;
        schedulePersist(next);
    }, [schedulePersist]);

    const timeline = useMemo(() => layoutVideoTimeline(draft.videoClips, draft.transitions), [draft.videoClips, draft.transitions]);
    const totalDurationMs = useMemo(() => computeVideoDraftDurationMs(draft), [draft]);

    const addVideoAsset = useCallback((asset: VideoEditAsset) => {
        const clipId = createEditorId("clip");
        const durationMs = Math.max(VIDEO_EDIT_LIMITS.minClipDurationMs, Math.round(asset.durationMs || 5000));
        commit((cur) => {
            const exists = cur.assets.some((a) => a.id === asset.id || (asset.storageKey && a.storageKey === asset.storageKey));
            const targetAsset = exists
                ? cur.assets.find((a) => a.id === asset.id || (asset.storageKey && a.storageKey === asset.storageKey))!
                : { ...asset, durationMs };
            return {
                ...cur,
                assets: exists ? cur.assets : [...cur.assets, targetAsset],
                videoClips: [
                    ...cur.videoClips,
                    { id: clipId, assetId: targetAsset.id, trimStartMs: 0, trimEndMs: Math.max(VIDEO_EDIT_LIMITS.minClipDurationMs, targetAsset.durationMs), volume: 1, muted: false },
                ],
            };
        });
        setSelection({ kind: "video", id: clipId });
    }, [commit]);

    const addAudioAsset = useCallback((asset: VideoEditAsset, startMs: number) => {
        const audioId = createEditorId("aud");
        const durationMs = Math.max(VIDEO_EDIT_LIMITS.minClipDurationMs, Math.round(asset.durationMs || 5000));
        commit((cur) => {
            const exists = cur.assets.some((a) => a.id === asset.id || (asset.storageKey && a.storageKey === asset.storageKey));
            const targetAsset = exists
                ? cur.assets.find((a) => a.id === asset.id || (asset.storageKey && a.storageKey === asset.storageKey))!
                : { ...asset, durationMs };
            return {
                ...cur,
                assets: exists ? cur.assets : [...cur.assets, targetAsset],
                audioClips: [
                    ...cur.audioClips,
                    {
                        id: audioId,
                        assetId: targetAsset.id,
                        startMs: Math.max(0, Math.round(startMs)),
                        trimStartMs: 0,
                        trimEndMs: Math.max(VIDEO_EDIT_LIMITS.minClipDurationMs, targetAsset.durationMs),
                        volume: 0.7,
                        fadeInMs: 300,
                        fadeOutMs: 500,
                    },
                ],
            };
        });
        setSelection({ kind: "audio", id: audioId });
    }, [commit]);

    const updateAssetMeta = useCallback((assetId: string, patch: Partial<VideoEditAsset>) => {
        setDraft((cur) => {
            let changed = false;
            const assets = cur.assets.map((asset) => {
                if (asset.id !== assetId) return asset;
                changed = true;
                return { ...asset, ...patch };
            });
            if (!changed) return cur;
            // 若真实时长短于当前片段出点，顺带安全收敛。
            const target = assets.find((a) => a.id === assetId);
            const videoClips = target?.durationMs
                ? cur.videoClips.map((c) => c.assetId === assetId && c.trimEndMs > target.durationMs
                    ? { ...c, trimEndMs: Math.max(c.trimStartMs + VIDEO_EDIT_LIMITS.minClipDurationMs, target.durationMs) }
                    : c)
                : cur.videoClips;
            const next = { ...cur, assets, videoClips };
            latestDraftRef.current = next;
            return next;
        });
    }, []);

    const splitAtTime = useCallback((playheadMs: number) => {
        const currentTimeline = layoutVideoTimeline(latestDraftRef.current.videoClips, latestDraftRef.current.transitions);
        const hit = currentTimeline.placements.find((p) => {
            const preferSelected = selection?.kind === "video" && selection.id === p.clip.id;
            const inRange = playheadMs > p.startMs + VIDEO_EDIT_LIMITS.minClipDurationMs && playheadMs < p.endMs - VIDEO_EDIT_LIMITS.minClipDurationMs;
            return preferSelected && inRange;
        }) ?? currentTimeline.placements.find(
            (p) => playheadMs > p.startMs + VIDEO_EDIT_LIMITS.minClipDurationMs && playheadMs < p.endMs - VIDEO_EDIT_LIMITS.minClipDurationMs,
        );
        if (!hit) return false;
        const offsetMs = Math.round(playheadMs - hit.startMs);
        const splitSourceMs = hit.clip.trimStartMs + offsetMs;
        const rightId = createEditorId("clip");
        commit((cur) => {
            const idx = cur.videoClips.findIndex((c) => c.id === hit.clip.id);
            if (idx < 0) return cur;
            const left: VideoEditClip = { ...hit.clip, trimEndMs: splitSourceMs };
            const right: VideoEditClip = { ...hit.clip, id: rightId, trimStartMs: splitSourceMs };
            const videoClips = [...cur.videoClips.slice(0, idx), left, right, ...cur.videoClips.slice(idx + 1)];
            // 原片段之后挂载的转场改挂到右侧新片段上。
            const transitions = cur.transitions.map((t) => (t.fromClipId === hit.clip.id ? { ...t, fromClipId: rightId } : t));
            return { ...cur, videoClips, transitions };
        });
        setSelection({ kind: "video", id: rightId });
        return true;
    }, [commit, selection]);

    const duplicateSelected = useCallback(() => {
        if (!selection) return;
        if (selection.kind === "video") {
            const nextId = createEditorId("clip");
            commit((cur) => {
                const idx = cur.videoClips.findIndex((c) => c.id === selection.id);
                if (idx < 0) return cur;
                const copy: VideoEditClip = { ...cur.videoClips[idx], id: nextId };
                return { ...cur, videoClips: [...cur.videoClips.slice(0, idx + 1), copy, ...cur.videoClips.slice(idx + 1)] };
            });
            setSelection({ kind: "video", id: nextId });
        } else if (selection.kind === "subtitle") {
            const nextId = createEditorId("sub");
            commit((cur) => {
                const target = cur.subtitles.find((s) => s.id === selection.id);
                if (!target) return cur;
                const dur = target.endMs - target.startMs;
                const copy: VideoEditSubtitle = { ...target, id: nextId, startMs: target.endMs, endMs: target.endMs + dur };
                return { ...cur, subtitles: [...cur.subtitles, copy] };
            });
            setSelection({ kind: "subtitle", id: nextId });
        } else if (selection.kind === "audio") {
            const nextId = createEditorId("aud");
            commit((cur) => {
                const target = cur.audioClips.find((a) => a.id === selection.id);
                if (!target) return cur;
                const dur = target.trimEndMs - target.trimStartMs;
                const copy: VideoEditAudioClip = { ...target, id: nextId, startMs: target.startMs + dur };
                return { ...cur, audioClips: [...cur.audioClips, copy] };
            });
            setSelection({ kind: "audio", id: nextId });
        }
    }, [commit, selection]);

    const deleteSelected = useCallback(() => {
        if (!selection) return;
        if (selection.kind === "video") {
            commit((cur) => {
                if (cur.videoClips.length <= 1) return cur;
                const videoClips = cur.videoClips.filter((c) => c.id !== selection.id);
                return { ...cur, videoClips };
            });
            setSelection((prev) => {
                const remaining = latestDraftRef.current.videoClips.filter((c) => c.id !== (prev?.kind === "video" ? prev.id : ""));
                return remaining[0] ? { kind: "video", id: remaining[0].id } : null;
            });
        } else if (selection.kind === "subtitle") {
            commit((cur) => ({ ...cur, subtitles: cur.subtitles.filter((s) => s.id !== selection.id) }));
            setSelection(null);
        } else if (selection.kind === "audio") {
            commit((cur) => ({ ...cur, audioClips: cur.audioClips.filter((a) => a.id !== selection.id) }));
            setSelection(null);
        } else if (selection.kind === "transition") {
            commit((cur) => ({
                ...cur,
                transitions: cur.transitions.filter((t) => !(t.fromClipId === selection.fromClipId && t.toClipId === selection.toClipId)),
            }));
            setSelection(null);
        }
    }, [commit, selection]);

    const reorderVideoClip = useCallback((fromIndex: number, toIndex: number) => {
        if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0) return;
        commit((cur) => {
            if (fromIndex >= cur.videoClips.length || toIndex >= cur.videoClips.length) return cur;
            const list = [...cur.videoClips];
            const [moved] = list.splice(fromIndex, 1);
            list.splice(toIndex, 0, moved);
            return { ...cur, videoClips: list };
        });
    }, [commit]);

    const updateVideoClip = useCallback((clipId: string, patch: Partial<VideoEditClip>, transient = false) => {
        const apply = (cur: VideoEditDraft): VideoEditDraft => ({
            ...cur,
            videoClips: cur.videoClips.map((c) => (c.id === clipId ? { ...c, ...patch } : c)),
        });
        if (transient) previewTransient(apply);
        else commit(apply);
    }, [commit, previewTransient]);

    const addSubtitle = useCallback((playheadMs: number) => {
        const id = createEditorId("sub");
        const startMs = Math.max(0, Math.round(playheadMs));
        const endMs = Math.min(Math.max(startMs + 3000, totalDurationMs || startMs + 3000), startMs + 3000);
        const item: VideoEditSubtitle = {
            id,
            text: "双击输入字幕内容",
            startMs,
            endMs: Math.max(startMs + 500, endMs),
            x: 0.5,
            y: 0.84,
            fontSizeRatio: 0.052,
            color: "#ffffff",
            strokeColor: "#141414",
            strokeWidthRatio: 0.08,
        };
        commit((cur) => ({ ...cur, subtitles: [...cur.subtitles, item] }));
        setSelection({ kind: "subtitle", id });
    }, [commit, totalDurationMs]);

    const updateSubtitle = useCallback((id: string, patch: Partial<VideoEditSubtitle>, transient = false) => {
        const apply = (cur: VideoEditDraft): VideoEditDraft => ({
            ...cur,
            subtitles: cur.subtitles.map((s) => (s.id === id ? { ...s, ...patch } : s)),
        });
        if (transient) previewTransient(apply);
        else commit(apply);
    }, [commit, previewTransient]);

    const importSubtitles = useCallback((items: VideoEditSubtitle[], mode: "replace" | "append") => {
        if (!items.length) return;
        commit((cur) => {
            const merged = mode === "replace" ? items : [...cur.subtitles, ...items];
            return {
                ...cur,
                subtitles: [...merged].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs),
            };
        });
        setSelection({ kind: "subtitle", id: items[0].id });
    }, [commit]);

    const updateAudioClip = useCallback((id: string, patch: Partial<VideoEditAudioClip>, transient = false) => {
        const apply = (cur: VideoEditDraft): VideoEditDraft => ({
            ...cur,
            audioClips: cur.audioClips.map((a) => (a.id === id ? { ...a, ...patch } : a)),
        });
        if (transient) previewTransient(apply);
        else commit(apply);
    }, [commit, previewTransient]);

    const setTransition = useCallback((fromClipId: string, toClipId: string, next: { type: VideoEditTransitionType; durationMs: number } | null) => {
        commit((cur) => {
            const others = cur.transitions.filter((t) => !(t.fromClipId === fromClipId && t.toClipId === toClipId));
            if (!next) return { ...cur, transitions: others };
            const existing = cur.transitions.find((t) => t.fromClipId === fromClipId && t.toClipId === toClipId);
            const updated: VideoEditTransition = {
                id: existing?.id ?? createEditorId("tr"),
                fromClipId,
                toClipId,
                type: next.type,
                durationMs: next.durationMs,
            };
            return { ...cur, transitions: [...others, updated] };
        });
    }, [commit]);

    const updateOutput = useCallback((patch: Partial<VideoEditOutputSettings>) => {
        commit((cur) => ({ ...cur, output: { ...cur.output, ...patch } }));
    }, [commit]);

    const updateTitle = useCallback((title: string) => {
        commit((cur) => ({ ...cur, title }));
    }, [commit]);

    return {
        draft,
        selection,
        setSelection,
        saveState,
        timeline,
        totalDurationMs,
        canUndo: pastRef.current.length > 0,
        canRedo: futureRef.current.length > 0,
        undo,
        redo,
        flushPersist,
        finishTransient,
        addVideoAsset,
        addAudioAsset,
        updateAssetMeta,
        splitAtTime,
        duplicateSelected,
        deleteSelected,
        reorderVideoClip,
        updateVideoClip,
        addSubtitle,
        updateSubtitle,
        importSubtitles,
        updateAudioClip,
        setTransition,
        updateOutput,
        updateTitle,
    };
}
