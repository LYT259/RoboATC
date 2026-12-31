[简体中文](./README.zh-CN.md) | **English**

# RoboATC

An air-traffic-control (ATC) style show-control and multi-robot dispatch console for FRC stage performances. One host computer monitors, choreographs, and coordinates up to 9 roboRIO robots on a single shared show clock, combining live pose overlays, stage zone protection, conflict prediction, media sync, and multi-station E-Stop.

> **Current status (`beta`, v0.2.x)**: End-to-end simulation, multi-DS control, wired LAN monitoring, robot-side Java build/unit tests, and 30 automated GUI smoke suites pass offline. On real roboRIO hardware, read-only NT4 telemetry has been verified; live motor enable, safety ladder progression, dynamic perimeter checks on a real stage, and multi-robot wired-LAN runs are **pending real-robot bench testing**. macOS (Apple Silicon and Intel, universal build) is the primary show-control platform; Ubuntu Linux development and packaging support is documented in [docs/linux/setup.en.md](./docs/linux/setup.en.md).

## What RoboATC Does

- **Aviation radar dispatch & 2D/3D stage views**: Live control opens on an ATC radar view showing stage zones, robot headings, data blocks, planned routes, vision re-routing predictions, conflict ETA halos, and an always-visible global E-Stop dock. Switch anytime between Radar, 2D field, and 3D stage views with instant meters/feet/inches grid switching.
- **Stage four zones & dynamic perimeter Preflight gate**: Define `performance`, `interaction` (speed-capped near the audience), `safety` (outer staff ring, strictly forbidden with full-chassis OBB enforcement), and `entry-exit` (backstage wings) polygons. Before every show, all active robots run a low-speed perimeter check along the inner safety boundary (`static_check → running_loop → returning`); the Preflight gate blocks show start until every robot passes with zero zone violations.
- **Visual re-routing conflict prediction & yield state machine**: Robots running vision tasks (such as YOLO ball pickup) publish predicted trajectories. When two paths converge, the radar flags the conflict point and ETA countdown. Without operator input, both robots smoothly decelerate and hold before the intersection; the system never guesses who goes first. Assigning priority lets the priority robot pass while the yielding robot holds and auto-resumes once the conflict clears. Auto-resume never applies to E-Stop or single-robot stop. Operators can also cancel stalled actions (such as a failed intake) and switch tasks.
- **Wired LAN multi-station monitoring & all-terminal E-Stop (port 5900)**: Keep one `master` console on localhost `5899` while connecting `director`, `backstage`, `observer`, and `standby` stations over wired Ethernet on port `5900` (pairing token + LAN CIDR guard). Every connected station receives live fleet status, progress, and alerts, and can fire one-click global E-Stop (`scope: "all"`) with no robot selection and no confirmation. Optional single-robot stop (`--enable-single-stop`) stays strictly isolated from global E-Stop.
- **Physical keypad, numpad & WebHID mapping**: Bind 12 dispatch actions (select robots 1–6, priority A/B, cancel intake and switch task, single-robot stop/clear, global E-Stop) across USB numpads, macro pads, standard keyboards, and WebHID button boards. Normal keys are ignored inside text inputs, while dedicated hardware E-Stop (`F12`, WebHID E-Stop) and global `Space` still stop the entire fleet.
- **Show-clock audio & video sync + standalone stage LED window**: The show clock is master; local audio (MP3/WAV/AAC/M4A/FLAC/AIFF/ALAC with waveform decode and `marker`/`hold`/`mech`/`segment` cues) and local video (MP4/M4V/MOV first-class; WebM/MKV best-effort; `marker`/`blackout`/`overlay`/`chapter` cues) follow with drift resync and rehearsal rate scaling. Open `?stageVideo=1` for a borderless pure-black LED stage window synced over `BroadcastChannel` with fail-closed blackout on E-Stop or master disconnect.
- **Choreography, external path import & bumper-margin OBB check**: Build formations (`wave`, `line`, `circle`, `vee`, `fan`), edit waypoints/headings/times, smooth paths with Catmull-Rom splines, or import PathPlanner `.path` (with dual-generation 2024 & 2025/2026 `settings.json` bumper binding), Choreo `.traj`, and PathBlender `.ghostauto` files using explicit SE(2) transforms. Run multi-robot bumper safety-margin inflated OBB-SAT interference checks (default `0.15 m` margin) against every robot and safety zone. Export back to Choreo, PathPlanner, or GhostAuto.
- **Guest robot half-day onboarding pack**: Visiting FRC teams can join a multi-robot show in ~4 hours using [docs/guest-robot-onboarding.md](./docs/guest-robot-onboarding.md) and [DriveInterfaceTemplate.java](./robot/guest-template/DriveInterfaceTemplate.java).
- **Record, replay & diagnostics**: Auto-record every show and robot rehearsal, step frame-by-frame, compare two takes, add `N`-key cue notes, and export JSONL, CSV, WPILOG (for AdvantageScope), show reports, or diagnostic bundles.
- **10-language UI & appearance**: 10 locales (`zh-CN`, `zh-HK`, `zh-TW`, `en-US`, `fr-CA`, `he-IL` RTL, `ja-JP`, `pt-BR`, `es-MX`, `tr-TR`) with 759 verified keys (8 hand-written packs plus runtime-derived `zh-TW`/`zh-HK`), light/dark themes following the OS, and in-app updates (Stable/Beta channels). The built-in AI assistant UI is currently dark-shipped (`AI_UI_ENABLED = false`, ADR-0027) while its tool layer and safety isolation remain tested.

## Install (macOS)

1. Download the universal `.dmg` from [Releases](https://github.com/LYT259/RoboATC/releases/latest) and drag **RoboATC** into **Applications**.
2. First launch: right-click → Open → Open again (or **System Settings → Privacy & Security → Open Anyway** for unsigned builds, once per install).
3. Grant macOS **Local Network** permission when prompted on first connection.

Requirements: macOS 13+ (Apple Silicon and Intel). See [docs/RELEASE.md](./docs/RELEASE.md) for terminal and Homebrew installation channels, and [docs/linux/setup.en.md](./docs/linux/setup.en.md) for Ubuntu Linux setup.

To uninstall on macOS, drag RoboATC to the Trash. Preferences live in `~/Library/Application Support/org.roboatc.console/` and can be removed cleanly; no system extensions or background daemons are installed.

## Quick Start (Built-In Simulator, Zero Hardware)

```bash
npm install          # Node >= 23.6 (native TypeScript type stripping)
npm run sim          # simulated robots (default 9001-9009; pass -- --count 6 --scenario combined)
npm run ds           # multi-DS process on 127.0.0.1:5899 (add -- --lan-host 0.0.0.0 --lan-port 5900 for LAN hub)
npm run dev          # console UI in browser (http://localhost:5173)
```

In the console, walk the sidebar workflow: **Project → Robots → Choreography → Preflight → Live control → Recordings**. For real-robot bench configs, `npm run ds -- --config <file>` supports `localAddress: "0.0.0.0"` for single-robot auto-IP testing and a confirmation-gated `rebootRio` fallback on localhost `5899` (see [packages/multi-ds/README.md](./packages/multi-ds/README.md)).

## Safety Model

- **Hardware-gated enable**: Robot code checks `DriverStation.isEnabled()` on every 20 ms loop; NT4 never enables a robot.
- **Global E-Stop everywhere**: `Space` (system-wide in desktop app), `F12` / WebHID E-Stop, and any wired-LAN station on port `5900` latch full-fleet E-Stop with zero confirmation. Clearing E-Stop requires explicit master confirmation (`confirmed: true`) and returns robots only to `disabled`.
- **Dry-test lock & Safety Ladder**: Bench dry-test lock blocks every enable path while keeping E-Stop active. First-enable Safety Ladder caps global speed/acceleration at `P1` (5%) → `P2` (25%) → `P3` (100% of the `1.5 m/s` show cap); unseen ladder values fail closed to `P1`.
- **Fail-closed watchdogs**: Killing multi-DS drops the 20 ms DS heartbeat so the roboRIO NetComm watchdog cuts output. Losing the master UI beyond the grace period (default `2 s`, cannot be disabled) disables the fleet. Losing the show clock for `>750 ms` stops every robot.
- **Physical E-Stop always wins**: Any operator or safety spotter can press a robot's physical E-Stop at any time.

## Repository Layout

| Path | Contents |
|---|---|
| `apps/console` | Console UI (React + Tauri desktop shell: radar dispatch, 2D/3D, editor, media sync, preflight, replay) |
| `packages/show-protocol` | Single source of truth for NT4 topics, clock semantics, stage zones, conflict/yield, and LAN monitor protocols |
| `packages/field-model` | World frame, stage four zones, perimeter generation/check, formations, OBB-SAT interference, external import, audio/video tracks |
| `packages/nt-link` | NT4 WebSocket client (the only NT channel used by the UI) |
| `packages/multi-ds` | Independent multi-DS process, localhost `5899` control API, wired LAN `5900` hub, `0.0.0.0` single-host bind, controlled `rebootRio` |
| `sim/fake-robot` | Hardware-free simulated robots (NT4 server + DS endpoint + YOLO conflict / intake-fail scenarios) |
| `sim/aggregator` | Local NT4 aggregation forwarder (`:15810`) for AdvantageScope |
| `robot/roboatc-robot` | roboRIO WPILib 2026 robot code (`ShowTrajectory`, `StageZoneGuard`, `DispatchDirectiveReceiver`, `SafetyLadder`, `HardwareReporter`) |
| `robot/guest-template` | Visiting-team `DriveInterfaceTemplate.java` adapter |
| `docs/` | [Architecture](./docs/architecture.md), [Runbook](./docs/RUNBOOK.md), [Guest Onboarding](./docs/guest-robot-onboarding.md), [Release Guide](./docs/RELEASE.md), [Linux Setup](./docs/linux/setup.en.md), [DS Protocol](./docs/protocol/ds-protocol-2026.md), ADRs |

## Development Commands

- `npm run typecheck` — workspace-wide TypeScript check
- `npm run build` — production console build
- `npm run regression` — full gate (`typecheck`, `build`, 8 unit check groups, optional robot Gradle test/compile, and 30 GUI smoke suites; supports `-- --no-gui`, `-- --no-robot`, `-- --quick`)
- `npm run probe` / `npm run probe:ds` — headless simulator and multi-DS protocol probes
- `npm test -w @roboatc/multi-ds` / `npm test -w @roboatc/fake-robot` — multi-DS safety suite and dispatch simulation tests
- `npm run release -- <version> [beta]` — release build, signing, `latest.json`, and `SHA256SUMS`

## License

[Apache-2.0](./LICENSE); third-party notices in [NOTICE.md](./NOTICE.md). Robot-side code depends on WPILib (BSD-3).

If RoboATC is useful to your team, feel free to star this repository and follow [LYT259](https://github.com/LYT259) on GitHub.
