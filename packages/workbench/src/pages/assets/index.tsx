import { assetKindLabels } from "@workbench/constant/labels";
import { AudioLines, Check, ChevronRight, Copy, Download, Folder, FolderPlus, ImageOff, ListChecks, LoaderCircle, MoreHorizontal, MoveRight, Search, Trash2, Upload, X } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent as ReactMouseEvent } from "react";
import { toast } from "sonner";
import { assetAiContentId } from "@workbench/services/ai-media-provenance";
import { useHarmonyAiMedia } from "@workbench/hooks/use-harmony-ai-media";
import { saveMediaDownload, generatedExportMessage } from "@workbench/services/save-download";
import { Dialog, DropdownMenu } from "radix-ui";
import { Button as AssetButton } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@infinite-canvas/plugin-sdk/ui/select";
import { ListEmpty } from "@workbench/components/ui/list-empty";
import { AssetEditor } from "./asset-editor";
import { AssetDialog } from "./asset-dialog";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";

import { useCopyText } from "@workbench/hooks/use-copy-text";
import { MediaPlayer } from "@workbench/components/media-player";
import { readMediaBlob } from "@workbench/services/file-storage";
import { formatBytes } from "@workbench/lib/image-utils";
import { getImagePreviewRevision, loadImagePreview, readImageBlob, subscribeImagePreviews } from "@workbench/services/image-storage";
import { assetCoverUrl, flushAssetWrites, useAssetStore, type Asset, type AssetFolder, type AssetKind } from "@workbench/stores/use-asset-store";
import { exportAssets, importAssetPackage } from "./asset-transfer";
import { StorageError } from "@infinite-canvas/shared/storage-data";
import { saveMediaAsset } from "@workbench/services/asset-upload";
import { defaultAssetFolderId } from "@infinite-canvas/shared/sync-records";
import { AssetFolderMoveDialog, AssetFolderNameDialog, type AssetMoveTarget } from "./asset-folder-dialogs";
import { allAssetsFolderId, assetFolderId, assetFolderTreeCounts, assetFolderTreeTotals, defaultAssetFolder, folderChildren, folderLatestUpdatedAt, folderPath } from "@workbench/lib/asset-folders";

const kindFilterLabels: Record<AssetKind | "all" | "folder", string> = { all: "全部类型", folder: "文件夹", text: "文本", image: "图片", video: "视频", audio: "音频" };
const sortLabels = { newest: "最新添加", oldest: "最早上传", name: "名称排序" } as const;
const assetPageSize = 10;
const megabyte = 1024 ** 2;
const gigabyte = 1024 ** 3;
const folderSizeNumber = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
type AssetSort = keyof typeof sortLabels;
type AssetMenuTarget =
    | { kind: "blank" }
    | { kind: "folder"; folder: AssetFolder }
    | { kind: "asset"; asset: Asset };
type AssetContextMenu = { x: number; y: number } & AssetMenuTarget;
type ContextMenuItem = { label: string; run: () => void; danger?: boolean } | { separator: true };

export default function AssetsPage() {
    const deleteDescription = useId();
    const copyText = useCopyText();
    const uploadInputRef = useRef<HTMLInputElement>(null);
    const assets = useAssetStore((state) => state.assets);
    const folders = useAssetStore((state) => state.folders);
    const updateAsset = useAssetStore((state) => state.updateAsset);
    const addFolder = useAssetStore((state) => state.addFolder);
    const updateFolder = useAssetStore((state) => state.updateFolder);
    const removeFolder = useAssetStore((state) => state.removeFolder);
    const downloads = useRef<AbortController | null>(null);
    useLayoutEffect(() => {
        const controller = new AbortController();
        downloads.current = controller;
        return () => { controller.abort(); if (downloads.current === controller) downloads.current = null; };
    }, []);
    useEffect(() => { for (const asset of assets) if (asset.kind === "image") void loadImagePreview(asset.data.storageKey); }, [assets]);
    const [keyword, setKeyword] = useState("");
    const [kindFilter, setKindFilter] = useState<AssetKind | "all" | "folder">("all");
    const [sort, setSort] = useState<AssetSort>("newest");
    const [currentFolder, setCurrentFolder] = useState<string>(allAssetsFolderId);
    const [visibleCount, setVisibleCount] = useState(assetPageSize);
    const loadMoreRef = useRef<HTMLDivElement>(null);
    const [editor, setEditor] = useState<{ asset: Asset; trigger: HTMLElement | null } | null>(null);
    const [previewAsset, setPreviewAsset] = useState<Asset | null>(null);
    const [folderDialog, setFolderDialog] = useState<{ mode: "create"; parentId: string | null } | { mode: "rename"; folder: AssetFolder } | null>(null);
    const [moving, setMoving] = useState<AssetMoveTarget | null>(null);
    const [deletingFolder, setDeletingFolder] = useState<AssetFolder | null>(null);
    const [deletion, setDeletion] = useState<{ asset: Asset; accepted: boolean } | null>(null);
    const [batchDeletion, setBatchDeletion] = useState(false);
    const [savingDeletion, setSavingDeletion] = useState(false);
    const [selecting, setSelecting] = useState(false);
    const [selected, setSelected] = useState<Set<string>>(new Set());
    const [uploading, setUploading] = useState(false);
    const [contextMenu, setContextMenu] = useState<AssetContextMenu | null>(null);
    useLayoutEffect(() => {
        if (previewAsset && !assets.includes(previewAsset)) setPreviewAsset(assets.find((asset) => asset.id === previewAsset.id) ?? null);
    }, [assets, previewAsset]);

    const validAssets = useMemo(() => assets.filter((asset) => asset.kind === "text" || asset.kind === "image" || asset.kind === "video" || asset.kind === "audio"), [assets]);
    const folderCounts = useMemo(() => assetFolderTreeCounts(validAssets, folders), [validAssets, folders]);
    const folderSizes = useMemo(() => {
        const encoder = new TextEncoder();
        return assetFolderTreeTotals(validAssets, folders, (asset) => asset.kind === "text"
            ? encoder.encode(asset.data.content).byteLength
            : Math.max(0, asset.data.bytes));
    }, [validAssets, folders]);
    const breadcrumb = useMemo(() => currentFolder === allAssetsFolderId ? [] : folderPath(folders, currentFolder), [folders, currentFolder]);

    useEffect(() => {
        if (currentFolder !== allAssetsFolderId && !breadcrumb.length) setCurrentFolder(allAssetsFolderId);
    }, [breadcrumb.length, currentFolder]);

    const visibleFolders = useMemo(() => {
        if (currentFolder !== allAssetsFolderId && kindFilter !== "all" && kindFilter !== "folder") return [];
        const roots = currentFolder === allAssetsFolderId
            ? [defaultAssetFolder, ...folderChildren(folders, null)].sort((a, b) => a.name.localeCompare(b.name, "zh-CN"))
            : folderChildren(folders, currentFolder);
        const query = keyword.trim().toLowerCase();
        return query ? roots.filter((folder) => folder.name.toLowerCase().includes(query)) : roots;
    }, [folders, currentFolder, keyword, kindFilter]);

    const filteredAssets = useMemo(() => {
        const query = keyword.trim().toLowerCase();
        const folderOnly = kindFilter === "folder";
        const source = currentFolder === allAssetsFolderId
            ? (query ? validAssets : [])
            : validAssets.filter((asset) => assetFolderId(asset, folders) === currentFolder);
        return (folderOnly ? [] : source)
            .filter((asset) => kindFilter === "all" || asset.kind === kindFilter)
            .filter((asset) => !query || assetSearchText(asset).includes(query))
            .sort((a, b) => sort === "name" ? a.title.localeCompare(b.title, "zh-CN")
                : sort === "oldest" ? Date.parse(a.createdAt) - Date.parse(b.createdAt)
                    : Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    }, [validAssets, folders, currentFolder, keyword, kindFilter, sort]);

    const visibleAssets = useMemo(() => filteredAssets.slice(0, visibleCount), [filteredAssets, visibleCount]);
    const hasMoreAssets = visibleCount < filteredAssets.length;

    useEffect(() => {
        const target = loadMoreRef.current;
        if (!target || !hasMoreAssets) return;
        const observer = new IntersectionObserver((entries) => {
            if (entries.some((entry) => entry.isIntersecting)) setVisibleCount((count) => count + assetPageSize);
        }, { rootMargin: "240px" });
        observer.observe(target);
        return () => observer.disconnect();
    }, [hasMoreAssets, visibleCount]);

    const selectedAssets = useMemo(() => assets.filter((asset) => selected.has(asset.id)), [assets, selected]);

    const openContextMenu = (event: ReactMouseEvent, target: AssetMenuTarget) => {
        event.preventDefault();
        event.stopPropagation();
        if (target.kind === "folder" && target.folder.id === defaultAssetFolderId) return;
        setContextMenu({
            ...target,
            x: Math.max(8, Math.min(event.clientX, window.innerWidth - 200)),
            y: Math.max(8, Math.min(event.clientY, window.innerHeight - 280)),
        });
    };

    const openForm = (asset: Asset) => setEditor({
        asset,
        trigger: document.activeElement instanceof HTMLElement ? document.activeElement : null,
    });

    const selectFolder = (id: string) => {
        setCurrentFolder(id);
        setVisibleCount(assetPageSize);
        setSelecting(false);
        setSelected(new Set());
    };

    const toggleSelected = (id: string) => setSelected((previous) => {
        const next = new Set(previous);
        if (next.has(id)) next.delete(id); else next.add(id);
        return next;
    });

    const stopSelecting = () => {
        setSelecting(false);
        setSelected(new Set());
    };

    const allFilteredSelected = filteredAssets.length > 0 && filteredAssets.every((asset) => selected.has(asset.id));
    const toggleSelectAll = () => setSelected((previous) => {
        const next = new Set(previous);
        if (allFilteredSelected) for (const asset of filteredAssets) next.delete(asset.id);
        else for (const asset of filteredAssets) next.add(asset.id);
        return next;
    });

    const submitFolderName = (name: string) => {
        if (!folderDialog) return;
        try {
            if (folderDialog.mode === "create") addFolder(name, folderDialog.parentId);
            else updateFolder(folderDialog.folder.id, { name });
            setFolderDialog(null);
        } catch (error) {
            toast.error(folderErrorMessage(error), workbenchMessageOptions.error);
        }
    };

    const moveInto = (parentId: string | null) => {
        if (!moving) return;
        try {
            if (moving.kind === "asset") updateAsset(moving.asset.id, { folderId: parentId ?? defaultAssetFolderId });
            else if (moving.kind === "assets") for (const asset of moving.assets) updateAsset(asset.id, { folderId: parentId ?? defaultAssetFolderId });
            else updateFolder(moving.folder.id, { parentId });
            toast.success("已移动", workbenchMessageOptions.success);
            setMoving(null);
        } catch (error) {
            toast.error(folderErrorMessage(error), workbenchMessageOptions.error);
        }
    };

    const deleteFolder = () => {
        if (!deletingFolder) return;
        try {
            removeFolder(deletingFolder.id);
            if (currentFolder === deletingFolder.id) setCurrentFolder(allAssetsFolderId);
            toast.success("文件夹已删除", workbenchMessageOptions.success);
            setDeletingFolder(null);
        } catch (error) {
            toast.error(folderErrorMessage(error), workbenchMessageOptions.error);
            setDeletingFolder(null);
        }
    };

    const copyAssetText = async (asset: Asset) => {
        if (asset.kind !== "text") return;
        copyText(asset.data.content, "文本已复制");
    };

    const downloadAsset = async (asset: Asset) => {
        if (asset.kind !== "image" && asset.kind !== "video" && asset.kind !== "audio") return;
        const pageSignal = downloads.current?.signal;
        if (!pageSignal || pageSignal.aborted || !useAssetStore.getState().assets.includes(asset)) return;
        const controller = new AbortController();
        const signal = AbortSignal.any([pageSignal, controller.signal]);
        const unsubscribe = useAssetStore.subscribe((state) => { if (!state.assets.includes(asset)) controller.abort(); });
        try {
            const read = () => asset.kind === "image" ? readImageBlob(asset.data.storageKey, asset.data.dataUrl, { signal }) : readMediaBlob(asset.data.storageKey, asset.data.url, { signal });
            const ext = asset.data.mimeType?.split("/")[1]?.split("+")[0] || (asset.kind === "video" ? "mp4" : asset.kind === "audio" ? "mp3" : "png");
            const contentId = assetAiContentId(asset);
            await saveMediaDownload(asset.kind === "image" ? "images" : "media", asset.data.storageKey, read, `${asset.title || "asset"}.${ext}`, signal,
                { kind: asset.kind, contentId });
        } catch (error) {
            if (signal.aborted) return;
            console.error("[assets] download", error);
            toast.error(generatedExportMessage(error, "下载失败，请稍后重试"), workbenchMessageOptions.error);
        } finally {
            unsubscribe();
        }
    };

    const uploadAssets = async (fileList: FileList | null) => {
        const files = Array.from(fileList ?? []);
        const signal = downloads.current?.signal;
        if (!files.length || !signal || signal.aborted) return;
        if (files.length === 1 && (files[0].type === "application/zip" || files[0].name.toLowerCase().endsWith(".zip"))) {
            setUploading(true);
            try { await importAssetZip(files[0]); }
            finally { if (!signal.aborted) setUploading(false); }
            return;
        }
        setUploading(true);
        const folderId = currentFolder === allAssetsFolderId ? defaultAssetFolderId : currentFolder;
        let count = 0;
        try {
            for (const file of files) {
                const kind = file.type.startsWith("image/") ? "image" as const : file.type.startsWith("video/") ? "video" as const : file.type.startsWith("audio/") ? "audio" as const : null;
                if (!kind) continue;
                await saveMediaAsset(file, kind, { title: file.name, source: "导入", folderId }, signal);
                count += 1;
            }
            if (signal.aborted) return;
            if (count) toast.success(`已导入 ${count} 个资产`, workbenchMessageOptions.success);
            else toast.warning("仅支持图片、视频或音频文件", workbenchMessageOptions.warning);
        } catch (error) {
            if (!signal.aborted) toast.error("资产未能保存，请重试。", workbenchMessageOptions.error);
        } finally {
            if (!signal.aborted) setUploading(false);
            if (uploadInputRef.current) uploadInputRef.current.value = "";
        }
    };

    const exportSelectedAssets = async () => {
        if (!selectedAssets.length) {
            toast.warning("请先选择资产", workbenchMessageOptions.warning);
            return;
        }
        const signal = downloads.current?.signal;
        if (!signal || signal.aborted) return;
        try { await exportAssets(selectedAssets, "我的资产.zip", signal, folders); }
        catch (error) {
            if (!signal.aborted) { console.error("[assets] export", error); toast.error(generatedExportMessage(error, "资产未能完整导出，请检查原文件后重试。"), workbenchMessageOptions.error); }
        }
    };

    const importAssetZip = async (file?: File) => {
        const signal = downloads.current?.signal;
        if (!file || !signal || signal.aborted) return;
        try {
            const count = await importAssetPackage(file, signal);
            if (!signal.aborted) toast.success(`已导入 ${count} 个资产`, workbenchMessageOptions.success);
        } catch (error) {
            if (signal.aborted) return;
            const invalid = error instanceof StorageError && error.code === "STORAGE_INVALID";
            toast.error(invalid ? "导入失败，请选择有效的资产压缩包" : "资产未能保存，请重新选择同一份压缩包重试。", workbenchMessageOptions.error);
        } finally {
            if (uploadInputRef.current) uploadInputRef.current.value = "";
        }
    };

    const confirmDelete = async () => {
        const signal = downloads.current?.signal;
        if (!deletion || savingDeletion || !signal || signal.aborted) return;
        const { asset } = deletion;
        setSavingDeletion(true);
        try {
            if (!deletion.accepted) {
                const store = useAssetStore.getState();
                if (!store.assets.includes(asset)) {
                    toast.error("资产已发生变化，请重新确认。", workbenchMessageOptions.error);
                    setDeletion(null);
                    return;
                }
                store.removeAsset(asset.id);
                deletion.accepted = true;
            }
            await flushAssetWrites();
            if (signal.aborted) return;
            if (useAssetStore.getState().assets.some((item) => item.id === asset.id)) toast.error("资产已发生变化，请重新确认。", workbenchMessageOptions.error);
            else toast.success("资产已删除", workbenchMessageOptions.success);
            setDeletion(null);
        } catch (error) {
            if (signal.aborted) return;
            console.error("[assets] delete", error);
            toast.error("删除结果尚未保存，请重试。", workbenchMessageOptions.error);
        } finally { if (!signal.aborted) setSavingDeletion(false); }
    };

    const confirmBatchDelete = async () => {
        const signal = downloads.current?.signal;
        if (!signal || signal.aborted || savingDeletion) return;
        setSavingDeletion(true);
        try {
            const store = useAssetStore.getState();
            for (const asset of selectedAssets) if (store.assets.some((item) => item.id === asset.id)) store.removeAsset(asset.id);
            await flushAssetWrites();
            if (signal.aborted) return;
            toast.success(`已删除 ${selectedAssets.length} 个资产`, workbenchMessageOptions.success);
            setBatchDeletion(false);
            stopSelecting();
        } catch (error) {
            if (!signal.aborted) {
                console.error("[assets] batch delete", error);
                toast.error("删除结果尚未保存，请重试。", workbenchMessageOptions.error);
            }
        } finally { if (!signal.aborted) setSavingDeletion(false); }
    };

    const assetMenuItems = (asset: Asset): ContextMenuItem[] => [
        { label: "查看", run: () => setPreviewAsset(asset) },
        { label: "编辑", run: () => openForm(asset) },
        { label: "移动到…", run: () => setMoving({ kind: "asset", asset }) },
        asset.kind === "text"
            ? { label: "复制文本", run: () => void copyAssetText(asset) }
            : { label: "下载", run: () => void downloadAsset(asset) },
        { separator: true },
        { label: "删除", run: () => setDeletion({ asset, accepted: false }), danger: true },
    ];

    const folderMenuItems = (folder: AssetFolder): ContextMenuItem[] => [
        { label: "重命名", run: () => setFolderDialog({ mode: "rename", folder }) },
        { label: "移动到…", run: () => setMoving({ kind: "folder", folder }) },
        { separator: true },
        { label: "删除文件夹", run: () => setDeletingFolder(folder), danger: true },
    ];

    const contextMenuItems = (menu: AssetContextMenu): ContextMenuItem[] => {
        if (menu.kind === "blank") return [
            { label: "新建文件夹", run: () => setFolderDialog({ mode: "create", parentId: currentFolder === allAssetsFolderId ? null : currentFolder }) },
            { label: "导入资产", run: () => uploadInputRef.current?.click() },
        ];
        if (menu.kind === "folder") return folderMenuItems(menu.folder);
        return assetMenuItems(menu.asset);
    };

    const kindFilterOptions = ["all", "folder", "image", "video", "audio", "text"] as const;
    const totalCount = validAssets.length;
    const folderTotalCount = folders.length + 1;
    const showBatchTrigger = selecting || filteredAssets.length > 0;

    return (
        <div className="flex h-full flex-col overflow-hidden bg-background text-foreground">
            <main className="thin-scrollbar min-h-0 flex-1 overflow-y-auto bg-[radial-gradient(#e5e7eb_1px,transparent_1px)] px-4 py-6 [background-size:16px_16px] sm:px-6 lg:px-8 lg:py-8 dark:bg-[radial-gradient(rgba(245,245,244,.14)_1px,transparent_1px)]"
                onContextMenu={(event) => {
                    if (event.target instanceof Element && event.target.closest("header, [data-asset-card], [data-folder-card]")) return;
                    openContextMenu(event, { kind: "blank" });
                }}>
                <div className="mx-auto w-full max-w-[1440px] space-y-5">
                    <header className="asset-toolbar space-y-4 border-b border-border/70 pb-5">
                        {/* 第一行：页面标题 / 面包屑与主操作按钮 */}
                        <div className="flex flex-wrap items-end justify-between gap-3">
                            <div className="min-w-0 space-y-1">
                                {breadcrumb.length ? (
                                    <nav aria-label="文件夹路径" className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                                        <button type="button" className="asset-breadcrumb" onClick={() => selectFolder(allAssetsFolderId)}>我的资产</button>
                                        {breadcrumb.map((folder) => (
                                            <span key={folder.id} className="inline-flex min-w-0 items-center gap-1">
                                                <ChevronRight aria-hidden className="size-3.5 shrink-0 opacity-60" />
                                                <button
                                                    type="button"
                                                    aria-current={folder.id === currentFolder ? "page" : undefined}
                                                    className="asset-breadcrumb max-w-[200px] truncate"
                                                    onClick={() => selectFolder(folder.id)}
                                                >
                                                    {folder.name}
                                                </button>
                                            </span>
                                        ))}
                                    </nav>
                                ) : null}
                                <div className="flex flex-wrap items-baseline gap-2.5">
                                    <h1 className="m-0 text-2xl font-semibold tracking-tight text-foreground">
                                        {breadcrumb.length ? breadcrumb[breadcrumb.length - 1].name : "我的资产"}
                                    </h1>
                                    <span className="text-xs text-muted-foreground tabular-nums">
                                        {breadcrumb.length
                                            ? `${visibleFolders.length ? `${visibleFolders.length} 个文件夹 · ` : ""}${filteredAssets.length} 项资产`
                                            : `${totalCount} 项资产 · ${folderTotalCount} 个文件夹`}
                                    </span>
                                </div>
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                                {showBatchTrigger && (
                                    <AssetButton type="button" variant="outline" className="asset-toolbar-button" aria-pressed={selecting} onClick={() => selecting ? stopSelecting() : setSelecting(true)}>
                                        <ListChecks aria-hidden className="size-4" />{selecting ? "退出选择" : "批量选择"}
                                    </AssetButton>
                                )}
                                <AssetButton type="button" variant="outline" className="asset-toolbar-button" onClick={() => setFolderDialog({ mode: "create", parentId: currentFolder === allAssetsFolderId ? null : currentFolder })}>
                                    <FolderPlus aria-hidden className="size-4" />新建文件夹
                                </AssetButton>
                                <AssetButton type="button" className="asset-toolbar-button asset-toolbar-primary" aria-busy={uploading} disabled={uploading} onClick={() => uploadInputRef.current?.click()}>
                                    {uploading ? <LoaderCircle aria-hidden className="size-4 animate-spin" /> : <Upload aria-hidden className="size-4" />}导入资产
                                </AssetButton>
                            </div>
                        </div>

                        {/* 第二行：搜索框、类型筛选与排序 */}
                        <div className="flex flex-wrap items-center justify-between gap-2.5">
                            <label className="asset-toolbar-search w-full sm:w-72 md:w-80">
                                <Search aria-hidden className="size-4 shrink-0 text-(--asset-secondary)" />
                                <Input value={keyword} placeholder="搜索资产或文件夹名" aria-label="搜索资产名" onChange={(event) => { setKeyword(event.target.value); setVisibleCount(assetPageSize); }} />
                                {keyword && <button type="button" aria-label="清空搜索" className="asset-clear" onClick={() => { setKeyword(""); setVisibleCount(assetPageSize); }}><X aria-hidden className="size-3.5" /></button>}
                            </label>

                            <div className="flex flex-wrap items-center gap-2">
                                {/* 宽屏类型快速筛选胶囊 */}
                                <div role="group" aria-label="按类型筛选" className="hidden items-center gap-1 rounded-xl border border-border/60 bg-card/80 p-0.5 md:flex">
                                    {kindFilterOptions.map((option) => {
                                        const active = kindFilter === option;
                                        return (
                                            <button
                                                key={option}
                                                type="button"
                                                aria-pressed={active}
                                                className={`cursor-pointer rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${active ? "bg-foreground text-background shadow-2xs" : "text-muted-foreground hover:text-foreground"}`}
                                                onClick={() => { setKindFilter(option); setVisibleCount(assetPageSize); }}
                                            >
                                                {option === "all" ? "全部" : kindFilterLabels[option]}
                                            </button>
                                        );
                                    })}
                                </div>
                                {/* 窄屏类型下拉选择 */}
                                <div className="md:hidden">
                                    <Select value={kindFilter} onValueChange={(value) => { setKindFilter(value as AssetKind | "all" | "folder"); setVisibleCount(assetPageSize); }}>
                                        <SelectTrigger className="asset-toolbar-select" aria-label="资产类型"><SelectValue /></SelectTrigger>
                                        <SelectContent>
                                            {kindFilterOptions.map((option) => <SelectItem key={option} value={option}>{kindFilterLabels[option]}</SelectItem>)}
                                        </SelectContent>
                                    </Select>
                                </div>

                                <Select value={sort} onValueChange={(value) => { setSort(value as AssetSort); setVisibleCount(assetPageSize); }}>
                                    <SelectTrigger className="asset-toolbar-select" aria-label="排序方式"><SelectValue /></SelectTrigger>
                                    <SelectContent>
                                        {(Object.keys(sortLabels) as AssetSort[]).map((option) => <SelectItem key={option} value={option}>{sortLabels[option]}</SelectItem>)}
                                    </SelectContent>
                                </Select>
                            </div>
                        </div>
                    </header>

                    {selecting ? <div className="asset-batch-bar">
                        <span className="text-xs font-medium">已选 <strong className="tabular-nums">{selected.size}</strong> 项</span>
                        <AssetButton type="button" variant="outline" size="sm" disabled={!filteredAssets.length} onClick={toggleSelectAll}>{allFilteredSelected ? "取消全选" : "全选"}</AssetButton>
                        <AssetButton type="button" variant="outline" size="sm" disabled={!selected.size} onClick={() => setMoving({ kind: "assets", assets: selectedAssets })}><MoveRight className="size-3.5" />移动到…</AssetButton>
                        <AssetButton type="button" variant="outline" size="sm" disabled={!selected.size} onClick={() => void exportSelectedAssets()}><Download className="size-3.5" />导出资产</AssetButton>
                        <AssetButton type="button" variant="outline" size="sm" className="asset-delete" disabled={!selected.size} onClick={() => setBatchDeletion(true)}><Trash2 className="size-3.5" />删除</AssetButton>
                        <button type="button" className="asset-breadcrumb ml-auto text-xs" onClick={stopSelecting}>取消</button>
                    </div> : null}

                    <div className="flex flex-col gap-6">
                        {visibleFolders.length ? (
                            <section className="space-y-3">
                                {visibleAssets.length > 0 && <h2 className="m-0 text-xs font-semibold tracking-wide text-muted-foreground">文件夹</h2>}
                                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5">
                                    {visibleFolders.map((folder) => (
                                        <FolderCard
                                            key={folder.id}
                                            folder={folder}
                                            isDefault={folder.id === defaultAssetFolderId}
                                            count={folderCounts.get(folder.id) ?? 0}
                                            bytes={folderSizes.get(folder.id) ?? 0}
                                            age={folderAge(validAssets, folders, folder)}
                                            menuItems={folder.id === defaultAssetFolderId ? undefined : folderMenuItems(folder)}
                                            onOpen={() => selectFolder(folder.id)}
                                            onContextMenu={(event) => openContextMenu(event, { kind: "folder", folder })}
                                        />
                                    ))}
                                </div>
                            </section>
                        ) : null}

                        {visibleAssets.length ? (
                            <section className="space-y-3">
                                {visibleFolders.length > 0 && <h2 className="m-0 text-xs font-semibold tracking-wide text-muted-foreground">资产</h2>}
                                <div className="grid gap-3.5 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6">
                                    {visibleAssets.map((asset) => (
                                        <AssetCard key={asset.id} asset={asset} selecting={selecting} selected={selected.has(asset.id)}
                                            onSelect={() => toggleSelected(asset.id)}
                                            onOpen={() => setPreviewAsset(asset)} menuItems={assetMenuItems(asset)}
                                            onContextMenu={(event) => openContextMenu(event, { kind: "asset", asset })} />
                                    ))}
                                </div>
                            </section>
                        ) : null}

                        {!visibleFolders.length && !visibleAssets.length && <ListEmpty className="py-24" text={keyword.trim() ? "没有找到资产" : kindFilter === "folder" ? "没有找到文件夹" : currentFolder === allAssetsFolderId ? "还没有资产，上传文件或新建文件夹开始整理" : "这个文件夹还没有资产"} />}

                        {(visibleFolders.length || filteredAssets.length) ? (
                            <div className="flex items-center justify-center gap-3 py-2 text-xs text-muted-foreground">
                                <span className="h-px w-10 bg-border/70" aria-hidden />
                                <span>{hasMoreAssets ? `共 ${filteredAssets.length + visibleFolders.length} 项` : `已显示全部 ${filteredAssets.length + visibleFolders.length} 项`}</span>
                                <span className="h-px w-10 bg-border/70" aria-hidden />
                            </div>
                        ) : null}

                        {hasMoreAssets ? <div ref={loadMoreRef} aria-hidden className="h-8" /> : null}
                    </div>
                </div>
            </main>

            {contextMenu && <AssetContextMenuView menu={contextMenu} items={contextMenuItems(contextMenu)} onClose={() => setContextMenu(null)} />}

            {editor && <AssetEditor asset={editor.asset} trigger={editor.trigger} onClosed={() => setEditor((current) => current === editor ? null : current)} />}

            <AssetDetailDialog asset={previewAsset} onClose={() => setPreviewAsset(null)} onCopy={copyAssetText} onDownload={downloadAsset} />

            <AssetFolderNameDialog open={Boolean(folderDialog)} title={folderDialog?.mode === "rename" ? "重命名文件夹" : "新建文件夹"}
                initialName={folderDialog?.mode === "rename" ? folderDialog.folder.name : ""}
                onClose={() => setFolderDialog(null)} onSubmit={submitFolderName} />

            <AssetFolderMoveDialog open={Boolean(moving)} folders={folders} target={moving} onClose={() => setMoving(null)} onMove={moveInto} />

            <AssetDialog title="删除文件夹" open={Boolean(deletingFolder)} width={520} descriptionId={`${deleteDescription}-folder`}
                onDismiss={() => setDeletingFolder(null)}
                action={<AssetButton type="button" variant="destructive" aria-label="删除文件夹" onClick={deleteFolder}>删 除</AssetButton>}>
                <p id={`${deleteDescription}-folder`}>{deletingFolder && `确定删除「${deletingFolder.name}」吗？文件夹里还有文件或子文件夹时不能删除。`}</p>
            </AssetDialog>

            <input ref={uploadInputRef} type="file" accept="image/*,video/*,audio/*,application/zip,.zip" multiple className="hidden" onChange={(event) => void uploadAssets(event.target.files)} />

            <AssetDialog title="删除资产" open={Boolean(deletion)} width={520} descriptionId={deleteDescription}
                onDismiss={() => { if (!savingDeletion) setDeletion(null); }}
                action={<AssetButton type="button" variant="destructive" aria-label="删除" aria-busy={savingDeletion} onClick={() => void confirmDelete()}>{savingDeletion && <LoaderCircle aria-hidden className="size-4 animate-spin" />}删 除</AssetButton>}>
                <p id={deleteDescription}>{deletion && `确定删除「${deletion.asset.title}」吗？删除后会从我的资产中移除。`}</p>
            </AssetDialog>

            <AssetDialog title="删除选中资产" open={batchDeletion} width={520} descriptionId={`${deleteDescription}-batch`}
                onDismiss={() => { if (!savingDeletion) setBatchDeletion(false); }}
                action={<AssetButton type="button" variant="destructive" aria-label="删除选中资产" aria-busy={savingDeletion} onClick={() => void confirmBatchDelete()}>{savingDeletion && <LoaderCircle aria-hidden className="size-4 animate-spin" />}删 除</AssetButton>}>
                <p id={`${deleteDescription}-batch`}>确定删除选中的 {selectedAssets.length} 个资产吗？删除后会从我的资产中移除。</p>
            </AssetDialog>
        </div>
    );
}

function FolderCard({ folder, isDefault, count, bytes, age, menuItems, onOpen, onContextMenu }: {
    folder: AssetFolder;
    isDefault: boolean;
    count: number;
    bytes: number;
    age?: string;
    menuItems?: ContextMenuItem[];
    onOpen: () => void;
    onContextMenu: (event: ReactMouseEvent<HTMLElement>) => void;
}) {
    const isGigabytes = bytes >= gigabyte;
    const size = bytes > 0 && bytes < megabyte / 100 ? "<0.01 MB"
        : `${folderSizeNumber.format(bytes / (isGigabytes ? gigabyte : megabyte))} ${isGigabytes ? "GB" : "MB"}`;
    return (
        <article className="asset-folder-card group" data-folder-card onContextMenu={onContextMenu}>
            <button type="button" className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left" onClick={onOpen}>
                <div className={`grid size-11 shrink-0 place-items-center rounded-xl transition-colors ${isDefault ? "bg-amber-500/12 text-amber-600 dark:bg-amber-400/15 dark:text-amber-400" : "bg-muted text-muted-foreground group-hover:text-foreground"}`}>
                    <Folder aria-hidden className="size-5" strokeWidth={1.75} />
                </div>
                <div className="min-w-0 flex-1 space-y-0.5">
                    <h2 className="m-0 truncate text-sm font-semibold text-foreground">{folder.name}</h2>
                    <p className="m-0 flex flex-wrap items-center gap-x-1.5 text-xs tabular-nums text-muted-foreground">
                        <span>{count} 项</span>
                        <span aria-hidden>·</span>
                        <span><span className="sr-only">素材总大小 </span>{size}</span>
                        {count && age ? <><span aria-hidden>·</span><span>{age}</span></> : null}
                    </p>
                </div>
            </button>
            {menuItems ? (
                <DropdownMenu.Root>
                    <DropdownMenu.Trigger asChild>
                        <button
                            type="button"
                            className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-lg text-muted-foreground/70 transition hover:bg-muted hover:text-foreground"
                            aria-label={`${folder.name} 操作`}
                        >
                            <MoreHorizontal aria-hidden className="size-4" />
                        </button>
                    </DropdownMenu.Trigger>
                    <DropdownMenu.Portal>
                        <DropdownMenu.Content align="end" sideOffset={4} className="asset-folder-menu">
                            {menuItems.map((item, index) => "separator" in item
                                ? <DropdownMenu.Separator key={`separator-${index}`} className="asset-folder-menu-separator" />
                                : <DropdownMenu.Item key={item.label} className={`asset-folder-menu-item${item.danger ? " asset-folder-menu-danger" : ""}`} onSelect={() => item.run()}>{item.label}</DropdownMenu.Item>)}
                        </DropdownMenu.Content>
                    </DropdownMenu.Portal>
                </DropdownMenu.Root>
            ) : null}
        </article>
    );
}

function AssetCard({ asset, selecting, selected, onSelect, onOpen, menuItems, onContextMenu }: {
    asset: Asset;
    selecting: boolean;
    selected: boolean;
    onSelect: () => void;
    onOpen: () => void;
    menuItems: ContextMenuItem[];
    onContextMenu: (event: ReactMouseEvent<HTMLElement>) => void;
}) {
    useSyncExternalStore(subscribeImagePreviews, getImagePreviewRevision);
    const [failedCover, setFailedCover] = useState<string>();
    const cover = assetCoverUrl(asset);
    const marked = useHarmonyAiMedia(asset.kind !== "text" ? { kind: asset.kind, storageKey: asset.data.storageKey } : undefined, assetAiContentId(asset));
    const activate = selecting ? onSelect : onOpen;
    const badge = selecting ? <button type="button" className={`asset-select-badge${selected ? " is-selected" : ""}`} aria-label={selected ? "取消选择" : "选择资产"} aria-pressed={selected}
        onClick={(event) => { event.stopPropagation(); onSelect(); }}>{selected && <Check aria-hidden className="size-3.5" />}</button> : null;
    const menu = selecting ? null : <div className="asset-card-more-wrap">
        <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
                <button type="button" className="asset-card-more" aria-label={`${asset.title} 操作`}><MoreHorizontal aria-hidden className="size-4" /></button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
                <DropdownMenu.Content align="end" sideOffset={4} className="asset-folder-menu">
                    {menuItems.map((item, index) => "separator" in item
                        ? <DropdownMenu.Separator key={`separator-${index}`} className="asset-folder-menu-separator" />
                        : <DropdownMenu.Item key={item.label} className={`asset-folder-menu-item${item.danger ? " asset-folder-menu-danger" : ""}`} onSelect={() => item.run()}>{item.label}</DropdownMenu.Item>)}
                </DropdownMenu.Content>
            </DropdownMenu.Portal>
        </DropdownMenu.Root>
    </div>;
    return (
        <article className={`asset-card group relative overflow-hidden${selected ? " is-selected" : ""}`} data-asset-card onContextMenu={onContextMenu}>
            {badge}{menu}
            <button type="button" aria-label={asset.title} aria-pressed={selecting ? selected : undefined} className="asset-card-cover block cursor-pointer text-left" onClick={activate}>
                {asset.kind === "text" ? (
                    <div className="flex aspect-[4/3] items-start overflow-hidden bg-muted/30 p-3.5 text-left text-xs leading-6 text-foreground/80"><span className="line-clamp-6 whitespace-pre-wrap">{asset.data.content}</span></div>
                ) : cover && cover !== failedCover ? (
                    <img src={cover} alt={asset.title} onError={() => setFailedCover(cover)} className="aspect-[4/3] w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]" />
                ) : (
                    <div className="flex aspect-[4/3] flex-col items-center justify-center gap-2 bg-muted/40 p-5 text-center text-xs text-muted-foreground">
                        {asset.kind === "audio" ? <AudioLines aria-hidden className="size-6 opacity-70" /> : <ImageOff aria-hidden className="size-6 opacity-60" />}
                        <span>{asset.kind === "audio" ? "音频文件" : "暂无封面"}</span>
                    </div>
                )}
            </button>
            <button type="button" className="block w-full cursor-pointer text-left" onClick={activate}>
                <div className="flex items-center gap-2 px-3 py-2.5">
                    <h2 className="m-0 line-clamp-1 min-w-0 flex-1 text-sm font-medium text-foreground">{asset.title}</h2>
                    <span className="asset-tag shrink-0">{marked ? "AI生成 · " : ""}{assetKindLabels[asset.kind]}</span>
                </div>
            </button>
        </article>
    );
}

function AssetDetailDialog({ asset, onClose, onCopy, onDownload }: { asset: Asset | null; onClose: () => void; onCopy: (asset: Asset) => void; onDownload: (asset: Asset) => void }) {
    const marked = useHarmonyAiMedia(asset && asset.kind !== "text" ? { kind: asset.kind, storageKey: asset.data.storageKey } : undefined, asset ? assetAiContentId(asset) : undefined);
    const [originalUrl, setOriginalUrl] = useState<string>();
    const [originalError, setOriginalError] = useState(false);
    useEffect(() => {
        if (!asset || asset.kind !== "image") {
            setOriginalUrl(undefined);
            setOriginalError(false);
            return;
        }
        const controller = new AbortController();
        let active = true, url: string | undefined;
        setOriginalUrl(undefined);
        setOriginalError(false);
        readImageBlob(asset.data.storageKey, asset.data.dataUrl, { signal: controller.signal }).then((blob) => {
            if (!active) return;
            url = URL.createObjectURL(blob);
            setOriginalUrl(url);
        }).catch((error) => {
            if (active && !controller.signal.aborted) {
                console.error("[assets] read original", error);
                setOriginalError(true);
            }
        });
        return () => {
            active = false;
            controller.abort();
            if (url) URL.revokeObjectURL(url);
        };
    }, [asset]);
    const isAudio = asset?.kind === "audio";
    const video = asset?.kind === "video" ? asset : undefined;
    const [measured, setMeasured] = useState<{ id: string; source?: string; width: number; height: number }>();
    const videoSource = video?.data.storageKey || video?.data.url;
    const size = measured && measured.id === video?.id && measured.source === videoSource ? measured : video?.data;
    const ratio = size && size.width > 0 && size.height > 0 ? size.width / size.height : 16 / 9;
    const resolution = size && Number.isInteger(size.width) && Number.isInteger(size.height) && size.width > 0 && size.height > 0 ? `${size.width} × ${size.height} · ` : "";
    const meta = !asset ? "" : asset.kind === "text"
        ? `${asset.data.content.length} 字`
        : asset.kind === "audio"
            ? `${formatBytes(asset.data.bytes)} · ${asset.data.mimeType}`
            : `${asset.kind === "video" ? resolution : `${asset.data.width} × ${asset.data.height} · `}${formatBytes(asset.data.bytes)} · ${asset.data.mimeType}`;
    return <Dialog.Root open={Boolean(asset)} onOpenChange={(open) => { if (!open) onClose(); }}>
        <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-[1000] bg-black/45" />
            <Dialog.Content aria-describedby={undefined}
                className={`asset-detail workbench-dialog fixed top-1/2 left-1/2 z-[1000] w-[calc(100%-24px)] -translate-x-1/2 -translate-y-1/2 rounded-lg bg-(--workbench-elevated-panel) p-5 text-(--workbench-elevated-text) outline-none ${isAudio ? "max-w-[480px]" : "max-w-[760px]"}`}>
                <Dialog.Close aria-label="关闭" className="absolute right-3 top-3 grid size-8 place-items-center rounded text-current/50 hover:bg-muted hover:text-current"><X aria-hidden className="size-5" /></Dialog.Close>
                {asset ? <div className={`flex flex-col gap-3 ${isAudio || video ? "" : "h-[min(520px,68vh)]"}`}>
                    <Dialog.Title className="shrink-0 wrap-anywhere pr-8 text-base font-semibold">{asset.title}{marked ? " · AI生成" : ""}</Dialog.Title>
                    {asset.kind === "audio" ? (
                        <div className="rounded-lg border border-border bg-muted/50 p-2 text-foreground">
                            <MediaPlayer key={asset.id} source={{ kind: "audio", aiGenerated: marked, storageKey: asset.data.storageKey, url: asset.data.url }} className="block w-full rounded-md hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring" />
                        </div>
                    ) : <div className={`flex min-h-0 items-center justify-center overflow-hidden rounded-lg border border-stone-200 dark:border-stone-800 ${video ? "relative w-full self-center" : "flex-1"} ${asset.kind === "text" ? "bg-background" : "bg-stone-950"}`}
                        style={video ? { aspectRatio: ratio, maxWidth: `min(100%, ${520 * ratio}px, ${58 * ratio}dvh)` } : undefined}>
                        {asset.kind === "image" ? (
                            originalUrl ? <img src={originalUrl} onContextMenu={marked ? (event) => event.preventDefault() : undefined} alt={asset.title} className="mx-auto block max-h-full max-w-full object-contain" />
                                : originalError ? <div className="grid min-h-48 place-items-center text-sm text-stone-400">暂时无法读取原图</div>
                                    : <div className="grid min-h-48 place-items-center text-sm text-stone-400">正在读取原图…</div>
                        ) : asset.kind === "video" ? (
                            <MediaPlayer key={asset.id} source={{ kind: "video", aiGenerated: marked, storageKey: asset.data.storageKey, url: asset.data.url }}
                                assetPreview={{ coverUrl: asset.coverUrl, onDimensions: (width, height) => setMeasured({ id: asset.id, source: videoSource, width, height }) }}
                                className="absolute inset-0 size-full object-contain" />
                        ) : (
                            <div className="h-full w-full overflow-y-auto whitespace-pre-wrap p-4 text-sm leading-6">{asset.data.content}</div>
                        )}
                    </div>}
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                        <span className="asset-tag">{assetKindLabels[asset.kind]}</span>
                        <span className="text-xs text-(--asset-secondary)">{meta}</span>
                        {asset.kind === "text" ? <AssetButton type="button" size="sm" variant="outline" onClick={() => onCopy(asset)}><Copy className="size-4" />复制文本</AssetButton> : null}
                        {asset.kind !== "text" ? <AssetButton type="button" size="sm" variant="outline" onClick={() => onDownload(asset)}><Download className="size-4" />下载</AssetButton> : null}
                    </div>
                </div> : null}
            </Dialog.Content>
        </Dialog.Portal>
    </Dialog.Root>;
}

function folderAge(assets: Asset[], folders: AssetFolder[], folder: AssetFolder) {
    const latest = folderLatestUpdatedAt(assets, folders, folder);
    if (latest === undefined) return undefined;
    const days = Math.max(0, Math.floor((Date.now() - latest) / 86_400_000));
    return days === 0 ? "今天" : `${days} 天`;
}

function assetSearchText(asset: Asset) {
    return [asset.title, asset.source || "", asset.note || "", asset.kind === "text" ? asset.data.content : asset.data.mimeType].join(" ").toLowerCase();
}

function folderErrorMessage(error: unknown) {
    const code = error instanceof Error ? error.message : "";
    if (code === "ASSET_FOLDER_NOT_EMPTY") return "文件夹里还有文件或子文件夹，请先移走后再删除。";
    if (code === "ASSET_FOLDER_NAME_REQUIRED") return "请输入文件夹名称。";
    if (code === "ASSET_FOLDER_CYCLE") return "不能把文件夹移动到它自己或它的子文件夹里。";
    if (code === "ASSET_FOLDER_MISSING") return "目标文件夹已不存在，请刷新后重试。";
    if (code === "ASSET_FOLDER_DEFAULT") return "默认素材文件夹不能删除。";
    return "文件夹操作失败，请重试。";
}

function AssetContextMenuView({ menu, items, onClose }: { menu: AssetContextMenu; items: ContextMenuItem[]; onClose: () => void }) {
    const menuRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
        const close = () => onClose();
        const keydown = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
        window.addEventListener("pointerdown", close);
        window.addEventListener("blur", close);
        window.addEventListener("keydown", keydown);
        window.addEventListener("scroll", close, true);
        menuRef.current?.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
        return () => {
            window.removeEventListener("pointerdown", close);
            window.removeEventListener("blur", close);
            window.removeEventListener("keydown", keydown);
            window.removeEventListener("scroll", close, true);
        };
    }, [onClose]);
    return <div ref={menuRef} role="menu" className="asset-context-menu" style={{ left: menu.x, top: menu.y }} onPointerDown={(event) => event.stopPropagation()}>
        {items.map((item, index) => "separator" in item
            ? <div key={`separator-${index}`} role="separator" className="asset-context-menu-separator" />
            : <button key={item.label} type="button" role="menuitem" className={item.danger ? "asset-context-menu-danger" : undefined} onClick={() => { onClose(); item.run(); }}>{item.label}</button>)}
    </div>;
}
