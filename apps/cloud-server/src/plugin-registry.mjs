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
    PluginError, pluginArchiveFiles, pluginClientLabels, pluginIndexSchema, readPluginArchive, readPluginClientFiles,
} from "@infinite-canvas/shared/plugins";

const checkInterval = 60 * 60 * 1000;
const requestTimeout = 60 * 1000;
const unpackLimit = 256 * 1024 * 1024;
/** 手动上传插件默认保留最近的版本数量。 */
const maxUploadedVersions = 3;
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
        return { index: { version: 1, plugins: [] }, uploaded: [], disabled: [], activeVersions: {}, uploadedMeta: {} };
    });
    let index = pluginIndexSchema.parse(persisted.index);
    let uploaded = new Set(persisted.uploaded);
    let disabled = new Set(persisted.disabled);
    let activeVersions = persisted.activeVersions && typeof persisted.activeVersions === "object" ? { ...persisted.activeVersions } : {};
    let uploadedMeta = persisted.uploadedMeta && typeof persisted.uploadedMeta === "object" ? { ...persisted.uploadedMeta } : {};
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

    function resolveActiveVersion(entry, currentActive = activeVersions) {
        const picked = currentActive[entry.name];
        if (picked && Object.hasOwn(entry.versions, picked)) return picked;
        return newest(entry);
    }

    function collectReferencedFiles(currentIndex, currentMeta) {
        const used = new Set();
        for (const entry of currentIndex.plugins) {
            if (entry.icon) used.add(entry.icon);
            for (const release of Object.values(entry.versions)) {
                if (release.tarball) used.add(release.tarball);
            }
        }
        for (const meta of Object.values(currentMeta)) {
            if (meta?.icon) used.add(meta.icon);
        }
        return used;
    }

    /** 清理超出最近 3 个版本的手动上传旧版本，始终保留当前生效版本。 */
    function pruneUploadedVersions(currentIndex, currentUploaded, currentActive, currentMeta) {
        const removedFiles = [];
        let changed = false;
        for (const entry of currentIndex.plugins) {
            const uploadedList = Object.keys(entry.versions).filter((v) => currentUploaded.has(versionKey(entry.name, v)));
            if (uploadedList.length <= maxUploadedVersions) continue;
            const active = resolveActiveVersion(entry, currentActive);
            uploadedList.sort((a, b) => {
                if (a === active) return -1;
                if (b === active) return 1;
                const ta = currentMeta[versionKey(entry.name, a)]?.uploadedAt ?? "";
                const tb = currentMeta[versionKey(entry.name, b)]?.uploadedAt ?? "";
                if (ta !== tb) return tb.localeCompare(ta);
                return compare(b, a);
            });
            for (const stale of uploadedList.slice(maxUploadedVersions)) {
                const key = versionKey(entry.name, stale);
                const oldRelease = entry.versions[stale];
                if (oldRelease?.tarball) removedFiles.push(oldRelease.tarball);
                if (currentMeta[key]?.icon) removedFiles.push(currentMeta[key].icon);
                delete entry.versions[stale];
                currentUploaded.delete(key);
                delete currentMeta[key];
                changed = true;
            }
        }
        return { changed, removedFiles };
    }

    async function cleanupFiles(candidates, currentIndex, currentMeta) {
        if (!candidates.length) return;
        const used = collectReferencedFiles(currentIndex, currentMeta);
        for (const rel of new Set(candidates)) {
            if (!rel || used.has(rel) || !rel.startsWith("files/")) continue;
            await unlink(path.join(root, rel)).catch(() => {});
        }
    }

    // 启动规范化：手动上传的历史版本统一按 * 全兼容分发，并按最近 3 版策略收敛。
    let normalized = false;
    for (const entry of index.plugins) {
        for (const [version, release] of Object.entries(entry.versions)) {
            if (uploaded.has(versionKey(entry.name, version)) && release.host !== "*") {
                release.host = "*";
                normalized = true;
            }
        }
    }
    const initialPrune = pruneUploadedVersions(index, uploaded, activeVersions, uploadedMeta);
    if (normalized || initialPrune.changed) {
        await replaceFile(statePath, JSON.stringify({
            index, uploaded: [...uploaded], disabled: [...disabled], activeVersions, uploadedMeta,
        }));
        await cleanupFiles(initialPrune.removedFiles, index, uploadedMeta);
    }

    async function storeObject(bytes, extension, checksum = digest(bytes)) {
        const name = checksum.toString("hex") + extension;
        await replaceFile(path.join(objects, name), bytes);
        return `files/${name}`;
    }

    async function save(next, localVersions = uploaded, hidden = disabled, nextActive = activeVersions, nextMeta = uploadedMeta) {
        await replaceFile(statePath, JSON.stringify({
            index: next, uploaded: [...localVersions], disabled: [...hidden], activeVersions: nextActive, uploadedMeta: nextMeta,
        }));
        index = next;
        uploaded = localVersions;
        disabled = hidden;
        activeVersions = nextActive;
        uploadedMeta = nextMeta;
    }

    function snapshot() {
        const plugins = index.plugins.map((entry) => {
            const activeVersion = resolveActiveVersion(entry);
            const versions = Object.entries(entry.versions)
                .sort(([a], [b]) => {
                    const ta = uploadedMeta[versionKey(entry.name, a)]?.uploadedAt ?? "";
                    const tb = uploadedMeta[versionKey(entry.name, b)]?.uploadedAt ?? "";
                    if (ta && tb && ta !== tb) return tb.localeCompare(ta);
                    return compare(b, a);
                })
                .map(([version, release]) => {
                    const key = versionKey(entry.name, version);
                    const isUploaded = uploaded.has(key);
                    return {
                        version,
                        host: release.host,
                        pluginApi: release.pluginApi,
                        source: isUploaded ? "upload" : "github",
                        active: version === activeVersion,
                        uploadedAt: uploadedMeta[key]?.uploadedAt ?? null,
                    };
                });
            const activeItem = versions.find((item) => item.active) ?? versions[0];
            return {
                name: entry.name,
                title: entry.title,
                description: entry.description ?? "",
                enabled: !disabled.has(entry.name),
                supportedClients: entry.supportedClients ?? Object.keys(pluginClientLabels),
                activeVersion: activeItem?.version ?? "",
                pluginApi: activeItem?.pluginApi ?? PLUGIN_API_VERSION,
                source: activeItem?.source ?? "github",
                versions,
            };
        });
        return {
            indexPath: CLOUD_PLUGIN_REGISTRY_PATH,
            clientLabels: pluginClientLabels,
            lastSync,
            syncError,
            syncing: Boolean(operation),
            maxUploadedVersions,
            plugins,
            // 保留扁平列表供旧调试脚本读取。
            releases: plugins.flatMap((item) => item.versions.map((v) => ({
                name: item.name, title: item.title, version: v.version, host: v.host,
                pluginApi: v.pluginApi, source: v.source, active: v.active, enabled: item.enabled,
            }))),
        };
    }

    /** 构造对外公开的 index.json：每个已启用插件仅暴露当前生效版本，确保升级与退回版本均可强制同步到客户端。 */
    function publicIndex() {
        return {
            ...index,
            plugins: index.plugins
                .filter((entry) => !disabled.has(entry.name))
                .map((entry) => {
                    const active = resolveActiveVersion(entry);
                    if (!active || !Object.hasOwn(entry.versions, active)) return null;
                    const meta = uploadedMeta[versionKey(entry.name, active)];
                    return {
                        ...entry,
                        ...(meta ? {
                            title: meta.title ?? entry.title,
                            description: meta.description ?? entry.description,
                            author: meta.author ?? entry.author,
                            icon: meta.icon ?? entry.icon,
                        } : {}),
                        versions: { [active]: entry.versions[active] },
                    };
                })
                .filter(Boolean),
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
                const active = entry && resolveActiveVersion(entry);
                const activeIsUploaded = Boolean(entry && active && uploaded.has(versionKey(entry.name, active)));
                if (changed && !activeIsUploaded && (!previousLatest || Object.hasOwn(versions, latest))) {
                    let icon;
                    if (metadata.icon) {
                        const extension = path.posix.extname(new URL(metadata.icon, DEFAULT_PLUGIN_REGISTRY).pathname).toLowerCase();
                        if (Object.hasOwn(iconTypes, extension)) {
                            const response = await fetchUpstream(metadata.icon, signal);
                            icon = await storeObject(Buffer.from(await response.arrayBuffer()), extension);
                        }
                    }
                    Object.assign(entry, metadata, { icon, supportedClients: entry.supportedClients });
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
            const nextUploaded = new Set(uploaded);
            const nextActive = { ...activeVersions };
            const nextMeta = { ...uploadedMeta };
            let entry = next.plugins.find((item) => item.name === pkg.name);
            if (!entry) next.plugins.push(entry = { name: pkg.name, title, versions: {} });
            const previousTarball = entry.versions[pkg.version]?.tarball;
            const checksum = digest(bytes);
            const tarball = await storeObject(bytes, ".tgz", checksum);
            const localIcon = icon && await storeObject(files.get(icon), path.extname(icon));
            const key = versionKey(pkg.name, pkg.version);

            entry.versions[pkg.version] = { tarball, integrity: `sha512-${checksum.toString("base64")}`, host: effectiveHost, pluginApi: PLUGIN_API_VERSION };
            nextUploaded.add(key);
            nextActive[pkg.name] = pkg.version;
            nextMeta[key] = {
                uploadedAt: new Date().toISOString(),
                title,
                description: pkg.description,
                author: pkg.author,
                icon: localIcon,
            };
            Object.assign(entry, { title, description: pkg.description, author: pkg.author, icon: localIcon });

            const pruned = pruneUploadedVersions(next, nextUploaded, nextActive, nextMeta);
            await save(next, nextUploaded, disabled, nextActive, nextMeta);
            const obsolete = [...pruned.removedFiles];
            if (previousTarball && previousTarball !== tarball) obsolete.push(previousTarball);
            await cleanupFiles(obsolete, next, nextMeta);
        });
    }

    function activateVersion(name, version) {
        return enqueue(async () => {
            const next = structuredClone(index);
            const entry = next.plugins.find((item) => item.name === name);
            if (!entry || !Object.hasOwn(entry.versions, version)) return false;
            const nextActive = { ...activeVersions, [name]: version };
            const meta = uploadedMeta[versionKey(name, version)];
            if (meta) {
                Object.assign(entry, {
                    title: meta.title ?? entry.title,
                    description: meta.description ?? entry.description,
                    author: meta.author ?? entry.author,
                    icon: meta.icon ?? entry.icon,
                });
            }
            await save(next, uploaded, disabled, nextActive, uploadedMeta);
            return true;
        });
    }

    function setClients(name, clients) {
        return enqueue(async () => {
            const next = structuredClone(index);
            const entry = next.plugins.find((item) => item.name === name);
            if (!entry) return false;
            if (clients.length === Object.keys(pluginClientLabels).length) delete entry.supportedClients;
            else entry.supportedClients = clients;
            await save(next);
            return true;
        });
    }

    function setEnabled(name, enabled) {
        return enqueue(async () => {
            if (!index.plugins.some((entry) => entry.name === name)) return false;
            if (disabled.has(name) === !enabled) return true;
            const hidden = new Set(disabled);
            if (enabled) hidden.delete(name);
            else hidden.add(name);
            await save(index, uploaded, hidden, activeVersions, uploadedMeta);
            return true;
        });
    }

    async function tick() {
        await sync();
        if (!controller.signal.aborted) timer = setTimeout(tick, checkInterval);
    }

    return {
        snapshot, sync, upload, activateVersion, setEnabled, setClients,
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
                res.set("Cache-Control", "no-cache").json(publicIndex());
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
