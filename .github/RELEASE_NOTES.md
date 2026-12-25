## Oliviacode 2.3.9

**Malbe Free works without an API key.** Selecting or applying Malbe Free now opens a free-ready state instead of a forced "Connect Malbe Free (Kilo Gateway)" API-key prompt. The free tier is marked **Free** in the provider picker and the community add-ons list, and Settings → Providers shows it as ready with no API key needed. Kilo OAuth sign-in and `kilo_pat_...` keys remain optional and are listed as optional sign-in methods in the dialog. Existing installs are repaired automatically on startup: placeholder `public` auth is stripped from anonymous providers while real Kilo OAuth grants and `kilo_pat_...` keys are preserved. The provider dialog now resolves free-tier status before loading the integration, so a lone fallback method never auto-opens the key form, and a free provider counts as configured even with no credential. Restart the app after updating.

## Oliviacode 2.3.8

**Malbe Free model list and context limits fixed.** Builds before 2.3.8 could leave a saved `malbe-free` provider with only two model ids and no `limit` blocks, so only two models appeared and the engine fell back to 200,000 context / 32,000 output. The shipped Malbe Free template now carries all 15 Kilo Gateway free models with per-model context and output limits taken from the gateway catalog, and applying it writes each model's `limit`. Existing installs are repaired automatically on startup: missing starter models and missing limits are merged into the saved `malbe-free` provider without overwriting custom models, per-model settings, explicit limits, Kilo OAuth sign-in, or `kilo_pat_...` keys. Re-applying from an older cached add-on also merges the current shipped models and limits. Restart the app after updating.

## Oliviacode 2.3.7

**Malbe Free 401 `INVALID_TOKEN` hotfix.** Builds before 2.3.7 could leave a stored engine credential for `malbe-free` with the literal key `public`. The engine overlaid that row onto the provider as `apiKey`, so requests reached Kilo Gateway as `Authorization: Bearer public` and returned 401. Existing installs are repaired automatically on startup: the app removes only the literal `public` placeholder credential and config auth for anonymous add-ons, keeping any Kilo OAuth sign-in or `kilo_pat_...` key you connected. Pressing **Add Malbe Free** again also clears the stored credential. The release workflow now bundles engine 2.6.7. Restart the app after updating.

## Oliviacode 2.3.6

**Custom providers and the gateway are fixed at the engine boundary.** The app wrote custom providers with `package` + `settings.baseURL`, but engine 2.6.7 reads `npm` + `options.baseURL`, so those entries failed before the first request. New entries now write the engine shape, and the startup migration converts existing `package`/`settings` entries in place. Restart the app after updating. OpenAI-compatible presets, including Malbe Free, should route again.

## Oliviacode 2.3.5

**Malbe Free Gateway, sponsor slots, and the 2.3.5 release path are packaged.** Add Malbe Free in
Settings → Providers applies the Kilo Gateway free tier as a `malbe-free` provider using the
literal key `public`. Sponsor slots are in the sidebar/footer and egress-wait, with manifest
failures hidden. The release stamp and updater feed are rebuilt for 2.3.5.

A provider-agnostic, open-source desktop AI client. Nothing is preconfigured: no provider, no
endpoint in the code, no credential. You connect an account, or you don't.

### Downloads
| Platform | File |
| --- | --- |
| Windows 10/11 x64 | `Oliviacode-Setup-2.3.5.exe` |
| macOS Apple Silicon (arm64) | `Oliviacode-2.3.5-arm64.dmg` |
| macOS Intel (x64) | `Oliviacode-2.3.5-x64.dmg` |
| Linux x64 | `Oliviacode-2.3.5-x64.AppImage`, `Oliviacode-2.3.5-x64.deb`, `Oliviacode-2.3.5-x64.rpm` |

macOS and Linux packages are built by the release workflow on native runners. They are unsigned;
see the platform notes below.

### What's new

**Malbe Free Gateway**
- **Add Malbe Free** in Settings → Providers applies the Kilo Gateway free tier as a
  `malbe-free` provider using the literal key `public`.
- Default model selection prefers `malbe-free` when present and valid.
- Default: `upstage/solar-mini-4-5-free`; fallback: `kilo-auto/free`.
- **Fixes the Malbe Free resolution error:** writes the AI SDK package with its `aisdk:` prefix,
  so the model resolves instead of failing with `Unsupported package`.
- **Migrates older provider configs:** on startup, rewrites missing or bare AI SDK packages on
  OpenAI-compatible custom providers to the native package, so old configs work without
  re-adding the provider.
- **Migration covers both config files:** also rewrites `opencode.jsonc` and providers with no
  base URL or npm package, not only `opencode.json` with a base URL.
- The free tier uses the literal key `public`, is rate-limited per IP, and may train on or log
  prompts. The app labels it as a temporary beta gateway, not Malbe-hosted infrastructure.
- Direct client→Kilo keeps per-user IP limits; central GRAFT proxying sees one IP. Use direct mode
  for the 130-user beta.

**Sponsor slots**
- Sidebar/footer and egress-wait sponsor slots are included.
- Cards are static, labeled, and opt-out via the supporter/local toggle.
- Manifest failures hide the slot; no cookies or conversation data are sent.
- Ad-network integration is still design-level; this commit ships placement and docs, not a live
  network.

**Release path**
- Desktop release stamp bumped to 2.3.5.
- Update feed reads the stamped desktop version through `pack.ts`.
- Automatic update path is GitHub Releases latest/download; the release must stay non-draft and
  non-prerelease.

**Also in this build**
- Horde adapter defaults are explicit again when poll interval/timeout env vars are unset.
- GRAFT capacity and ad-revenue planning docs are updated.

### Verify before you run
- `Oliviacode-Setup-2.3.5.exe` — SHA-256 is in `SHA256SUMS.txt` after the release completes.
- `SHA256SUMS.txt` carries the SHA-256 for every artifact on this release; it is rewritten from
  GitHub's own digests once the macOS and Linux jobs finish.
- The Windows installer is unsigned. SmartScreen asks you to confirm the publisher; check the hash
  against this release before you do.
- The Kilo free tier uses the literal key `public` and is rate-limited; do not send private code
  to it without accepting that tradeoff.

### Installing this one
- 2.2.36 and newer installs can take this release through the built-in updater.
- Manual: `Oliviacode-Setup-2.3.5.exe`.
- If an update ever finishes without the app, the installer says so and names the path it could not
  find instead of leaving a shortcut that opens nothing.
- macOS builds are unsigned, so automatic updates are not enabled there; download new versions from
  this page until the app is signed and notarized.
- Linux AppImage installs can check `latest-linux.yml`; deb and rpm installs update through the
  package manager.

### Platform notes
- **macOS:** the app is not notarized. First launch: right-click the app, choose **Open**, then
  confirm. Drag it to Applications from the dmg.
- **Linux AppImage:** `chmod +x Oliviacode-2.3.5-x64.AppImage` then run it. The deb and rpm packages
  install the same app for your package manager.
- **Windows:** the installer is per-user and does not require an administrator.

### Notes
- Oliviacode is not affiliated with OpenCode. See `NOTICE.md` and `PRESETS.md`.
- The engine is bundled at build time from the tagged commit; the version shipped is listed in the
  release assets.
- Community: <https://discord.gg/kDcRCu6ek>
