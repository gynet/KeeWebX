# KeeWebX UI kit

The Default theme uses the operating system appearance until someone chooses a palette. Keep existing theme IDs and user preferences stable when extending the kit.

## Palette and layout

- Edit the Default colors in the themes package. Run `bun run theme:css` to regenerate the first-paint CSS and manifest colors. The runtime palette controller uses the same source.
- Use the semantic properties from `src/tokens.css`. Surfaces use `--kx-bg`, `--kx-side` and `--kx-sub`. Pair `--kx-acc` with `--kx-acc-text` for primary buttons. Use `--kx-sel` for selection and keep a visible keyboard focus indicator.
- Use the font scale and spacing tokens. Keep interactive targets at least `--kx-hit` tall on phones. Shrink or wrap labels before shrinking the target. Use the panel width for local breakpoints so controls also fit next to a resizable sidebar.

## Components

Import `Card`, `ActionRow`, `IconTile`, `SettingsPage` and `SelectControl` from `ui-kit/components`. The app loads the shared styles once. Pass translated text, callbacks and state from the feature.

```tsx
<Card>
    <ActionRow icon="puzzle-piece" label={title} meta={version} detail={description} onClick={onOpen} />
</Card>
```

- Give icon-only buttons an accessible name. Decorative tiles and glyphs are hidden from assistive technology.
- Make the native button or label fill the visible action. Keep decorative layers out of hit testing and avoid invisible overlays and coordinate offsets.
- Use `SettingsPage` for settings and extension screens. Its header and optional tabs occupy a separate row. Use `scrollRef` for the content pane and let the browser reveal controls with `scrollIntoView`.
- Wrap `SelectControl` in a label or associate it with one by ID. It renders a native single-select picker. Keep the option values and handlers in the calling feature.
- For tabs, use `SegmentedTabs` from `ui-kit/segmented-tabs`. Provide one enabled active tab and a unique prefix. Link each panel to its tab using `{prefix}-panel-{id}` and `{prefix}-tab-{id}`. The caller decides which panels remain mounted.
- Use `.pill`, `.round`, `.input` and `.kx-switch` for the corresponding native controls. Preserve keyboard access, reduced motion and forced colors.
- Reserve `.kx-glass` for small, sparse surfaces. Set `--kx-glass-tint` for a subtle tint. The material falls back to a solid surface for reduced transparency and high contrast.

## Icons

The vault registry defines persisted IDs. Keep their order stable. Map the name in `icon-map.ts` and add a reusable outline path or a static regular-weight SVG import to `icon-assets.ts`. The picker uses `EntryIcon`. Sidebar rows use `NavigationIcon`. A supplied custom image takes precedence. Keep display names independent of icon selection.

## Verification

For touch navigation, use `tapVisibleCenter` in `e2e/core/touch-target.ts` after scrolling or resizing. Check the resulting action and any setting that must stay unchanged. A locator click can scroll a clipped button into view before activating it. Run the `@mesh-issuer` cases in ordinary and installed modes. On an iPhone also test Back and confirmation separately after scrolling the QR view in a home-screen launch.

Run `bun test ./scripts/tests` and `bun run build`. The Playwright suites in `e2e/core/next-design-system.spec.ts`, `next-theme.spec.ts` and `next-group-appearance.spec.ts` check responsive surfaces, alternate palettes and the actual rendered SVGs. Inspect a narrow phone and a desktop in both light and dark mode when changing layout.
