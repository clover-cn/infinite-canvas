import { create } from "zustand";

type CanvasUiStore = {
    editingProjectId: string | null;
    editingProjectTitle: string;
    selectedProjectIds: string[];
    deleteProjectIds: string[];
    deleteProjectKind: "canvas" | "template";
    /** 当前在全屏/大画板弹窗中编辑的涂鸦草图节点 ID。 */
    sketchEditorNodeId: string | null;
    startEditingProject: (id: string, title: string) => void;
    setEditingProjectTitle: (title: string) => void;
    stopEditingProject: () => void;
    toggleSelectedProjectId: (id: string, selected: boolean) => void;
    setDeleteProjectIds: (ids: string[], kind?: "canvas" | "template") => void;
    removeSelectedProjectIds: (ids: string[]) => void;
    openSketchEditor: (nodeId: string) => void;
    closeSketchEditor: () => void;
};

export const useCanvasUiStore = create<CanvasUiStore>((set) => ({
    editingProjectId: null,
    editingProjectTitle: "",
    selectedProjectIds: [],
    deleteProjectIds: [],
    deleteProjectKind: "canvas",
    sketchEditorNodeId: null,
    startEditingProject: (editingProjectId, editingProjectTitle) => set({ editingProjectId, editingProjectTitle }),
    setEditingProjectTitle: (editingProjectTitle) => set({ editingProjectTitle }),
    stopEditingProject: () => set({ editingProjectId: null }),
    toggleSelectedProjectId: (id, selected) => set((state) => ({ selectedProjectIds: selected ? [...new Set([...state.selectedProjectIds, id])] : state.selectedProjectIds.filter((item) => item !== id) })),
    setDeleteProjectIds: (deleteProjectIds, deleteProjectKind = "canvas") => set({ deleteProjectIds, deleteProjectKind }),
    removeSelectedProjectIds: (ids) => set((state) => ({ selectedProjectIds: state.selectedProjectIds.filter((id) => !ids.includes(id)) })),
    openSketchEditor: (sketchEditorNodeId) => set({ sketchEditorNodeId }),
    closeSketchEditor: () => set({ sketchEditorNodeId: null }),
}));
