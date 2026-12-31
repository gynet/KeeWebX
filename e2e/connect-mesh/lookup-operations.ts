import { queryProtocol } from '../../shared/connect/src/mesh/lookup-client';
import type { PairTransport } from '../../shared/p2p/src/transport';

// Inspect only the signed operation name, never the request payload or any credential.
export function lookupOperations(transport: PairTransport) {
    const operations: string[] = [];
    const open = transport.open;
    transport.open = (...args) => {
        const port = open(...args);
        const send = port.send;
        port.send = (frame, bytes, authorize) => {
            if (frame[0] === 'data' && frame[3] === queryProtocol) operations.push(frame[4]);
            return send(frame, bytes, authorize);
        };
        return port;
    };
    return operations;
}
