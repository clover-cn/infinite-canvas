import type { VideoEditingAdapter } from "@infinite-canvas/shared/video-editor";

export let videoEditor: VideoEditingAdapter;

export function initializeVideoEditor(adapter: VideoEditingAdapter) {
    if (videoEditor) throw new Error("VIDEO_EDITOR_ALREADY_INITIALIZED");
    videoEditor = adapter;
}

export function hasVideoEditor() {
    return Boolean(videoEditor);
}
