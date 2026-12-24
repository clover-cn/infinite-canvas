import type { PluginContext, PluginNoticeType, PluginNoticeUnread } from "./types";

function warnOnClose(event: BeforeUnloadEvent) {
    event.preventDefault();
    event.returnValue = "";
}

/**
 * 统一管理插件后台任务通知、离页未读状态与关闭页面提醒。
 */
export function createPluginNotifier(
    ctx: Pick<PluginContext, "signal" | "notify">,
    pageId: string,
    onUnread?: (unread: PluginNoticeUnread | undefined) => void,
) {
    let visible = false;
    let unread: PluginNoticeUnread | undefined;
    let activeTasks = 0;

    function setUnread(next: PluginNoticeUnread | undefined) {
        if (unread === next) return;
        unread = next;
        onUnread?.(next);
    }

    function detachUnload() {
        if (typeof window !== "undefined") window.removeEventListener("beforeunload", warnOnClose);
    }

    return {
        get visible() { return visible; },
        get unread() { return unread; },
        /** 标记插件页面进入前台并清除未读状态，返回离开页面时的清理函数。 */
        enter() {
            visible = true;
            setUnread(undefined);
            return () => { visible = false; };
        },
        /** 手动清除导航上的未读状态。 */
        clearUnread() {
            setUnread(undefined);
        },
        /** 注册后台任务并监听关闭提醒，可选发送开始通知；返回幂等的结束函数。 */
        begin(message?: string) {
            activeTasks += 1;
            if (activeTasks === 1 && typeof window !== "undefined") {
                window.addEventListener("beforeunload", warnOnClose, { signal: ctx.signal });
            }
            if (message && !ctx.signal.aborted) {
                ctx.notify?.({ type: "info", message });
            }
            let ended = false;
            return () => {
                if (ended) return;
                ended = true;
                activeTasks = Math.max(0, activeTasks - 1);
                if (activeTasks === 0) detachUnload();
            };
        },
        /** 发送通知；当页面不在前台且为完成/失败通知时自动标记未读。 */
        notify(type: PluginNoticeType, message: string, options?: { markUnread?: boolean }) {
            if (ctx.signal.aborted) return;
            if (type !== "info" && options?.markUnread !== false && !visible) {
                setUnread(type);
            }
            ctx.notify?.({ type, message, ...(type !== "info" && { pageId }) });
        },
        /** 清理关闭提醒监听与状态。 */
        dispose() {
            activeTasks = 0;
            detachUnload();
        },
    };
}
