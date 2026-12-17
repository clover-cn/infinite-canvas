import { useState } from "react";
import { Copy, LoaderCircle, Play } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import type { VideoBenchmarkResult, VideoEditDraft } from "@infinite-canvas/shared/video-editor";
import { CanvasDialog } from "../canvas-dialog";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { formatStorageBytes } from "@workbench/lib/local-storage-utils";
import { hasVideoEditor, videoEditor } from "@workbench/services/video-editor/runtime";

type Props = {
    open: boolean;
    draft: VideoEditDraft | null;
    onClose: () => void;
};

/** Android / 鸿蒙真机性能验证弹窗，一键测算代理转码、抽帧、波形、1080p 与 4K 合成耗时和内存峰值。 */
export function VideoEditorBenchmarkDialog({ open, draft, onClose }: Props) {
    const theme = canvasThemes[useThemeStore((s) => s.theme)];
    const [running, setRunning] = useState(false);
    const [test4k, setTest4k] = useState(true);
    const [result, setResult] = useState<VideoBenchmarkResult | null>(null);
    const [error, setError] = useState("");

    const firstVideoAsset = draft?.assets.find((a) => a.kind === "video" && a.storageKey);

    async function runBenchmark() {
        if (!firstVideoAsset?.storageKey || !hasVideoEditor() || !videoEditor.benchmark) return;
        setRunning(true);
        setError("");
        setResult(null);
        try {
            const data = await videoEditor.benchmark(firstVideoAsset.storageKey, test4k);
            setResult(data);
        } catch (err) {
            setError(err instanceof Error ? err.message : "真机性能测试失败");
        } finally {
            setRunning(false);
        }
    }

    async function copyMarkdownReport() {
        if (!result) return;
        const lines = [
            `### ${result.platform} 平板真机视频剪辑基准`,
            `- 原始素材：${result.probe.width}×${result.probe.height}，${(result.probe.durationMs / 1000).toFixed(1)}s，${formatStorageBytes(result.probe.bytes)}${result.probe.isHdr ? "，HDR" : ""}`,
            `- 720px 代理生成：${result.proxyElapsedMs} ms（${formatStorageBytes(result.proxyBytes)}）`,
            `- 缩略图抽取：${result.thumbnailCount} 帧 / ${result.thumbnailElapsedMs} ms`,
            `- 音频波形采样：${result.waveformPoints} 点 / ${result.waveformElapsedMs} ms`,
            `- 1080p 合成耗时：${result.export1080pElapsedMs} ms`,
            `- 4K 合成耗时：${result.export4kElapsedMs >= 0 ? `${result.export4kElapsedMs} ms` : "当前设备不支持或未启用"}`,
            `- 峰值内存（PSS）：${result.memoryPssMb > 0 ? `${result.memoryPssMb} MB` : "系统未上报"}`,
            `- 剪辑缓存占用：${result.cache.files} 文件 / ${formatStorageBytes(result.cache.bytes)}`,
        ].join("\n");
        try {
            await navigator.clipboard.writeText(lines);
            toast.success("实测指标已复制，可直接贴入性能验证文档。", workbenchMessageOptions.success);
        } catch {
            toast.error("复制失败，请手动记录结果。", workbenchMessageOptions.error);
        }
    }

    return (
        <CanvasDialog title="平板原生媒体性能验证" open={open} onClose={onClose} width={520}>
            <div className="mt-2 space-y-4 text-sm">
                <div className="text-xs leading-relaxed" style={{ color: theme.node.muted }}>
                    使用当前草稿中的首个本地视频素材执行端到端原生验证（代理生成、抽帧、波形与原片合成），用于评估真机性能与确认边界参数。
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs" style={{ borderColor: theme.node.stroke }}>
                    <div className="min-w-0 truncate">
                        测试素材：<span className="font-medium">{firstVideoAsset?.name || "暂无本地视频素材"}</span>
                    </div>
                    <label className="inline-flex cursor-pointer items-center gap-1.5">
                        <input type="checkbox" checked={test4k} onChange={(e) => setTest4k(e.target.checked)} />
                        <span>包含 4K 合成测试</span>
                    </label>
                </div>

                {error ? (
                    <div className="rounded-lg border border-red-500/40 px-3 py-2 text-xs text-red-500">{error}</div>
                ) : null}

                {result ? (
                    <div className="grid grid-cols-2 gap-2 rounded-lg border p-3 text-xs tabular-nums" style={{ borderColor: theme.node.stroke }}>
                        <Metric label="平台" value={result.platform} />
                        <Metric label="原片规格" value={`${result.probe.width}×${result.probe.height}${result.probe.isHdr ? " HDR" : ""}`} />
                        <Metric label="代理生成" value={`${result.proxyElapsedMs} ms / ${formatStorageBytes(result.proxyBytes)}`} />
                        <Metric label="缩略图抽取" value={`${result.thumbnailCount} 帧 / ${result.thumbnailElapsedMs} ms`} />
                        <Metric label="波形采样" value={`${result.waveformPoints} 点 / ${result.waveformElapsedMs} ms`} />
                        <Metric label="1080p 导出" value={`${result.export1080pElapsedMs} ms`} />
                        <Metric label="4K 导出" value={result.export4kElapsedMs >= 0 ? `${result.export4kElapsedMs} ms` : "不支持/跳过"} />
                        <Metric label="内存峰值 / 缓存" value={`${result.memoryPssMb > 0 ? `${result.memoryPssMb} MB` : "—"} / ${formatStorageBytes(result.cache.bytes)}`} />
                    </div>
                ) : null}

                <div className="flex items-center justify-end gap-2">
                    {result ? (
                        <Button type="button" variant="outline" size="sm" onClick={() => void copyMarkdownReport()}>
                            <Copy className="size-3.5" />复制报告
                        </Button>
                    ) : null}
                    <Button
                        type="button"
                        size="sm"
                        disabled={running || !firstVideoAsset?.storageKey || !hasVideoEditor() || !videoEditor.benchmark}
                        onClick={() => void runBenchmark()}
                    >
                        {running ? <LoaderCircle className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
                        {running ? "正在执行真机验证…" : "开始验证"}
                    </Button>
                </div>
            </div>
        </CanvasDialog>
    );
}

function Metric({ label, value }: { label: string; value: string }) {
    return (
        <div className="space-y-0.5">
            <div className="opacity-55">{label}</div>
            <div className="font-medium">{value}</div>
        </div>
    );
}
