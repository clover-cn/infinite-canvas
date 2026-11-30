export function finishStartup() {
    if (import.meta.env.MODE === "mobile-preview") return;
    const screen = document.getElementById("web-startup");
    if (screen?.dataset.state !== "loading") return;

    const intro = screen.querySelector(".startup-intro")!;
    if (getComputedStyle(intro).opacity === "0") {
        screen.remove();
        return;
    }

    screen.dataset.state = "leaving";
    screen.setAttribute("aria-hidden", "true");
    void Promise.allSettled(screen.getAnimations().map((animation) => animation.finished))
        .then(() => screen.remove());
}

export function showStartupError(message?: string) {
    if (import.meta.env.MODE === "mobile-preview") return false;
    const screen = document.getElementById("web-startup");
    if (screen?.dataset.state !== "loading") return false;
    if (message) screen.querySelector('[role="alert"]')!.textContent = message;
    screen.dataset.state = "failed";
    return true;
}
