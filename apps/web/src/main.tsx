import { hasMobileConsent } from "@infinite-canvas/workbench/startup/consent";
import { showStartupError } from "@infinite-canvas/workbench/startup/screen";

async function start() {
    if (import.meta.env.MODE === "mobile-preview" && !hasMobileConsent()) {
        const { requestMobileConsent } = await import("@infinite-canvas/workbench/components/layout/mobile-consent");
        await requestMobileConsent();
    }
    const { startBrowser } = await import("@infinite-canvas/workbench/startup/browser");
    await startBrowser();
    await import("./bootstrap");
}

void start().catch((error) => {
    console.error("[web] startup failed", error);
    if (showStartupError()) return;
    const root = document.getElementById("root")!;
    root.textContent = "暂时无法打开工作台。请确认浏览器允许保存网站数据，然后重试。";
    const button = document.createElement("button");
    button.textContent = "重试";
    button.onclick = () => location.reload();
    root.append(button);
});
