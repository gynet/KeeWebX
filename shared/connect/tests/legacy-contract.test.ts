import { expect, test } from 'bun:test';
import {
    ConnectProtocol, ProtocolError, ProtocolErrorCode,
    type ProtocolRequest, type ProtocolResponse
} from '../src/legacy';

const runtime = { getVersion: () => '1.0.5', getMessage: (key: string) => key };

test('the legacy SDK can exchange App envelopes without extension APIs', async () => {
    const protocol = new ConnectProtocol({
        async request(request: ProtocolRequest): Promise<ProtocolResponse> {
            expect(request.action).toBe('ping');
            expect(typeof request.data).toBe('string');
            return { data: request.data };
        }
    }, runtime);
    await protocol.ping();
});

for (const errorCode of [6, '6', 'kwx-expired-handle']) {
    test(`normalizes App denial ${JSON.stringify(errorCode)} to a client error code`, async () => {
        const protocol = new ConnectProtocol({
            async request() { return { error: 'Denied', errorCode }; }
        }, runtime);
        const result = protocol.ping();
        await expect(result).rejects.toBeInstanceOf(ProtocolError);
        const code = errorCode === 'kwx-expired-handle' ? errorCode : ProtocolErrorCode.UserRejected;
        await expect(result).rejects.toMatchObject({ code });
    });
}

test('zero preserves the App’s uncoded error behavior', async () => {
    const protocol = new ConnectProtocol({
        async request() { return { error: 'Client not connected: test', errorCode: 0 }; }
    }, runtime);
    const result = protocol.ping();
    await expect(result).rejects.toThrow('errorAppReturnedError: Client not connected: test');
    await expect(result).rejects.not.toBeInstanceOf(ProtocolError);
});
