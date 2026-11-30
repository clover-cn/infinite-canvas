import { useSyncExternalStore } from "react";
import { network } from "@workbench/services/network/runtime";
import { isNativeWorkbench } from "@workbench/services/workbench-device";

const mobileInput = "(pointer: coarse) and (hover: none)";

function subscribe(onChange: () => void) {
    if (isNativeWorkbench() || network.kind !== "browser") return () => {};
    const query = window.matchMedia(mobileInput);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
}

function isMobileWeb() {
    if (isNativeWorkbench()) return true;
    if (network.kind !== "browser") return false;
    return /Android|iPhone|iPad|iPod|HarmonyOS|OpenHarmony/i.test(navigator.userAgent) ||
        (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1) || window.matchMedia(mobileInput).matches;
}

export function useMobileWeb() {
    return useSyncExternalStore(subscribe, isMobileWeb, () => false);
}
