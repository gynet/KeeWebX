import { invitationImage } from '@keewebx/p2p/qr-encode';

// One request per worker. No invitation state survives the view that owns it.
self.onmessage = ({ data }: MessageEvent<string>) => {
    self.postMessage(invitationImage(data));
};
