import { beforeEach, expect, test } from 'bun:test';
import { installVaultFixtures, modelFixture } from './vault-fixture';

const { access, cache, preferences } = installVaultFixtures(() => { throw Error('Unexpected vault read'); });
const { canAccessDevices } = await import('../host');

beforeEach(() => {
    access.state = 'open';
    cache.enabled = true;
    preferences.clear();
});

test('a browser can manage devices before opening a vault and after closing its last one', () => {
    const { model, file, files, fileInfos, info } = modelFixture();
    files.length = fileInfos.length = 0;
    expect(canAccessDevices(model)).toBe(true);
    fileInfos.push(info);
    expect(canAccessDevices(model)).toBe(true);
    files.push(file);
    expect(canAccessDevices(model)).toBe(true);
    file.active = false;
    expect(canAccessDevices(model)).toBe(true);
    files.length = 0;
    expect(canAccessDevices(model)).toBe(true);
    const reloaded = modelFixture();
    reloaded.files.length = 0;
    expect(canAccessDevices(reloaded.model)).toBe(true);
});

test('demo files do not change the device policy', () => {
    const { model, file, fileInfos } = modelFixture();
    fileInfos.length = 0;
    file.demo = true;
    expect(canAccessDevices(model)).toBe(true);
    cache.enabled = false;
    expect(canAccessDevices(model)).toBe(false);
});

test('device access never reads open files, saved vaults or a legacy vault binding', () => {
    const { model } = modelFixture();
    preferences.set('deviceSync.management.v1', 'invalid');
    const isolated = new Proxy(model, {
        get(target, name, receiver) {
            if (name === 'files' || name === 'fileInfos') throw Error('Unexpected vault access');
            return Reflect.get(target, name, receiver);
        }
    });
    expect(canAccessDevices(isolated)).toBe(true);
    expect(preferences.get('deviceSync.management.v1')).toBe('invalid');
});

test('device access pauses during app suspension and resumes on returning to the start screen', () => {
    const { model, files } = modelFixture();
    for (const phase of ['securing', 'recovery-required', 'closed']) {
        access.state = phase;
        expect(canAccessDevices(model)).toBe(false);
    }
    files.length = 0;
    access.state = 'open';
    expect(canAccessDevices(model)).toBe(true);
});
