// 仅供开发机验收，不随鸿蒙 App 运行。用法：node verify-aigc-mp4.mjs <输出.mp4> <期望的七字段.json>
// 位置和字段参考 TC260-PG-20257A 6.1.1、附录 A。本工具不判定画面是否真的显示了“AI生成”。
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";

function inspect(file, expected) {
    const fields = ["Label", "ContentProducer", "ProduceID", "ReservedCode1", "ContentPropagator", "PropagateID", "ReservedCode2"];
    assert.ok(isDeepStrictEqual(Object.keys(expected).sort(), fields.sort()), "期望值须为七个原生字段，不包裹 AIGC");
    assert.ok(fields.every((k) => typeof expected[k] === "string") && expected.Label === "1"
        && expected.ContentProducer.trim() && expected.ProduceID.trim(), "期望值缺少生成方、制作 ID 或生成标记");
    const fd = openSync(file, "r");
    try {
        const end = fstatSync(fd).size;
        assert.ok(Number.isSafeInteger(end));
        function bytes(pos, length) {
            assert.ok(pos >= 0 && length >= 0 && pos + length <= end && length <= 1024 * 1024, "无效块大小");
            const buf = Buffer.alloc(length);
            assert.equal(readSync(fd, buf, 0, length, pos), length, "文件被截断");
            return buf;
        }
        let budget = 100000;
        function* boxes(start, limit) {
            for (let pos = start; pos < limit;) {
                assert.ok(--budget >= 0 && pos + 8 <= limit, "无效 box");
                const header = bytes(pos, 8);
                const kind = header.toString("latin1", 4);
                const id = header.readUInt32BE(4);
                let size = header.readUInt32BE();
                let head = 8;
                if (size === 1) {
                    size = Number(bytes(pos + 8, 8).readBigUInt64BE());
                    head = 16;
                } else if (size === 0) size = limit - pos;
                assert.ok(Number.isSafeInteger(size) && size >= head && size <= limit - pos, "box 超出父块");
                yield { kind, id, start: pos + head, end: pos + size };
                pos += size;
            }
        }
        const matches = [];
        for (const moov of boxes(0, end)) if (moov.kind === "moov") {
            for (const udta of boxes(moov.start, moov.end)) if (udta.kind === "udta") {
                for (const meta of boxes(udta.start, udta.end)) if (meta.kind === "meta") {
                    const children = [...boxes(meta.start + 4, meta.end)];
                    const keys = children.filter((b) => b.kind === "keys");
                    if (!keys.length) continue;
                    assert.equal(keys.length, 1);
                    const key = keys[0];
                    const ids = new Set();
                    const count = bytes(key.start + 4, 4).readUInt32BE();
                    let i = 0;
                    for (const item of boxes(key.start + 8, key.end)) {
                        ++i;
                        if (item.kind === "mdta" && item.end - item.start === 4
                            && bytes(item.start, 4).toString("utf8") === "AIGC") ids.add(i);
                    }
                    assert.equal(i, count);
                    if (!ids.size) continue;
                    assert.equal(ids.size, 1, "同一个 keys 中有多个 AIGC 标识");
                    const lists = children.filter((b) => b.kind === "ilst");
                    assert.equal(lists.length, 1);
                    const entries = [...boxes(lists[0].start, lists[0].end)].filter((b) => ids.has(b.id));
                    assert.equal(entries.length, 1);
                    const data = [...boxes(entries[0].start, entries[0].end)].filter((b) => b.kind === "data");
                    assert.equal(data.length, 1);
                    const val = data[0];
                    assert.equal(bytes(val.start, 4).readUInt32BE(), 1, "不是 UTF-8 文本");
                    const raw = bytes(val.start + 8, val.end - val.start - 8);
                    matches.push(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)));
                }
            }
        }
        assert.equal(matches.length, 1, "moov.udta.meta 下未找到唯一 mdta:AIGC 元数据项");
        assert.ok(isDeepStrictEqual(matches[0], expected), "嵌入的七字段不等于期望值");
    } finally {
        closeSync(fd);
    }
}
const [input, json] = process.argv.slice(2);
if (!input || !json) throw Error("用法：node verify-aigc-mp4.mjs <输出.mp4> <期望的七字段.json>");
try {
    inspect(input, JSON.parse(readFileSync(json, "utf8")));
} catch {
    console.error("未通过：MP4 元数据缺失、格式错误或与期望值不符。未输出文件中的标识值。");
    process.exit(1);
}
console.log("通过：moov.udta.meta.keys/ilst 内的 AIGC 七字段与期望一致。画面、音轨与方向需另验。");
