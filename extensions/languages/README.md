# Languages

Open **Settings → Appearance → Language** or **Extensions → Installed → Languages**.
English is the default and the only language built into the app. Pick a language
marked **Install** to download and use it in one step. A pack marked **Enable** is
already on this device. The two selectors share one preference in this browser.

Official packs are available for French, German, Italian, Simplified Chinese,
Spanish and Vietnamese. Italian has partial coverage.

**Browser language** follows browser preferences in order. For example, a
browser set to Mexican Spanish can use **Español (España)**. Explicitly choosing
this option can install a matching official pack. A disabled pack stays disabled.
Missing translations fall back to English.

## Upgrades and offline use

When upgrading from a version with built-in German, French or Spanish, open
the app online once. The app requests the previously selected translation
through the signed catalog. If it cannot download a verified copy, English
remains available and the saved choice is kept for a retry after reconnection.
A fresh English profile does not download translations on startup.

Installed languages work offline. You can switch languages while editing
without changing vault contents or the text of an unsaved draft. Removing or
disabling an explicitly selected language restores English. **Browser language**
continues to follow the remaining languages.

**Extensions → Marketplace** also offers language packs where a trusted catalog
is available. Select **Install**, then **Use language**. Under **Extensions →
Installed**, you can review each pack and turn off **Automatic updates**.
Automatic updates are on by default.

## Prepare a translation

1. Copy [the Spanish package](packs/es-ES.json) and set its unique package
   ID, version, release notes, native name and canonical locale. Use the same
   name in the manifest and its data. The language object lives in `data`.
2. Translate the values in `data.messages`. Preserve English keys, the order
   of `{}` substitutions, named tokens such as `{date}`, and intentional line
   breaks. Use plain text. For example, `"Save {}": "Guardar {}"` preserves
   the name supplied by the app.
3. Validate the reviewed file with the [SDK](../../core/extension-sdk/README.md#publish-official-language-and-theme-packs).
   Include it in the signed catalog. Keep translation files out of
   [the built-in catalog](catalog.ts). Update the reviewed release list in
   [the staging tools](../../scripts/official-release-packs.cjs) when including
   a pack in a standalone Web archive.
   If the app still references an already signed catalog, preserve the original
   file under `docs/releases/v<version>/packs/` before editing its source.
   The build and staging tool use those exact bytes for that release only.
   Sign the updated sources in the next catalog.
4. Run the checks below. Review unlock, sharing and recovery prompts for
   accuracy and try both selectors in a narrow window.

```sh
bun test extensions/languages/tests
bun test --timeout 30000 core/ui/tests/locale.test.ts core/ui/tests/official-registry.test.ts
bun run check:boundaries
bun run test:packs
```

The [language contract](../../core/extension-contract/src/language-pack.ts)
validates the nested translation object. The [official package contract](../../core/extension-contract/src/official.ts)
validates metadata and permissions. The app checks the signed catalog and exact
bytes before installation, then checks the stored proof again on each launch.
The separately installed Connect browser client keeps its own message catalogs.
