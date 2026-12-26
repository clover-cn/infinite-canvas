import { agreementVersion } from "@infinite-canvas/shared/legal";

const key = "infinite-canvas:mobile-agreement";

export function hasMobileConsent() {
    try { return localStorage.getItem(key) === agreementVersion; }
    catch { return false; }
}

export function setMobileConsent(accepted: boolean) {
    if (accepted) localStorage.setItem(key, agreementVersion);
    else localStorage.removeItem(key);
}
