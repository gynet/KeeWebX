declare const __FILL_HOST__: string;
export const host = __FILL_HOST__;
export const popupUrl = host + '/connect/fill.html';
export const lifetime = 150_000;
export const ready = 'keewebx/site/1/ready';
export const attach = 'keewebx/site/1/attach';
export const accepted = 'keewebx/site/1/accepted';

export function validDeadline(until: unknown): until is number {
    const now = Date.now();
    return typeof until === 'number' && Number.isSafeInteger(until) && until > now && until <= now + lifetime;
}

// Fixed codes on the private form port only. Never pass field values, page
// URLs, DOM details or exception strings back as a diagnostic.
export type FormIssue = 'no-form' | 'form-filled' | 'form-multiple' | 'form-covered' |
    'form-destination' | 'form-method' | 'form-purpose';
