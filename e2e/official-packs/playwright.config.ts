import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
    testDir: '.', testMatch: 'marketplace.spec.ts',
    workers: 1, retries: 0, timeout: 100_000, expect: { timeout: 12_000 },
    outputDir: '../../test-results/official-packs', reporter: 'list',
    use: { headless: true, colorScheme: 'light', screenshot: 'only-on-failure' },
    projects: [
        { name: 'chromium', use: devices['Desktop Chrome'] },
        { name: 'firefox', use: devices['Desktop Firefox'] },
        { name: 'webkit', use: { ...devices['Desktop Safari'],
            launchOptions: { executablePath: process.env.KEEWEBX_WEBKIT_EXECUTABLE } } }
    ]
});
