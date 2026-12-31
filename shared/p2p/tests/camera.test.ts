import { afterEach, expect, jest, mock, test } from 'bun:test';
import qr from 'qrcode-generator';
import { readCamera } from '@keewebx/p2p/camera';

// A real QR matrix with a four-module border, presented as a synthetic frame.
function frame(text: string) {
    const code = qr(0, 'M');
    code.addData(text);
    code.make();
    const size = code.getModuleCount();
    const width = (size + 8) * 5;
    const data = new Uint8ClampedArray(width * width * 4).fill(255);
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            if (!code.isDark(y, x)) continue;
            for (let row = 0; row < 5; row++) {
                const start = (((y + 4) * 5 + row) * width + (x + 4) * 5) * 4;
                data.fill(0, start, start + 20);
            }
        }
    }
    return { width, height: width, data };
}

const originals = ['window', 'document', 'navigator'].map(key =>
    [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
afterEach(() => {
    const timers = jest.getTimerCount();
    jest.useRealTimers();
    for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
    }
    expect(timers).toBe(0);
});

function camera(...frames: string[]) {
    jest.useFakeTimers();
    const track = Object.assign(new EventTarget(), { stop: mock(() => {}) });
    const stream = { getVideoTracks: () => [track], getTracks: () => [track] };
    const getUserMedia = mock(async () => stream);
    const video = Object.assign(new EventTarget(), {
        videoWidth: 1280, videoHeight: 720, readyState: frames.length ? 2 : 0, play: mock(async () => {})
    }) as unknown as HTMLVideoElement;
    const drawImage = mock(() => {});
    const canvas = { getContext: () => ({ drawImage, getImageData: () => frame(frames.shift()!) }), width: 0 };
    const document = { hidden: false, createElement: () => canvas };
    Object.defineProperties(globalThis, {
        window: { configurable: true, value: globalThis },
        document: { configurable: true, value: document },
        navigator: { configurable: true, value: { mediaDevices: { getUserMedia } } }
    });
    return { track, video, getUserMedia, drawImage, canvas, document, control: new AbortController() };
}

test('Mesh still scans the first code, mutes the rear camera and releases all resources', async () => {
    const c = camera('mesh');
    expect(await readCamera(c.video, c.control.signal)).toBe('mesh');
    expect(c.getUserMedia).toHaveBeenCalledWith(expect.objectContaining({
        video: expect.objectContaining({ facingMode: { ideal: 'environment' } }), audio: false
    }));
    expect(c.video.muted && c.video.playsInline).toBe(true);
    expect(c.drawImage).toHaveBeenCalledWith(c.video, 280, 0, 720, 720, 0, 0, 640, 640);
    expect(c.track.stop).toHaveBeenCalledTimes(1);
    expect(c.video.srcObject).toBeNull();
    expect(c.canvas.width).toBe(0);
});

test('filtering an unrelated QR keeps the same camera until a match', async () => {
    const c = camera('wrong', 'connect');
    const accept = mock((text: string) => text === 'connect');
    const result = readCamera(c.video, c.control.signal, accept);
    await Promise.resolve();
    expect(accept).toHaveBeenCalledWith('wrong');
    expect(c.track.stop).not.toHaveBeenCalled();
    jest.advanceTimersByTime(180);
    expect(await result).toBe('connect');
    expect(c.getUserMedia).toHaveBeenCalledTimes(1);
    expect(c.track.stop).toHaveBeenCalledTimes(1);
});

test('cancelling while permission is pending stops the late stream without playing it', async () => {
    const c = camera('late');
    const result = readCamera(c.video, c.control.signal);
    c.control.abort();
    await expect(result).rejects.toThrow('canceled');
    expect(c.video.play).not.toHaveBeenCalled();
    expect(c.track.stop).toHaveBeenCalledTimes(1);
});

for (const action of ['abort', 'ended', 'timeout']) {
    test(action + ' releases an active stream and the sampling timer', async () => {
        const c = camera();
        const result = readCamera(c.video, c.control.signal);
        await Promise.resolve();
        expect(c.video.play).toHaveBeenCalledTimes(1);
        if (action === 'abort') c.control.abort();
        if (action === 'ended') c.track.dispatchEvent(new Event('ended'));
        if (action === 'timeout') jest.advanceTimersByTime(60_000);
        await expect(result).rejects.toThrow(action === 'timeout' ? 'qr' : 'camera');
        expect(c.track.stop).toHaveBeenCalledTimes(1);
        expect(c.video.srcObject).toBeNull();
    });
}
