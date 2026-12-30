import { defineConfig, devices } from '@playwright/test';
import core from './core-ci.playwright.config';

// Let the temporary Firefox profile use the local STUN fixture with mDNS enabled.
export default defineConfig({
    ...core,
    projects: [{
        name: 'firefox-to-mobile-webkit',
        testMatch: ['**/next-keewebx-mesh.spec.ts', '**/next-revision-transfer.spec.ts', '**/next-network-admission.spec.ts'],
        grep: /@first-sync|@membership-transfer|@member-sync|@pair-retry/,
        metadata: { webkitReceiver: true },
        use: {
            ...devices['Desktop Firefox'],
            launchOptions: {
                firefoxUserPrefs: {
                    'media.peerconnection.ice.loopback': true
                }
            }
        }
    }, {
        name: 'webkit-mesh-cleanup',
        testMatch: '**/next-keewebx-mesh.spec.ts',
        grep: /@mesh-cleanup|@mesh-issuer/,
        use: { ...devices['Desktop Safari'] }
    }, {
        name: 'mobile-webkit-presence',
        testMatch: '**/next-mesh-presence.spec.ts',
        use: { ...devices['iPhone 13'] }
    }]
});
