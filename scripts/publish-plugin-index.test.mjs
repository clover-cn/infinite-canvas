import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const publishScript = fileURLToPath(new URL("./publish-plugin-index.mjs", import.meta.url));

test("批量发布只新增有新版本的插件，重试不覆盖已发布包", (t) => {
    const root = mkdtempSync(join(tmpdir(), "canvas-plugin-publish-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const dir of ["packages/shared/src", "artifacts", "source", "a", "b"]) {
        mkdirSync(join(root, dir), { recursive: true });
    }
    writeFileSync(join(root, "VERSION"), "1.2.3");
    writeFileSync(join(root, "packages/shared/src/plugins.ts"), "export const PLUGIN_API_VERSION = 3;");
    const prepare = (name, version, content) => {
        writeFileSync(join(root, name, "package.json"), JSON.stringify({ name, version }));
        writeFileSync(join(root, name, "plugin.json"), JSON.stringify({ name }));
        writeFileSync(join(root, "artifacts", name + "-" + version + ".tgz"), content);
    };
    const publish = (...names) => spawnSync(process.execPath, [publishScript, "artifacts", "source", ...names], { cwd: root, encoding: "utf8" });
    const readIndex = () => readFileSync(join(root, "source/index.json"), "utf8");

    prepare("a", "1.0.0", "original-a");
    prepare("b", "1.0.0", "original-b");
    let result = publish("a", "b");
    assert.equal(result.status, 0, result.stderr);
    const initial = readIndex();
    const originalA = JSON.parse(initial).plugins[0];
    result = publish("a", "b");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readIndex(), initial);

    prepare("b", "1.1.0", "new-b");
    result = publish("a", "b");
    assert.equal(result.status, 0, result.stderr);
    const updated = readIndex();
    const [a, b] = JSON.parse(updated).plugins;
    assert.deepEqual(a, originalA);
    assert.deepEqual(b.versions["1.0.0"], JSON.parse(initial).plugins[1].versions["1.0.0"]);
    const added = b.versions["1.1.0"];
    assert.equal(readFileSync(join(root, "source", added.tarball), "utf8"), "new-b");
    assert.equal(added.integrity, "sha512-" + createHash("sha512").update("new-b").digest("base64"));

    prepare("a", "1.1.0", "next-a");
    prepare("b", "1.1.0", "changed-without-bump");
    result = publish("a", "b");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /b@1\.1\.0/);
    assert.equal(readIndex(), updated);
    assert.equal(readFileSync(join(root, "source", added.tarball), "utf8"), "new-b");
    assert.equal(existsSync(join(root, "source/packages/a/1.1.0")), false);
});
