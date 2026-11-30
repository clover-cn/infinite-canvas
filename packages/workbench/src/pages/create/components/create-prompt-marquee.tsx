import { Pause, Play } from "lucide-react";
import { useState } from "react";

import "./create-prompt-marquee.css";

const promptRows = [
    [
        "画一张赛博朋克城市夜景海报，霓虹灯与雨后街道",
        "生成一个 10 秒的产品展示短片，镜头缓慢推进",
        "为我的咖啡品牌设计一套视觉方案，先出 4 张方向图",
    ],
    [
        "设计一张极简风格的音乐节海报，大面积留白",
        "写一段温暖自然的中文旁白，介绍一杯手冲咖啡",
        "规划一个三幕短片的故事大纲和分镜清单",
    ],
];

export function CreatePromptMarquee({ onSelect }: { onSelect: (prompt: string) => void }) {
    const [paused, setPaused] = useState(false);
    const pauseLabel = paused ? "继续滚动提示词" : "暂停滚动提示词";

    return (
        <div className="create-prompt-marquee mt-5 flex w-full max-w-[900px] shrink-0 items-center gap-2 sm:mt-6" role="group" aria-label="内置提示词" data-paused={paused || undefined}>
            <div className="grid min-w-0 flex-1 gap-1 sm:gap-1.5">
                {promptRows.map((prompts) => (
                    <div key={prompts[0]} className="create-prompt-lane">
                        <div className="create-prompt-track flex w-max">
                            {[false, true].map((duplicate) => (
                                <div key={Number(duplicate)} aria-hidden={duplicate || undefined}
                                    className={`create-prompt-sequence flex shrink-0 items-center gap-2 py-1 pr-2${duplicate ? " create-prompt-copy" : ""}`}>
                                    {prompts.map((prompt) => (
                                        <button key={prompt} type="button" tabIndex={duplicate ? -1 : undefined}
                                            aria-label={`填入提示词：${prompt}`} onClick={() => onSelect(prompt)}
                                            onMouseDown={duplicate ? (event) => event.preventDefault() : undefined}
                                            className="shrink-0 whitespace-nowrap rounded-full border border-border/70 bg-card px-3 py-1.5 text-sm text-muted-foreground shadow-xs transition-colors hover:border-foreground/20 hover:text-foreground focus-visible:border-ring focus-visible:text-foreground">
                                            {prompt}
                                        </button>
                                    ))}
                                </div>
                            ))}
                        </div>
                    </div>
                ))}
            </div>
            <button type="button" onClick={() => setPaused((value) => !value)} aria-label={pauseLabel} title={pauseLabel}
                className="grid size-7 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground motion-reduce:hidden sm:size-8">
                {paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
            </button>
        </div>
    );
}
