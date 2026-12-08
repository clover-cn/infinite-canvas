// 把已打包的插件加入插件源目录并更新 index.json。
// 用法：node scripts/publish-plugin-index.mjs <tgz 目录> <插件源目录> <插件目录>...
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [artifacts, target, ...pluginDirs] = process.argv.slice(2);
const major = Number(readFileSync("VERSION", "utf8").trim().replace(/^v/, "").split(".")[0]);
const host = `>=${major}.0.0 <${major + 1}.0.0`;
const pluginApi = Number(/PLUGIN_API_VERSION = (\d+)/.exec(readFileSync("packages/shared/src/plugins.ts", "utf8"))[1]);
const indexFile = join(target, "index.json");
const index = existsSync(indexFile) ? JSON.parse(readFileSync(indexFile, "utf8")) : { version: 1, plugins: [] };
const pending = [];

// 先校验整批，避免后一个包冲突时前面的新版本已写入插件源。
for (const dir of pluginDirs) {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const meta = JSON.parse(readFileSync(join(dir, "plugin.json"), "utf8"));
    const folder = `packages/${pkg.name}/${pkg.version}`;
    const filename = `${pkg.name}-${pkg.version}.tgz`;
    const tarball = `${folder}/${filename}`;
    const source = join(artifacts, filename);
    const integrity = `sha512-${createHash("sha512").update(readFileSync(source)).digest("base64")}`;
    let entry = index.plugins.find((item) => item.name === pkg.name);
    if (!entry) index.plugins.push(entry = { name: pkg.name, title: meta.name, versions: {} });
    const published = entry.versions[pkg.version];
    if (published) {
        if (published.integrity === integrity) continue;
        throw new Error(`${pkg.name}@${pkg.version} 已发布且包内容不同，请先提升版本号`);
    }
    const icon = ["icon.svg", "icon.png", "icon.webp"].find((file) => existsSync(join(dir, file)));
    Object.assign(entry, { title: meta.name, description: meta.description, author: meta.author, icon: icon && `${folder}/${icon}` });
    entry.versions[pkg.version] = { tarball, integrity, host, pluginApi };
    pending.push({ source, dir, folder, tarball, icon });
}

if (pending.length) {
    for (const { source, dir, folder, tarball, icon } of pending) {
        mkdirSync(join(target, folder), { recursive: true });
        copyFileSync(source, join(target, tarball));
        if (icon) copyFileSync(join(dir, icon), join(target, folder, icon));
    }
    index.plugins.sort((a, b) => a.name.localeCompare(b.name));
    writeFileSync(indexFile, `${JSON.stringify(index, null, 2)}\n`);
}
