import { create } from "zustand";
import { nanoid } from "nanoid";
import { storage } from "@workbench/services/storage/runtime";
import { reportStorageError } from "@workbench/services/storage/status";
import { builtinCallScripts } from "@infinite-canvas/model-runtime/call-scripts/builtin";
import { callScriptDirectoryKey, type CallScript } from "@infinite-canvas/shared/models";

type ScriptDirectory = {
    scripts: CallScript[];
    removedBuiltinIds: string[];
    /** 由已启用插件贡献、只读；同时保存给本地服务校验调用。 */
    pluginScripts: CallScript[];
};

type CallScriptStore = ScriptDirectory & {
    save: (script: CallScript) => Promise<void>;
    remove: (id: string) => Promise<void>;
    restore: (id: string) => Promise<void>;
    importScripts: (scripts: CallScript[]) => Promise<void>;
};

function queueCallScripts(action: () => Promise<void>) {
    const saved = callScriptsSaved.catch(() => callScriptsReady).then(action);
    callScriptsSaved = saved;
    void saved.catch(() => {
        // 这一笔的调用方仍收到失败，后续读取继续使用已保存的目录。
        if (callScriptsSaved === saved) callScriptsSaved = callScriptsReady;
    });
    return saved;
}

export function updateCallScripts(change: (current: ScriptDirectory) => ScriptDirectory): Promise<void> {
    return queueCallScripts(async () => {
        const current = await readDirectory();
        const next = { pluginScripts: current.pluginScripts, ...change(current) };
        const saved = await storage.state.setItem(callScriptDirectoryKey, JSON.stringify({ state: next, version: 1 }));
        useCallScriptStore.setState((JSON.parse(saved) as { state: ScriptDirectory }).state);
    });
}

export const useCallScriptStore = create<CallScriptStore>(() => ({
    scripts: [],
    removedBuiltinIds: [],
    pluginScripts: [],
    save: (script) => updateCallScripts((state) => ({ scripts: [...state.scripts.filter((item) => item.id !== script.id), script], removedBuiltinIds: state.removedBuiltinIds.filter((id) => id !== script.id) })),
    remove: (id) => updateCallScripts((state) => ({ scripts: state.scripts.filter((item) => item.id !== id), removedBuiltinIds: builtinCallScripts.some((item) => item.id === id) ? [...new Set([...state.removedBuiltinIds, id])] : state.removedBuiltinIds })),
    restore: (id) => updateCallScripts((state) => ({ scripts: state.scripts.filter((item) => item.id !== id), removedBuiltinIds: state.removedBuiltinIds.filter((item) => item !== id) })),
    importScripts: (scripts) => updateCallScripts((state) => {
        const names = new Set(listCallScripts(state.scripts).map((item) => item.name));
        const imported = scripts.map((script) => {
            let name = script.name;
            for (let index = 2; names.has(name); index++) name = `${script.name} (${index})`;
            names.add(name);
            return { ...script, id: nanoid(), name };
        });
        return { scripts: [...state.scripts, ...imported], removedBuiltinIds: state.removedBuiltinIds };
    }),
}));

async function readDirectory(): Promise<ScriptDirectory> {
    const value = await storage.state.getItem<string>(callScriptDirectoryKey);
    if (value) {
        const record = JSON.parse(value) as { state: ScriptDirectory; version: number };
        if (record.version === 1) return record.state;
    }
    return { scripts: [], removedBuiltinIds: [], pluginScripts: [] };
}

export const callScriptsReady = readDirectory().then((directory) => useCallScriptStore.setState(directory));
export let callScriptsSaved = callScriptsReady;

storage.state.subscribe?.((key) => {
    if (key === callScriptDirectoryKey) void queueCallScripts(async () => useCallScriptStore.setState(await readDirectory())).catch(reportStorageError);
});

export function setPluginCallScripts(pluginScripts: CallScript[]) {
    return updateCallScripts((state) => ({ scripts: state.scripts, removedBuiltinIds: state.removedBuiltinIds, pluginScripts }));
}

export function listCallScripts(saved: CallScript[] = useCallScriptStore.getState().scripts, removedBuiltinIds: string[] = useCallScriptStore.getState().removedBuiltinIds, pluginScripts: CallScript[] = useCallScriptStore.getState().pluginScripts): CallScript[] {
    return [...builtinCallScripts.filter((script) => !removedBuiltinIds.includes(script.id)), ...pluginScripts, ...saved];
}
