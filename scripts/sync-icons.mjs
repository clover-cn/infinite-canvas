import { copyFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
for (const name of ["favicon.ico", "favicon.png"]) {
    await copyFile(new URL(`assets/${name}`, root), new URL(`packages/workbench/public/${name}`, root));
}

if (process.argv.includes("--mobile")) {
    const { default: sharp } = await import("sharp");
    const source = sharp(fileURLToPath(new URL("assets/appIcon.png", root)));
    const resizeOptions = { fit: "contain", background: "transparent" };
    const [launcherIcon, startIcon] = await Promise.all([
        source.clone().resize(512, 512, resizeOptions).png().toBuffer(),
        source.clone().resize(128, 128, resizeOptions).png().toBuffer(),
    ]);

    await Promise.all([
        writeFile(new URL("apps/mobile/android/app/src/main/res/mipmap-nodpi/app_logo.png", root), launcherIcon),
        writeFile(new URL("apps/mobile/harmony/AppScope/resources/base/media/app_logo.png", root), launcherIcon),
        writeFile(new URL("apps/mobile/harmony/entry/src/main/resources/base/media/app_start_icon.png", root), startIcon),
    ]);
}
