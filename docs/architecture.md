[简体中文](./architecture.zh-CN.md) | **English**

# RoboATC — System Architecture

This document is the repository's engineering contract for modules, ports, NT4 topics, data flows, safety chains, and ADRs aligned with `beta`.

> **Real-hardware boundary**: Simulator, multi-DS, wired-LAN hub, external import, audio/video sync, robot Java unit tests, and 30 automated GUI smoke suites are verified offline. On real roboRIO hardware, read-only NT4 telemetry has been verified; live motor enable, safety ladder progression, stage perimeter checks, and multi-robot wired-LAN runs are **pending real-robot bench testing**.

## Component Diagram

```
                        ┌────────────────────────────────────────────────────┐
                        │           Master Show-Control Host (macOS/Linux)   │
                        │  ┌──────────────────────────────────────────────┐  │
                        │  │  apps/console (React + Tauri desktop shell)  │  │
                        │  │  · ATC radar dispatch + 2D/3D stage views    │  │
                        │  │  · Stage 4-zone editor + dynamic perimeter   │  │
                        │  │  · Preflight hard gate + Safety Ladder       │  │
                        │  │  · Conflict prediction / yield + keypad/HID  │  │
                        │  │  · Audio & video sync + ?stageVideo=1 LED    │  │
                        │  │  · Path editor + PathPlanner/Choreo import   │  │
                        │  │  · Record / replay / WPILOG / CSV / reports  │  │
                        │  └──────┬───────────────────────────────┬───────┘  │
                        │   packages/nt-link             127.0.0.1:5899      │
                        │   (only NT4 adapter)           packages/multi-ds   │
                        │                                (standalone proc)   │
                        └─────────┼───────────────────────┬───────┬──────────┘
                                  │ NT4 (5810)            │ DS    │ Optional LAN hub (5900)
                                  │                       │ 1110/ │ (token + CIDR guard)
                                  │                       │ 1150  ▼
                          ┌───────┴───────────────────────┴───┐  Director / Backstage /
                          │  Wired field switch / router / AP │  Observer / Standby
                          └───┬─────┬─────┬─────┬─────┬───────┘  (read-only + global E-Stop)
                              R-01 ………………… R-06 (up to 9 roboRIOs)
```

During hardware-free development, `sim/fake-robot` runs NT4 servers, roboRIO DS endpoints, mechanism telemetry, hardware profiles, and seeded conflict/intake-failure scenarios on `127.0.0.1` (ADR-0005). `sim/aggregator` optionally forwards all `/roboatc/` topics into a single NT4 server on `:15810` for AdvantageScope.

## Architectural Invariants

- **Single NT4 channel**: All NT4 traffic goes through `packages/nt-link` (ADR-0003); the console UI never depends on an NT client library directly.
- **Independent multi-DS process**: `packages/multi-ds` runs in its own Node process behind `127.0.0.1:5899` (ADR-0002). Killing the UI triggers the grace-period watchdog; killing multi-DS stops the 20 ms DS heartbeat so the roboRIO NetComm watchdog cuts output.
- **Single show clock**: Show-time semantics live in `packages/show-protocol`. Robots, audio playback, and video playback follow `tShowUs`, never independent local clocks.
- **World coordinate frame**: Origin `(0, 0)` at stage center, `+x` stage right, `+y` toward the audience, units in meters and radians (`0 rad` along `+x`, counter-clockwise positive), defined in `packages/field-model`.
- **Contracts are stable**: NT4 topic names, show-file schema fields, control API messages, and persisted storage keys are external contracts; changes require updating docs and all consumers together.

## Modules and Contracts

| Module | Location | Responsibilities | External Contract |
|---|---|---|---|
| Console UI | `apps/console` | Workspace flow (`Project → Robots → Choreography → Preflight → Live control → Recordings`), aviation radar dispatch (`RadarDispatchView`), 2D/3D stage views, stage 4-zone editor, dynamic perimeter self-check panel, Preflight hard gate, Safety Ladder (`P1`/`P2`/`P3`) + dry-test lock, physical keypad / numpad / WebHID mapping (12 actions), real audio/video sync + standalone LED stage window (`?stageVideo=1`), external path import (`ExternalImportPanel`) + bumper-margin OBB check, telemetry table & topic browser, record/replay/WPILOG/CSV/show reports, **10 languages / 759 keys** (`zh-CN`, `zh-HK`, `zh-TW`, `en-US`, `fr-CA`, `he-IL` RTL, `ja-JP`, `pt-BR`, `es-MX`, `tr-TR`; 8 hand-written packs + runtime-derived `zh-TW`/`zh-HK`, `zh-MO → zh-HK`, sorted A→Z by English name showing endonyms — ADR-0008 + ADR-0028), light/dark themes, in-app updates. The AI agent UI is dark-shipped behind `src/aiFeature.ts` (`AI_UI_ENABLED = false`, ADR-0027) while its tool layer stays tested | — |
| NT4 adapter | `packages/nt-link` | Connects active fleet (4–6 show robots typical; sim topology reserves 9001–9009), receives poses/health/mech/componentPoses/hardware/visionRoute/yieldState/perimeterCheck/RTT, publishes commands/clock/ladder/zones/directives | `NtLink` interface |
| Show protocol | `packages/show-protocol` | Canonical NT4 topics (`ntTopics`, `dispatchTopics`), clock semantics, stage four zones, vision re-routing & conflict prediction (`DispatchController`), keypad dispatch & yield state machine (`canAutoResumeAfterYield`), LAN multi-station monitor wire protocol (`lan-monitor.ts`), log record schema | Pure TypeScript types, validators & state machine |
| Field model | `packages/field-model` | World frame, `FieldMap` (WPILib AprilTag JSON import/export), stage four-zone geometry & full-chassis OBB zone evaluation (`stageZones.ts`), inner-boundary perimeter path generation (`perimeter.ts`) & dynamic perimeter state machine (`perimeterCheck.ts`), show-file four elements (`showFile.ts`), audio/video track validation & LED window sync protocol (`videoTrack.ts`), PathPlanner `.path` + dual-generation `settings.json` / Choreo `.traj` / PathBlender `.ghostauto` import + SE(2) transform + bumper-margin OBB-SAT interference (`externalImport.ts`), formation templates, Catmull-Rom smoothing, static obstacles | Pure types & pure functions |
| multi-DS | `packages/multi-ds` | FRC DS 20 ms UDP heartbeat, enable/disable/E-Stop, `DsBackend` abstraction (ADR-0016), localhost `5899` master API, optional wired-LAN `5900` monitoring & all-terminal E-Stop hub (`lan-hub.ts`), isolated optional single-robot stop, `0.0.0.0` single-robot bind validation, confirmation-gated `rebootRio` (Request `0x08`, 1.5 s bounded pulse) | Standalone process + WS `:5899` (local) / `:5900` (optional LAN) |
| Radio Flasher | `packages/radio-flasher` | Single-radio one-click programmer & firmware flasher for OpenMesh OM5P (`OM5P-AN`/`AC`/`AC v2`), Vivid-Hosting VH-109, WCP Robot Radio V2 Global (`WCP-2212`) & China (`WCP-2806`, 5 GHz default + overseas 6 GHz unlock), and Cudy AC1200 (`TR1200`, including 1–5 digit `10.TE.AM.1/2` math, NI `00:80:2F` MAC discovery & auto DHCP bounce recovery), wired-only temporary IP alias manager, 3-way SHA-256 firmware guard, built-in `--mock` 5-variant simulator (ADR-0032) | Standalone process + HTTP/SSE `:5898` (`127.0.0.1` only) |
| Tauri shell | `apps/console/src-tauri` | Native window, bundled Node + `roboatc-sim.cjs` / `roboatc-multids.cjs` / `roboatc-radio.cjs` sidecars, global `Space` E-Stop shortcut, dialog/fs/shell/updater/store plugins | `RoboATC.app` + DMG + updater (ADR-0007) |
| Simulated robot | `sim/fake-robot` | Hardware-free NT4 server + DS endpoint + mech telemetry + battery drain + hardware profile + seeded `--scenario yolo-conflict\|intake-fail\|combined` | CLI (`npm run sim`) |
| AS aggregator | `sim/aggregator` | Aggregates fleet `/roboatc/` topics into one NT4 server on `:15810` for AdvantageScope | CLI (`npm run aggregate`) |
| Robot code | `robot/roboatc-robot` | WPILib 2026 (frozen stack, ADR-0004): `ShowClock`, `ShowCommandReceiver`, `ShowCoordinator`, `ShowTrajectory` (anchor-exact trapezoid, ADR-0026), `StageZoneGuard`, `DispatchDirectiveReceiver`, `SafetyLadder`, `KinematicDrive`, `HardwareReporter`, `TelemetryPublisher` | `show-protocol` NT4 topics |
| Guest template | `robot/guest-template` | `DriveInterfaceTemplate.java`: 3-method `DriveHardwareAdapter` + `DRY_TEST_LOCK` + `frcFieldPoseToStage` helper for visiting FRC teams | [Guest Onboarding](./guest-robot-onboarding.md) |

> **Regression gate**: `npm run regression` executes workspace `typecheck`, console production `build`, 8 unit test groups (`show-protocol`, `field-model`, and 6 console esbuild checks: `i18n-check`, `fieldmap-check`, `glb-check`, `formation-check`, `updatechannel-check`, `keypad-check`), optional `robot/roboatc-robot` Gradle test/compile, and **30 GUI smoke suites** (supports `-- --no-gui`, `-- --no-robot`, `-- --quick`). Standalone package tests also run via `npm test -w @roboatc/multi-ds` and `npm test -w @roboatc/fake-robot`.

## Port Map

| Port | Protocol | Purpose |
|---|---|---|
| `5810` (`/5811` TLS) | NT4 WebSocket | Telemetry, show clock, zones, commands, and dispatch (real robots) |
| `TCP 1740` | FRC DS | roboRIO → DS connection management (tagged data; real-hardware capture pending) |
| `UDP 1110` | FRC DS | DS → roboRIO control packets (20 ms / 50 Hz heartbeat) |
| `UDP 1150` | FRC DS | roboRIO → DS status packets (20 ms) |
| `5898` | Local HTTP + SSE | `@roboatc/radio-flasher` one-click radio programmer API (`127.0.0.1` only, ADR-0032) |
| `5899` | Local WebSocket | `multi-ds` master control API (`127.0.0.1` only, ADR-0002) |
| `5900` | Wired LAN WebSocket | Optional `multi-ds` multi-station monitor & all-terminal E-Stop hub (`--lan-host`, pairing token + CIDR guard) |
| `15810` | Local NT4 | AdvantageScope aggregation forwarder (`npm run aggregate`) |

**Simulator local ports** (all bound to `127.0.0.1` because macOS does not bind arbitrary `127/8` addresses by default; team band `9001–9009`, derived from `team % 100`):
- Robot NT4 servers: `15801–15809`
- Robot DS endpoints: `15101–15109`
- Logical DS local sockets: `15001–15009` (single socket send/receive; real-robot mode binds a separate `1150` status socket via `LogicalDsConfig.statusPort`).

FMS ports (`1160`/`1750`/`1121`, etc.) are unused and kept in [ds-protocol-2026.md](./protocol/ds-protocol-2026.md) for reference only.

## NT4 Topic Set (`@roboatc/show-protocol`)

### Core Show, Safety & Telemetry (`ntTopics`)

| Topic | Type | Direction | Contents |
|---|---|---|---|
| `/roboatc/clock` | JSON | console → all | `{tMonotonicUs, tShowUs, running}` (10 Hz; rehearsal rate scaling applies here) |
| `/roboatc/safety/ladder` | `double` | console → all | Global speed/accel scale (`0.05` P1 / `0.25` P2 / `1.0` P3; robot defaults to `0.05` if unseen) |
| `/roboatc/stage/zones` | JSON | console → all | `StageZoneConfig` polygons and speed/exclusion rules |
| `/roboatc/<N>/pose` | `double[4]` | robot → console | `[tShowUs, xM, yM, headingRad]` (20 Hz) |
| `/roboatc/<N>/health` | JSON | robot → console | `{dsLinked, enabled, estopped, clockLinked, showState, codeVersion, fault}` |
| `/roboatc/<N>/cmd` | JSON | console → robot | `arm` (optional path payload) / `start` / `hold` / `resume` / `stop` |
| `/roboatc/<N>/componentPoses` | JSON | robot → console | `[{name, xM, yM, zM, qx, qy, qz, qw}]` (10 Hz; AdvantageScope Pose3d convention) |
| `/roboatc/<N>/telemetry/<ch>` | `double` | robot → console | Mechanism channels (`turretSpeedTarget`, `turretSpeedActual`, `turretVoltage`, 10 Hz) |
| `/roboatc/<N>/hardware` | JSON | robot → console | `{rioModel, rioImage}` (published once at boot) |
| `/roboatc/<N>/visionRoute` | JSON | robot → console | `VisionRerouteTrajectory` predicted path during vision tasks |
| `/roboatc/<N>/dispatchDirective` | JSON | console → robot | `RobotDispatchDirective` (`yield_decelerate` / `yield_hold` / `priority_proceed` / `yield_auto_resume` / `switch_task` / `single_stop`) |
| `/roboatc/<N>/yieldState` | JSON | robot → console | `RobotYieldState` and dispatch trajectory/task status report |
| `/roboatc/<N>/perimeterCheck` | JSON | robot → console | `PerimeterRobotCheckReport` during pre-show perimeter verification |

### Dispatch Subsystem Topics (`dispatchTopics`)

`dispatchTopics` reuses `visionRoute`, `yieldState` (as `robotDispatchState`), and `dispatchDirective` (as `robotDispatchCmd`), and adds two console-side topics:

| Topic | Type | Direction | Contents |
|---|---|---|---|
| `/roboatc/dispatch/snapshot` | JSON | console → radar/monitors | Fleet conflict predictions and dispatch state snapshot |
| `/roboatc/dispatch/keypad` | JSON | keypad → console | Physical/soft keypad dispatch event payload |

## Stage Four Zones & Dynamic Perimeter Gate

1. **Four zone kinds** (`StageZoneConfig`):
   - `performance`: main show floor (full show speed up to `1.5 m/s` cap; low speed during perimeter check).
   - `interaction`: audience-adjacent zone with an explicit speed cap (draft default `0.8 m/s`, configurable per venue and must be confirmed on real robots).
   - `safety`: outer ring for human staff; `entry: 'forbid'`, `maxSpeedMps: 0`, cannot be relaxed by overrides, checked against the full rotated robot OBB.
   - `entry-exit`: backstage staging wings (draft default `0.6 m/s`; forbidden during normal show, allowed in `entry_exit` mode).
2. **Dynamic perimeter self-check** (`perimeterCheck.ts`):
   - Generates low-speed loop paths along the inner boundary of `safety` on the passable side (draft default `0.5 m/s`, `0.15 m` extra clearance margin).
   - State machine: `idle → running (static_check → running_loop → returning) → passed | failed | aborted`.
   - Any safety-zone intrusion, start pose/heading error, path drift, robot spacing violation, overspeed, low battery, link loss, timeout, or E-Stop fails closed.
3. **Preflight hard gate** (`PreflightPanel.tsx`):
   - Checks multi-DS link, Safety Ladder level, show-file four elements (paths, audio, video, perimeter), dynamic perimeter verification pass (blocks show start until `isPerimeterReadyToStart` passes for all active robots), robots online, battery (`<11.5 V` warn / `<11.0 V` fail), field map, path violations, recording buffer, free disk (`<5 GB` warn / `<1 GB` fail), and robots at start (`<= 0.15 m`).

## Runtime Dispatch, Conflict Prediction & Media Sync

### Show Start & Live Dispatch Flow

1. Pass **Preflight** (including dynamic perimeter check) and optionally enable **Show mode** (locks `1.0x` rate, hides editing, enlarges E-Stop).
2. Master console sends `enableAll` to `multi-ds` (`127.0.0.1:5899`), sends `arm` (with path payload) over NT4, then broadcasts `start(tStartShowUs)` and 10 Hz `ShowClockSample`.
3. During the show, robots publish 20 Hz poses and optional vision re-routing predictions (`/roboatc/<N>/visionRoute`).
4. When `DispatchController` predicts a conflict:
   - The radar highlights the conflict zone, pair link, hold points, and ETA countdown.
   - With **no operator input**, both robots decelerate and stop before the conflict point; the system never picks priority automatically.
   - When the operator presses priority A/B (keyboard, USB numpad, macro pad, WebHID, or screen deck), the priority robot proceeds while the yielding robot holds. Once the priority robot clears the conflict zone, `canAutoResumeAfterYield()` allows the yielding robot to auto-resume along its original route.
   - **Hard safety boundary**: yield auto-resume never triggers if global E-Stop or single-robot stop is active or was latched during the conflict.
5. **Audio & video sync**: `useAudioSync` and `useVideoSync` follow `tShowUs + offsetS` at the active rehearsal rate (`0.25x` / `0.5x` / `0.75x` / `1.0x`), resyncing when drift exceeds `120 ms` (audio) or `150 ms` (video). A separate `?stageVideo=1` window receives state over same-origin `BroadcastChannel('roboatc-stage-video')` (`500 ms` heartbeat, `2.5 s` timeout) and switches to pure-black blackout on E-Stop, stop, blackout cue, or master disconnect.

## Safety Chain (Failure Modes)

- **Console UI crash or disconnect**: `multi-ds` disables all robots after the grace period (default `2 s`, configurable `>= 250 ms`, never off; LAN observer heartbeats never refresh the master timer). A crash marker enables post-restart recovery prompts.
- **`multi-ds` process crash**: The 20 ms DS UDP heartbeat stops; the roboRIO NI NetComm watchdog cuts actuator output within hundreds of milliseconds (cannot be bypassed by robot code).
- **Robot code crash**: The `robotCode` trace bit drops in DS status packets and surfaces immediately on the console.
- **Show clock stall (`>750 ms`) or jump**: Robots stop or hold in place and report a fault; recovery requires `stop → arm → start`.
- **Wired LAN E-Stop (`5900`)**: Any authenticated terminal (`master` / `director` / `backstage` / `observer` / `standby`) triggers full-fleet `lan.estop.trigger` (`scope: "all"`), even if the master UI disconnected. Clearing E-Stop requires explicit master `confirmed: true` and returns robots only to `disabled`.
- **Controlled `rebootRio` fallback (`5899` master only)**: If a roboRIO image does not clear an E-Stop latch via `restartCode`, the localhost master can send `{ "type": "rebootRio", "team": <N>, "confirmed": true }` (FRC DS Request bit `0x08`). The pulse is bounded to `1.5 s`, clears immediately on link drop or E-Stop, forces `ENABLED=0` and `RESTART_CODE=0`, and never auto-enables.
- **Single-robot `0.0.0.0` bind safety**: `--config` allows `localAddress: "0.0.0.0"` only for single-robot auto-IP bench testing; multi-robot configs sharing ports `1110`/`1150` are rejected at startup if addresses collide or overlap `0.0.0.0`.
- **Physical E-Stop**: Always independent of and superior to all software safety chains.

## Release & Distribution (ADR-0007 v2, ADR-0025)

```bash
npm run release -- <version>          # stable release → dist/release/
npm run release -- <version> beta     # rolling beta build → dist/release/
```

- macOS distribution supports three channels (browser `.dmg`, one-line terminal install, Homebrew Cask template in [roboatc.rb](../packaging/homebrew/roboatc.rb)) plus silent in-app updater (restart blocked while armed or running). See [RELEASE.md](./RELEASE.md).
- Linux (Ubuntu `.deb` + `AppImage`) build prerequisites, headless Xvfb verification, and offline AppImage notes live in [linux/setup.en.md](./linux/setup.en.md) and ADR-0025.

## ADR Index

| ADR | Topic |
|---|---|
| 0001 | Monorepo and technology stack |
| 0002 | `multi-ds` as an independent process + localhost `5899` control API |
| 0003 | NT4 access only through `packages/nt-link` |
| 0004 | 2026 frozen WPILib / roboRIO stack |
| 0005 | Simulator-first hardware-free loop (`sim/fake-robot`) |
| 0006 | Visualization and telemetry subsystem |
| 0007 v2 | Free macOS distribution (three channels + in-app updater) |
| 0008 | Multilingual UI and field maps |
| 0009 | Feature-parity triage across AdvantageScope / Choreo / PathPlanner |
| 0010–0012 | Three batches of show-ops features and admission rules |
| 0013 | External auto-path import and interference checking (PathBlender core integration) |
| 0014 | Multi-device shows, AV cue sync, and hardware-free simulation |
| 0015 | In-app automatic update UX |
| 0016 | Systemcore trigger-based track and hardware profile reporting |
| 0017 | Apache-2.0 license for repository code |
| 0018 | Path/robot identity labels, Choreo & PathPlanner export, in-app AI agent, live multi-device sync |
| 0019 | AI harness design references |
| 0020 | Light/dark dual themes with three-state preference |
| 0021 | Zero Chrome dependency at runtime |
| 0022 | Neutral grey dark palette rework |
| 0023 | First-enable Safety Ladder, diagnostic bundle, segment rerun |
| 0024 | Show-file four elements and pre-show perimeter check |
| 0025 | Linux distribution (`.deb` + `AppImage` and offline packaging chain) |
| 0026 | Hand-written robot trajectory layer (anchor-exact trapezoid; renumbered from a 0009 collision) |
| 0027 | AI agent UI dark-shipped behind a single flag (`aiFeature.ts`) |
| 0028 | Multilingual UI registry, English-name sort key, RTL boundary |
| 0029 | Local multi-harness task coordination workflow |
| 0030 | Collaboration rules triage |
| 0031 | Project rename from GHPaths to RoboATC and compatibility boundaries |
| 0032 | Built-in one-click robot radio programmer & firmware flasher (OM5P, VH-109, WCP V2, Cudy TR1200) |

Next available ADR number: **0033**.
