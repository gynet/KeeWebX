// Synthetic lab only. The installer binds both HTTPS origins including the port.
// Do not turn these constants into untrusted query parameters or a wildcard.
declare const __CONNECT_LAB_LOGIN__: string;
declare const __CONNECT_LAB_COMPANION__: string;
export const login = __CONNECT_LAB_LOGIN__;
export const companion = __CONNECT_LAB_COMPANION__;
export const timeoutMs = 45_000;
export const ready = 'kwx-lab/2/ready';
export const attach = 'kwx-lab/2/attach';
export const accepted = 'kwx-lab/2/accepted';
export const cancel = 'kwx-lab/2/cancel';
