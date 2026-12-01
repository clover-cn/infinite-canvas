import React from "react";
import { createRoot } from "react-dom/client";
import "@infinite-canvas/workbench/styles/app.css";
import { RouterProvider } from "react-router-dom";

import { AppProviders } from "@infinite-canvas/workbench/components/layout/app-providers";

import { initAnalytics } from "@/lib/analytics";
import { CLOUD_RELEASE_CHANNEL, CLOUD_SERVICE_URL, CLOUD_WEB_BUILD_ID } from "@/constant/runtime-config";
import { hasCloudService, initializeCloudService } from "@infinite-canvas/workbench/services/cloud-service";
import { resumeCloudSync } from "@infinite-canvas/workbench/services/storage/lan-sync";
import { router } from "./router";

import { NavigationContext } from "@infinite-canvas/workbench/constant/navigation-tools";
import { canUseCanvas } from "@infinite-canvas/workbench/services/workbench-device";
import { navigationTools } from "./navigation";
import { showStartupError } from "@infinite-canvas/workbench/startup/screen";

const mobilePreview = import.meta.env.MODE === "mobile-preview";
initializeCloudService(CLOUD_SERVICE_URL, CLOUD_RELEASE_CHANNEL, CLOUD_WEB_BUILD_ID);
if (hasCloudService()) void resumeCloudSync().catch(() => console.error("[云端协同] 读取连接失败"));
if (!mobilePreview && !hasCloudService()) initAnalytics();
const tools = canUseCanvas() ? navigationTools : navigationTools.filter(({ slug }) => slug !== "canvas");
document.body.style.fontFamily = '"SF Pro Display","SF Pro Text","PingFang SC","Microsoft YaHei","Helvetica Neue",sans-serif';

function handleRouteError(error: unknown) {
    showStartupError();
    console.error("[web] route failed", error);
}

createRoot(document.getElementById("root")!, mobilePreview ? undefined : {
    onUncaughtError(error) {
        showStartupError();
        reportError(error);
    },
}).render(
    <React.StrictMode>
        <NavigationContext.Provider value={tools}>
            <AppProviders>
                <RouterProvider router={router} onError={mobilePreview ? undefined : handleRouteError} />
            </AppProviders>
        </NavigationContext.Provider>
    </React.StrictMode>,
);
