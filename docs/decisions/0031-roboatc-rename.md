[简体中文](./0031-roboatc-rename.zh-CN.md) | **English**

# ADR-0031: Rename project from GHPaths to RoboATC

Date: 2026-12-31 · Status: Accepted

## Context

The project started as `GHPaths` (repository `the-crazy-paths`) when its scope was mainly multi-robot path visualization and playback. Its scope has expanded into a full Air-Traffic-Control (ATC) radar-style live dispatch and show-control console for multi-robot FRC stage performances (stage zone enforcement, pre-show perimeter checks, conflict prediction and yielding, button-board intervention, wired multi-station monitoring, and global E-Stop).

The user finalized the new product name **`RoboATC`** and requested renaming all active code, packages, packaging metadata, documentation, repository name, and local directories while leaving historical records untouched.

## Decision

Adopt **`RoboATC`** as the canonical name across all active artifacts:

| Surface | Previous | Current (`RoboATC`) | Compatibility / Notes |
|---|---|---|---|
| Product display name | `GHPaths` | **`RoboATC`** | All active UI strings (10 locales), native menus, READMEs, and living docs |
| GitHub repository | `LYT259/the-crazy-paths` (old `ghpaths`) | **`LYT259/RoboATC`** | GitHub redirects old repo URLs |
| npm root & workspaces | `ghpaths` / `@ghpaths/*` | **`roboatc`** / **`@roboatc/*`** | `package.json`, workspace imports, `package-lock.json` |
| Tauri app / bundle ID / crate | `GHPaths.app` / `org.gh-frc.ghpaths` / `ghpaths-console` (`ghpaths_console_lib`) | **`RoboATC.app`** / **`org.roboatc.console`** / **`roboatc-console`** (`roboatc_console_lib`) | `tauri.conf.json`, `Cargo.toml`, `Cargo.lock`, `Info.plist` (`_roboatc._tcp`) |
| Tauri sidecars & temp logs | `ghpaths-sim.cjs` / `ghpaths-multids.cjs` / `/tmp/ghpaths` | **`roboatc-sim.cjs`** / **`roboatc-multids.cjs`** / `/tmp/roboatc` | `prepare-sidecars.mjs`, `make-release.mjs`, `lib.rs` |
| Release artifacts & Homebrew cask | `GHPaths_*` / `packaging/homebrew/ghpaths.rb` | **`RoboATC_*`** / **`packaging/homebrew/roboatc.rb`** | Updater key pub file renamed to `.tauri/roboatc-updater.key.pub` (same key material; release script falls back to legacy local private key name if needed) |
| Frontend storage keys & events | `ghpaths.*` / `ghpaths:*` | **`roboatc.*`** / **`roboatc:*`** | `appStorage.ts` migrates legacy `ghpaths.*` entries to `roboatc.*` without overwriting existing `roboatc.*` keys |
| Show bundle format tag | `type: 'ghpaths-show-bundle'` | **`type: 'roboatc-show-bundle'`** | Import accepts both `'roboatc-show-bundle'` and legacy `'ghpaths-show-bundle'` |
| NT4 topic prefix | `/ghpaths/...` | **`/roboatc/...`** | Updated together across console, `nt-link`, `show-protocol`, `sim/`, and `robot/` |
| Robot Gradle project & Java package | `robot/ghpaths-robot` / `frc.ghpaths` | **`robot/roboatc-robot`** / **`frc.roboatc`** | Verified with GradleRIO compile + JUnit tests |
| Updater test env override | `GH_UPDATER_ENDPOINT_OVERRIDE` | **`ROBOATC_UPDATER_ENDPOINT_OVERRIDE`** | `lib.rs` still falls back to `GH_UPDATER_ENDPOINT_OVERRIDE` |

### Preserved History (Untouched)

- Historical ADRs (`docs/decisions/0001`–`0030`) keep their original text unchanged.
- Historical plans (`docs/superpowers/plans/2026-11-13-local-agent-board.md`), already-published `CHANGELOG` sections, historical local engineering logs, and `.private-history/` archives remain untouched.
- `.gitignore` retains all historical private-document ignore patterns alongside the new `RoboATC_红皮书*.md` rules.

## Consequences

- Existing users upgrading from `org.gh-frc.ghpaths` to `org.roboatc.console` have a new macOS Application Support directory and will grant macOS Local Network permission once for `RoboATC.app`; in-app localStorage/Tauri-store keys and legacy show bundles migrate or load transparently.
- Any real robot running older `frc.ghpaths` code must be updated to `frc.roboatc` so NT4 `/roboatc/...` topics match the console.
