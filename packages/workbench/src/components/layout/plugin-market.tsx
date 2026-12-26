import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Puzzle } from "lucide-react";
import { getPluginErrorMessage, selectPluginVersion, type PluginIndex } from "@infinite-canvas/shared/plugins";
import { APP_VERSION } from "@workbench/constant/env";
import { installPlugin, syncInstalledPlugins } from "@workbench/lib/plugins/manager";
import { network, requestNetwork } from "@workbench/services/network/runtime";
import { plugins as adapter } from "@workbench/services/plugins/runtime";
import { usePluginGuideStore } from "@workbench/stores/use-plugin-guide-store";
import { usePluginStore } from "@workbench/stores/use-plugin-store";

/** 移动端原生 WebView 禁止直接加载外部图标，统一通过 NetworkAdapter 读取并在失败时回退默认图标。 */
function MarketPluginIcon({ url }: { url?: string }) {
    const mobileRemote = Boolean(url && network?.kind === "mobile" && /^https?:\/\//i.test(url));
    const [mobileState, setMobileState] = useState<{ url: string; src?: string }>();
    const [failedUrl, setFailedUrl] = useState<string>();

    useEffect(() => {
        if (!mobileRemote || !url) return;
        const controller = new AbortController();
        let objectUrl: string | undefined;
        void (async () => {
            try {
                const response = await requestNetwork(url, { signal: controller.signal });
                if (!response.ok) throw new Error("插件图标请求失败");
                const blob = await response.blob();
                controller.signal.throwIfAborted();
                objectUrl = URL.createObjectURL(blob);
                setMobileState({ url, src: objectUrl });
            } catch {
                if (!controller.signal.aborted) setMobileState({ url });
            }
        })();
        return () => {
            controller.abort();
            if (objectUrl) URL.revokeObjectURL(objectUrl);
        };
    }, [mobileRemote, url]);

    const src = !url
        ? undefined
        : mobileRemote
            ? (mobileState?.url === url ? mobileState.src : undefined)
            : (failedUrl === url ? undefined : network ? network.url(url) : url);

    if (!src) return <Puzzle className="size-6 opacity-60" />;
    return <img src={src} alt="" className="size-6 object-contain" onError={() => {
        if (mobileRemote) setMobileState({ url: url! });
        else setFailedUrl(url);
    }} />;
}

/** 当前下载源发布的插件列表。 */
export function PluginMarket() {
    const installed = usePluginStore((state) => state.plugins);
    const [index, setIndex] = useState<PluginIndex>();
    const [busy, setBusy] = useState<string>();
    const [error, setError] = useState<{ name?: string; message: string }>();
    useEffect(() => {
        let active = true;
        adapter.index().then((value) => {
            if (!active) return;
            setIndex(value);
            void syncInstalledPlugins(value);
        }, (reason) => {
            if (active) setError({ message: getPluginErrorMessage(reason) });
        });
        return () => { active = false; };
    }, []);
    const install = async (name: string) => {
        setBusy(name);
        setError(undefined);
        const isNewInstall = !installed.some((record) => record.package.name === name);
        try {
            const record = await installPlugin({ name, version: "latest" });
            toast.success("插件已安装");
            usePluginGuideStore.getState().notifyPluginInstalled(record, isNewInstall);
        }
        catch (reason) { setError({ name, message: getPluginErrorMessage(reason) }); }
        finally { setBusy(undefined); }
    };
    return <div className="space-y-3">
        {error && !error.name ? <p role="alert" className="text-sm text-destructive">{error.message}</p> : null}
        {!index && !error ? <p className="py-6 text-center text-sm opacity-60">正在加载…</p> : null}
        <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,320px),1fr))] gap-4">
            {index?.plugins.map((entry) => {
                const latest = selectPluginVersion(entry, "latest", APP_VERSION);
                const current = installed.find((record) => record.package.name === entry.name)?.package.version;
                return <article key={entry.name} className="flex min-w-0 flex-col gap-3 rounded-xl border border-current/10 p-5">
                    <div className="flex items-center gap-3">
                        <span className="grid size-11 shrink-0 place-items-center rounded-lg border border-current/10 bg-current/5">
                            <MarketPluginIcon url={entry.icon} />
                        </span>
                        <span className="flex min-w-0 flex-1 flex-col">
                            <span className="truncate font-medium">{entry.title}</span>
                            {latest ? <span className="truncate text-xs opacity-50">{latest}</span> : null}
                        </span>
                    </div>
                    <p className="m-0 line-clamp-2 min-h-10 text-sm leading-5 opacity-60">{entry.description}</p>
                    <div className="flex items-center justify-end gap-2">
                        {error?.name === entry.name ? <p role="alert" className="m-0 mr-auto text-sm text-destructive">{error.message}</p> : null}
                        {latest
                            ? <Button size="sm" variant={current ? "outline" : "default"} disabled={Boolean(busy) || current === latest} onClick={() => void install(entry.name)}>{busy === entry.name ? "正在安装…" : current === latest ? "已安装" : current ? "更新" : "安装"}</Button>
                            : <span className="text-xs opacity-50">暂不支持当前版本</span>}
                    </div>
                </article>;
            })}
        </div>
    </div>;
}
