# App core CI

The `e2e-new-interface-core` job runs `core/next-*.spec.ts` in Chromium and Firefox
against one production build. The `e2e-classic-upgrade` job checks the offline
shell and verifies an in-place upgrade from the pinned Classic release.

Run either project after building:

```bash
bunx playwright test --config e2e/core-ci.playwright.config.ts --project=new-chromium
```

Omit `--project` to run both browsers. The static server owns port 8112 (override with
`KEEWEBX_E2E_PORT`); an occupied port fails rather than reusing an unknown server.
The runner is headless, uses one worker and zero retries, and never opens a report.
CI uploads HTML and JSON results from `playwright-report/core-ci/` plus failure
traces, videos, and screenshots from `e2e/test-results-core-ci/`, even on failure.

Firefox discovers the same tests. Individual tests explain exclusions for native
clipboard permissions, CDP touch injection, and CDP virtual authenticators; these
cases execute in Chromium. Missing build assets and unsuccessful actions must
fail, rather than becoming dynamic skips. Product regressions remain failing
until their implementation is fixed; do not add failure-based exclusions.

## Firefox to mobile WebKit

To repeat the first-sync test across engines, install Firefox and WebKit and use the
same build as core CI. The test changes the original vault while the downloaded
copy awaits unlock, then checks edits in both directions.

```bash
bunx playwright test --config e2e/sync-webkit.playwright.config.ts
```

Discovery stays in memory. The test starts a local STUN responder on an ephemeral
UDP port at `127.0.0.1` so the browsers can connect even when mDNS is unavailable.
The temporary Firefox profile allows loopback ICE candidates. Both browsers keep
host address masking enabled and exchange encrypted KDBX files over real WebRTC.
Mobile WebKit emulation does not cover physical iPhone or iPad behavior.

Use `--project=firefox-to-mobile-webkit --grep @pair-retry` to drop separate
ICE candidates while delivering offers and answers. Both browsers must show
matching codes on the original invitation and complete pairing after approval.
The comparison check allows the direct attempt and one retry with candidates
bundled into the offer and answer. A reported pairing failure ends the check
immediately.

Use `--project=firefox-to-mobile-webkit --grep @member-sync` to run just the
two-recipient case. A third browser context owns the network and the test
vault. Once both recipients have the vault, the owner closes and stays offline.
The Firefox and WebKit recipients exchange edits in both directions, catch up
after a disconnect, merge independent edits, and retain both conflict copies
after reviewing simultaneous changes to the same field. No Headless node runs
in this test.

Use `--project=mobile-webkit-presence` with the same config to check saved
Headless rows after a page resumes, a vault unlocks or IndexedDB closes.
These tests use synthetic pairings and the browser's own storage.

Use `--project=webkit-mesh-cleanup` to pair isolated WebKit profiles with the
local STUN responder. The tests download and reopen a withdrawn copy, verify
that sharing again requires a fresh import, and check that dissolving the
network preserves the owner's original vault.
