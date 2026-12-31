import { expect, mock, test } from 'bun:test';

const panel = () => null;
const listener = () => null;
mock.module('../app/mesh/autofill', () => ({ AutofillPanel: panel }));
mock.module('../app/mesh/autofill-listener', () => ({ AutofillListener: listener }));

test('the Beta settings entry exposes only direct browser autofill and its listener', async () => {
    const settings = await import('../app/mesh/settings');
    expect(Object.keys(settings).sort()).toEqual(['AutofillListener', 'AutofillPanel']);
    expect(settings.AutofillPanel).toBe(panel);
    expect(settings.AutofillListener).toBe(listener);
});
