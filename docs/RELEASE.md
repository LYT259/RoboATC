[简体中文](./RELEASE.zh-CN.md) | **English**

# RoboATC Release & Install (ADR-0007 v2)

For show-day machines and borrowed Macs. Each GitHub Release carries the universal `.dmg` installer, signed updater archive, `latest.json`, `SHA256SUMS.txt`, and this install guide.

Artifacts from `0.2.0` onward are **universal** (Apple Silicon + Intel in one `.dmg`), and the updater manifest platform key is `darwin-universal`. For Ubuntu Linux `.deb` and `AppImage` packaging, see [linux/setup.en.md](./linux/setup.en.md).

## Channel 1: Browser Download (Primary, ~1 Minute)

1. Open [Releases](https://github.com/LYT259/RoboATC/releases/latest) and download `RoboATC_<version>_universal.dmg`.
2. Double-click the `.dmg` and drag **RoboATC** into **Applications**.
3. First launch: macOS warns that the developer cannot be verified (expected for un-notarized free builds). Open **System Settings → Privacy & Security → Open Anyway** (once per install).
4. Grant the **Local Network** permission when prompted on first connection.

Optional checksum check: compare `shasum -a 256 RoboATC_*.dmg` against `SHA256SUMS.txt` on the Release page.

## Channel 2: One-Line Terminal Install (Zero Dialogs)

```bash
curl -L https://github.com/LYT259/RoboATC/releases/latest/download/RoboATC_universal.dmg -o /tmp/roboatc.dmg \
  && hdiutil attach /tmp/roboatc.dmg -nobrowse -quiet \
  && cp -R "/Volumes/RoboATC/RoboATC.app" /Applications/ \
  && hdiutil detach "/Volumes/RoboATC" -quiet \
  && xattr -dr com.apple.quarantine /Applications/RoboATC.app
```

The final `xattr` line removes the quarantine attribute so macOS skips the Gatekeeper dialog. Use it only for downloads you trust.

## Channel 3: Homebrew (Once Tap Repo Is Published)

```bash
brew tap lyt259/roboatc https://github.com/LYT259/homebrew-roboatc
brew install --cask roboatc
brew upgrade --cask roboatc
```

The Cask template lives in [packaging/homebrew/roboatc.rb](../packaging/homebrew/roboatc.rb) and is updated automatically during stable releases.

## In-App Updates

RoboATC checks for updates quietly on startup, or manually via **Preferences (`⌘,`) → App update → Check for Updates**. When an update is available, it downloads, verifies the minisign signature, installs, and restarts. Offline check failures never block normal use.

Two update channels are available in Preferences:
- **Stable** (default): official versioned Releases (`/releases/latest/download/latest.json`).
- **Beta**: rolling pre-release builds from the `beta` branch (`/releases/download/beta/latest.json`).

Auto-restart is blocked while a show is `armed` or `running`; the update stays staged on disk and takes effect on the next launch.

## Release Procedure (Maintainers)

```bash
npm run release -- <version>          # stable: build + sign + latest.json + SHA256SUMS → dist/release/
npm run release -- <version> beta     # beta: evergreen asset names, latest.json → /releases/download/beta/
```

- **Stable**: tag `v<version>`, create the GitHub Release, upload every file in `dist/release/` (keeping `latest.json` under its fixed filename so the `latest` endpoint resolves it), and include this guide.
- **Beta**: move the rolling `beta` tag to the `beta` branch head, mark as **prerelease**, and upload the four artifacts with `--clobber`. The version must be greater than both the current stable release and the previous beta build (semver sorts pre-release suffixes below their release: `0.2.3-pre.2 > 0.2.3-pre.1 > 0.2.2`).
- **Signing**: update archives are signed with `.tauri/roboatc-updater.key` (private key stays local and never enters git; the public key is in `apps/console/src-tauri/tauri.conf.json`).
- **Bundled sidecars**: `scripts/prepare-sidecars.mjs` bundles `roboatc-sim.cjs`, `roboatc-multids.cjs`, `roboatc-radio.cjs`, and verifies a standalone universal Node binary (no Homebrew dylib links) before signing with `codesign --deep --strict`.

## Pre-Release Verification Gate

Before tagging any release:

1. [.github/workflows/ci.yml](../.github/workflows/ci.yml) is green on the release commit (`node-and-checks` + `rust-check`, `Cargo.lock` pins `rustls >= 0.23.45`, zero Rust warnings, ADR-0021 zero-Chrome runtime check, and privacy hygiene gate).
2. Full local `npm run regression` passes (7-workspace `typecheck`, `build` with 0 chunk warnings, 14 unit check groups, robot Gradle test/compile, and 37 headless muted GUI smokes / 480 checks).
3. `npm run rehearsal -- --quick` passes all 7 stages of the 6-robot dress rehearsal with zero leaked ports.
4. On macOS, verify the built `.dmg` installs and runs a simulated show on a clean machine without Google Chrome (ADR-0021), and confirm `codesign --verify --deep --strict /Applications/RoboATC.app`.
5. Review third-party field asset terms before a public release (ADR-0008), and state clearly in the release notes which items are verified offline versus pending real-robot bench testing.
