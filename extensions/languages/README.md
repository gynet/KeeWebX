# Languages

Choose **Settings → Appearance → Language** or **Extensions → Installed → Languages**.
Both selectors use the same preference in this browser. English is the default.
**Browser language** follows your browser’s preferences in order. For example, a
browser set to Mexican Spanish uses **Español (España)** when that is the only Spanish pack.

You can switch while offline or while editing an entry. Switching updates the
interface and the document language. It leaves the contents of your vault and
unsaved draft in their original language.

Every official language has one JSON file in `packs/`. The English pack has
an empty `messages` object because the lookup keys already contain the English
text. This keeps a single copy of the source text in the app.

## Add a language

1. Copy [packs/es-ES.json](packs/es-ES.json) to a new file under `packs/`, such
   as `it-IT.json`. Set `locale` to the matching language tag and `name` to the
   language’s own name, such as `Italiano`.
2. Keep the English keys in `messages`. Translate their values, preserving the
   order of `{}` substitutions, named tokens such as `{date}`, and any
   intentional line breaks. For example, `"Save {}": "Guardar {}"` preserves
   the name supplied by the app. Use plain text.
3. Import the file in [catalog.ts](catalog.ts) and add it to `languages`.
   The same catalog supplies both selectors, the extension listing and the
   translation lookup. An exact locale match wins. The first registered
   pack for each language handles other regions. Unavailable languages and
   missing messages fall back to English.
4. Run the checks below from the repository root. Try the language in the
   entry editor and in a narrow window before submitting the pack for review.

```sh
bun test extensions/languages/tests
bun test --timeout 30000 core/ui/tests/locale.test.ts
bun run check:boundaries
bun run build
```

The [language pack contract](../../core/extension-contract/src/language-pack.ts)
defines schema and API version 1. The SDK exports `parseLanguagePack` to validate
a JSON file, including duplicate keys and placeholders. The package tests also
compare all catalogs and check their registration.

## Trust and updates

Language packs contain text for sensitive prompts, including unlock and sharing
decisions. Reviewers should verify the meaning of those prompts in addition to
running the automated checks. KeeWebX bundles reviewed packs with the app
and updates them together. The selector reads local data and needs no download.
The theme importer accepts only themes. There is no runtime language upload or
executable translation plugin.

The separately installed Connect browser client keeps its own message catalogs.
