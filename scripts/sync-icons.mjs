import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
for (const name of ["favicon.ico", "favicon.png"]) {
    await copyFile(new URL(`assets/${name}`, root), new URL(`packages/workbench/public/${name}`, root));
}

const syncMobile = process.argv.includes("--mobile");
const syncDesktop = process.argv.includes("--desktop");

/** 将多尺寸 PNG 封装为标准 Windows ICO（PNG-in-ICO），供 Electron 桌面打包写入 exe 图标。 */
function buildIco(entries) {
    const header = Buffer.alloc(6 + entries.length * 16);
    header.writeUInt16LE(0, 0);
    header.writeUInt16LE(1, 2);
    header.writeUInt16LE(entries.length, 4);
    let offset = header.length;
    entries.forEach(({ size, buffer }, index) => {
        const base = 6 + index * 16;
        header.writeUInt8(size >= 256 ? 0 : size, base);
        header.writeUInt8(size >= 256 ? 0 : size, base + 1);
        header.writeUInt8(0, base + 2);
        header.writeUInt8(0, base + 3);
        header.writeUInt16LE(1, base + 4);
        header.writeUInt16LE(32, base + 6);
        header.writeUInt32LE(buffer.length, base + 8);
        header.writeUInt32LE(offset, base + 12);
        offset += buffer.length;
    });
    return Buffer.concat([header, ...entries.map(({ buffer }) => buffer)]);
}

if (syncMobile || syncDesktop) {
    const { default: sharp } = await import("sharp");
    const source = sharp(fileURLToPath(new URL("assets/appIcon.png", root)));
    const resizeOptions = { fit: "contain", background: "transparent" };
    const tasks = [];

    if (syncMobile) {
        tasks.push((async () => {
            const backgroundSource = sharp(fileURLToPath(new URL("assets/background.png", root)));
            const foregroundSource = sharp(fileURLToPath(new URL("assets/foreground.png", root)));
            const [launcherIcon, startIcon, harmonyAppIcon, harmonyBackground, harmonyForeground] = await Promise.all([
                source.clone().resize(512, 512, resizeOptions).png().toBuffer(),
                source.clone().resize(128, 128, resizeOptions).png().toBuffer(),
                // 鸿蒙单层图与分层背景图要求 1024×1024 方角无透明像素；前景图保持 1024×1024 透明通道。
                source.clone().resize(1024, 1024, { fit: "cover" }).removeAlpha().png().toBuffer(),
                backgroundSource.resize(1024, 1024, { fit: "cover" }).removeAlpha().png().toBuffer(),
                foregroundSource.resize(1024, 1024, resizeOptions).png().toBuffer(),
            ]);
            await Promise.all([
                writeFile(new URL("apps/mobile/android/app/src/main/res/mipmap-nodpi/app_logo.png", root), launcherIcon),
                writeFile(new URL("apps/mobile/harmony/AppScope/resources/base/media/app_icon.png", root), harmonyAppIcon),
                writeFile(new URL("apps/mobile/harmony/AppScope/resources/base/media/background.png", root), harmonyBackground),
                writeFile(new URL("apps/mobile/harmony/AppScope/resources/base/media/foreground.png", root), harmonyForeground),
                writeFile(new URL("apps/mobile/harmony/entry/src/main/resources/base/media/app_start_icon.png", root), startIcon),
            ]);
        })());
    }

    if (syncDesktop) {
        tasks.push((async () => {
            const sizes = [16, 32, 48, 64, 256];
            const rendered = await Promise.all(sizes.map(async (size) => ({
                size,
                buffer: await source.clone().resize(size, size, resizeOptions).png().toBuffer(),
            })));
            const desktopAssets = new URL("apps/desktop/assets/", root);
            await mkdir(desktopAssets, { recursive: true });
            const iconPng = rendered.find((item) => item.size === 256).buffer;
            await Promise.all([
                writeFile(new URL("icon.png", desktopAssets), iconPng),
                writeFile(new URL("icon.ico", desktopAssets), buildIco(rendered)),
            ]);
        })());
    }

    await Promise.all(tasks);
}
