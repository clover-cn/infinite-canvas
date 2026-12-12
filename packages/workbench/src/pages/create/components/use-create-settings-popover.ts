import { useRef, useState } from "react";
import { useConfigStore } from "@workbench/stores/use-config-store";

/** 等参数弹窗关闭并将焦点还给触发按钮，再打开偏好设置。 */
export function useCreateSettingsPopover() {
    const [open, setOpen] = useState(false);
    const pendingPreferences = useRef(false);
    const customizeVoice = () => {
        pendingPreferences.current = true;
        setOpen(false);
    };
    const onCloseAutoFocus = () => {
        if (!pendingPreferences.current) return;
        pendingPreferences.current = false;
        queueMicrotask(() => useConfigStore.getState().openConfigDialog(false, "builtin:preferences"));
    };
    return { open, setOpen, customizeVoice, onCloseAutoFocus };
}
