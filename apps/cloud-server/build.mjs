import { access, cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { zipSync } from "fflate";

const root = fileURLToPath(new URL("./", import.meta.url));
const distDir = path.join(root, "dist");
const stageDir = path.join(distDir, "stage");
const outputZip = path.join(distDir, "cloud-server-deploy.zip");
const includeEnv = process.argv.includes("--include-env");

const sourcePkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const externalDeps = Object.keys(sourcePkg.dependencies).filter((name) => !name.startsWith("@infinite-canvas/"));

await rm(stageDir, { recursive: true, force: true });
await mkdir(path.join(stageDir, "dist"), { recursive: true });

await build({
    entryPoints: [path.join(root, "src/index.mjs")],
    outfile: path.join(stageDir, "dist/index.mjs"),
    bundle: true,
    platform: "node",
    target: "node18",
    format: "esm",
    external: externalDeps,
});

const bootSource = `import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const appRoot = fileURLToPath(new URL("../", import.meta.url));
process.chdir(appRoot);

// 兼容 Node 18.17+：自动加载项目根目录 .env，已设置的系统环境变量优先。
try {
    const envPath = fileURLToPath(new URL("../.env", import.meta.url));
    const text = readFileSync(envPath, "utf8");
    for (const rawLine of text.split(/\\r?\\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        const idx = line.indexOf("=");
        if (idx <= 0) continue;
        const key = line.slice(0, idx).trim();
        let value = line.slice(idx + 1).trim();
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
        }
        if (process.env[key] === undefined) process.env[key] = value;
    }
} catch (error) {
    if (error?.code !== "ENOENT") throw error;
}

await import("./index.mjs");
`;
await writeFile(path.join(stageDir, "dist/boot.mjs"), bootSource, "utf8");

const deployPkg = {
    name: "infinite-canvas-cloud-server",
    private: true,
    type: "module",
    engines: {
        node: ">=18.17",
    },
    scripts: {
        start: "node dist/boot.mjs",
    },
    dependencies: Object.fromEntries(externalDeps.map((name) => [name, sourcePkg.dependencies[name]])),
};
await writeFile(path.join(stageDir, "package.json"), JSON.stringify(deployPkg, null, 2) + "\n", "utf8");

await cp(path.join(root, "admin"), path.join(stageDir, "admin"), { recursive: true });
await cp(path.join(root, "assets"), path.join(stageDir, "assets"), { recursive: true });
await cp(path.join(root, ".env.example"), path.join(stageDir, ".env.example"));
await cp(path.join(root, "releases.example.json"), path.join(stageDir, "releases.example.json"));
await writeFile(path.join(stageDir, "releases.json"), "[]\n", "utf8");

if (includeEnv) {
    const envPath = path.join(root, ".env");
    await access(envPath);
    await cp(envPath, path.join(stageDir, ".env"));
}

async function collectFiles(dir, prefix = "") {
    const entries = await readdir(dir, { withFileTypes: true });
    const files = {};
    for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
            Object.assign(files, await collectFiles(fullPath, relPath));
        } else if (entry.isFile()) {
            files[relPath] = new Uint8Array(await readFile(fullPath));
        }
    }
    return files;
}

const files = await collectFiles(stageDir);
const archive = zipSync(files, { level: 6 });
await writeFile(outputZip, archive);
await rm(stageDir, { recursive: true, force: true });

console.log(`云服务独立部署包已生成：${outputZip}`);
console.log(`大小：${(archive.byteLength / 1024).toFixed(1)} KiB，包含文件：${Object.keys(files).sort().join(", ")}`);
