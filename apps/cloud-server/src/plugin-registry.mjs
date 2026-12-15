import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import express from "express";
import { unpackTar } from "modern-tar";
import { compare, valid, validRange } from "semver";
import {
    CLOUD_PLUGIN_REGISTRY_PATH, DEFAULT_PLUGIN_REGISTRY, PLUGIN_API_VERSION, PLUGIN_PACKAGE_MAX_BYTES,
    PluginError, pluginArchiveFiles, pluginIndexSchema, readPluginArchive, readPluginClientFiles,
} from "@infinite-canvas/shared/plugins";

const checkInterval = 60 * 60 * 1000;
const requestTimeout = 60 * 1000;
const unpackLimit = 256 * 1024 * 1024;
const upstreamDirectory = new URL("./", DEFAULT_PLUGIN_REGISTRY).href;
const publicDirectory = path.posix.dirname(CLOUD_PLUGIN_REGISTRY_PATH);
const decompress = promisify(gunzip);
const iconTypes = { ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".ico": "image/x-icon" };
const objectName = /^[a-f0-9]{128}\.(?:tgz|svg|png|webp|jpe?g|ico)$/;

export class PluginUploadError extends Error {}

function digest(bytes) {
    return createHash("sha512").update(bytes).digest();
}

async function fetchUpstream(relative, signal) {
    const url = new URL(relative, DEFAULT_PLUGIN_REGISTRY);
    if (!url.href.startsWith(upstreamDirectory) || url.search || url.hash) throw new Error("插件源包含无效的资源地址。");
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeout)]) });
    if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`GitHub 请求失败（HTTP ${response.status}）。`);
    }
    return response;
}

async function downloadPackage(relative, signal) {
    const response = await fetchUpstream(relative, signal);
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > PLUGIN_PACKAGE_MAX_BYTES) throw new PluginError("PLUGIN_PACKAGE_TOO_LARGE");
        chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
}

async function replaceFile(file, bytes) {
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
        await writeFile(temporary, bytes);
        await rename(temporary, file);
    } finally {
        await unlink(temporary).catch((error) => { if (error.code !== "ENOENT") throw error; });
    }
}

const versionKey = (name, version) => JSON.stringify([name, version]);
const newest = ({ versions }) => Object.keys(versions).sort(compare).at(-1);

export async function createCloudPluginRegistry(directory = "data/plugins") {
    const root = path.resolve(directory);
    const objects = path.join(root, "files");
    const statePath = path.join(root, "registry.json");
    await mkdir(objects, { recursive: true });
    const persisted = await readFile(statePath, "utf8").then(JSON.parse, (error) => {
        if (error.code !== "ENOENT") throw error;
        return { index: { version: 1, plugins: [] }, uploaded: [] };
    });
    let index = pluginIndexSchema.parse(persisted.index);
    let uploaded = new Set(persisted.uploaded);
    let disabled = new Set(persisted.disabled);
    // 手动上传的插件统一按全版本兼容（*）分发，避免旧记录因填写具体版本号被客户端过滤。
    let normalized = false;
    for (const entry of index.plugins) {
        for (const [version, release] of Object.entries(entry.versions)) {
            if (uploaded.has(versionKey(entry.name, version)) && release.host !== "*") {
                release.host = "*";
                normalized = true;
            }
        }
    }
    if (normalized) {
        await replaceFile(statePath, JSON.stringify({ index, uploaded: [...uploaded], disabled: [...disabled] }));
    }
    let queue = Promise.resolve();
    let operation;
    let timer;
    let lastSync;
    let syncError;
    const controller = new AbortController();

    function enqueue(action) {
        const result = queue.then(action);
        queue = result.catch(() => {});
        return result;
    }

    async function storeObject(bytes, extension, checksum = digest(bytes)) {
        const name = checksum.toString("hex") + extension;
        await replaceFile(path.join(objects, name), bytes);
        return `files/${name}`;
    }

    async function save(next, localVersions = uploaded, hidden = disabled) {
        await replaceFile(statePath, JSON.stringify({ index: next, uploaded: [...localVersions], disabled: [...hidden] }));
        index = next;
        uploaded = localVersions;
        disabled = hidden;
    }

    function snapshot() {
        return {
            indexPath: CLOUD_PLUGIN_REGISTRY_PATH,
            lastSync,
            syncError,
            syncing: Boolean(operation),
            releases: index.plugins.flatMap((entry) => Object.entries(entry.versions).sort(([a], [b]) => compare(b, a)).map(([version, release]) => ({
                name: entry.name, title: entry.title, version, host: release.host, pluginApi: release.pluginApi,
                source: uploaded.has(versionKey(entry.name, version)) ? "upload" : "github",
                enabled: !disabled.has(entry.name),
            }))),
        };
    }

    function sync() {
        if (operation) return operation;
        operation = enqueue(async () => {
            const { signal } = controller;
            signal.throwIfAborted();
            const upstream = pluginIndexSchema.parse(await (await fetchUpstream(DEFAULT_PLUGIN_REGISTRY, signal)).json());
            const next = structuredClone(index);
            for (const { versions, ...metadata } of upstream.plugins) {
                let entry = next.plugins.find((item) => item.name === metadata.name);
                const previousLatest = entry && newest(entry);
                let changed = false;
                for (const [version, release] of Object.entries(versions)) {
                    if (!valid(version) || !validRange(release.host)) throw new Error("上游包含无效的插件版本或兼容范围。");
                    if (entry && Object.hasOwn(entry.versions, version)) {
                        if (uploaded.has(versionKey(entry.name, version))) continue;
                        if (entry.versions[version].integrity !== release.integrity) throw new Error(`上游已修改发布过的版本 ${entry.name}@${version}。`);
                        if (await stat(path.join(root, entry.versions[version].tarball)).then((file) => file.isFile(), () => false)) continue;
                    }
                    const bytes = await downloadPackage(release.tarball, signal);
                    const checksum = digest(bytes);
                    if (release.integrity !== `sha512-${checksum.toString("base64")}`) throw new Error(`${metadata.name}@${version} 安装包校验失败。`);
                    const tarball = await storeObject(bytes, ".tgz", checksum);
                    if (!entry) next.plugins.push(entry = { name: metadata.name, title: metadata.title, versions: {} });
                    entry.versions[version] = { ...release, tarball };
                    changed = true;
                }
                const latest = entry && newest(entry);
                if (changed && !uploaded.has(versionKey(entry.name, latest)) && (!previousLatest || Object.hasOwn(versions, latest))) {
                    let icon;
                    if (metadata.icon) {
                        const extension = path.posix.extname(new URL(metadata.icon, DEFAULT_PLUGIN_REGISTRY).pathname).toLowerCase();
                        if (Object.hasOwn(iconTypes, extension)) {
                            const response = await fetchUpstream(metadata.icon, signal);
                            icon = await storeObject(Buffer.from(await response.arrayBuffer()), extension);
                        }
                    }
                    Object.assign(entry, metadata, { icon });
                }
            }
            signal.throwIfAborted();
            if (JSON.stringify(index) !== JSON.stringify(next)) await save(next);
            lastSync = new Date().toISOString();
            syncError = undefined;
        }).catch((error) => {
            if (!controller.signal.aborted) {
                syncError = error instanceof SyntaxError || error.name === "ZodError" ? "无法解析 GitHub 插件索引。" : error.message;
                console.warn("插件镜像同步失败", syncError);
            }
        }).finally(() => { operation = undefined; });
        return operation;
    }

    function upload(bytes, host = "*") {
        return enqueue(async () => {
            if (!Buffer.isBuffer(bytes) || !bytes.length) throw new PluginError("PLUGIN_PACKAGE_INVALID");
            if (bytes.length > PLUGIN_PACKAGE_MAX_BYTES) throw new PluginError("PLUGIN_PACKAGE_TOO_LARGE");
            const effectiveHost = host && validRange(host) ? host : "*";
            let files;
            try {
                const tar = await decompress(bytes, { maxOutputLength: unpackLimit });
                files = pluginArchiveFiles(await unpackTar(tar));
            } catch (error) {
                if (error.code === "ERR_BUFFER_TOO_LARGE") throw new PluginUploadError("插件解压后超过 256 MB。");
                throw new PluginError("PLUGIN_PACKAGE_INVALID");
            }
            const pkg = readPluginArchive(files);
            if (!valid(pkg.version)) throw new PluginError("PLUGIN_INVALID");
            const { client, icon, name: title } = pkg.infiniteCanvas;
            const fileIndex = files.get(`${client}.files.json`);
            let clientFiles;
            try {
                clientFiles = readPluginClientFiles(pkg, pkg.version, fileIndex && JSON.parse(new TextDecoder().decode(fileIndex)));
            } catch {
                throw new PluginError("PLUGIN_INVALID");
            }
            if (clientFiles.files.some((file) => !files.has(file))) throw new PluginError("PLUGIN_INVALID");
            const next = structuredClone(index);
            let entry = next.plugins.find((item) => item.name === pkg.name);
            if (!entry) next.plugins.push(entry = { name: pkg.name, title, versions: {} });
            const checksum = digest(bytes);
            const tarball = await storeObject(bytes, ".tgz", checksum);
            entry.versions[pkg.version] = { tarball, integrity: `sha512-${checksum.toString("base64")}`, host: effectiveHost, pluginApi: PLUGIN_API_VERSION };
            if (newest(entry) === pkg.version) {
                const localIcon = icon && await storeObject(files.get(icon), path.extname(icon));
                Object.assign(entry, { title, description: pkg.description, author: pkg.author, icon: localIcon });
            }
            await save(next, new Set([...uploaded, versionKey(pkg.name, pkg.version)]));
        });
    }

    function setEnabled(name, enabled) {
        return enqueue(async () => {
            if (!index.plugins.some((entry) => entry.name === name)) return false;
            if (disabled.has(name) === !enabled) return true;
            const hidden = new Set(disabled);
            if (enabled) hidden.delete(name);
            else hidden.add(name);
            await save(index, uploaded, hidden);
            return true;
        });
    }

    async function tick() {
        await sync();
        if (!controller.signal.aborted) timer = setTimeout(tick, checkInterval);
    }

    return {
        snapshot, sync, upload, setEnabled,
        start: () => void tick(),
        stop: () => { controller.abort(); clearTimeout(timer); },
        mount(app) {
            const router = express.Router();
            router.use((_req, res, next) => {
                res.set({
                    "Access-Control-Allow-Origin": "*",
                    "Content-Security-Policy": "sandbox; default-src 'none'",
                    "X-Content-Type-Options": "nosniff",
                });
                next();
            });
            router.get("/index.json", (_req, res) => {
                res.set("Cache-Control", "no-cache").json({ ...index, plugins: index.plugins.filter((entry) => !disabled.has(entry.name)) });
            });
            router.get("/files/:file", (req, res, next) => {
                const { file } = req.params;
                if (!objectName.test(file)) return void res.sendStatus(404);
                const extension = path.extname(file);
                res.set("Content-Type", iconTypes[extension] ?? "application/octet-stream");
                if (extension === ".tgz") res.attachment(file).type("application/octet-stream");
                res.sendFile(file, { root: objects }, (error) => {
                    if (error?.status === 404) res.sendStatus(404);
                    else if (error) next(error);
                });
            });
            app.use(publicDirectory, router);
        },
    };
}
