import { serveMeshFill, type MeshFillEndpoint } from '@keewebx/connect-sdk/mesh/provider';
import { AppFillApproval, type ApprovalHost } from './approval';

/** Only an explicitly authorized Connect peer can reach the App prompt. */
export function serveAppFill(endpoint: MeshFillEndpoint, host: ApprovalHost) {
    const epoch = host.epoch();
    const approval = new AppFillApproval(host);
    return serveMeshFill({
        ...endpoint,
        current: () => endpoint.current() && host.epoch() === epoch,
        allowOrigin: origin => host.permits(endpoint.peerKey, origin),
        approve: (request, signal) => approval.decide(request, signal)
    });
}
