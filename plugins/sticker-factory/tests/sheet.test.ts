import test from "node:test";
import assert from "node:assert/strict";
import { cellRect, clearPaper, labels, packs, sheetPrompt, type Pack } from "../src/lib/sheet";

test("九宫格完整覆盖不能整除的宽高且没有重叠", () => {
    const pixels = new Uint8Array(11 * 13);
    for (let i = 0; i < 9; i++) {
        const rect = cellRect(11, 13, i);
        for (let y = rect.top; y < rect.top + rect.height; y++) {
            for (let x = rect.left; x < rect.left + rect.width; x++) pixels[y * 11 + x]++;
        }
    }
    assert.ok(pixels.every(value => value === 1));
});

test("去底保留封闭的白色高光，不穿过深色轮廓", () => {
    const pixels = new Uint8ClampedArray(5 * 5 * 4).fill(255);
    for (const p of [6, 7, 8, 11, 13, 16, 17, 18]) pixels.fill(0, p * 4, p * 4 + 3);
    pixels[0] = 244;
    clearPaper(pixels, 5, 5, 11);
    assert.equal(pixels[3], 0);
    assert.equal(pixels[24 * 4 + 3], 0);
    assert.equal(pixels[7 * 4 + 3], 255);
    assert.equal(pixels[12 * 4 + 3], 255);
});

test("各主题输出九种动作和九条独立的本地配字", () => {
    for (const name of Object.keys(packs) as Pack[]) {
        const prompt = sheetPrompt(name, "手绘", "保留围巾");
        assert.equal(packs[name].length, 9);
        assert.equal(labels[name].length, 9);
        assert.ok(prompt.includes(packs[name].join("、")));
        assert.match(prompt, /保留围巾/);
    }
});
