import { Search, X } from "lucide-react";
import { Toggle } from "radix-ui";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { cn } from "@infinite-canvas/plugin-sdk/ui/utils";
import { ALL_PROMPTS_OPTION } from "@workbench/services/api/prompts";

export function FilterGroup({ label, options, selected, onChange, hideLabel = false }: {
    label: string;
    options: string[];
    selected: string[];
    onChange: (value: string) => void;
    hideLabel?: boolean;
}) {
    return (
        <div role="group" aria-label={label}>
            {!hideLabel && <div className="mb-2 text-xs font-medium text-muted-foreground">{label}</div>}
            <div className="flex flex-wrap gap-2">
                {options.map((option) => {
                    const pressed = selected.includes(option);
                    return (
                        <Toggle.Root key={option} pressed={pressed} onPressedChange={() => onChange(option)} className={cn("prompt-filter-tag", pressed && "is-active")}>
                            {option === ALL_PROMPTS_OPTION ? "全部" : option}
                        </Toggle.Root>
                    );
                })}
            </div>
        </div>
    );
}

export function PromptSearch({ value, onChange, placeholder, className }: {
    value: string;
    onChange: (value: string) => void;
    placeholder: string;
    className?: string;
}) {
    return (
        <label className={cn("prompt-search flex h-9 shrink-0 items-center gap-2 rounded-[10px] border px-3", className)}>
            <Search aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            <Input value={value} aria-label={placeholder} placeholder={placeholder} onChange={(event) => onChange(event.target.value)} />
            {value ? (
                <button
                    type="button"
                    aria-label="清空搜索"
                    className="cursor-pointer text-muted-foreground transition-colors hover:text-foreground"
                    onClick={() => onChange("")}
                >
                    <X aria-hidden className="size-3.5" />
                </button>
            ) : null}
        </label>
    );
}

export function PromptLoading({ className, small = false }: { className: string; small?: boolean }) {
    return (
        <div role="status" aria-label="加载中" className={cn("flex items-center justify-center", className)}>
            <svg aria-hidden viewBox="0 0 20 20" className={cn("fill-current text-primary", small ? "size-3.5" : "size-5")}>
                <g className="origin-center animate-spin [animation-duration:1.2s] motion-reduce:animate-none">
                    <circle cx="5" cy="5" r="4" opacity=".3" /><circle cx="15" cy="5" r="4" opacity=".5" />
                    <circle cx="15" cy="15" r="4" opacity=".7" /><circle cx="5" cy="15" r="4" />
                </g>
            </svg>
        </div>
    );
}
