import { expect, test } from 'bun:test';
import { browserLabel, deviceNames, memberAlias, memberIcon, memberKind, memberName, normalizeMemberName, presence } from '../member-state';

test('local device labels are trimmed, bounded and may be cleared', () => {
    expect(normalizeMemberName('  Office phone  ')).toBe('Office phone');
    expect(normalizeMemberName('   ')).toBe('');
    expect(normalizeMemberName('A'.repeat(80))).toBe('A'.repeat(50));
});

test('the initial name keeps the local alias and proposal distinct, including legacy pairings', () => {
    expect(deviceNames('')).toEqual({ name: '' });
    expect(deviceNames('  ', '  Study  ')).toEqual({ name: 'Study', proposedName: 'Study' });
    expect(deviceNames(' Phone ', 'Study')).toEqual({ name: 'Phone', alias: 'Phone', proposedName: 'Study' });
    expect(memberAlias({ name: 'Phone' })).toBe('Phone');
    expect(memberAlias(deviceNames('', 'Phone'))).toBe('');
    expect(memberAlias(deviceNames('Phone', 'Phone'))).toBe('Phone');
    expect(() => deviceNames('Local', 'Bad\u202ename')).toThrow();
    expect(() => deviceNames('Bad\u0000name')).toThrow();
});

test('current aliases override historical names even when cleared, without changing a receipt', () => {
    const receipt = Object.freeze({ key: 'first', name: 'Phone' });
    const other = { key: 'second', name: 'Tablet' };
    expect(memberName(receipt, [other, { key: 'first', name: 'Pocket' }])).toBe('Pocket');
    expect(memberName(receipt, [{ key: 'first', name: '' }])).toBe('');
    expect(memberName(receipt, [other])).toBe('Phone');
});

test('member labels are explicit and unknown types stay unclassified', () => {
    for (const kind of ['desktop', 'mobile', 'headless'] as const) expect(memberKind(kind)).toBe(kind);
    for (const value of [true, undefined, 'phone', {}, '']) expect(memberKind(value)).toBeUndefined();
});

test('icons reflect the device even when it changes sync state or runs desktop-mode iPadOS', () => {
    expect(memberIcon('mobile', 'tablet')).toBe('tablet');
    expect(memberIcon(undefined, 'tablet')).toBe('tablet');
    expect(memberIcon('mobile')).toBe('mobile');
    expect(memberIcon(undefined, 'desktop')).toBe('desktop');
    expect(memberIcon('desktop', 'mobile')).toBe('desktop');
    expect(memberIcon('headless', 'tablet')).toBe('server');
    expect(memberIcon()).toBe('browser');
});

test('only browser labels can be changed or cleared and malformed labels never act as a clear', () => {
    for (const current of [undefined, 'mobile', 'desktop'] as const) {
        for (const next of [undefined, 'mobile', 'desktop']) expect(browserLabel(current, next)).toBe(next);
        for (const next of ['headless', 'tablet', null, '', true, {}]) {
            expect(() => browserLabel(current, next)).toThrow('fixed peer role');
        }
    }
    for (const next of [undefined, 'mobile', 'desktop', 'headless']) {
        expect(() => browserLabel('headless', next)).toThrow('fixed peer role');
    }
});

test('only the current device session determines presence while the browser is online', () => {
    for (const status of ['online', 'connecting', 'disconnected'] as const) {
        expect(presence(true, false, status)).toBe(status);
        expect(presence(true, true, status)).toBe('offline');
        expect(presence(false, false, status)).toBe('paused');
        expect(presence(false, true, status)).toBe('paused');
    }
});
