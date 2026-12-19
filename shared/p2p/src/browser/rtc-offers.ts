// Discovery can replay a minute of signaling when subscriptions change.
// Answering a retired offer occupies the only inbound slot for that peer
// and can trigger relay fallback before the live offer is even considered.
const replayWindow = 75_000;
const capacity = 256;

// Use only the numeric session ID and revision from the SDP origin. Leave
// missing or low-entropy origins to WebRTC. Never retain SDP or ICE data.
function origin(description: RTCSessionDescriptionInit | null) {
    if (description?.type !== 'offer') return;
    const match = description.sdp?.match(/^o=\S+ ([1-9]\d{5,19}) (\d{1,20}) IN /m);
    if (match) return JSON.stringify([match[1], match[2]]);
}

export interface RoomOffers {
    retired(description: RTCSessionDescriptionInit): boolean;
    answered(description: RTCSessionDescriptionInit | null): void;
    retire(): void;
}

export function createOfferHistory() {
    const recent = new Map<string, { owner: { retired: boolean }; until: number }>();
    return (room: string): RoomOffers => {
        // A local answer can be lost. Retire it only once this attempt or
        // its relay replacement actually connected to the other device.
        const owner = { retired: false };
        return {
            retire() { owner.retired = true; },
            retired(description: RTCSessionDescriptionInit) {
                const id = origin(description);
                const entry = id && recent.get(room + ':' + id);
                return !!entry && entry.owner.retired && entry.until > Date.now();
            },
            answered(description: RTCSessionDescriptionInit | null) {
                const id = origin(description);
                if (!id || owner.retired) return;
                const now = Date.now();
                const key = room + ':' + id;
                recent.delete(key);
                for (const [oldest, entry] of recent) {
                    if (entry.until > now && recent.size < capacity) break;
                    recent.delete(oldest);
                }
                recent.set(key, { owner, until: now + replayWindow });
            }
        };
    };
}
