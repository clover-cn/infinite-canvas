import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@infinite-canvas/plugin-sdk/ui/alert-dialog";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { CircleAlert, FolderOpen, LoaderCircle, RefreshCw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import type { StorageUsage } from "@infinite-canvas/shared/storage-inspection";
import { Switch } from "@infinite-canvas/plugin-sdk/ui/switch";
import { fileKinds, retentionDays } from "@infinite-canvas/shared/storage-files";
import { StorageError } from "@infinite-canvas/shared/storage-data";
import { getLanSyncStatus, isWorkspaceSyncInProgress } from "@workbench/services/storage/lan-sync";
import { isNativeWorkbench } from "@workbench/services/workbench-device";
import { useWorkStatusStore } from "@workbench/stores/use-work-status-store";
import { useCanvasStore } from "@workbench/stores/canvas/use-canvas-store";
import { useAgentChatStore } from "@workbench/stores/use-agent-chat-store";
import { flushAssetWrites } from "@workbench/stores/use-asset-store";
import { fileTypes, StorageFilesDialog, totalSize } from "./storage-files-dialog";
import { draftFileKeys, storageInspection } from "@workbench/services/storage-inspection/runtime";
import { hasVideoEditor, videoEditor } from "@workbench/services/video-editor/runtime";
import { formatStorageBytes } from "@workbench/lib/local-storage-utils";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import "./config-network.css";
import "./config-local-storage.css";

const colors = {
    image: "#4096ff", video: "#7965d9", audio: "#169e88", media: "#b96c40", preview: "#eab54b", plugin: "#d575a1",
};

function checkActivity() {
    const sync = getLanSyncStatus();
    if (isWorkspaceSyncInProgress(sync) || sync.assetDownload?.active || sync.hostSharing) throw new Error("请等待同步结束或关闭局域网共享后再清理。");
    if (Object.values(useWorkStatusStore.getState().statuses).includes("running") || useAgentChatStore.getState().run) {
        throw new Error("请等待生成任务完成后再清理。");
    }
}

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
    const [detail, setDetail] = useState<"used" | "unused">();
    const trigger = useRef<HTMLButtonElement | null>(null);
    const reading = useRef<AbortSignal | null>(null);

    const refresh = useCallback(async () => {
        if (signal.aborted || reading.current === signal) return;
        reading.current = signal;
        setLoading(true);
        setError("");
        try {
            const result = await storageInspection.usage();
            const drafts = draftFileKeys();
            for (const file of result.files) if (drafts.has(file.key)) file.sources.push("未发送的附件");
            if (!signal.aborted) setUsage(result);
            return result;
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

    async function showFiles(tab: "used" | "unused", button: HTMLButtonElement) {
        trigger.current = button;
        if (await refresh() && !signal.aborted) setDetail(tab);
    }

    async function cleanup(ids: string[]) {
        checkActivity();
        try {
            await Promise.all([useCanvasStore.getState().flush(), useAgentChatStore.getState().flush(), flushAssetWrites()]);
        } catch { throw new Error("还有内容未能保存，请先处理保存错误。"); }
        checkActivity();
        if (signal.aborted) return false;
        const drafts = draftFileKeys();
        const protectedIds = new Set(usage?.files.filter(file => drafts.has(file.key)).map(file => file.id));
        const targets = ids.filter(id => !protectedIds.has(id));
        if (!targets.length) throw new Error("所选文件已被草稿使用，请刷新统计。");
        try {
            const { files, bytes, failed } = await storageInspection.cleanup(targets);
            const skipped = ids.length - files - failed;
            const message = `已清理 ${files} 个文件，释放 ${formatStorageBytes(bytes)}。`;
            if (failed) toast.warning(`${message}${failed} 个文件清理失败，已跳过 ${skipped} 个。`, workbenchMessageOptions.warning);
            else toast.success(message + (skipped ? `已跳过 ${skipped} 个文件。` : ""), workbenchMessageOptions.success);
        } catch (reason) {
            if (reason instanceof StorageError && reason.code === "STORAGE_CONFLICT") {
                throw new Error("其他窗口或同步任务正在使用这个工作区。请关闭其他窗口，等待同步结束后重试。");
            }
            console.error("清理未使用文件失败", reason);
            toast.error("清理未完成，请刷新统计后重试。", workbenchMessageOptions.error);
        }
        await refresh();
        return true;
    }

    async function setAutomatic(enabled: boolean) {
        setLoading(true);
        try {
            await storageInspection.setAutomatic(enabled);
            if (!signal.aborted) setUsage(current => current && { ...current, automatic: enabled });
        } catch (reason) {
            const conflict = reason instanceof StorageError && reason.code === "STORAGE_CONFLICT";
            toast.error(conflict ? "请关闭本站其他工作台标签页后再开启自动回收。" : "自动回收设置未保存，请重试。", workbenchMessageOptions.error);
        } finally { if (!signal.aborted) setLoading(false); }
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
    const files = usage?.files ?? [];
    const unused = files.filter(file => !file.sources.length);
    const videoCacheBytes = usage?.categories.find(category => category.id === "videoEditCache")?.bytes ?? 0;
    const parts = [
        ...fileTypes.map(kind => ({ label: fileKinds[kind], bytes: totalSize(files.filter(file => file.kind === kind)), color: colors[kind] })),
        { label: "剪辑缓存", bytes: videoCacheBytes, color: "#ed8143" },
        { label: "其他数据", bytes: Math.max(0, contentBytes - totalSize(files) - videoCacheBytes), color: "var(--storage-tertiary)" },
    ].filter(part => part.bytes > 0).map((part) => ({ ...part, percent: part.bytes / contentBytes * 100 }));
    const workspace = usage?.scope === "workspace";
    const mobile = isNativeWorkbench();
    const automaticAvailable = workspace || mobile || !!navigator.locks;
    const scope = workspace ? "当前工作区" : mobile ? "本机应用" : "此浏览器为本站保存的内容";
    const metrics = usage ? [
        { label: "内容占用", value: usage.contentBytes, total: null },
        { label: workspace ? "磁盘已用" : "站点已用", value: usage.usedBytes, total: usage.totalBytes },
        { label: workspace ? "磁盘可用" : "站点剩余储存", value: usage.availableBytes, total: null },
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
                <section className="overflow-hidden rounded-xl border border-(--storage-line) p-4 sm:p-6" aria-label="存储概览">
                    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
                        <h3 className="m-0 shrink-0 whitespace-nowrap text-sm font-semibold">存储概览</h3>
                        <div className="flex flex-wrap items-center gap-1">
                            {storageInspection.openFolder && <Button type="button" variant="ghost" size="sm" className="h-8 px-2 text-xs sm:h-9 sm:px-3 sm:text-sm" onClick={openFolder}><FolderOpen aria-hidden className="size-3.5" />打开存储文件夹</Button>}
                            {videoCacheBytes > 0 && hasVideoEditor() && (
                                <CleanupButton label="清理剪辑缓存" question="清理视频剪辑缓存？" disabled={loading} onConfirm={cleanupVideoCache}
                                    description="将删除本机生成的代理视频、缩略图和预渲染片段，不影响草稿与原始素材，下次剪辑时可自动重建。" />
                            )}
                            <Button type="button" variant="ghost" size="sm" className="h-8 px-2 text-xs sm:h-9 sm:px-3 sm:text-sm" aria-busy={loading} disabled={loading} onClick={() => void refresh()}>
                                {loading ? <LoaderCircle aria-hidden className="size-3.5 animate-spin" /> : <RefreshCw aria-hidden className="size-3.5" />}刷新统计
                            </Button>
                        </div>
                    </div>
                    <p className="mt-2 text-xs leading-5 text-(--storage-secondary)">统计范围为{scope}，包含未加入「我的资产」的文件。统计和清理均不区分登录账号。{mobile && "内容占用含原生媒体，站点额度仅计算网页存储。"}</p>
                    <div className="mt-5 flex flex-col items-center gap-5 sm:mt-6 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-8 sm:gap-y-6">
                        <div className="size-32 shrink-0 sm:size-40">
                            <svg viewBox="0 0 120 120" className="size-full -rotate-90" role="img" aria-label={parts.map(part => `${part.label} ${formatStorageBytes(part.bytes)}`).join("，") || "暂无数据"}>
                                <circle cx="60" cy="60" r="50" fill="none" stroke="var(--storage-track)" strokeWidth="16" />
                                {parts.map((part, i) => <circle key={part.label} cx="60" cy="60" r="50" pathLength="100" fill="none" stroke={part.color} strokeWidth="16"
                                    strokeDasharray={`${part.percent} ${100 - part.percent}`} strokeDashoffset={-parts.slice(0, i).reduce((sum, item) => sum + item.percent, 0)} />)}
                            </svg>
                        </div>
                        <div className="w-full min-w-0 space-y-2.5 sm:w-64 sm:flex-none sm:space-y-3">
                            {parts.map((part) => (
                                <div key={part.label} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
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
                    <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-(--storage-line) pt-5">
                        <div>
                            <h3 className="text-sm font-semibold">未使用文件</h3>
                            <p className="mt-1 text-xs leading-5 text-(--storage-secondary)">
                                {unused.length} 个 · {formatStorageBytes(totalSize(unused))}，使用中 {files.length - unused.length} 个 · {formatStorageBytes(totalSize(files) - totalSize(unused))}
                            </p>
                        </div>
                        <div className="flex flex-wrap gap-2">
                            <Button variant="outline" size="sm" disabled={loading} onClick={event => void showFiles("used", event.currentTarget)}>查看明细</Button>
                            <Button size="sm" disabled={loading || !unused.length} onClick={event => void showFiles("unused", event.currentTarget)}><Trash2 aria-hidden />清理未使用文件</Button>
                        </div>
                    </div>
                    <div className="mt-5 flex items-center justify-between gap-4 border-t border-(--storage-line) pt-5">
                        <div>
                            <h3 className="text-sm font-semibold" id="auto-clean-title">自动回收未使用文件</h3>
                            <p id="auto-clean-note" className="mt-1 text-xs leading-5 text-(--storage-secondary)">
                                {automaticAvailable ? <>开启时和每次启动时检查。从首次发现未使用起保留 {retentionDays} 天，期满后在{workspace ? "本地服务" : "工作台"}下次启动时复查并删除。重新引用会取消计时，关闭会清空计时。插件文件仅手动清理。</> : "当前浏览器无法检测其他工作台窗口，自动回收已暂停，可手动清理。"}
                            </p>
                        </div>
                        <Switch checked={usage.automatic} disabled={loading || (!automaticAvailable && !usage.automatic)} aria-labelledby="auto-clean-title" aria-describedby="auto-clean-note" onCheckedChange={enabled => void setAutomatic(enabled)} />
                    </div>
                    {detail && <StorageFilesDialog files={usage.files} initialUsed={detail === "used"} close={() => {
                        setDetail(undefined);
                        requestAnimationFrame(() => trigger.current?.focus());
                    }} cleanup={cleanup} />}
                </section>
            ) : null}
        </div>
    );
}

function formatStoragePercent(percent: number) {
    if (percent > 0 && percent < 0.01) return "< 0.01%";
    return `${percent.toFixed(2)}%`;
}
