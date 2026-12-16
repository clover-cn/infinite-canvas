import { stunAddress } from "@infinite-canvas/shared/peer";

export function peerOptions() {
    return { stun: stunAddress(process.env.CLOUD_SYNC_STUN_URL) };
}
