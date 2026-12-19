import { expect, jest, test } from 'bun:test';
import { createOfferHistory } from '../src/browser/rtc-offers';

function offer(id: number, version = 0): RTCSessionDescriptionInit {
    return { type: 'offer', sdp: `v=0\r\no=- ${id} ${version} IN IP4 0.0.0.0\r\n` };
}

test('only answered offers from a closed session of this room expire with the discovery window', () => {
    const history = createOfferHistory();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(1000);
    try {
        const original = history('a');
        const current = history('a');
        const other = history('b');
        const request = offer(12345678);
        original.answered(request);
        original.answered(offer(0));
        expect(current.retired(request)).toBe(false);
        original.retire();
        expect(current.retired(request)).toBe(true);
        expect(other.retired(request)).toBe(false);
        expect(current.retired(offer(12345678, 1))).toBe(false);
        expect(current.retired(offer(0))).toBe(false);
        expect(current.retired({ type: 'offer' })).toBe(false);
        expect(current.retired({ ...request, type: 'answer' })).toBe(false);
        clock.mockReturnValue(76_000);
        expect(current.retired(request)).toBe(false);
    } finally { clock.mockRestore(); }
});

test('the offer history evicts the least recently answered session at capacity', () => {
    const history = createOfferHistory();
    const original = history('room');
    for (let id = 100000; id < 100256; id++) original.answered(offer(id));
    original.answered(offer(100000));
    original.answered(offer(100256));
    original.retire();
    const current = history('room');
    expect(current.retired(offer(100000))).toBe(true);
    expect(current.retired(offer(100001))).toBe(false);
    expect(current.retired(offer(100256))).toBe(true);
});
