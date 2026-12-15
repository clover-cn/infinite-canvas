import assert from "node:assert/strict";
import test from "node:test";
import {
    defaultSignatureOptions,
    defaultStampOptions,
    extractSignature,
    extractStamp,
    findOpaqueBounds,
    type PixelBuffer,
} from "../src/lib/extract";

function createSolidBuffer(width: number, height: number, rgba: [number, number, number, number]): PixelBuffer {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < data.length; i += 4) {
        data[i] = rgba[0];
        data[i + 1] = rgba[1];
        data[i + 2] = rgba[2];
        data[i + 3] = rgba[3];
    }
    return { width, height, data };
}

function paintRect(buffer: PixelBuffer, x0: number, y0: number, w: number, h: number, rgba: [number, number, number, number]) {
    for (let y = y0; y < y0 + h; y++) {
        for (let x = x0; x < x0 + w; x++) {
            const i = (y * buffer.width + x) * 4;
            buffer.data[i] = rgba[0];
            buffer.data[i + 1] = rgba[1];
            buffer.data[i + 2] = rgba[2];
            buffer.data[i + 3] = rgba[3];
        }
    }
}

function pixelAt(buffer: PixelBuffer, x: number, y: number) {
    const i = (y * buffer.width + x) * 4;
    return [buffer.data[i], buffer.data[i + 1], buffer.data[i + 2], buffer.data[i + 3]];
}

test("印章抠图：提取红色印章并滤除白纸与黑色文字干扰，同时自动裁切透明边", () => {
    const src = createSolidBuffer(120, 120, [246, 244, 240, 255]);
    // 模拟白纸上的黑色印刷文字。
    paintRect(src, 10, 10, 30, 10, [24, 24, 24, 255]);
    // 模拟中间红色公章区域。
    paintRect(src, 50, 50, 20, 20, [215, 34, 34, 255]);

    const result = extractStamp(src, { ...defaultStampOptions, color: "red", autoTrim: true });
    assert.equal(result.foregroundPixels, 400);
    // 20x20 印章加四周 12px 留白 -> 44x44。
    assert.equal(result.image.width, 44);
    assert.equal(result.image.height, 44);
    assert.deepEqual(result.bounds, { x: 38, y: 38, width: 44, height: 44 });

    // 印章中心不透明且保持红色，留白角点完全透明。
    const center = pixelAt(result.image, 22, 22);
    const corner = pixelAt(result.image, 0, 0);
    assert.equal(center[3], 255);
    assert.ok(center[0] > 180 && center[1] < 80 && center[2] < 80);
    assert.equal(corner[3], 0);
});

test("印章抠图：支持蓝色财务章提取", () => {
    const src = createSolidBuffer(80, 80, [250, 250, 250, 255]);
    paintRect(src, 30, 30, 16, 16, [25, 76, 210, 255]);

    const result = extractStamp(src, { ...defaultStampOptions, color: "blue", tintColor: "#1d4ed8", autoTrim: false });
    assert.equal(result.foregroundPixels, 256);
    assert.equal(pixelAt(result.image, 38, 38)[3], 255);
    assert.equal(pixelAt(result.image, 5, 5)[3], 0);
});

test("签名抠图：在左右亮度不均的阴影纸面上仍能稳定提取手写黑墨并去除阴影背景", () => {
    const src = createSolidBuffer(160, 80, [245, 244, 240, 255]);
    // 右半边模拟手机拍摄阴影纸面（亮度显著偏暗）。
    paintRect(src, 80, 0, 80, 80, [145, 142, 138, 255]);
    // 亮纸区与阴影区各画一笔手写签名。
    paintRect(src, 25, 36, 30, 4, [30, 30, 30, 255]);
    paintRect(src, 105, 36, 30, 4, [25, 25, 25, 255]);

    const result = extractSignature(src, { ...defaultSignatureOptions, inkMode: "black", autoTrim: false });
    assert.ok(result.foregroundPixels >= 200);

    // 亮区与暗区纸面均应完全透明。
    assert.equal(pixelAt(result.image, 10, 10)[3], 0);
    assert.equal(pixelAt(result.image, 145, 10)[3], 0);

    // 亮区与阴影区墨迹均应保持高不透明度且为纯黑输出。
    const leftStroke = pixelAt(result.image, 40, 38);
    const rightStroke = pixelAt(result.image, 120, 38);
    assert.ok(leftStroke[3] > 200);
    assert.ok(rightStroke[3] > 200);
    assert.equal(rightStroke[0], 17);
});

test("空纯白图：返回 0 前景且不抛出异常", () => {
    const white = createSolidBuffer(40, 40, [255, 255, 255, 255]);
    const stampRes = extractStamp(white, defaultStampOptions);
    const sigRes = extractSignature(white, defaultSignatureOptions);
    assert.equal(stampRes.foregroundPixels, 0);
    assert.equal(sigRes.foregroundPixels, 0);
    assert.equal(findOpaqueBounds(stampRes.image), null);
});
