import { isNativeWorkbench } from "./workbench-device";

const counts = { image: 0, video: 0 };

/** 只发送任务数量，视频从提交到轮询结束共用一次通知。 */
export function startMobileGeneration(kind: keyof typeof counts) {
    if (!isNativeWorkbench()) return;
    const bridge = (window as Window & { CanvasGeneration?: { postMessage(value: string): void } }).CanvasGeneration;
    if (!bridge) return;
    function update(delta: number) {
        counts[kind] += delta;
        try {
            bridge?.postMessage(JSON.stringify(counts));
        } catch {
            console.warn("未能更新后台生成通知");
        }
    }
    update(1);
    return () => update(-1);
}
