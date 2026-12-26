import type { NativeMediaKey } from "./runtime";
import { isNativeWorkbench } from "../workbench-device";

type DownloadBridge = {
    postMessage(data: string | ArrayBuffer): void;
    onmessage: ((event: MessageEvent<string>) => void) | null;
};

const chunkSize = 256 * 1024;
let saving: Promise<unknown> = Promise.resolve();

export async function exportAndroidFile(target: NativeMediaKey, name: string, signal: AbortSignal) {
    const bridge = androidBridge();
    if (!bridge) return false;
    await enqueueTransfer(bridge, signal, (id, send) => send(JSON.stringify({ id, action: "export", name, target })));
    return true;
}

export async function transferAndroidBlob(blob: Blob, name: string, signal: AbortSignal, target?: NativeMediaKey) {
    const bridge = androidBridge();
    if (!bridge) return false;
    await enqueueTransfer(bridge, signal, async (id, send) => {
        const control = (action: "start" | "finish" | "cancel") => JSON.stringify({ id, action, name, type: blob.type, size: blob.size, target });
        try {
            await send(control("start"));
            // 只用于导入或保存 WebView 已持有的 Blob，每次等待原生写完一块。
            for (let offset = 0; offset < blob.size; offset += chunkSize) {
                signal.throwIfAborted();
                await send(await blob.slice(offset, offset + chunkSize).arrayBuffer());
            }
            await send(control("finish"));
        } catch (error) {
            try { bridge.postMessage(control("cancel")); } catch {
                // 页面退出时，原生容器也会回收未完成的文件。
            }
            throw error;
        }
    });
    return true;
}

function androidBridge() {
    return isNativeWorkbench() ? (window as Window & { CanvasNativeDownload?: DownloadBridge }).CanvasNativeDownload : undefined;
}

function enqueueTransfer(bridge: DownloadBridge, signal: AbortSignal, transfer: (id: string, send: (message: string | ArrayBuffer) => Promise<void>) => Promise<void>) {
    const task = saving.then(async () => {
        signal.throwIfAborted();
        const id = crypto.randomUUID();
        const send = (message: string | ArrayBuffer) => new Promise<void>((resolve, reject) => {
            signal.throwIfAborted();
            const clear = () => {
                bridge.onmessage = null;
                signal.removeEventListener("abort", abort);
            };
            const abort = () => { clear(); reject(signal.reason); };
            bridge.onmessage = ({ data }) => {
                const [receivedId, result] = data.split(":");
                if (receivedId !== id) return;
                clear();
                if (result === "ok") resolve();
                else reject(new Error(result === "unsupported" ? "当前 Android WebView 不支持传输文件，请更新后重试。" : "文件保存失败，请重试。"));
            };
            signal.addEventListener("abort", abort, { once: true });
            try { bridge.postMessage(message); }
            catch (error) { clear(); reject(error); }
        });
        await transfer(id, send);
    });
    saving = task.catch(() => {});
    return task;
}
