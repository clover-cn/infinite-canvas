import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";

import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { APP_VERSION } from "@workbench/constant/env";
import { parseChangelog, type ReleaseInfo } from "@workbench/lib/release";
import { applyCloudUpdate, checkHarmonyUpdate, cloudClientVersion, fetchCloudRelease, hasCloudService, hasCloudUpdate } from "@workbench/services/cloud-service";
import type { CloudRelease } from "@infinite-canvas/shared/cloud-service";

export function useVersionCheck() {
    const cloud = hasCloudService();
    const currentVersion = cloud ? cloudClientVersion() : APP_VERSION;
    const [latestVersion, setLatestVersion] = useState(currentVersion);
    const [releases, setReleases] = useState<ReleaseInfo[]>([]);
    const [checking, setChecking] = useState(false);
    const [checkError, setCheckError] = useState(false);
    const [updating, setUpdating] = useState(false);
    const [open, setOpen] = useState(false);
    const [cloudRelease, setCloudRelease] = useState<CloudRelease>();
    const [marketUpdate, setMarketUpdate] = useState(false);
    const cloudUpdateAvailable = hasCloudUpdate(cloudRelease);
    const hasNewVersion = cloud && (marketUpdate || cloudUpdateAvailable);
    // 鸿蒙安装包更新仅由应用市场触发；CLI 与桌面版在后台配置下载地址后提供直达更新按钮。
    const canApplyUpdate = cloud && (
        cloudRelease?.platform === "harmony"
            ? marketUpdate
            : cloudRelease?.platform === "cli" || cloudRelease?.platform === "desktop"
                ? cloudUpdateAvailable && Boolean(cloudRelease.downloadUrl)
                : marketUpdate || cloudUpdateAvailable
    );

    const checkCloud = useCallback(async (signal?: AbortSignal) => {
        const [info, market] = await Promise.allSettled([fetchCloudRelease(signal), checkHarmonyUpdate()]);
        if (signal?.aborted) return false;
        const checked = info.status === "fulfilled" && info.value !== undefined;
        const release = info.status === "fulfilled" ? info.value : undefined;
        const available = market.status === "fulfilled" ? market.value : undefined;
        if (release) {
            setCloudRelease(release);
            setLatestVersion(release.version);
            const text = release.changelog.trim();
            if (text) {
                const notes = parseChangelog(text);
                setReleases(notes.length ? notes : [{ version: release.version, date: "", items: [{ type: "更新", content: text }] }]);
            } else {
                setReleases([]);
            }
        } else if (release === null) {
            setCloudRelease(undefined);
            setLatestVersion(currentVersion);
            setReleases([]);
        }
        if (available !== undefined) setMarketUpdate(available);
        const ok = checked || available !== undefined;
        setCheckError(!ok);
        return ok;
    }, [currentVersion]);

    const checkLatestVersion = useCallback(async (signal: AbortSignal) => {
        if (!cloud) return false;
        return checkCloud(signal);
    }, [checkCloud, cloud]);

    const checkLatestRelease = useCallback(
        async (showMessage = false) => {
            if (!cloud) {
                setCheckError(false);
                if (showMessage) toast.info("当前环境未配置更新服务", workbenchMessageOptions.info);
                return false;
            }
            setChecking(true);
            setCheckError(false);
            try {
                if (!await checkCloud()) throw new Error("版本读取失败");
                if (showMessage) toast.success("已完成版本检查", workbenchMessageOptions.success);
                return true;
            } catch {
                setCheckError(true);
                if (showMessage) toast.error("获取最新版本信息失败", workbenchMessageOptions.error);
                return false;
            } finally {
                setChecking(false);
            }
        },
        [checkCloud, cloud],
    );

    useEffect(() => {
        if (!cloud) return;
        let controller: AbortController | undefined;
        const refresh = () => {
            if (document.hidden) return;
            controller?.abort();
            controller = new AbortController();
            void checkLatestVersion(controller.signal);
        };
        refresh();
        window.addEventListener("online", refresh);
        document.addEventListener("visibilitychange", refresh);
        return () => {
            controller?.abort();
            window.removeEventListener("online", refresh);
            document.removeEventListener("visibilitychange", refresh);
        };
    }, [checkLatestVersion, cloud]);

    const openReleaseModal = useCallback(() => {
        setOpen(true);
        if (cloud) void checkLatestRelease();
    }, [checkLatestRelease, cloud]);

    const update = async () => {
        setUpdating(true);
        try {
            const result = await applyCloudUpdate(cloudRelease);
            if (result === "permission") toast.info("开启安装权限后，再点击下载并安装。", workbenchMessageOptions.info);
            else if (result === "invalid") toast.error("安装包校验失败，请重新检查更新。", workbenchMessageOptions.error);
            else if (result !== "opened") toast.error("暂时无法打开更新，请稍后重试。", workbenchMessageOptions.error);
        } catch {
            toast.error("暂时无法打开更新，请稍后重试。", workbenchMessageOptions.error);
        } finally { setUpdating(false); }
    };

    return {
        cloud,
        open,
        setOpen,
        openReleaseModal,
        latestVersion,
        currentVersion,
        releases,
        checking,
        checkError,
        hasNewVersion,
        checkLatestRelease,
        updating,
        update: canApplyUpdate ? update : undefined,
        updateLabel: marketUpdate
            ? "前往应用市场更新"
            : cloudRelease?.platform === "web"
                ? "刷新到新版"
                : cloudRelease?.platform === "cli" || cloudRelease?.platform === "desktop"
                    ? "前往下载更新"
                    : "下载并安装",
    };
}
