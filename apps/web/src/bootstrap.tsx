import React from "react";
import { createRoot } from "react-dom/client";
import "@infinite-canvas/workbench/styles/app.css";
import { RouterProvider } from "react-router-dom";

import { AppProviders } from "@infinite-canvas/workbench/components/layout/app-providers";

import { initAnalytics } from "@/lib/analytics";
import { router } from "./router";

import { NavigationContext } from "@infinite-canvas/workbench/constant/navigation-tools";
import { canUseCanvas } from "@infinite-canvas/workbench/services/workbench-device";
import { navigationTools } from "./navigation";
import { showStartupError } from "@infinite-canvas/workbench/startup/screen";

const mobilePreview = import.meta.env.MODE === "mobile-preview";
if (!mobilePreview) initAnalytics();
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
