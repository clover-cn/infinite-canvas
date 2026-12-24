import { useState } from "react";
import { LayoutTemplate } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { saveSceneTemplate } from "@workbench/lib/canvas/template-actions";
import type { CanvasProject } from "@workbench/stores/canvas/use-canvas-store";
import { workbenchMessageOptions } from "../ui/sonner";
import { CanvasDialog } from "./canvas-dialog";

export function SaveTemplateDialog({ project, close }: { project: CanvasProject; close: () => void }) {
    const [name, setName] = useState(project.title);
    const [keepImages, setKeepImages] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(false);

    async function save() {
        if (busy || !name.trim()) return;
        setBusy(true);
        setError(false);
        try {
            await saveSceneTemplate(project.id, name, keepImages);
            toast.success("已保存到画布库的「我的模板」", workbenchMessageOptions.success);
            close();
        } catch {
            setError(true);
            setBusy(false);
        }
    }

    return <CanvasDialog title="存为我的场景模板" open width={440} onClose={() => { if (!busy) close(); }}>
        <form className="mt-4 grid gap-4 text-sm" onSubmit={event => { event.preventDefault(); void save(); }}>
            <label className="grid gap-2">模板名称
                <Input autoFocus value={name} onChange={event => setName(event.target.value)} disabled={busy} />
            </label>
            <p className="text-xs leading-relaxed opacity-70">保留 {project.nodes.length} 个节点、{project.connections.length} 条连线、手写文本、提示词和模型参数。清空内置节点的生成结果、影音和运行记录，套用后可自由编辑。原画布保持不变。</p>
            <label className="flex items-center gap-2">
                <input type="checkbox" checked={keepImages} disabled={busy} onChange={event => setKeepImages(event.target.checked)} />
                保留上传的图片、参考图节点和草图笔迹
            </label>
            {error && <p role="alert" className="text-destructive">模板未确认保存，请检查画布和存储状态。</p>}
            <div className="flex justify-end gap-2">
                <Button type="button" variant="ghost" disabled={busy} onClick={close}>取消</Button>
                <Button type="submit" variant="ghost" disabled={busy || !name.trim() || !project.nodes.length}><LayoutTemplate className="size-4" />{busy ? "正在保存…" : "保存模板"}</Button>
            </div>
        </form>
    </CanvasDialog>;
}
