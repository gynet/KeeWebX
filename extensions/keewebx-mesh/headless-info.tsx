import { t } from 'app/i18n';
import { Icon } from 'ui-kit/mark';
import { IconTile } from 'ui-kit/components';

// The bundled app and the downloadable CLI ship independently. Keep the
// instructions pinned to the release that actually contains the binaries.
const repository = 'https://github.com/gynet/KeeWebX';
const headlessRelease = 'v0.5.0-beta.12';
const downloads = repository + '/releases/tag/' + headlessRelease;
const installation = repository + '/blob/' + headlessRelease + '/companions/headless/README.md';

export function HeadlessInfo() {
    return <aside class="kx-card mesh-headless-info" aria-label={t('KeeWebX Headless')}>
        <IconTile name="server" size={20} />
        <div>
            <h3>{t('KeeWebX Headless')}</h3>
            <p class="muted">{t('Turn a Mac mini or Linux NAS into an always-on backup node. It receives encrypted copies without unlocking your vaults.')}</p>
            <div class="mesh-headless-links">
                <a class="link" href={downloads} target="_blank" rel="noopener noreferrer">
                    <Icon name="download" size={16} />{t('Download Headless')}
                </a>
                <a class="link" href={installation} target="_blank" rel="noopener noreferrer">
                    {t('Setup guide')}<Icon name="external" size={14} />
                </a>
            </div>
        </div>
    </aside>;
}
