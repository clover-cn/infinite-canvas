import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@infinite-canvas/plugin-sdk/ui/alert-dialog";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { CircleAlert, FolderOpen, LoaderCircle, RefreshCw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import type { StorageUsage } from "@infinite-canvas/shared/storage-inspection";
import { storageInspection } from "@workbench/services/storage-inspection/runtime";
import { hasVideoEditor, videoEditor } from "@workbench/services/video-editor/runtime";
import { formatStorageBytes } from "@workbench/lib/local-storage-utils";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import "./config-network.css";
import "./config-local-storage.css";

const assetCategories = new Set(["images", "media", "previews", "library"]);
const assetColor = "light-dark(#4096ff, #3b82f6)";
const otherColor = "var(--storage-tertiary)";

function CleanupButton({ label, question, description, disabled, onConfirm }: {
    label: string; question: string; description: string; disabled: boolean; onConfirm: () => Promise<void>;
}) {
    const [open, setOpen] = useState(false);
    const [pending, setPending] = useState(false);
    return <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogTrigger asChild>
            <Button type="button" variant="ghost" size="sm" className="h-8 px-2 text-xs sm:h-9 sm:px-3 sm:text-sm" disabled={disabled || pending}>
                <Trash2 aria-hidden className="size-3.5" />{label}
            </Button>
        </AlertDialogTrigger>
        <AlertDialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
            <AlertDialogHeader>
                <AlertDialogTitle>{question}</AlertDialogTitle>
                <AlertDialogDescription>{description}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
                <AlertDialogCancel>{pending ? "关闭" : "取消"}</AlertDialogCancel>
                <AlertDialogAction disabled={pending} onClick={async (event) => {
                    event.preventDefault();
                    setPending(true);
                    try { await onConfirm(); } finally { setPending(false); setOpen(false); }
                }}>{pending ? "正在清理…" : "确定"}</AlertDialogAction>
            </AlertDialogFooter>
        </AlertDialogContent>
    </AlertDialog>;
}

export function ConfigLocalStorage({ signal }: { signal: AbortSignal }) {
    const [usage, setUsage] = useState<StorageUsage | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState("");
    const reading = useRef<AbortSignal | null>(null);

    const refresh = useCallback(async () => {
        if (signal.aborted || reading.current === signal) return;
        reading.current = signal;
        setLoading(true);
        setError("");
        try {
            const result = await storageInspection.usage();
            if (!signal.aborted) setUsage(result);
        } catch (reason) {
            console.error("读取本地存储统计失败", reason);
            if (!signal.aborted) setError("暂时无法读取存储用量，请点击「刷新统计」重试。");
        } finally {
            if (reading.current === signal) reading.current = null;
            if (!signal.aborted) setLoading(false);
        }
    }, [signal]);

    async function openFolder() {
        try { await storageInspection.openFolder?.(); }
        catch {
            if (!signal.aborted) toast.error("无法打开存储文件夹，请检查系统文件管理器。", workbenchMessageOptions.error);
        }
    }

    async function cleanup() {
        try {
            const { files, bytes } = await storageInspection.cleanup();
            toast.success(files ? `已清理 ${files} 个未使用的文件，释放 ${formatStorageBytes(bytes)}。` : "没有需要清理的文件。", workbenchMessageOptions.success);
        } catch (reason) {
            console.error("清理未使用文件失败", reason);
            toast.error("清理未使用文件失败，请稍后重试。", workbenchMessageOptions.error);
        }
        await refresh();
    }

    async function cleanupVideoCache() {
        if (!hasVideoEditor()) return;
        try {
            const { files, bytes } = await videoEditor.clearCache();
            toast.success(files ? `已清理 ${files} 个剪辑缓存文件，释放 ${formatStorageBytes(bytes)}。` : "暂无可清理的剪辑缓存。", workbenchMessageOptions.success);
        } catch (reason) {
            console.error("清理视频剪辑缓存失败", reason);
            toast.error("清理视频剪辑缓存失败，请稍后重试。", workbenchMessageOptions.error);
        }
        await refresh();
    }

    useEffect(() => {
        void refresh();
    }, [refresh]);

    const contentBytes = usage?.contentBytes ?? 0;
    const assetBytes = usage ? usage.categories.filter((category) => assetCategories.has(category.id)).reduce((total, category) => total + category.bytes, 0) : 0;
    const videoCacheBytes = usage?.categories.find((category) => category.id === "videoEditCache")?.bytes ?? 0;
    const otherBytes = Math.max(0, contentBytes - assetBytes - videoCacheBytes);
    const assetPercent = contentBytes > 0 ? (assetBytes / contentBytes) * 100 : 0;
    const videoCachePercent = contentBytes > 0 ? (videoCacheBytes / contentBytes) * 100 : 0;
    const otherPercent = Math.max(0, 100 - assetPercent - videoCachePercent);
    const parts = [
        { label: "资产", bytes: assetBytes, percent: assetPercent, color: assetColor },
        ...(videoCacheBytes > 0 ? [{ label: "剪辑缓存", bytes: videoCacheBytes, percent: videoCachePercent, color: "light-dark(#f59e0b, #d97706)" }] : []),
        { label: "其他", bytes: otherBytes, percent: otherPercent, color: otherColor },
    ];
    const metrics = usage ? [
        { label: "占用空间", value: usage.contentBytes, total: null },
        { label: "已使用", value: usage.usedBytes, total: usage.totalBytes },
        { label: "剩余空间", value: usage.availableBytes, total: null },
    ] : [];

    return (
        <div className="storage-overview settings-network generation-workspace-controls space-y-4" aria-busy={loading}>
            {error && <div role="alert" className="storage-usage-error flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2 text-sm">
                <CircleAlert aria-hidden className="size-4 shrink-0" />
                <span className="min-w-0 flex-1">{error}</span>
                {!usage && <Button type="button" variant="ghost" size="sm" disabled={loading} onClick={() => void refresh()}><RefreshCw aria-hidden className="size-3.5" />刷新统计</Button>}
            </div>}
            {!usage && loading ? (
                <div role="status" className="flex min-h-64 flex-col items-center justify-center gap-2 text-sm"><LoaderCircle aria-hidden className="size-5 animate-spin" />正在统计存储用量</div>
            ) : usage ? (
                <section className="overflow-hidden rounded-xl border border-(--storage-line) p-4 sm:p-6" aria-label="资产占用">
                    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
                        <h3 className="m-0 shrink-0 whitespace-nowrap text-sm font-semibold">资产占用</h3>
                        <div className="flex flex-wrap items-center gap-1">
                            {storageInspection.openFolder && <Button type="button" variant="ghost" size="sm" className="h-8 px-2 text-xs sm:h-9 sm:px-3 sm:text-sm" onClick={openFolder}><FolderOpen aria-hidden className="size-3.5" />打开存储文件夹</Button>}
                            {videoCacheBytes > 0 && hasVideoEditor() && (
                                <CleanupButton label="清理剪辑缓存" question="清理视频剪辑缓存？" disabled={loading} onConfirm={cleanupVideoCache}
                                    description="将删除本机生成的代理视频、缩略图和预渲染片段，不影响草稿与原始素材，下次剪辑时可自动重建。" />
                            )}
                            <CleanupButton label="清理未使用文件" question="清理未使用的文件？" disabled={loading} onConfirm={cleanup}
                                description="将删除没有被画布、资产、生成记录、聊天和插件使用的图片与音视频。已删除内容的撤销记录可能无法再恢复其中的文件。" />
                            <Button type="button" variant="ghost" size="sm" className="h-8 px-2 text-xs sm:h-9 sm:px-3 sm:text-sm" aria-busy={loading} aria-disabled={loading} onClick={() => void refresh()}>
                                {loading ? <LoaderCircle aria-hidden className="size-3.5 animate-spin" /> : <RefreshCw aria-hidden className="size-3.5" />}刷新统计
                            </Button>
                        </div>
                    </div>
                    <div className="mt-5 flex flex-col items-center gap-5 sm:mt-6 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-8 sm:gap-y-6">
                        <div className="size-32 shrink-0 sm:size-40">
                            <svg viewBox="0 0 120 120" className="size-full -rotate-90" role="img" aria-label={`资产 ${formatStorageBytes(assetBytes)}，占 ${formatStoragePercent(assetPercent)}；其他 ${formatStorageBytes(otherBytes)}，占 ${formatStoragePercent(otherPercent)}`}>
                                <circle cx="60" cy="60" r="50" fill="none" stroke="var(--storage-track)" strokeWidth="16" />
                                {contentBytes > 0 && <>
                                    <circle cx="60" cy="60" r="50" pathLength="100" fill="none" stroke={assetColor} strokeWidth="16" strokeDasharray={`${assetPercent} ${100 - assetPercent}`} />
                                    {videoCachePercent > 0 && <circle cx="60" cy="60" r="50" pathLength="100" fill="none" stroke="light-dark(#f59e0b, #d97706)" strokeWidth="16" strokeDasharray={`${videoCachePercent} ${100 - videoCachePercent}`} strokeDashoffset={-assetPercent} />}
                                    <circle cx="60" cy="60" r="50" pathLength="100" fill="none" stroke={otherColor} strokeWidth="16" strokeDasharray={`${otherPercent} ${100 - otherPercent}`} strokeDashoffset={-(assetPercent + videoCachePercent)} />
                                </>}
                            </svg>
                        </div>
                        <div className="w-full min-w-0 space-y-2.5 sm:w-56 sm:flex-none sm:space-y-3">
                            {parts.map((part) => (
                                <div key={part.label} className="flex items-center gap-2 whitespace-nowrap text-sm">
                                    <span className="size-2 shrink-0 rounded-full" style={{ background: part.color }} />
                                    <span className="shrink-0">{part.label}</span>
                                    <span className="ml-auto font-medium tabular-nums">{formatStorageBytes(part.bytes)}</span>
                                    <span className="w-14 shrink-0 text-right text-xs text-(--storage-secondary) tabular-nums">{formatStoragePercent(part.percent)}</span>
                                </div>
                            ))}
                        </div>
                        <div className="grid w-full gap-4 border-t border-(--storage-line) pt-4 sm:pt-5 lg:ml-auto lg:w-auto lg:shrink-0 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-8">
                            {metrics.map((metric) => (
                                <div key={metric.label} className="min-w-0">
                                    <div className="text-xs text-(--storage-secondary)">{metric.label}</div>
                                    <div className="mt-0.5 flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
                                        <span className="text-xl font-semibold tracking-tight tabular-nums sm:text-2xl">{metric.value === null ? "—" : formatStorageBytes(metric.value)}</span>
                                        {metric.value !== null && metric.total !== null && <span className="text-xs text-(--storage-tertiary) tabular-nums">/ {formatStorageBytes(metric.total)}</span>}
                                    </div>
                                </div>
                            ))}
                        </div>
                    </div>
                </section>
            ) : null}
        </div>
    );
}

function formatStoragePercent(percent: number) {
    if (percent > 0 && percent < 0.01) return "< 0.01%";
    return `${percent.toFixed(2)}%`;
}
