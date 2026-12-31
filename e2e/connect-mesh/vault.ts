// Provider-only fixture. The disposable KDBX, its master key and all unrelated
// records stay in this origin, including during enrollment and approval.
import { Consts, Credentials, CryptoEngine, Kdbx, ProtectedValue } from '../../core/db';
import { argon2 } from '../../core/db/test/test-support/argon2';
import { hash } from '../../shared/crypto/src';

declare const __CONNECT_LAB_SINGLE_PAGE__: boolean;
const account = 'demo@example.test';

export async function openDemoVault(origin: string): Promise<Kdbx> {
    return (await openDemoSnapshot(origin)).db;
}

export async function openDemoSnapshot(origin: string) {
    const site = new URL(origin);
    if (site.protocol !== 'https:' || site.origin !== origin) throw Error('Expected HTTPS origin');

    CryptoEngine.setArgon2Impl(argon2);
    const master = ProtectedValue.fromString(crypto.randomUUID());
    const source = Kdbx.create(new Credentials(master), 'Connect lab');
    source.setKdf(Consts.KdfId.Argon2id);
    const root = source.getDefaultGroup();
    const otherPort = site.port === '8443' ? '9443' : '8443';
    // A loose host match, wildcard, or simply returning the first record
    // would select a decoy before reaching the actual login.
    for (const url of [
        'https://unrelated.example.test/',
        'https://sub.' + site.host + '/login',
        'http://' + site.host + '/login',
        'https://' + site.hostname + ':' + otherPort + '/login'
    ]) {
        const decoy = source.createEntry(root);
        decoy.fields.set('URL', url);
        decoy.fields.set('Title', 'Unrelated account');
        decoy.fields.set('UserName', 'decoy@example.test');
        decoy.fields.set('Password', ProtectedValue.fromString('unrelated-demo-password'));
    }
    const entry = source.createEntry(source.createGroup(root, 'Logins'));
    entry.fields.set('Title', 'Demo login');
    const preview = typeof __CONNECT_LAB_SINGLE_PAGE__ !== 'undefined' && __CONNECT_LAB_SINGLE_PAGE__;
    entry.fields.set('URL', origin + (preview ? '/connect/demo.html' : '/login'));
    entry.fields.set('UserName', account);
    entry.fields.set('Password', ProtectedValue.fromString('demo-only-123'));
    entry.fields.set('Private field', ProtectedValue.fromString('provider-only-demo-field'));

    // Always exercise the encrypted file reader before allowing any lookup.
    const encrypted = await source.save();
    const head = await hash(encrypted);
    return { db: await Kdbx.load(encrypted, new Credentials(master)), head };
}

export function editDemoVault(db: Kdbx): void {
    for (const entry of db.getDefaultGroup().allEntries()) {
        if (entry.fields.get('UserName') !== account) continue;
        entry.pushHistory();
        entry.fields.set('Password', ProtectedValue.fromString('changed-demo-password'));
        entry.times.update();
        return;
    }
    throw Error('Demo login missing');
}
