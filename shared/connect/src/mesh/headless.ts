// Opaque forwarding only. No KDBX or decryption APIs.
export { controlRoute, queryRoute, approvalRoute, receiveControl, serveRequest, forwardRequest,
    type Command } from './query-channel';
export { verifyFillGrant, validUntil, type FillGrant } from './delegation';
export { verifyRequest, verifyReply } from './live-request';
