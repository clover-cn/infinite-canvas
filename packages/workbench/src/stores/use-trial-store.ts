import { create } from "zustand";
import type { ModelChannel } from "@infinite-canvas/shared/channels";
import { trialChannel, type TrialBalance, type TrialPool } from "@infinite-canvas/shared/trial";

type TrialState = { account?: string; balance?: TrialBalance; channels: ModelChannel[]; error?: string };
export const useTrialStore = create<TrialState>(() => ({ channels: [] }));
let catalogRevision = 0;
let balanceRevision = 0;

export async function refreshTrial(account = useTrialStore.getState().account, balanceOnly = false, requestId?: string) {
    if (!account) return;
    const revision = balanceOnly ? undefined : ++catalogRevision;
    const balanceId = ++balanceRevision;
    const current = () => useTrialStore.getState().account === account;
    try {
        const { trialInfo } = await import("@workbench/services/storage/lan-sync");
        if (!current()) return;
        const [balance, pools] = await Promise.all([
            trialInfo<TrialBalance>(account, "balance", requestId),
            balanceOnly ? undefined : trialInfo<TrialPool[]>(account, "models"),
        ]);
        if (!current()) return;
        const { receipt, ...summary } = balance;
        if (balanceId === balanceRevision) useTrialStore.setState({ balance: summary, error: undefined });
        if (revision === catalogRevision && pools) {
            const channels = pools.map(pool => trialChannel({
                ...pool, models: pool.defaultModel ? [pool.defaultModel, ...pool.models.filter(m => m !== pool.defaultModel)] : pool.models,
            }));
            if (JSON.stringify(channels) !== JSON.stringify(useTrialStore.getState().channels)) useTrialStore.setState({ channels });
        }
        return receipt;
    } catch {
        if (current() && balanceId === balanceRevision) useTrialStore.setState({ balance: undefined, error: "暂时无法读取体验点，请稍后刷新。" });
    }
}

export function setTrialAccount(account?: string) {
    if (account === useTrialStore.getState().account) return;
    useTrialStore.setState({ account, channels: [] }, true);
    void refreshTrial(account);
}
