import { useState } from "react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { agreementVersion, legalDocuments, privacyEmail, type LegalId } from "@infinite-canvas/shared/legal";
import { APP_VERSION } from "@workbench/constant/env";
import { isNativeWorkbench, nativeAppVersion } from "@workbench/services/workbench-device";
import { setMobileConsent } from "@workbench/startup/consent";
import { LegalReader } from "./legal-reader";

export function ConfigAbout() {
    const [confirm, setConfirm] = useState(false);
    const [error, setError] = useState(false);
    return <div className="max-w-2xl space-y-6 text-sm">
        <header className="flex items-center gap-3">
            <img src="/favicon.png" alt="" className="size-12 rounded-xl" />
            <div><h3 className="font-semibold">星序画布</h3>
                <p className="mt-1 text-xs text-muted-foreground">版本 {nativeAppVersion?.versionName || APP_VERSION} · 协议 {agreementVersion}</p>
            </div>
        </header>
        <section className="space-y-2">
            <h3 className="font-medium">服务与隐私</h3>
            <div className="divide-y overflow-hidden rounded-xl border">
                {(Object.keys(legalDocuments) as LegalId[]).map(id => <LegalReader key={id} id={id} row />)}
            </div>
        </section>
        {isNativeWorkbench() && <section className="space-y-2">
            <h3 className="font-medium">隐私设置</h3>
            <p className="text-xs leading-5 text-muted-foreground">撤回后立即重新打开应用，暂停当前设备的联网工作台。不会注销账号或清除本地作品。再次同意后可恢复同步。</p>
            {confirm ? <>
                <p role="alert">请先保存编辑并结束生成任务。重新打开会中断未完成的操作。</p>
                <div className="flex flex-wrap gap-2">
                    <Button variant="outline" onClick={() => setConfirm(false)}>取消</Button>
                    <Button variant="destructive" onClick={() => {
                        try { setMobileConsent(false); location.reload(); }
                        catch { setError(true); }
                    }}>确认撤回并重新打开</Button>
                </div>
                {error && <p role="alert">未能完成操作，请检查本机存储后重试。</p>}
            </> : <Button variant="outline" onClick={() => setConfirm(true)}>撤回同意</Button>}
        </section>}
        <details className="rounded-xl border p-4">
            <summary className="cursor-pointer font-medium">开源软件许可</summary>
            <p className="mt-3 text-xs leading-5 text-muted-foreground">星序画布项目采用 MIT 许可，版权所有 © 2026 basketikun。使用、修改或分发本软件及其实质性部分时须保留版权和许可声明。第三方组件遵循各自的许可条款。</p>
            <p className="mt-2 select-text text-xs wrap-anywhere">https://github.com/basketikun/infinite-canvas/blob/main/LICENSE</p>
        </details>
        <section className="space-y-2">
            <h3 className="font-medium">联系我们</h3>
            <p className="select-text text-muted-foreground wrap-anywhere">隐私咨询与账号注销申请可发送至 {privacyEmail}</p>
        </section>
    </div>;
}
