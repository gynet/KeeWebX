import { afterEach, expect, mock, test } from 'bun:test';
import { Credentials, Kdbx } from 'kdbxweb';
import { installVaultFixtures, modelFixture } from './vault-fixture';

installVaultFixtures(() => { throw Error('Management should not read vault contents'); });
const { hasManagementAccess, managementUnavailable, rememberManagementVaults } = await import('../management');
const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
afterEach(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else Reflect.deleteProperty(globalThis, 'localStorage');
});

function storage(raw: string | null = null) {
    const state = { raw, blocked: false };
    const getItem = mock(() => {
        if (state.blocked) throw Error('Storage unavailable');
        return state.raw;
    });
    const setItem = mock((_key: string, value: string) => { state.raw = value; });
    Object.defineProperty(globalThis, 'localStorage', { value: { getItem, setItem }, configurable: true });
    return { state, getItem, setItem };
}

function vault(id = 'personal') {
    const fixture = modelFixture(id);
    fixture.file.db = Kdbx.create(new Credentials(null), 'Personal');
    return fixture;
}

test('a failed read recovers on the same model and still requires the remembered vault root', () => {
    const { state, getItem, setItem } = storage();
    const original = vault();
    rememberManagementVaults(original.model, true);
    const { model, files } = vault();
    state.blocked = true;
    expect(managementUnavailable(model)).toBe(false);
    expect(hasManagementAccess(model)).toBe(false);
    expect(managementUnavailable(model)).toBe(true);
    expect(getItem).toHaveBeenCalledTimes(2);
    state.blocked = false;
    // An unrelated import reused the same local ID and display name.
    expect(hasManagementAccess(model)).toBe(false);
    expect(managementUnavailable(model)).toBe(false);
    rememberManagementVaults(model, true);
    files.length = 0;
    expect(hasManagementAccess(model)).toBe(false);
    files.push(original.file);
    expect(hasManagementAccess(model)).toBe(true);
    expect(getItem).toHaveBeenCalledTimes(3);
    expect(setItem).toHaveBeenCalledTimes(1);
});

test('legacy recovery only trusts slots known before the first read failed', () => {
    const { state } = storage();
    const { model, file, files, fileInfos } = vault();
    files.length = 0;
    state.blocked = true;
    rememberManagementVaults(model, false);
    const other = vault('other');
    files.push(other.file);
    fileInfos.push(other.info);
    state.blocked = false;
    rememberManagementVaults(model, true);
    expect(hasManagementAccess(model)).toBe(false);
    expect(state.raw).toBe(JSON.stringify([[file.id, null]]));
    files.push(file);
    expect(hasManagementAccess(model)).toBe(true);
});

test('an unlocked legacy slot cannot be replaced while the first read is pending', () => {
    const { state } = storage();
    const { model, file, files } = vault();
    state.blocked = true;
    expect(hasManagementAccess(model)).toBe(false);
    files[0] = vault().file;
    state.blocked = false;
    expect(hasManagementAccess(model)).toBe(false);
    files[0] = file;
    expect(hasManagementAccess(model)).toBe(true);
});

test('malformed records stay closed and untouched until repaired', () => {
    for (const invalid of ['{', 'false', '[["personal","bad"]]', '[["personal",null],["personal",null]]']) {
        const { state, setItem } = storage(invalid);
        const { model } = vault();
        expect(hasManagementAccess(model)).toBe(false);
        rememberManagementVaults(model, true);
        expect(managementUnavailable(model)).toBe(true);
        expect(setItem).not.toHaveBeenCalled();
        state.raw = JSON.stringify([['personal', null]]);
        expect(hasManagementAccess(model)).toBe(true);
        expect(managementUnavailable(model)).toBe(false);
    }
});

test('a blank profile distinguishes unavailable storage from a locked vault and recovers without a reload', () => {
    const { state, getItem, setItem } = storage();
    const { model, fileInfos, files } = modelFixture();
    files.length = fileInfos.length = 0;
    state.blocked = true;
    expect(hasManagementAccess(model)).toBe(false);
    expect(managementUnavailable(model)).toBe(true);
    expect(getItem).toHaveBeenCalledTimes(1);
    state.blocked = false;
    expect(hasManagementAccess(model)).toBe(true);
    expect(managementUnavailable(model)).toBe(false);
    expect(setItem).not.toHaveBeenCalled();
});
