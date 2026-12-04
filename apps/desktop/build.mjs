import { packager } from "@electron/packager";
import { execFileSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const pnpm = process.env.npm_execpath;
if (!pnpm) throw new Error("请使用 pnpm build:desktop 运行桌面打包。");
const pkg = JSON.parse(await readFile(new URL("package.json", import.meta.url), "utf8"));
const temporary = await mkdtemp(join(tmpdir(), "infinite-canvas-desktop-"));
try {
    await cp(new URL("main.mjs", import.meta.url), join(temporary, "main.mjs"));
    await cp(new URL("assets/", import.meta.url), join(temporary, "assets"), { recursive: true });
    await writeFile(join(temporary, "package.json"), JSON.stringify({ name: "infinite-canvas", productName: pkg.productName, version: pkg.version, type: "module", main: "main.mjs" }));
    await packager({
        dir: temporary, out: fileURLToPath(new URL("dist/", import.meta.url)), name: pkg.productName,
        icon: fileURLToPath(new URL("assets/icon", import.meta.url)),
        appBundleId: "com.infinitecanvas.desktop", electronVersion: pkg.devDependencies.electron,
        asar: false, prune: false, overwrite: true,
        afterCopy: [async ({ buildPath }) => {
            // 将生产依赖安装为普通目录，避免移动 Windows 发行包后依赖链接失效。
            execFileSync(pnpm, [
                "--filter", "@basketikun/infinite-canvas", "deploy", "--prod", "--ignore-scripts",
                "--config.node-linker=hoisted", join(buildPath, "cli"),
            ], {
                cwd: fileURLToPath(new URL("../../", import.meta.url)), stdio: "inherit",
            });
        }],
    });
} finally {
    await rm(temporary, { recursive: true, force: true });
}
