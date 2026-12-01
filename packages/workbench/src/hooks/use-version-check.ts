import { requestNetwork } from "@workbench/services/network/runtime";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { APP_VERSION } from "@workbench/constant/env";
import { parseChangelog, type ReleaseInfo } from "@workbench/lib/release";
import { applyCloudUpdate, checkHarmonyUpdate, cloudClientVersion, fetchCloudRelease, hasCloudService, hasCloudUpdate } from "@workbench/services/cloud-service";
import type { CloudRelease } from "@infinite-canvas/shared/cloud-service";

const latestVersionUrl = "https://raw.githubusercontent.com/basketikun/infinite-canvas/main/VERSION";
const latestChangelogUrl = "https://raw.githubusercontent.com/basketikun/infinite-canvas/main/CHANGELOG.md";

function readLocalReleases(): ReleaseInfo[] {
    return __APP_RELEASES__ || [];
}

function toVersionParts(version: string) {
    const match = version.trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
    return match ? match.slice(1).map(Number) : null;
}

function isNewerVersion(latestVersion: string, currentVersion: string) {
    const latest = toVersionParts(latestVersion);
    const current = toVersionParts(currentVersion);
    if (!latest || !current) return false;
    return latest.some((value, index) => value > current[index] && latest.slice(0, index).every((part, prevIndex) => part === current[prevIndex]));
}

export function useVersionCheck() {
    const cloud = hasCloudService();
    const currentVersion = cloud ? cloudClientVersion() : APP_VERSION;
    const localReleases = useMemo(readLocalReleases, []);
    const [latestVersion, setLatestVersion] = useState(currentVersion);
    const [releases, setReleases] = useState<ReleaseInfo[]>(localReleases);
    const [checking, setChecking] = useState(false);
    const [updating, setUpdating] = useState(false);
    const [open, setOpen] = useState(false);
    const [cloudRelease, setCloudRelease] = useState<CloudRelease>();
    const [marketUpdate, setMarketUpdate] = useState(false);
    const hasNewVersion = cloud ? marketUpdate || hasCloudUpdate(cloudRelease) : isNewerVersion(latestVersion, currentVersion);

    const checkCloud = useCallback(async (signal?: AbortSignal, showChangelog = false) => {
        const [info, market] = await Promise.allSettled([fetchCloudRelease(signal), checkHarmonyUpdate()]);
        if (signal?.aborted) return false;
        const checked = info.status === "fulfilled" && info.value !== undefined;
        const release = info.status === "fulfilled" ? info.value ?? undefined : undefined;
        const available = market.status === "fulfilled" ? market.value : undefined;
        if (release) {
            setCloudRelease(release);
            setLatestVersion(release.version);
            if (showChangelog && release.changelog.trim()) {
                const notes = parseChangelog(release.changelog);
                setReleases(notes.length ? notes : [{ version: release.version, date: "", items: [{ type: "更新", content: release.changelog }] }]);
            }
        }
        if (available !== undefined) setMarketUpdate(available);
        return checked || available !== undefined;
    }, []);

    const checkLatestVersion = useCallback(async (signal: AbortSignal) => {
        if (cloud) return checkCloud(signal);
        try {
            const response = await requestNetwork(latestVersionUrl, { signal });
            if (!response.ok) return false;
            const version = await response.text();
            signal.throwIfAborted();
            setLatestVersion(version.trim() || currentVersion);
            return true;
        } catch {
            return false;
        }
    }, [checkCloud, cloud, currentVersion]);

    const checkLatestRelease = useCallback(
        async (showMessage = false) => {
            setChecking(true);
            try {
                if (cloud) {
                    if (!await checkCloud(undefined, true)) throw new Error("版本读取失败");
                    if (showMessage) toast.success("已完成版本检查", workbenchMessageOptions.success);
                    return true;
                }
                const [versionResponse, changelogResponse] = await Promise.all([
                    requestNetwork(latestVersionUrl),
                    requestNetwork(latestChangelogUrl),
                ]);
                if (!versionResponse.ok) throw new Error("版本读取失败");
                if (!changelogResponse.ok) throw new Error("更新日志读取失败");
                const [version, changelog] = await Promise.all([versionResponse.text(), changelogResponse.text()]);
                setLatestVersion(version.trim() || currentVersion);
                if (changelog.trim()) setReleases(parseChangelog(changelog));
                if (showMessage) toast.success("已获取最新版本信息", workbenchMessageOptions.success);
                return true;
            } catch {
                if (!cloud) {
                    setLatestVersion(currentVersion);
                    setReleases(localReleases);
                }
                if (showMessage) toast.error("获取最新版本信息失败", workbenchMessageOptions.error);
                return false;
            } finally {
                setChecking(false);
            }
        },
        [checkCloud, cloud, currentVersion, localReleases],
    );

    useEffect(() => {
        let controller: AbortController | undefined;
        const refresh = () => {
            if (cloud && document.hidden) return;
            controller?.abort();
            controller = new AbortController();
            void checkLatestVersion(controller.signal);
        };
        refresh();
        if (cloud) {
            window.addEventListener("online", refresh);
            document.addEventListener("visibilitychange", refresh);
        }
        return () => {
            controller?.abort();
            window.removeEventListener("online", refresh);
            document.removeEventListener("visibilitychange", refresh);
        };
    }, [checkLatestVersion, cloud]);

    const openReleaseModal = useCallback(() => {
        setOpen(true);
        void checkLatestRelease();
    }, [checkLatestRelease]);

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
        open,
        setOpen,
        openReleaseModal,
        latestVersion,
        currentVersion,
        releases,
        checking,
        hasNewVersion,
        checkLatestRelease,
        updating,
        update: cloud && hasNewVersion ? update : undefined,
        updateLabel: marketUpdate ? "前往应用市场更新" : cloudRelease?.platform === "web" ? "刷新到新版" : "下载并安装",
    };
}
