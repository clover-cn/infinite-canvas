import { startLocal } from "@infinite-canvas/workbench/startup/local";
import { showStartupError } from "@infinite-canvas/workbench/startup/screen";

void startLocal().then(() => import("./bootstrap")).catch((error) => {
    console.error("[workbench] startup failed", error);
    showStartupError("暂时无法打开工作台。请确认本地程序仍在运行，再重新加载。");
});
