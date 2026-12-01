let address: string | undefined;
let syncEnabled = false;
const listeners = new Set<() => void>();

export const cloudServerAddress = () => address;
export const isCloudSyncEnabled = () => syncEnabled;

export function setCloudServerAddress(value: string) { address = value; }

export function onCloudSyncChange(listener: () => void) { listeners.add(listener); }

export function setCloudUsageSyncEnabled(enabled: boolean) {
    if (syncEnabled === enabled) return;
    syncEnabled = enabled;
    for (const listener of listeners) listener();
}
