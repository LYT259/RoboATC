[简体中文](./RELEASE.zh-CN.md) | **English**

# RoboATC Release & Install (ADR-0007 v2: free distribution, three channels)

> For show-day machines and borrowed Macs. The Releases page always carries: the installer (dmg) + `latest.json` + this three-channel guide.

> **Revised 2026-08-30**: from 0.2.0 on, artifacts are **universal** (Apple Silicon + Intel in one dmg); the update manifest's platform key is `darwin-universal`. Install steps below are unchanged.

## Channel 1: browser download (primary, ~1 minute)

1. Open the Releases page and download `RoboATC_<version>_universal.dmg`;
2. Double-click the dmg and drag RoboATC into Applications;
3. First launch: macOS warns "cannot verify developer" (expected for un-notarized free apps) —
   **System Settings → Privacy & Security → Open Anyway** (password/Face ID, one time only);
4. On first run, grant the **Local Network** permission when prompted (in-app dialog, no Settings trip needed).

> Optional verification: `shasum -a 256 RoboATC_*.dmg` against SHA256SUMS on the Release page.

## Channel 2: one-line terminal install (zero dialogs)

```bash
curl -L https://github.com/LYT259/RoboATC/releases/latest/download/RoboATC_universal.dmg -o /tmp/roboatc.dmg \
  && hdiutil attach /tmp/roboatc.dmg -nobrowse -quiet \
  && cp -R "/Volumes/RoboATC/RoboATC.app" /Applications/ \
  && hdiutil detach "/Volumes/RoboATC" -quiet \
  && xattr -dr com.apple.quarantine /Applications/RoboATC.app
```

The last line removes the quarantine attribute, skipping the "Open Anyway" ritual (**only for downloads you trust**).

## Channel 3: Homebrew (once the tap exists; zero dialogs, one-command upgrades)

```bash
brew tap lyt259/roboatc https://github.com/LYT259/homebrew-roboatc
brew install --cask roboatc
brew upgrade --cask roboatc   # upgrade
```

> The tap repo and Cask live in `packaging/homebrew/roboatc.rb` (template ready; push once the tap repo is created).

## In-app update (day-to-day upgrades after installing, no re-approval)

The app checks silently at startup; or Settings (⌘,) → App update → Check for Updates.
When a new version is found → download and install (signature-verified, auto-restarts when done).
Offline check failures never block usage. **Update channels** (Settings → App update):
**Stable** = official releases (default); **Beta** = rolling builds from the `beta` branch —
switching checks, downloads and installs immediately (restart is blocked while a show is
armed/running; the install still lands on disk and applies on next launch).

## Release procedure (maintainer)

```bash
npm run release -- <version>          # stable: build + sign + latest.json/SHA256SUMS → dist/release/
npm run release -- <version> beta     # beta: evergreen asset names, latest.json url → /releases/download/beta/
```

Stable: tag `v<version>` → create the Release → upload everything in dist/release/
(`latest.json` under its **fixed name** — the "latest" endpoint resolves it automatically) → paste this guide.
Beta: evergreen tag `beta` on the beta-branch head, mark as **prerelease**, upload the four
artifacts with `--clobber` on every rolling build. Version must be **greater than the current
stable AND the previous beta build** (semver: `0.2.1-pre.2 > 0.2.1-pre > 0.2.0` — pre-release
suffixes sort *below* their release).

- Signing: update packages use `.tauri/roboatc-updater.key` (**the private key never enters the repo**; the public key is in tauri.conf);
- Checklist: `npm run regression` all green before releasing; re-check season field-asset terms before a public release (ADR-0008).
