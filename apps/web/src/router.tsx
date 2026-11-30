import { PluginPageView } from "@infinite-canvas/workbench/components/plugins/plugin-contributions";
import { useEffect } from "react";
import { createBrowserRouter, createHashRouter, Navigate, Outlet } from "react-router-dom";

import { AnalyticsTracker } from "@/components/layout/analytics-tracker";
import { canUseCanvas } from "@infinite-canvas/workbench/services/workbench-device";
import UserLayout from "@infinite-canvas/workbench/layouts/user-layout";
import AssetsPage from "@infinite-canvas/workbench/pages/assets";
import CreatePage from "@infinite-canvas/workbench/pages/create";
import CreateHistoryPage from "@infinite-canvas/workbench/pages/create/history";
import HomePage from "@infinite-canvas/workbench/pages/home";
import NotFound from "@infinite-canvas/workbench/pages/not-found";
import PromptsPage from "@infinite-canvas/workbench/pages/prompts";
import { finishStartup } from "./startup-screen";

const mobilePreview = import.meta.env.MODE === "mobile-preview";
const createRouter = mobilePreview ? createHashRouter : createBrowserRouter;

function WorkbenchLayout() {
    useEffect(() => {
        if (!mobilePreview) finishStartup();
    }, []);

    return (
        <UserLayout>
            {!mobilePreview && <AnalyticsTracker />}
            <Outlet />
        </UserLayout>
    );
}

export const router = createRouter([
    {
        element: <WorkbenchLayout />,
        // 直达画布时，等首屏路由模块加载后再挂载工作台布局。
        hydrateFallbackElement: mobilePreview ? undefined : <></>,
        children: [
            { path: "/", element: mobilePreview ? <Navigate replace to={canUseCanvas() ? "/canvas" : "/create"} /> : <HomePage /> },
            { path: "/extensions/:pageId", element: <PluginPageView /> },
            { path: "/create/history", element: <CreateHistoryPage /> },
            { path: "/create", element: <CreatePage /> },
            { path: "/prompts", element: <PromptsPage /> },
            { path: "/assets", element: <AssetsPage /> },
            ...(canUseCanvas() ? [
                { path: "/canvas", lazy: async () => ({ Component: (await import("@infinite-canvas/workbench/pages/canvas")).default }) },
                { path: "/canvas/:id", lazy: async () => ({ Component: (await import("@infinite-canvas/workbench/pages/canvas/project")).default }) },
            ] : [{ path: "/canvas/*", element: <Navigate replace to="/create" /> }]),
            { path: "*", element: <NotFound /> },
        ],
    },
]);
