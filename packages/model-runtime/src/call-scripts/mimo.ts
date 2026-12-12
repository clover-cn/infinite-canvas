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
