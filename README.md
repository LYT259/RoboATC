[简体中文](./README.zh-CN.md) | **English**

# RoboATC

An air-traffic-control (ATC) style show-control and multi-robot dispatch console for FRC stage performances. One host computer monitors, choreographs, and coordinates up to 9 roboRIO robots on a single shared show clock, combining live pose overlays, stage zone protection, conflict prediction, media and OSC sync, radio programming, and multi-station E-Stop.

> **Current status (`beta`, v0.2.x)**: Offline simulation, multi-DS control, wired-LAN monitoring, the 5-variant mock radio flasher, localhost OSC 1.0 UDP bridging, managed simulation, robot Java build/unit tests, the 6-robot dress-rehearsal stress test, and **37 headless muted GUI smoke suites (480 checks)** pass. On real hardware, read-only roboRIO NT4 telemetry has been verified; live motor enable, Safety Ladder progression, real-stage perimeter runs, multi-robot wired LAN, physical radio flashing (Cudy TR1200 / legacy OM5P revisions), and venue QLab/lighting UDP links remain **pending bench and stage testing**. macOS (Apple Silicon and Intel, universal build) is the primary show-control platform; Ubuntu Linux setup and packaging live in [docs/linux/setup.en.md](./docs/linux/setup.en.md).

## What RoboATC Does

- **Aviation radar dispatch & lazy-loaded 2D/3D stage views**: Live control opens on an ATC radar view showing stage zones, robot headings, data blocks, planned routes, vision re-routing predictions, conflict ETA halos, and an always-visible global E-Stop dock. Switch anytime between Radar, 2D field, and 3D stage views (with meters/feet/inches grids). The 3D view renders four-zone overlays, dynamic perimeter progress, conflict alerts, and per-robot status halos on explicit non-overlapping elevation layers, and loads on demand via `React.lazy` so ~910 kB of 3D code stays off initial startup.
- **Stage four zones & dynamic perimeter Preflight gate**: Define `performance`, `interaction` (speed-capped near the audience), `safety` (outer staff ring, strictly forbidden with full-chassis OBB enforcement), and `entry-exit` (backstage wings) polygons. Before every show, active robots run a low-speed perimeter loop along the inner safety boundary (`static_check → running_loop → returning`); the Preflight gate blocks show start until every robot passes with zero zone violations.
- **Visual re-routing conflict prediction & yield state machine**: Robots running vision tasks (such as YOLO ball pickup) publish predicted paths. When two paths converge, the radar flags the conflict point and ETA countdown. Without operator input, both robots decelerate and stop before the intersection; the console never guesses priority. Assigning priority lets the priority robot pass while the yielding robot holds and auto-resumes once clear. Auto-resume never applies to E-Stop or single-robot stop. Operators can also cancel stalled actions (such as a failed intake) and switch tasks.
- **Wired LAN multi-station monitoring & all-terminal E-Stop (`5900`)**: Keep one `master` console on `127.0.0.1:5899` while connecting `director`, `backstage`, `observer`, and `standby` stations over wired Ethernet on port `5900` (pairing token + LAN CIDR guard). Any connected station can trigger one-click global E-Stop (`scope: "all"`) with no robot selection and no confirmation. Optional single-robot stop (`--enable-single-stop`) stays strictly isolated from global E-Stop.
- **Physical keypad, numpad & WebHID mapping**: Bind 12 dispatch actions (select robots 1–6, priority A/B, cancel intake and switch task, single-robot stop/clear, global E-Stop) across USB numpads, macro pads, standard keyboards, and WebHID button boards. Regular keys are ignored inside text inputs, while hardware E-Stop (`F12`, WebHID E-Stop) and global `Space` still stop the entire fleet.
- **Audio/video sync, stage LED window & OSC 1.0 timecode**: The show clock is master. Local audio (MP3/WAV/AAC/M4A/FLAC/AIFF/ALAC with waveform decode and cues) and local video (MP4/M4V/MOV first-class; WebM/MKV best-effort) follow with drift resync and rehearsal rate scaling. Open `?stageVideo=1` for a borderless pure-black LED stage window synced over `BroadcastChannel` with fail-closed blackout on E-Stop or master disconnect. For external show systems, run `npm run osc-bridge` to forward OSC 1.0 timecode, cue triggers, QLab `/cue/<id>/start`, and fail-closed `/roboatc/estop` + `/panic` packets over UDP.
- **One-click Robot Radio Programmer**: Configure and flash single robots directly from the sidebar or robot cards via `@roboatc/radio-flasher` (`127.0.0.1:5898`), supporting OpenMesh `OM5P-AN` / `OM5P-AC` v1 / `OM5P-AC v2`, Vivid-Hosting `VH-109`, WCP Robot Radio V2 Global (`WCP-2212`) and China (`WCP-2806`, 5 GHz default plus opt-in overseas 6 GHz unlock), and Cudy AC1200 (`TR1200`). Includes wired-only temporary IP alias management (hard-blocks Wi-Fi and VPN/TUN), SHA-256 hardware mismatch guards, show-active safety interlocks, and a built-in 5-variant mock simulator. See [docs/radio-flashing.md](./docs/radio-flashing.md).
- **Choreography, 2.5-minute 6-robot showcase & external import**: Load the built-in 150 s 4-act 6-robot showcase template in one click, build formations (`wave`, `line`, `circle`, `vee`, `fan`), smooth paths with Catmull-Rom splines, or import PathPlanner `.path` (with 2024 & 2025/2026 `settings.json` bumper binding), Choreo `.traj`, and PathBlender `.ghostauto` files using explicit SE(2) transforms and bumper-margin OBB-SAT interference checks (default `0.15 m`). Visiting FRC teams can onboard in ~4 hours with [docs/guest-robot-onboarding.md](./docs/guest-robot-onboarding.md) and [DriveInterfaceTemplate.java](./robot/guest-template/DriveInterfaceTemplate.java).
- **In-app managed simulation & mechanism cues**: Launch an isolated-port simulated fleet (1–9 robots, seeded scenarios, and 7 mechanism cue presets publishing 5-node `componentPoses` and turret telemetry) via `npm run sim:managed` or the console panel, with a deterministic in-browser preview fallback when the local service is not running. Safety interlocks block starts under dry-test lock, real hardware connections, active shows, or E-Stop.
- **Link quality diagnostics, NT4 Topic browser & AV replay review**: Monitor per-robot RTT (`min`/`avg`/`p95`/`max`), jitter, packet loss, NT4 throughput, and disconnect timelines in the Link Quality panel; inspect, filter, watch, plot, and export any NT4 topic from the hierarchical Topic Browser. Auto-record every show, play back JSONL or WPILOG runs with synchronized local audio/video (muted in-app by default), compare takes, add `N`-key cue notes, and export WPILOG, CSV, structured post-show diagnosis reports, or diagnostic zip bundles.
- **10-language UI & appearance**: 10 locales (`zh-CN`, `zh-HK`, `zh-TW`, `en-US`, `fr-CA`, `he-IL` RTL, `ja-JP`, `pt-BR`, `es-MX`, `tr-TR`) across **1,142 verified keys** (8 hand-written packs plus runtime-derived `zh-TW`/`zh-HK`), light/dark themes, and in-app updates (Stable/Beta channels). The AI assistant UI remains dark-shipped (`AI_UI_ENABLED = false`, ADR-0027) while its tool layer stays tested.

## Install (macOS)

1. Download the universal `.dmg` from [Releases](https://github.com/LYT259/RoboATC/releases/latest) and drag **RoboATC** into **Applications**.
2. First launch: right-click → Open → Open again (or **System Settings → Privacy & Security → Open Anyway** for unsigned builds, once per install).
3. Grant macOS **Local Network** permission when prompted on first connection.

Requirements: macOS 13+ (Apple Silicon and Intel). See [docs/RELEASE.md](./docs/RELEASE.md) for terminal and Homebrew installation channels, and [docs/linux/setup.en.md](./docs/linux/setup.en.md) for Ubuntu Linux setup.

To uninstall on macOS, drag RoboATC to the Trash. Preferences live in `~/Library/Application Support/org.roboatc.console/` and can be removed cleanly; no system extensions or background daemons are installed.

## Quick Start (Built-In Simulator, Zero Hardware)

```bash
npm install          # Node >= 23.6 (or Node >= 22.18 LTS with native TS type stripping)
npm run sim          # simulated robots (default 9001-9009; pass -- --count 6 --scenario combined)
npm run ds           # multi-DS process on 127.0.0.1:5899 (add -- --lan-host 0.0.0.0 --lan-port 5900 for LAN hub)
npm run dev          # console UI in browser (http://localhost:5173)
```

Optional local helpers during offline rehearsals:

```bash
npm run sim:managed  # loopback managed-sim HTTP controller on 127.0.0.1:15890 (--auto-start)
npm run radio:mock   # 5-variant mock radio flasher API on 127.0.0.1:5898
npm run osc-bridge   # local WebSocket (127.0.0.1:18320) to UDP OSC 1.0 bridge (QLab 53000 / lighting 8000)
```

In the console, follow the sidebar workflow: **Project → Robots → Choreography → Preflight → Live control → Recordings** (plus **Radio Flasher** in the bottom tool section). For real-robot bench configs, `npm run ds -- --config <file>` supports `"localAddress": "0.0.0.0"` for single-robot auto-IP testing and a confirmation-gated `rebootRio` fallback on localhost `5899` (see [packages/multi-ds/README.md](./packages/multi-ds/README.md)).

## Safety Model

- **Hardware-gated enable**: Robot code checks `DriverStation.isEnabled()` on every 20 ms loop; NT4 never enables a robot.
- **Global E-Stop everywhere**: `Space` (system-wide in the desktop app), `F12` / WebHID E-Stop, and any wired-LAN station on port `5900` latch full-fleet E-Stop with zero confirmation. Clearing E-Stop requires explicit master confirmation (`confirmed: true`) and returns robots only to `disabled`.
- **Dry-test lock & Safety Ladder**: Dry-test lock blocks every enable path while keeping E-Stop active. First-enable Safety Ladder caps speed/acceleration at `P1` (5%) → `P2` (25%) → `P3` (100% of the `1.5 m/s` show cap); unseen ladder values fail closed to `P1`.
- **Fail-closed watchdogs**: Killing multi-DS stops the 20 ms DS heartbeat so the roboRIO NetComm watchdog cuts output. Losing the master UI beyond the grace period (default `2 s`, cannot be disabled) disables the fleet. Losing the show clock for `>750 ms` stops every robot. OSC output and stage LED windows also fail closed on E-Stop.
- **Physical E-Stop always wins**: Any operator or safety spotter can press a robot's physical E-Stop at any time.

## Repository Layout

| Path | Contents |
|---|---|
| `apps/console` | Console UI (React + Tauri shell: radar dispatch, lazy 3D/2D, editor, media/OSC sync, radio workbench, link quality, topic browser, managed sim, preflight, replay) |
| `packages/show-protocol` | Canonical NT4 topics, clock semantics, stage zones, conflict/yield state machine, and LAN monitor protocols |
| `packages/field-model` | World frame, stage four zones, perimeter check, 150 s 6-robot showcase template, formations, OBB-SAT interference, external import, AV tracks, OSC 1.0 codec |
| `packages/nt-link` | NT4 WebSocket client (the only NT channel used by the UI) |
| `packages/multi-ds` | Independent multi-DS process, localhost `5899` control API, wired LAN `5900` hub, `0.0.0.0` single-host bind, controlled `rebootRio` |
| `packages/radio-flasher` | Standalone single-radio programmer & firmware flasher (`127.0.0.1:5898`) for OM5P, VH-109, WCP V2 Global/China, and Cudy TR1200 |
| `sim/fake-robot` | Hardware-free simulated robots, YOLO/intake-fail scenarios, mechanism cues, and managed-fleet HTTP controller (`:15890`) |
| `sim/aggregator` | Local NT4 aggregation forwarder (`:15810`) for AdvantageScope |
| `robot/roboatc-robot` | roboRIO WPILib 2026 robot code (`ShowTrajectory`, `StageZoneGuard`, `DispatchDirectiveReceiver`, `SafetyLadder`, `HardwareReporter`) |
| `robot/guest-template` | Visiting-team `DriveInterfaceTemplate.java` adapter |
| `.github/workflows/ci.yml` | GitHub Actions CI gate (`node-and-checks` on Ubuntu + `rust-check` on macOS) |
| `docs/` | [Architecture](./docs/architecture.md), [Runbook](./docs/RUNBOOK.md), [Radio Flashing](./docs/radio-flashing.md), [Guest Onboarding](./docs/guest-robot-onboarding.md), [Release Guide](./docs/RELEASE.md), [Linux Setup](./docs/linux/setup.en.md), [DS Protocol](./docs/protocol/ds-protocol-2026.md), ADRs |

## Development Commands & CI

- `npm run typecheck` — workspace-wide TypeScript check (7 workspaces)
- `npm run build` — production console build (`index` main chunk `733.49 kB`, 0 chunk warnings, 3D deferred)
- `npm run regression` — full gate (`typecheck`, `build`, 14 unit check groups, optional robot Gradle test/compile, and 37 headless muted GUI smoke suites / 480 checks; supports `-- --no-gui`, `-- --no-robot`, `-- --quick`)
- `npm run rehearsal -- --quick` — 7-stage end-to-end 6-robot dress-rehearsal stress test on isolated ports
- `npm run osc-bridge -- --self-test` — loopback OSC 1.0 WebSocket-to-UDP bridge self-test
- `npm run probe` / `npm run probe:ds` — headless simulator and multi-DS protocol probes
- `npm test -w @roboatc/show-protocol` / `@roboatc/multi-ds` / `@roboatc/field-model` / `@roboatc/fake-robot` / `@roboatc/radio-flasher` — package unit suites
- `npm run release -- <version> [beta]` — release build, signing, `latest.json`, and `SHA256SUMS`

Every push and pull request targeting `beta` or `stable` runs [.github/workflows/ci.yml](./.github/workflows/ci.yml): `node-and-checks` (Ubuntu, Node 22: `npm ci`, `typecheck`, all 5 package test suites, `build`, headless `regression`, OSC bridge self-test, ADR-0021 zero-Chrome runtime check, and repository privacy hygiene gate) and `rust-check` (macOS: `Cargo.lock` `rustls >= 0.23.45` check plus zero-warning `cargo test --locked` and `cargo check --locked`).

## License

[Apache-2.0](./LICENSE); third-party notices in [NOTICE.md](./NOTICE.md). Robot-side code depends on WPILib (BSD-3).

If RoboATC is useful to your team, please star this repository and follow [LYT259](https://github.com/LYT259) on GitHub.
