import { useState } from "react";
import { LoaderCircle, Sparkles } from "lucide-react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import {
    VIDEO_EDIT_LIMITS,
    type VideoEditTransitionType,
} from "@infinite-canvas/shared/video-editor";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { formatTimecode } from "./format";
import type { VideoEditorInspectorContext } from "./video-editor-modal";

const TEXT_COLOR_SWATCHES = ["#ffffff", "#fef08a", "#fca5a5", "#93c5fd", "#86efac", "#171717"];
const STROKE_COLOR_SWATCHES = ["#141414", "#ffffff", "#7f1d1d", "#1e3a8a", "#14532d"];

const TRANSITION_OPTIONS: Array<{ type: VideoEditTransitionType | "none"; label: string; desc: string }> = [
    { type: "none", label: "无转场", desc: "直接硬切衔接" },
    { type: "crossfade", label: "交叉淡化", desc: "前后画面与声音平滑叠化" },
    { type: "fade_black", label: "淡黑过渡", desc: "淡出至黑场后淡入下一段" },
    { type: "slide_left", label: "向左滑动", desc: "下一段从右侧推入画面" },
    { type: "slide_right", label: "向右滑动", desc: "下一段从左侧推入画面" },
];

/** 字幕、配乐与转场扩展属性检查器，供宽屏右侧栏与窄屏底部抽屉共用。 */
export function VideoEditorExtendedInspector(ctx: VideoEditorInspectorContext) {
    const theme = canvasThemes[useThemeStore((s) => s.theme)];
    const [prerendering, setPrerendering] = useState(false);

    if (!ctx.selection) return null;

    // 1. 字幕属性编辑
    if (ctx.selection.kind === "subtitle") {
        const sub = ctx.draft.subtitles.find((s) => s.id === ctx.selection!.id);
        if (!sub) return null;
        return (
            <div className="space-y-4">
                <div className="text-xs font-medium opacity-60">字幕属性</div>
                <textarea
                    rows={3}
                    aria-label="字幕内容"
                    value={sub.text}
                    onChange={(e) => ctx.onUpdateSubtitle(sub.id, { text: e.target.value })}
                    placeholder="输入字幕内容，支持换行…"
                    className="w-full resize-none rounded-lg border bg-transparent px-2.5 py-2 text-sm outline-none"
                    style={{ borderColor: theme.node.stroke, color: theme.node.text }}
                />

                {/* 起止时间微调 */}
                <div className="grid grid-cols-2 gap-2 text-xs">
                    <label className="space-y-1">
                        <span className="opacity-60">开始（秒）</span>
                        <input
                            type="number"
                            step="0.1"
                            min={0}
                            value={(sub.startMs / 1000).toFixed(1)}
                            onChange={(e) => {
                                const nextStart = Math.max(0, Math.round(Number(e.target.value || 0) * 1000));
                                ctx.onUpdateSubtitle(sub.id, { startMs: nextStart, endMs: Math.max(nextStart + 300, sub.endMs) });
                            }}
                            className="h-8 w-full rounded-md border bg-transparent px-2 tabular-nums outline-none"
                            style={{ borderColor: theme.node.stroke }}
                        />
                    </label>
                    <label className="space-y-1">
                        <span className="opacity-60">结束（秒）</span>
                        <input
                            type="number"
                            step="0.1"
                            min={0.3}
                            value={(sub.endMs / 1000).toFixed(1)}
                            onChange={(e) => {
                                const nextEnd = Math.max(sub.startMs + 300, Math.round(Number(e.target.value || 0) * 1000));
                                ctx.onUpdateSubtitle(sub.id, { endMs: nextEnd });
                            }}
                            className="h-8 w-full rounded-md border bg-transparent px-2 tabular-nums outline-none"
                            style={{ borderColor: theme.node.stroke }}
                        />
                    </label>
                </div>

                {/* 位置快捷预设（同时支持在预览舞台自由拖拽） */}
                <div className="space-y-2 border-t pt-3" style={{ borderColor: theme.node.stroke }}>
                    <div className="flex items-center justify-between text-xs">
                        <span className="opacity-70">画面位置</span>
                        <span className="tabular-nums opacity-55">可直接在预览画面拖拽</span>
                    </div>
                    <div className="grid grid-cols-3 gap-1.5 text-xs">
                        {[
                            { label: "顶部居中", x: 0.5, y: 0.14 },
                            { label: "画面正中", x: 0.5, y: 0.5 },
                            { label: "底部居中", x: 0.5, y: 0.85 },
                        ].map((preset) => (
                            <button
                                key={preset.label}
                                type="button"
                                onClick={() => ctx.onUpdateSubtitle(sub.id, { x: preset.x, y: preset.y })}
                                className="rounded-md border px-2 py-1.5 transition-colors hover:bg-black/5 dark:hover:bg-white/10"
                                style={{ borderColor: theme.node.stroke }}
                            >
                                {preset.label}
                            </button>
                        ))}
                    </div>
                </div>

                {/* 字号比例 */}
                <div className="space-y-1.5 border-t pt-3" style={{ borderColor: theme.node.stroke }}>
                    <div className="flex items-center justify-between text-xs">
                        <span className="opacity-70">字号大小</span>
                        <span className="tabular-nums">{Math.round(sub.fontSizeRatio * 1000)}‰</span>
                    </div>
                    <input
                        type="range"
                        min={20}
                        max={120}
                        value={Math.round(sub.fontSizeRatio * 1000)}
                        onChange={(e) => ctx.onUpdateSubtitle(sub.id, { fontSizeRatio: Number(e.target.value) / 1000 }, true)}
                        onPointerUp={() => ctx.onFinishTransient()}
                        className="w-full accent-current"
                    />
                </div>

                {/* 文字颜色与描边 */}
                <div className="space-y-2.5 border-t pt-3" style={{ borderColor: theme.node.stroke }}>
                    <div className="flex items-center justify-between text-xs">
                        <span className="opacity-70">文字颜色</span>
                        <div className="flex items-center gap-1.5">
                            {TEXT_COLOR_SWATCHES.map((c) => (
                                <button
                                    key={c}
                                    type="button"
                                    aria-label={`文字颜色 ${c}`}
                                    onClick={() => ctx.onUpdateSubtitle(sub.id, { color: c })}
                                    className={`size-5 rounded-full border ${sub.color.toLowerCase() === c ? "ring-2 ring-offset-1" : ""}`}
                                    style={{ background: c, borderColor: theme.node.stroke }}
                                />
                            ))}
                            <input
                                type="color"
                                aria-label="自定义文字颜色"
                                value={sub.color}
                                onChange={(e) => ctx.onUpdateSubtitle(sub.id, { color: e.target.value })}
                                className="size-5 cursor-pointer rounded border-0 bg-transparent p-0"
                            />
                        </div>
                    </div>

                    <div className="flex items-center justify-between text-xs">
                        <span className="opacity-70">描边颜色</span>
                        <div className="flex items-center gap-1.5">
                            {STROKE_COLOR_SWATCHES.map((c) => (
                                <button
                                    key={c}
                                    type="button"
                                    aria-label={`描边颜色 ${c}`}
                                    onClick={() => ctx.onUpdateSubtitle(sub.id, { strokeColor: c })}
                                    className={`size-5 rounded-full border ${sub.strokeColor.toLowerCase() === c ? "ring-2 ring-offset-1" : ""}`}
                                    style={{ background: c, borderColor: theme.node.stroke }}
                                />
                            ))}
                            <input
                                type="color"
                                aria-label="自定义描边颜色"
                                value={sub.strokeColor}
                                onChange={(e) => ctx.onUpdateSubtitle(sub.id, { strokeColor: e.target.value })}
                                className="size-5 cursor-pointer rounded border-0 bg-transparent p-0"
                            />
                        </div>
                    </div>

                    <div className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                            <span className="opacity-70">描边粗细</span>
                            <span className="tabular-nums">{Math.round(sub.strokeWidthRatio * 100)}%</span>
                        </div>
                        <input
                            type="range"
                            min={0}
                            max={18}
                            value={Math.round(sub.strokeWidthRatio * 100)}
                            onChange={(e) => ctx.onUpdateSubtitle(sub.id, { strokeWidthRatio: Number(e.target.value) / 100 }, true)}
                            onPointerUp={() => ctx.onFinishTransient()}
                            className="w-full accent-current"
                        />
                    </div>
                </div>
            </div>
        );
    }

    // 2. 配乐轨属性编辑
    if (ctx.selection.kind === "audio") {
        const clip = ctx.draft.audioClips.find((a) => a.id === ctx.selection!.id);
        if (!clip) return null;
        const asset = ctx.draft.assets.find((a) => a.id === clip.assetId);
        const clipDurMs = Math.max(VIDEO_EDIT_LIMITS.minClipDurationMs, clip.trimEndMs - clip.trimStartMs);
        const maxFadeMs = Math.min(5000, Math.floor(clipDurMs / 2));

        return (
            <div className="space-y-4">
                <div>
                    <div className="text-xs font-medium opacity-60">配乐音轨</div>
                    <div className="mt-1 truncate text-sm font-semibold">{asset?.name || "背景配乐"}</div>
                    <div className="mt-0.5 text-xs opacity-60 tabular-nums">
                        起点 {formatTimecode(clip.startMs)} · 时长 {formatTimecode(clipDurMs)}
                    </div>
                </div>

                <div className="space-y-2 border-t pt-3" style={{ borderColor: theme.node.stroke }}>
                    <div className="flex items-center justify-between text-xs">
                        <span className="opacity-70">配乐音量</span>
                        <span className="tabular-nums">{Math.round(clip.volume * 100)}%</span>
                    </div>
                    <input
                        type="range"
                        min={0}
                        max={200}
                        value={Math.round(clip.volume * 100)}
                        onChange={(e) => ctx.onUpdateAudioClip(clip.id, { volume: Number(e.target.value) / 100 }, true)}
                        onPointerUp={() => ctx.onFinishTransient()}
                        className="w-full accent-current"
                    />
                </div>

                <div className="space-y-3 border-t pt-3" style={{ borderColor: theme.node.stroke }}>
                    <div className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                            <span className="opacity-70">淡入时长</span>
                            <span className="tabular-nums">{(clip.fadeInMs / 1000).toFixed(1)} 秒</span>
                        </div>
                        <input
                            type="range"
                            min={0}
                            max={maxFadeMs}
                            step={100}
                            value={Math.min(maxFadeMs, clip.fadeInMs)}
                            onChange={(e) => ctx.onUpdateAudioClip(clip.id, { fadeInMs: Number(e.target.value) }, true)}
                            onPointerUp={() => ctx.onFinishTransient()}
                            className="w-full accent-current"
                        />
                    </div>
                    <div className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                            <span className="opacity-70">淡出时长</span>
                            <span className="tabular-nums">{(clip.fadeOutMs / 1000).toFixed(1)} 秒</span>
                        </div>
                        <input
                            type="range"
                            min={0}
                            max={maxFadeMs}
                            step={100}
                            value={Math.min(maxFadeMs, clip.fadeOutMs)}
                            onChange={(e) => ctx.onUpdateAudioClip(clip.id, { fadeOutMs: Number(e.target.value) }, true)}
                            onPointerUp={() => ctx.onFinishTransient()}
                            className="w-full accent-current"
                        />
                    </div>
                </div>
            </div>
        );
    }

    // 3. 转场属性编辑与局部预渲染
    if (ctx.selection.kind === "transition") {
        const { fromClipId, toClipId } = ctx.selection;
        const fromClip = ctx.draft.videoClips.find((c) => c.id === fromClipId);
        const toClip = ctx.draft.videoClips.find((c) => c.id === toClipId);
        if (!fromClip || !toClip) return null;
        const existing = ctx.draft.transitions.find((t) => t.fromClipId === fromClipId && t.toClipId === toClipId);
        const maxDurationMs = Math.min(
            VIDEO_EDIT_LIMITS.maxTransitionDurationMs,
            Math.floor(Math.min(fromClip.trimEndMs - fromClip.trimStartMs, toClip.trimEndMs - toClip.trimStartMs) / 2),
        );
        const currentType = existing?.type ?? "none";
        const prerenderKey = `${fromClipId}:${toClipId}`;
        const hasPrerender = Boolean(ctx.transitionPrerenderUrls[prerenderKey]);

        return (
            <div className="space-y-4">
                <div>
                    <div className="text-xs font-medium opacity-60">片段衔接转场</div>
                    <div className="mt-1 text-xs opacity-60">
                        {maxDurationMs < VIDEO_EDIT_LIMITS.minTransitionDurationMs
                            ? "相邻片段过短，无法添加转场。"
                            : `最大可用转场时长 ${(maxDurationMs / 1000).toFixed(2)} 秒（交叉淡化与滑动同步淡化原声）`}
                    </div>
                </div>

                <div className="space-y-1.5">
                    {TRANSITION_OPTIONS.map((item) => {
                        const active = currentType === item.type;
                        const disabled = item.type !== "none" && maxDurationMs < VIDEO_EDIT_LIMITS.minTransitionDurationMs;
                        return (
                            <button
                                key={item.type}
                                type="button"
                                disabled={disabled}
                                onClick={() => {
                                    if (item.type === "none") ctx.onSetTransition(fromClipId, toClipId, null);
                                    else ctx.onSetTransition(fromClipId, toClipId, {
                                        type: item.type,
                                        durationMs: existing?.durationMs ?? Math.min(600, maxDurationMs),
                                    });
                                }}
                                className="flex w-full flex-col items-start rounded-lg border px-3 py-2 text-left transition-colors hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-35"
                                style={{
                                    borderColor: active ? theme.node.activeStroke : theme.node.stroke,
                                    background: active ? theme.toolbar.activeBg : "transparent",
                                }}
                            >
                                <span className="text-xs font-medium">{item.label}</span>
                                <span className="text-[11px] opacity-60">{item.desc}</span>
                            </button>
                        );
                    })}
                </div>

                {existing ? (
                    <>
                        <div className="space-y-1.5 border-t pt-3" style={{ borderColor: theme.node.stroke }}>
                            <div className="flex items-center justify-between text-xs">
                                <span className="opacity-70">转场持续时间</span>
                                <span className="tabular-nums">{(existing.durationMs / 1000).toFixed(2)} 秒</span>
                            </div>
                            <input
                                type="range"
                                min={VIDEO_EDIT_LIMITS.minTransitionDurationMs}
                                max={Math.max(VIDEO_EDIT_LIMITS.minTransitionDurationMs, maxDurationMs)}
                                step={50}
                                value={existing.durationMs}
                                onChange={(e) => ctx.onSetTransition(fromClipId, toClipId, { type: existing.type, durationMs: Number(e.target.value) })}
                                className="w-full accent-current"
                            />
                        </div>

                        {ctx.capabilities?.supportsTransitionPrerender ? (
                            <div className="space-y-2 border-t pt-3" style={{ borderColor: theme.node.stroke }}>
                                <div className="text-xs opacity-65">
                                    若平板实时双流转场预览掉帧，可对该转场区间做局部预渲染缓存：
                                </div>
                                <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    disabled={prerendering}
                                    className="w-full"
                                    onClick={async () => {
                                        setPrerendering(true);
                                        try { await ctx.onPrerenderTransition(fromClipId, toClipId); }
                                        finally { setPrerendering(false); }
                                    }}
                                >
                                    {prerendering ? <LoaderCircle className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
                                    {hasPrerender ? "重新预渲染转场缓存" : "局部预渲染此转场"}
                                </Button>
                            </div>
                        ) : null}
                    </>
                ) : null}
            </div>
        );
    }

    return null;
}
