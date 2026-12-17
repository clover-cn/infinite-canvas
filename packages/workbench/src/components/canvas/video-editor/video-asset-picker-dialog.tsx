import { useRef, useState } from "react";
import { Film, FolderOpen, Layers, LoaderCircle, Music, Upload } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { CanvasNodeType, type CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import type { VideoEditAsset } from "@infinite-canvas/shared/video-editor";
import { CanvasDialog } from "../canvas-dialog";
import { CanvasSegments } from "../canvas-segments";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { useAssetStore } from "@workbench/stores/use-asset-store";
import { uploadMediaFile } from "@workbench/services/file-storage";
import { hasVideoEditor, videoEditor } from "@workbench/services/video-editor/runtime";
import { createEditorId, formatRulerLabel } from "./format";

type Props = {
    open: boolean;
    kind: "video" | "audio";
    canvasNodes: readonly CanvasNodeData[];
    onClose: () => void;
    onSelect: (asset: VideoEditAsset) => void;
};

/** 从当前画布、我的资产或本地文件导入视频/音频素材，远程素材自动按现有下载流程落盘。 */
export function VideoAssetPickerDialog({ open, kind, canvasNodes, onClose, onSelect }: Props) {
    const theme = canvasThemes[useThemeStore((s) => s.theme)];
    const assets = useAssetStore((s) => s.assets);
    const [tab, setTab] = useState<"canvas" | "library" | "local">("canvas");
    const [busyId, setBusyId] = useState<string | null>(null);
    const fileInputRef = useRef<HTMLInputElement>(null);

    const canvasCandidates = canvasNodes.filter((node) => {
        if (kind === "video") return node.type === CanvasNodeType.Video && Boolean(node.metadata?.storageKey || node.metadata?.content);
        return node.type === CanvasNodeType.Audio && Boolean(node.metadata?.storageKey || node.metadata?.content);
    });

    const libraryCandidates = assets.filter((item) => item.kind === kind);

    async function pickFromCanvasNode(node: CanvasNodeData) {
        if (busyId) return;
        setBusyId(node.id);
        try {
            let storageKey = node.metadata?.storageKey;
            let bytes = node.metadata?.bytes;
            let mimeType = node.metadata?.mimeType || (kind === "video" ? "video/mp4" : "audio/mpeg");
            let width = node.metadata?.naturalWidth;
            let height = node.metadata?.naturalHeight;
            let durationMs = node.metadata?.durationMs;
            if (!storageKey && node.metadata?.content) {
                const saved = await uploadMediaFile(node.metadata.content, kind);
                storageKey = saved.storageKey;
                bytes = saved.bytes;
                mimeType = saved.mimeType;
                width = saved.width ?? width;
                height = saved.height ?? height;
                durationMs = saved.durationMs ?? durationMs;
            }
            if (!storageKey) throw new Error("该节点尚未包含可用的媒体文件。");
            if (hasVideoEditor() && (!durationMs || (kind === "video" && !width))) {
                const probe = await videoEditor.probe(storageKey).catch(() => null);
                if (probe) {
                    width = probe.width || width;
                    height = probe.height || height;
                    durationMs = probe.durationMs || durationMs;
                    bytes = probe.bytes || bytes;
                }
            }
            onSelect({
                id: createEditorId("asset"),
                kind,
                storageKey,
                name: node.title || (kind === "video" ? "画布视频" : "画布音频"),
                mimeType,
                bytes,
                durationMs: Math.max(500, Math.round(durationMs || 5000)),
                width,
                height,
                aiGenerated: node.metadata?.aiGenerated,
            });
            onClose();
        } catch (error) {
            toast.error(error instanceof Error ? error.message : "准备画布素材失败", workbenchMessageOptions.error);
        } finally {
            setBusyId(null);
        }
    }

    async function pickFromLibrary(assetId: string) {
        if (busyId) return;
        const target = libraryCandidates.find((a) => a.id === assetId);
        if (!target || target.kind === "text" || target.kind === "image") return;
        setBusyId(target.id);
        try {
            let storageKey = target.data.storageKey;
            let bytes = target.data.bytes;
            let mimeType = target.data.mimeType || (kind === "video" ? "video/mp4" : "audio/mpeg");
            let width = target.kind === "video" ? target.data.width : undefined;
            let height = target.kind === "video" ? target.data.height : undefined;
            let durationMs = target.data.durationMs;
            if (!storageKey && target.data.url) {
                const saved = await uploadMediaFile(target.data.url, kind);
                storageKey = saved.storageKey;
                bytes = saved.bytes;
                mimeType = saved.mimeType;
                width = saved.width ?? width;
                height = saved.height ?? height;
                durationMs = saved.durationMs ?? durationMs;
            }
            if (!storageKey) throw new Error("该资产缺少可用的媒体文件。");
            if (hasVideoEditor() && (!durationMs || (kind === "video" && !width))) {
                const probe = await videoEditor.probe(storageKey).catch(() => null);
                if (probe) {
                    width = probe.width || width;
                    height = probe.height || height;
                    durationMs = probe.durationMs || durationMs;
                }
            }
            const aiMeta = (target.metadata as { aiGenerated?: { id: string; resource: string } } | undefined)?.aiGenerated;
            onSelect({
                id: createEditorId("asset"),
                kind,
                storageKey,
                name: target.title || (kind === "video" ? "资产视频" : "资产音频"),
                mimeType,
                bytes,
                durationMs: Math.max(500, Math.round(durationMs || 5000)),
                width,
                height,
                aiGenerated: aiMeta,
            });
            onClose();
        } catch (error) {
            toast.error(error instanceof Error ? error.message : "准备资产素材失败", workbenchMessageOptions.error);
        } finally {
            setBusyId(null);
        }
    }

    async function pickFromNativeDevice() {
        if (busyId || !hasVideoEditor() || !videoEditor.pickNativeMedia) return;
        setBusyId("native-pick");
        try {
            const picked = await videoEditor.pickNativeMedia(kind === "video" ? "video/*" : "audio/*");
            if (!picked) return;
            onSelect({
                id: createEditorId("asset"),
                kind,
                storageKey: picked.storageKey,
                name: picked.name,
                mimeType: picked.mimeType,
                bytes: picked.bytes,
                durationMs: Math.max(500, Math.round(picked.probe?.durationMs || 5000)),
                width: picked.probe?.width,
                height: picked.probe?.height,
                fps: picked.probe?.fps,
                hasAudio: picked.probe?.hasAudio,
                isHdr: picked.probe?.isHdr,
            });
            onClose();
        } catch (error) {
            toast.error(error instanceof Error ? error.message : "读取本地文件失败", workbenchMessageOptions.error);
        } finally {
            setBusyId(null);
        }
    }

    async function handleWebFileChange(file: File | undefined) {
        if (!file || busyId) return;
        setBusyId("local-file");
        try {
            const saved = await uploadMediaFile(file, kind);
            let width = saved.width;
            let height = saved.height;
            let durationMs = saved.durationMs;
            let isHdr = false;
            if (hasVideoEditor()) {
                const probe = await videoEditor.probe(saved.storageKey).catch(() => null);
                if (probe) {
                    width = probe.width || width;
                    height = probe.height || height;
                    durationMs = probe.durationMs || durationMs;
                    isHdr = probe.isHdr;
                }
            }
            onSelect({
                id: createEditorId("asset"),
                kind,
                storageKey: saved.storageKey,
                name: file.name,
                mimeType: saved.mimeType,
                bytes: saved.bytes,
                durationMs: Math.max(500, Math.round(durationMs || 5000)),
                width,
                height,
                isHdr,
            });
            onClose();
        } catch (error) {
            toast.error(error instanceof Error ? error.message : "导入本地媒体失败", workbenchMessageOptions.error);
        } finally {
            setBusyId(null);
            if (fileInputRef.current) fileInputRef.current.value = "";
        }
    }

    return (
        <CanvasDialog title={kind === "video" ? "添加视频素材" : "添加配乐音频"} open={open} onClose={onClose} width={540}>
            <div className="mt-2 space-y-4">
                <CanvasSegments<"canvas" | "library" | "local">
                    label="素材来源"
                    block
                    value={tab}
                    onChange={setTab}
                    options={[
                        { value: "canvas", label: <span className="inline-flex items-center gap-1.5"><Layers className="size-3.5" />当前画布</span> },
                        { value: "library", label: <span className="inline-flex items-center gap-1.5"><FolderOpen className="size-3.5" />我的资产</span> },
                        { value: "local", label: <span className="inline-flex items-center gap-1.5"><Upload className="size-3.5" />本地文件</span> },
                    ]}
                />

                {tab === "canvas" ? (
                    <div className="thin-scrollbar max-h-72 space-y-1.5 overflow-y-auto pr-1">
                        {canvasCandidates.length === 0 ? (
                            <div className="py-10 text-center text-sm" style={{ color: theme.node.muted }}>
                                当前画布没有可用的{kind === "video" ? "视频" : "音频"}节点。
                            </div>
                        ) : canvasCandidates.map((node) => (
                            <button
                                key={node.id}
                                type="button"
                                disabled={Boolean(busyId)}
                                onClick={() => void pickFromCanvasNode(node)}
                                className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left transition-colors hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-50"
                            >
                                {kind === "video" ? <Film className="size-4 shrink-0 opacity-70" /> : <Music className="size-4 shrink-0 opacity-70" />}
                                <div className="min-w-0 flex-1">
                                    <div className="truncate text-sm font-medium">{node.title || "未命名节点"}</div>
                                    <div className="text-xs opacity-60 tabular-nums">
                                        {node.metadata?.naturalWidth && node.metadata?.naturalHeight ? `${node.metadata.naturalWidth}×${node.metadata.naturalHeight} · ` : ""}
                                        {node.metadata?.durationMs ? formatRulerLabel(node.metadata.durationMs) : "时长待读取"}
                                    </div>
                                </div>
                                {busyId === node.id ? <LoaderCircle className="size-4 animate-spin" /> : null}
                            </button>
                        ))}
                    </div>
                ) : tab === "library" ? (
                    <div className="thin-scrollbar max-h-72 space-y-1.5 overflow-y-auto pr-1">
                        {libraryCandidates.length === 0 ? (
                            <div className="py-10 text-center text-sm" style={{ color: theme.node.muted }}>
                                「我的资产」中暂无{kind === "video" ? "视频" : "音频"}素材。
                            </div>
                        ) : libraryCandidates.map((item) => (
                            <button
                                key={item.id}
                                type="button"
                                disabled={Boolean(busyId)}
                                onClick={() => void pickFromLibrary(item.id)}
                                className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left transition-colors hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-50"
                            >
                                {kind === "video" ? <Film className="size-4 shrink-0 opacity-70" /> : <Music className="size-4 shrink-0 opacity-70" />}
                                <div className="min-w-0 flex-1">
                                    <div className="truncate text-sm font-medium">{item.title || "未命名资产"}</div>
                                    <div className="text-xs opacity-60 tabular-nums">
                                        {item.kind === "video" && item.data.width && item.data.height ? `${item.data.width}×${item.data.height} · ` : ""}
                                        {item.kind !== "text" && item.kind !== "image" && item.data.durationMs ? formatRulerLabel(item.data.durationMs) : "已保存资产"}
                                    </div>
                                </div>
                                {busyId === item.id ? <LoaderCircle className="size-4 animate-spin" /> : null}
                            </button>
                        ))}
                    </div>
                ) : (
                    <div
                        className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed px-6 py-10 text-center"
                        style={{ borderColor: theme.node.stroke }}
                    >
                        <Upload className="size-7 opacity-60" />
                        <div className="space-y-1">
                            <p className="text-sm font-medium">选择本地{kind === "video" ? " 4K / 高清视频" : "音频"}文件</p>
                            <p className="text-xs" style={{ color: theme.node.muted }}>
                                {hasVideoEditor() && videoEditor.pickNativeMedia
                                    ? "将通过系统原生通道直接落盘，大体积视频不会占用前端内存。"
                                    : "导入后自动落盘至当前工作区存储，支持离线剪辑与重新编辑。"}
                            </p>
                        </div>
                        <input
                            ref={fileInputRef}
                            type="file"
                            className="hidden"
                            accept={kind === "video" ? "video/*" : "audio/*"}
                            onChange={(e) => void handleWebFileChange(e.target.files?.[0])}
                        />
                        <div className="flex items-center gap-2">
                            {hasVideoEditor() && videoEditor.pickNativeMedia ? (
                                <Button type="button" size="sm" disabled={Boolean(busyId)} onClick={() => void pickFromNativeDevice()}>
                                    {busyId === "native-pick" ? <LoaderCircle className="size-3.5 animate-spin" /> : <Upload className="size-3.5" />}
                                    从设备选择文件
                                </Button>
                            ) : (
                                <Button type="button" size="sm" disabled={Boolean(busyId)} onClick={() => fileInputRef.current?.click()}>
                                    {busyId === "local-file" ? <LoaderCircle className="size-3.5 animate-spin" /> : <Upload className="size-3.5" />}
                                    选择本地文件
                                </Button>
                            )}
                        </div>
                    </div>
                )}
            </div>
        </CanvasDialog>
    );
}
