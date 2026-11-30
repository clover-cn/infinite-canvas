import { PluginPageView } from "@infinite-canvas/workbench/components/plugins/plugin-contributions";
import { createBrowserRouter, Navigate, Outlet } from "react-router-dom";
import { getLanWorkspace } from "@infinite-canvas/workbench/services/lan-workspace";
import { canUseCanvas } from "@infinite-canvas/workbench/services/workbench-device";

import UserLayout from "@infinite-canvas/workbench/layouts/user-layout";
import AssetsPage from "@infinite-canvas/workbench/pages/assets";
import CanvasPage from "@infinite-canvas/workbench/pages/canvas";
import CanvasProjectPage from "@infinite-canvas/workbench/pages/canvas/project";
import CreatePage from "@infinite-canvas/workbench/pages/create";
import CreateHistoryPage from "@infinite-canvas/workbench/pages/create/history";
import HomePage from "@infinite-canvas/workbench/pages/home";
import NotFound from "@infinite-canvas/workbench/pages/not-found";
import PromptsPage from "@infinite-canvas/workbench/pages/prompts";
import LanWorkspacePage from "./lan-workspace";

export const router = createBrowserRouter([
    {
        element: (
            <UserLayout>
                <Outlet />
            </UserLayout>
        ),
        children: [
            { path: "/extensions/:pageId", element: <PluginPageView /> },
            { path: "/", element: getLanWorkspace().remote ? <Navigate replace to={canUseCanvas() ? "/canvas" : "/create"} /> : <HomePage /> },
            { path: "/create/history", element: <CreateHistoryPage /> },
            { path: "/create", element: <CreatePage /> },
            { path: "/assets", element: <AssetsPage /> },
            { path: "/prompts", element: <PromptsPage /> },
            { path: "/canvas", element: canUseCanvas() ? <CanvasPage /> : <Navigate replace to="/create" /> },
            { path: "/canvas/:id", element: canUseCanvas() ? <CanvasProjectPage /> : <Navigate replace to="/create" /> },
            ...(getLanWorkspace().remote ? [] : [{ path: "/lan", element: <LanWorkspacePage /> }]),
            { path: "*", element: <NotFound /> },
        ],
    },
]);
