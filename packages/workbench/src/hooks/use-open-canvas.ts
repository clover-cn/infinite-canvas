import { useState, useTransition } from "react";
import { useNavigate } from "react-router-dom";
import { clearWorkOutcome } from "@workbench/stores/use-work-status-store";

/** 点击时立即标记目标，路由切换完成或取消后自动解除忙碌状态。 */
export function useOpenCanvas() {
    const navigate = useNavigate();
    const [target, setTarget] = useState("");
    const [pending, startTransition] = useTransition();
    const openingId = pending ? target : null;

    function openCanvas(id: string, search = "") {
        if (openingId === id) return;
        setTarget(id);
        clearWorkOutcome("canvas", id);
        startTransition(async () => {
            await navigate({ pathname: `/canvas/${encodeURIComponent(id)}`, search });
        });
    }

    return { openingId, openCanvas };
}
