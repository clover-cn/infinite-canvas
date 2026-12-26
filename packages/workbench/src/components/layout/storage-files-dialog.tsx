import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@infinite-canvas/plugin-sdk/ui/dialog";
import { fileKinds, type StorageFile } from "@infinite-canvas/shared/storage-files";
import { ChevronRight, File, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { formatStorageBytes } from "@workbench/lib/local-storage-utils";
import { storageInspection } from "@workbench/services/storage-inspection/runtime";

export const fileTypes = Object.keys(fileKinds) as StorageFile["kind"][];
export const totalSize = (files: StorageFile[]) => files.reduce((sum, file) => sum + file.bytes, 0);

function Thumbnail({ file }: { file: StorageFile }) {
    const [url, setUrl] = useState("");
    const ref = useRef<HTMLSpanElement>(null);
    useEffect(() => {
        if (!ref.current || !["image", "video", "preview"].includes(file.kind)) return;
        let active = true;
        let src: string | undefined;
        const observer = new IntersectionObserver(([entry]) => {
            if (!entry.isIntersecting) return;
            observer.disconnect();
            void storageInspection.preview(file.key).then(blob => {
                if (active && blob) {
                    src = URL.createObjectURL(blob);
                    setUrl(src);
                }
            }).catch(() => {});
        });
        observer.observe(ref.current);
        return () => {
            active = false;
            observer.disconnect();
            if (src) URL.revokeObjectURL(src);
        };
    }, [file.key, file.kind]);
    return <span ref={ref} className="grid size-12 shrink-0 place-items-center overflow-hidden rounded-md bg-muted">
        {url ? <img src={url} alt="" className="size-full object-contain" /> : <File className="size-4 text-muted-foreground" aria-hidden />}
    </span>;
}

export function StorageFilesDialog({ files, initialUsed, close, cleanup }: {
    files: StorageFile[]; initialUsed: boolean; close: () => void; cleanup: (ids: string[]) => Promise<boolean>;
}) {
    const [used, setUsed] = useState(initialUsed);
    const [selected, setSelected] = useState(() => new Set(files.filter(file => !file.sources.length && file.kind !== "plugin").map(file => file.id)));
    const [expanded, setExpanded] = useState(new Set<string>());
    const [pending, setPending] = useState(false);
    const [confirm, setConfirm] = useState(false);
    const [error, setError] = useState("");
    const chosen = files.filter(file => selected.has(file.id));
    const visible = files.filter(file => Boolean(file.sources.length) === used);
    const estimate = formatStorageBytes(totalSize(chosen));

    function select(items: StorageFile[], checked: boolean) {
        const next = new Set(selected);
        for (const file of items) {
            if (checked) next.add(file.id);
            else next.delete(file.id);
        }
        setSelected(next);
    }

    async function submit() {
        setPending(true);
        setError("");
        try {
            if (await cleanup([...selected])) close();
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : "暂时无法清理，请刷新后重试。");
            setConfirm(false);
        } finally { setPending(false); }
    }

    return <Dialog open onOpenChange={open => { if (!open && !pending) close(); }}>
        <DialogContent className="max-h-[calc(100dvh-2rem)] grid-rows-[auto_minmax(5rem,1fr)_auto] gap-3 overflow-y-auto p-4 sm:max-w-xl sm:p-6">
            <DialogHeader>
                <DialogTitle>{confirm ? "确认清理所选文件？" : "本地文件明细"}</DialogTitle>
                <DialogDescription className="text-xs leading-5">
                    {confirm ? `将重新检查 ${chosen.length} 个文件，跳过已被引用或已变更的文件。${chosen.some(file => file.kind === "plugin") ? "所选插件文件可能由插件自行管理，请确认作品已备份。" : ""}`
                        : "按本地所有账号的已保存记录检查引用。展开分类可查看文件和已有缩略图。"}
                </DialogDescription>
            </DialogHeader>
            {confirm ? <div className="space-y-3 overflow-y-auto text-sm">
                {fileTypes.map(kind => {
                    const items = chosen.filter(file => file.kind === kind);
                    return items.length ? <div className="flex justify-between gap-2" key={kind}>
                        <span>{fileKinds[kind]} · {items.length} 个</span><span>{formatStorageBytes(totalSize(items))}</span>
                    </div> : null;
                })}
                <p className="text-xs leading-5 text-destructive">清理后无法撤销，可能影响未保存的草稿和历史撤销操作。请先保存作品并结束其他窗口的编辑。</p>
            </div> : <div className="min-h-0 overflow-y-auto overscroll-contain">
                <div className="sticky top-0 z-10 flex gap-1 bg-background pb-3">
                    {[false, true].map(value => <Button key={String(value)} size="sm" variant={used === value ? "secondary" : "ghost"}
                        aria-pressed={used === value} onClick={() => setUsed(value)}>{value ? "使用中" : "未使用"} · {files.filter(file => !!file.sources.length === value).length}</Button>)}
                </div>
                {!visible.length && <p className="py-8 text-center text-sm text-muted-foreground">暂无{used ? "使用中" : "未使用"}的文件</p>}
                {fileTypes.map(kind => {
                    const items = visible.filter(file => file.kind === kind);
                    if (!items.length) return null;
                    const count = items.filter(file => selected.has(file.id)).length;
                    const open = expanded.has(kind);
                    return <div key={kind} className="border-b last:border-none">
                        <div className="flex items-center gap-2">
                            {!used && <input type="checkbox" className="size-4 shrink-0 accent-primary" aria-label={`选择全部${fileKinds[kind]}`}
                                ref={el => { if (el) el.indeterminate = count > 0 && count < items.length; }}
                                checked={count === items.length} onChange={e => select(items, e.target.checked)} />}
                            <button type="button" className="flex min-w-0 flex-1 flex-wrap items-center gap-1 py-3 text-sm" aria-expanded={open} onClick={() => {
                                const next = new Set(expanded);
                                if (open) next.delete(kind);
                                else next.add(kind);
                                setExpanded(next);
                            }}>
                                <ChevronRight aria-hidden className={`size-4 transition-transform ${open ? "rotate-90" : ""}`} />
                                {fileKinds[kind]} <span className="text-xs text-muted-foreground">{used ? items.length : `${count}/${items.length}`} 个</span>
                                <span className="ml-auto tabular-nums">{formatStorageBytes(totalSize(items))}</span>
                            </button>
                        </div>
                        {open && items.sort((a, b) => b.bytes - a.bytes).map(file => <label key={file.id} className="flex items-center gap-2 rounded-md py-2 pr-1 text-xs hover:bg-muted/50">
                            {!used && <input type="checkbox" checked={selected.has(file.id)} className="size-4 shrink-0 accent-primary" onChange={e => select([file], e.target.checked)} />}
                            <Thumbnail file={file} />
                            <span className="min-w-0 flex-1">
                                <span className="block truncate" title={file.name}>{file.name}</span>
                                <span className="mt-1 block text-muted-foreground">{file.sources.join("、") || (file.kind === "plugin" ? "未发现引用 · 请核对插件作品" : "未发现引用")}</span>
                            </span>
                            <span className="shrink-0 tabular-nums">{formatStorageBytes(file.bytes)}</span>
                        </label>)}
                    </div>;
                })}
            </div>}
            <div className="space-y-2 border-t pt-3">
                {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
                <div className="flex flex-wrap items-center justify-end gap-2">
                    <span aria-live="polite" className="mr-auto text-xs">{used ? `使用中 ${formatStorageBytes(totalSize(visible))}` : `已选 ${chosen.length} 个，预计释放 ${estimate}`}</span>
                    {confirm ? <Button variant="outline" disabled={pending} onClick={() => setConfirm(false)}>返回</Button>
                        : <DialogClose asChild><Button variant="outline">关闭</Button></DialogClose>}
                    {!used && <Button type="button" variant={confirm ? "destructive" : "default"} disabled={pending || !selected.size}
                        onClick={() => confirm ? void submit() : setConfirm(true)}>
                        <Trash2 aria-hidden className="size-4" />{pending ? "正在清理…" : confirm ? "确认清理" : "清理所选"}
                    </Button>}
                </div>
            </div>
        </DialogContent>
    </Dialog>;
}
