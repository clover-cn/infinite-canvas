import type { CallScript } from "@infinite-canvas/shared/models";
import { createCallScriptSource } from "./template.js";

export const mimoVoiceClone: CallScript = {
    id: "mimo-voiceclone",
    name: "MiMo 声音克隆",
    description: "POST /v1/chat/completions\n使用一段 MP3 或 WAV 参考音频，输出 WAV。支持声音指令。",
    capability: "audio",
    audioReference: "required",
    source: createCallScriptSource("audio", String.raw`const { model, prompt, audios, options, utils } = params;
if (audios.length !== 1) {
    throw new Error("SCRIPT_MIMO_AUDIO_COUNT");
}
const sample = await utils.toDataUrl(audios[0]);
const header = /^data:audio\/(mpeg|mp3|wav|x-wav|wave);base64,/i.exec(sample);
if (!header) {
    throw new Error("SCRIPT_MIMO_AUDIO_FORMAT");
}
const payload = sample.slice(header[0].length);
const length = utils.base64Length(payload);
if (!length) {
    throw new Error("SCRIPT_MIMO_AUDIO_FORMAT");
}
if (length > 10 * 1024 * 1024) {
    throw new Error("SCRIPT_MIMO_AUDIO_SIZE");
}
const mime = /^(mpeg|mp3)$/i.test(header[1]) ? "audio/mpeg" : "audio/wav";
const messages = [];
if (options.instructions?.trim()) {
    messages.push({
        role: "user",
        content: options.instructions,
    });
}
messages.push({
    role: "assistant",
    content: prompt,
});
const response = await utils.http.post("/chat/completions", {
    model,
    messages,
    audio: {
        format: "wav",
        voice: "data:" + mime + ";base64," + payload,
    },
});
const data = response?.choices?.[0]?.message?.audio?.data;
if (response?.error || typeof data !== "string" || !data.trim()) {
    throw new Error("SCRIPT_AUDIO_RESULT_MISSING");
}
return "data:audio/wav;base64," + data;`),
};

export const mimoTts: CallScript = {
    id: "mimo-tts",
    name: "MiMo TTS",
    description: "专用于 mimo-tts 系列模型，支持预置音色、声音设计和声音克隆。",
    capability: "audio",
    audioReference: "optional",
    source: createCallScriptSource("audio", String.raw`const {
    model,
    prompt,
    apiKey,
    baseUrl,
    audios,
    options,
    utils,
} = params;

const {
    voice,
    format,
    speed,
    instructions,
} = options || {};

// MiMo 官方接口地址，渠道没填时用它兜底
const DEFAULT_BASE = 'https://api.xiaomimimo.com/v1';

// MiMo 三个 TTS 模型：预置音色 / 文本设计音色 / 音色复刻
const MIMO_MODELS = [
    'mimo-v2.5-tts',
    'mimo-v2.5-tts-voicedesign',
    'mimo-v2.5-tts-voiceclone',
];

// 预置音色白名单：只有 mimo-v2.5-tts 能用
const PRESET_VOICES = [
    'mimo_default',
    '冰糖',
    '茉莉',
    '苏打',
    '白桦',
    'Mia',
    'Chloe',
    'Milo',
    'Dean',
];

// 渠道里可能填成 mimo/mimo-v2.5-tts、mimo-v2.5-tts:audio 这类写法，取最后一段做模型 ID
const rawModel = String(model || '').trim();
const tier = rawModel.toLowerCase().split(/[\/:]/).pop();
const modelId = MIMO_MODELS.includes(tier)
    ? tier
    : 'mimo-v2.5-tts';

const isVoiceDesign = modelId === 'mimo-v2.5-tts-voicedesign';
const isVoiceClone = modelId === 'mimo-v2.5-tts-voiceclone';

// 渠道地址可能已经带 /v1，先统一去掉结尾斜杠再拼 /chat/completions
const origin = String(baseUrl || '').trim().replace(/\/+$/, '') || DEFAULT_BASE;
const endpoint = /\/v1$/.test(origin)
    ? origin + '/chat/completions'
    : origin + '/v1/chat/completions';

/**
 * 文本清洗：
 *   1. 统一换行并去掉首尾空白；
 *   2. 音频用途用不到 Markdown 包装，去掉行内代码与粗体标记；
 *   3. MiMo 的风格标记支持括号与方括号，这里原样保留。
 */
const normalizeText = (input) => {
    let text = String(input || '').replace(/\r\n/g, '\n').trim();
    if (!text) {
        return '';
    }

    text = text.replace(/${"`"}+/g, '');
    text = text.replace(/\*\*([^*\n]+)\*\*/g, '$1');

    return text;
};

const speechText = normalizeText(prompt);
const styleText = normalizeText(instructions);

// 速度只能靠风格指令表达，MiMo 没有 speed 字段
const parsedSpeed = Number.parseFloat(String(speed ?? ''));
const speedHint = (() => {
    if (!Number.isFinite(parsedSpeed)) {
        return '';
    }
    if (parsedSpeed <= 0.8) {
        return '语速放慢一些，吐字清晰、节奏舒缓。';
    }
    if (parsedSpeed >= 1.25) {
        return '语速稍快一些，但吐字仍然清晰。';
    }
    return '';
})();

// 风格指令合并：环境配的风格要求 + 语速提示，默认用中文句号收尾，避免两句挤在一起
const styleParts = [styleText, speedHint].filter((item) => Boolean(item));
const styleInstruction = styleParts
    .map((item) => (/[。！？.!?]$/.test(item) ? item : item + '。'))
    .join('');

// 输出格式：官方支持 wav / mp3 / pcm16，画布里的其他格式回退 wav
const rawFormat = String(format || 'wav').trim().toLowerCase();
const FORMAT_MAP = {
    wav: 'wav',
    mp3: 'mp3',
    mpeg: 'mp3',
    pcm: 'pcm16',
    pcm16: 'pcm16',
};
const audioFormat = FORMAT_MAP[rawFormat] || 'wav';

// 音频请求参数：按模型逐个分支组装
const audioRequest = {
    format: audioFormat,
};

const voiceParam = String(voice || '').trim();

if (isVoiceDesign) {
    // 音色设计：不支持 voice 字段，音色描述固定放在 user 消息里
    if (!styleInstruction) {
        throw new Error(
            '文本设计音色需要音色描述：请把「音色描述 + 朗读风格」填到生成设置的朗读风格里',
        );
    }
    audioRequest.optimize_text_preview = true;
} else if (isVoiceClone) {
    // 音色复刻：voice 必须是音频样本的 base64 data URL，mp3 或 wav
    const sampleSource = voiceParam || audios[0] || '';
    if (!sampleSource) {
        throw new Error(
            '音色复刻需要参考音频：请在生成设置里选择音色，或传入一段 mp3 / wav 参考音频',
        );
    }

    let dataUrl = String(sampleSource).trim();
    if (!/^data:/i.test(dataUrl)) {
        dataUrl = await utils.toDataUrl(sampleSource);
    }
    if (!/^data:audio\/(mpeg|mp3|wav|wave)/i.test(dataUrl)) {
        throw new Error('音色复刻样本仅支持 mp3 或 wav，请更换参考音频');
    }

    const base64Part = dataUrl.slice(dataUrl.indexOf(',') + 1);
    if (base64Part.length > 10 * 1024 * 1024) {
        throw new Error('音色复刻样本过大：base64 编码后需不超过 10MB');
    }

    audioRequest.voice = dataUrl;
} else {
    // 预置音色：voice 为空时用官方默认音色，未收录的名字直接交给上游判定
    const presetVoice = PRESET_VOICES.find(
        (item) => item.toLowerCase() === voiceParam.toLowerCase(),
    );
    if (!voiceParam) {
        audioRequest.voice = 'mimo_default';
    } else if (presetVoice) {
        audioRequest.voice = presetVoice;
    } else if (/^[A-Za-z\u4e00-\u9fff_\-]{1,24}$/.test(voiceParam)) {
        audioRequest.voice = voiceParam;
    } else {
        throw new Error(
            '音色格式不可用：预置音色请填 mimo_default / 冰糖 / 茉莉 / 苏打 / 白桦 / Mia / Chloe / Milo / Dean，'
            + '自定义音色请直接填音色 ID，当前填的是：'
            + voiceParam,
        );
    }
}

// 消息列表：user 放风格指令 / 音色描述，assistant 放要合成的目标文本
const messages = [];

if (styleInstruction) {
    messages.push({
        role: 'user',
        content: styleInstruction,
    });
} else if (isVoiceClone) {
    // 复刻模式没有风格指令时，官方示例仍保留一条空 user 消息
    messages.push({
        role: 'user',
        content: '',
    });
}

if (speechText) {
    messages.push({
        role: 'assistant',
        content: speechText,
    });
} else if (!isVoiceDesign) {
    throw new Error('朗读文本为空，请先在提示词中输入要合成的文字');
}

// 请求体：按字段逐个赋值，避免把 undefined 发出去
const requestBody = {
    model: modelId,
    messages,
    audio: audioRequest,
    stream: false,
};

const response = await utils.request({
    method: 'post',
    url: endpoint,
    headers: {
        // 官方支持 Bearer 与 api-key 两种头，同时带上更稳
        Authorization: 'Bearer ' + apiKey,
        'api-key': apiKey,
        'Content-Type': 'application/json',
    },
    data: requestBody,
    timeout: 120000,
});

// 兼容两种返回：解析后的 JSON 对象，或原始文本
let payload = response;
if (typeof response === 'string') {
    try {
        payload = JSON.parse(response);
    } catch (error) {
        payload = null;
    }
}

if (!payload || typeof payload !== 'object') {
    throw new Error('MiMo 返回内容无法解析，请检查渠道地址是否为 /v1 接口');
}

const errorMessage = payload.error?.message || payload.message;
if (errorMessage && !payload.choices) {
    throw new Error('MiMo 合成失败：' + errorMessage);
}

const audioData = payload.choices?.[0]?.message?.audio?.data;
if (!audioData) {
    throw new Error('MiMo 响应中没有 audio.data，请确认模型与用途设置为音频');
}

// base64 解码：两端都有 atob，没有时退回 Uint8Array 手工解码
const binary = (() => {
    if (typeof atob === 'function') {
        return atob(audioData);
    }
    const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const clean = audioData.replace(/[^A-Za-z0-9+/]/g, '');
    const bytes = [];
    let buffer = 0;
    let bits = 0;
    for (let index = 0; index < clean.length; index += 1) {
        buffer = (buffer << 6) | ALPHABET.indexOf(clean[index]);
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            bytes.push((buffer >> bits) & 0xff);
        }
    }
    return String.fromCharCode.apply(null, bytes);
})();

const bytes = new Uint8Array(binary.length);
for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
}

// pcm16 只有裸字节，补一个 44 字节 WAV 头才能被画布直接播放
if (audioFormat === 'pcm16') {
    const SAMPLE_RATE = 24000;
    const CHANNELS = 1;
    const BITS = 16;
    const dataLength = bytes.length;
    const buffer = new ArrayBuffer(44 + dataLength);
    const view = new DataView(buffer);
    const writeAscii = (offset, text) => {
        for (let index = 0; index < text.length; index += 1) {
            view.setUint8(offset + index, text.charCodeAt(index));
        }
    };

    writeAscii(0, 'RIFF');
    view.setUint32(4, 36 + dataLength, true);
    writeAscii(8, 'WAVE');
    writeAscii(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, CHANNELS, true);
    view.setUint32(24, SAMPLE_RATE, true);
    view.setUint32(28, SAMPLE_RATE * CHANNELS * (BITS / 8), true);
    view.setUint16(32, CHANNELS * (BITS / 8), true);
    view.setUint16(34, BITS, true);
    writeAscii(36, 'data');
    view.setUint32(40, dataLength, true);
    new Uint8Array(buffer, 44).set(bytes);

    return new Blob([buffer], { type: 'audio/wav' });
}

const MIME = {
    wav: 'audio/wav',
    mp3: 'audio/mpeg',
};

return new Blob([bytes], { type: MIME[audioFormat] || 'audio/wav' });`),
};
