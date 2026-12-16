export const defaultAudioCloneInstructions = "保持样本声线，减少夸张表演，语气清楚，平稳，贴近真实说话。";

export const audioVoiceOptions = [
    { value: "alloy", label: "Alloy" },
    { value: "ash", label: "Ash" },
    { value: "ballad", label: "Ballad" },
];

export const audioFormatOptions = [
    { value: "mp3", label: "MP3" },
    { value: "wav", label: "WAV" },
];

export const optionalAudioFormatLabels = ["Opus", "AAC", "FLAC", "PCM"];

export function normalizeAudioVoiceValue(value?: string) {
    return value?.trim() || "";
}

export function normalizeAudioFormatValue(value: string) {
    return value?.trim() || "mp3";
}

export function normalizeAudioSpeedValue(value: string) {
    const speed = Number(value);
    if (!Number.isFinite(speed)) return "1";
    return String(Math.max(0.25, Math.min(4, Number(speed.toFixed(2)))));
}

export function audioVoiceLabel(value?: string, options = audioVoiceOptions) {
    const voice = normalizeAudioVoiceValue(value);
    if (!voice) return "";
    return options.find((item) => item.value === voice)?.label || voice;
}

export function audioFormatLabel(value: string) {
    const format = normalizeAudioFormatValue(value);
    return audioFormatOptions.find((item) => item.value === format)?.label
        || optionalAudioFormatLabels.find((label) => label.toLowerCase() === format) || format;
}

export function audioSpeedLabel(value: string) {
    return `${normalizeAudioSpeedValue(value)}x`;
}

