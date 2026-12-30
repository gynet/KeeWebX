import { expect, test } from 'bun:test';
import { Credentials, Kdbx, ProtectedValue } from '../../core/db';
import { KdbxFillSource } from '../../extensions/connect/app/mesh/kdbx';
import { editDemoVault, openDemoVault } from './vault';

const origin = 'https://login.keewebx.test:8443';

test('the provider opens an encrypted KDBX4 and exposes only the matching login fields', async () => {
    const db = await openDemoVault(origin);
    expect(db.versionMajor).toBe(4);
    const encrypted = await db.save();
    await expect(Kdbx.load(encrypted.slice(0), new Credentials(ProtectedValue.fromString('wrong')))).rejects.toThrow();
    const reopened = await Kdbx.load(encrypted, db.credentials);
    const source = new KdbxFillSource(() => reopened, origin);
    const entries = [...reopened.getDefaultGroup().allEntries()];
    expect(entries).toHaveLength(5);
    const pin = source.select(origin)!;
    for (const entry of entries) {
        const url = new URL(String(entry.fields.get('URL')));
        if (url.origin !== origin) {
            expect(source.select(url.origin)).toBeUndefined();
            continue;
        }
        expect(pin.id).toEqual(entry.uuid.id);
        expect(entry.fields.get('Private field')).toBeInstanceOf(ProtectedValue);
    }
    expect(source.read(pin)).toEqual({ username: 'demo@example.test', password: 'demo-only-123' });
});

test('the lab edit invalidates the pinned KDBX record before password release', async () => {
    const db = await openDemoVault(origin);
    const source = new KdbxFillSource(() => db, origin);
    const before = source.select(origin)!;
    editDemoVault(db);
    expect(() => source.read(before)).toThrow();
    const after = source.select(origin)!;
    expect(after.revision).not.toBe(before.revision);
    expect(after.id).toBe(before.id);
    expect(after.account).toBe(before.account);
    expect(source.read(after).password).toBe('changed-demo-password');
});
