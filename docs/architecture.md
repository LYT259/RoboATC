[简体中文](./architecture.zh-CN.md) | **English**

# RoboATC — System Architecture

This document is the repository's engineering contract for modules, ports, NT4 topics, data flows, safety chains, CI gates, and ADRs aligned with `beta`.

> **Real-hardware boundary**: Offline simulation, multi-DS, wired-LAN hub, external import, audio/video sync, 5-variant mock radio flashing, localhost OSC 1.0 UDP bridging, managed simulation, the 6-robot dress-rehearsal stress test, robot Java unit tests, and **37 headless muted GUI smoke suites (480 checks)** pass offline. On real hardware, read-only roboRIO NT4 telemetry has been verified; live motor enable, Safety Ladder progression, real-stage perimeter checks, multi-robot wired-LAN runs, physical radio firmware capture (Cudy TR1200 / legacy OM5P revisions), and venue QLab/lighting UDP links remain **pending real-hardware bench and stage testing**.

## Component Diagram

```
                        ┌────────────────────────────────────────────────────┐
                        │           Master Show-Control Host (macOS/Linux)   │
                        │  ┌──────────────────────────────────────────────┐  │
                        │  │  apps/console (React + Tauri desktop shell)  │  │
                        │  │  · ATC radar + 2D + lazy 3D overlays/halos   │  │
                        │  │  · Stage 4-zone editor + dynamic perimeter   │  │
                        │  │  · Preflight hard gate + Safety Ladder       │  │
                        │  │  · Conflict/yield dispatch + keypad/WebHID   │  │
                        │  │  · Audio/video sync + ?stageVideo=1 LED      │  │
                        │  │  · Radio Flasher + Link Quality + NT4 Tree   │  │
                        │  │  · Replay AV sync + OSC output + Managed Sim │  │
                        │  └────┬────────────┬────────────┬──────────┬────┘  │
                        │   nt-link    127.0.0.1:5899  :5898     :18320      │
                        │  (NT4 only)   multi-ds     radio-    osc-udp-      │
                        │               (proc)      flasher     bridge       │
                        └───────┼────────────┴───┬───────┼────────┼──────────┘
                                │ NT4 (5810)     │ DS    │ LAN    │ UDP 53000/8000
                                │                │ 1110/ │ 5900   ▼
                        ┌───────┴────────────────┴───┐   ▼     QLab / Lighting
                        │ Wired switch / router / AP │ Director / Backstage /
                        └───┬─────┬─────┬─────┬──────┘ Observer / Standby
                            R-01 ………………… R-06 (up to 9 roboRIOs)
```

During hardware-free development, `sim/fake-robot` runs NT4 servers, roboRIO DS endpoints, mechanism telemetry, hardware profiles, seeded conflict/intake-failure scenarios, and an optional loopback managed-fleet HTTP controller (`:15890`, ADR-0005). `sim/aggregator` optionally forwards all `/roboatc/` topics into a single NT4 server on `:15810` for AdvantageScope.

## Architectural Invariants

- **Single NT4 channel**: All NT4 traffic goes through `packages/nt-link` (ADR-0003); the console UI never depends on an NT client library directly.
- **Independent multi-DS process**: `packages/multi-ds` runs in its own Node process behind `127.0.0.1:5899` (ADR-0002). Killing the UI triggers the grace-period watchdog; killing multi-DS stops the 20 ms DS heartbeat so the roboRIO NetComm watchdog cuts output.
- **Single show clock**: Show-time semantics live in `packages/show-protocol`. Robots, audio playback, video playback, and OSC timecode follow `tShowUs`, never independent local clocks.
- **World coordinate frame**: Origin `(0, 0)` at stage center, `+x` stage right, `+y` toward the audience, units in meters and radians (`0 rad` along `+x`, counter-clockwise positive), defined in `packages/field-model`.
- **Zero Chrome runtime (ADR-0021)**: Production code under `apps/console/src/` and `apps/console/package.json` `dependencies` never import Playwright, Puppeteer, or Chromium; the Tauri shell uses the OS WebView.
- **Contracts are stable**: NT4 topic names, show-file schema fields, control API messages, and persisted storage keys are external contracts; changes require updating docs and all consumers together.

## Modules and Contracts

| Module | Location | Responsibilities | External Contract |
|---|---|---|---|
| Console UI | `apps/console` | Workspace flow (`Project → Robots → Choreography → Preflight → Live control → Recordings` + `Radio Flasher`), modular `appSections/` split, aviation radar dispatch (`RadarDispatchView`), 2D view, lazy-loaded 3D stage (`Stage3DLazy.tsx` + `stage3dOverlays.ts`: 4-zone elevation layers, perimeter progress, conflict/status halos; entry chunk `733.49 kB`, ~910 kB 3D deferred, 0 warnings), stage 4-zone editor, dynamic perimeter panel, Preflight hard gate, Safety Ladder (`P1`/`P2`/`P3`) + dry-test lock, physical keypad / numpad / WebHID mapping (12 actions), audio/video sync + standalone LED window (`?stageVideo=1`), one-click 2.5-minute 6-robot showcase loader, external path import (`ExternalImportPanel`) + bumper-margin OBB check, `RadioFlasherPanel`, `LinkQualityPanel` (bounded ring-buffer RTT/jitter/loss/throughput/events), `TopicBrowserPanel` (hierarchical NT4 tree, filters, watch list, pin-to-chart, safe CSV/JSON export), `ReplayMediaBar` (JSONL/WPILOG AV lock-step, muted in-app by default), `OscOutputPanel`, `ManagedSimPanel` (isolated simulated fleet + 7 mechanism cue presets + deterministic browser fallback), structured post-show diagnosis report (`post-show-report.md` + summary JSON in zip), **10 languages / 1,142 keys** (`zh-CN`, `zh-HK`, `zh-TW`, `en-US`, `fr-CA`, `he-IL` RTL, `ja-JP`, `pt-BR`, `es-MX`, `tr-TR`; 8 hand-written packs + runtime-derived `zh-TW`/`zh-HK`, `zh-MO → zh-HK`, sorted A→Z by English name showing endonyms — ADR-0008 + ADR-0028), light/dark themes, in-app updates. The AI agent UI stays dark-shipped (`AI_UI_ENABLED = false`, ADR-0027) while its tool layer remains tested | — |
| NT4 adapter | `packages/nt-link` | Connects active fleet (4–6 show robots typical; sim topology reserves 9001–9009), receives poses/health/mech/componentPoses/hardware/visionRoute/yieldState/perimeterCheck/RTT, publishes commands/clock/ladder/zones/directives | `NtLink` interface |
| Show protocol | `packages/show-protocol` | Canonical NT4 topics (`ntTopics`, `dispatchTopics`), clock semantics, stage four zones, vision re-routing & conflict prediction (`DispatchController`), keypad dispatch & yield state machine (`canAutoResumeAfterYield`), LAN multi-station monitor wire protocol (`lan-monitor.ts`), log record schema | Pure TypeScript types, validators & state machine |
| Field model | `packages/field-model` | World frame, `FieldMap` (WPILib AprilTag JSON import/export), stage four-zone geometry & full-chassis OBB zone evaluation (`stageZones.ts`), inner-boundary perimeter generation (`perimeter.ts`) & dynamic perimeter state machine (`perimeterCheck.ts`), 150 s 4-act 6-robot showcase template & offline WAV synthesis (`demoShowTemplate.ts`), show-file four elements (`showFile.ts`), AV track validation & LED window protocol (`videoTrack.ts`), zero-dep OSC 1.0 binary codec / `#bundle` / QLab mapping / fail-closed E-Stop scheduler (`oscTimecode.ts`), PathPlanner `.path` + dual-generation `settings.json` / Choreo `.traj` / PathBlender `.ghostauto` import + SE(2) transform + bumper-margin OBB-SAT check (`externalImport.ts`), formation templates, Catmull-Rom smoothing, static obstacles | Pure types & pure functions |
| multi-DS | `packages/multi-ds` | FRC DS 20 ms UDP heartbeat, enable/disable/E-Stop, `DsBackend` abstraction (ADR-0016), localhost `5899` master API, optional wired-LAN `5900` monitoring & all-terminal E-Stop hub (`lan-hub.ts`), isolated optional single-robot stop, `0.0.0.0` single-robot bind validation, confirmation-gated `rebootRio` (Request `0x08`, 1.5 s bounded pulse) | Standalone process + WS `:5899` (local) / `:5900` (optional LAN) |
| Radio Flasher | `packages/radio-flasher` | Single-radio one-click programmer & firmware flasher for OpenMesh `OM5P-AN`/`AC`/`AC v2`, Vivid-Hosting `VH-109`, WCP Robot Radio V2 Global (`WCP-2212`) & China (`WCP-2806`, 5 GHz default + opt-in overseas 6 GHz unlock), and Cudy AC1200 (`TR1200`, 1–5 digit `10.TE.AM.1/2` math, NI `00:80:2F` MAC discovery & auto DHCP bounce), wired-only temporary IP alias guard, 3-way SHA-256 firmware guard, built-in `--mock` 5-variant simulator (ADR-0032) | Standalone process + HTTP/SSE `:5898` (`127.0.0.1` only) |
| OSC UDP bridge | `scripts/osc-udp-bridge.mjs` | Local WebSocket (`127.0.0.1:18320`) to UDP OSC 1.0 forwarder for QLab (`53000`) / lighting desks (`8000`) with fail-closed E-Stop latch and `--self-test` | CLI (`npm run osc-bridge`) |
| Tauri shell | `apps/console/src-tauri` | Native window, bundled Node + `roboatc-sim.cjs` / `roboatc-multids.cjs` / `roboatc-radio.cjs` sidecars, global `Space` E-Stop shortcut, macOS Dock icon switching (`objc2`), dialog/fs/shell/updater/store plugins (`Cargo.lock` pins `rustls 0.23.45`) | `RoboATC.app` + DMG + updater (ADR-0007) |
| Simulated robot | `sim/fake-robot` | Hardware-free NT4 server + DS endpoint + 5-node `componentPoses` & mechanism cue engine (`mechCues.ts`) + battery drain + hardware profile + seeded `--scenario yolo-conflict\|intake-fail\|combined` + loopback managed-fleet HTTP controller (`managedFleet.ts`, `:15890`) | CLI (`npm run sim`, `npm run sim:managed`) |
| AS aggregator | `sim/aggregator` | Aggregates fleet `/roboatc/` topics into one NT4 server on `:15810` for AdvantageScope | CLI (`npm run aggregate`) |
| Robot code | `robot/roboatc-robot` | WPILib 2026 (frozen stack, ADR-0004): `ShowClock`, `ShowCommandReceiver`, `ShowCoordinator`, `ShowTrajectory` (anchor-exact trapezoid, ADR-0026), `StageZoneGuard`, `DispatchDirectiveReceiver`, `SafetyLadder`, `KinematicDrive`, `HardwareReporter`, `TelemetryPublisher` | `show-protocol` NT4 topics |
| Guest template | `robot/guest-template` | `DriveInterfaceTemplate.java`: 3-method `DriveHardwareAdapter` + `DRY_TEST_LOCK` + `frcFieldPoseToStage` helper for visiting FRC teams | [Guest Onboarding](./guest-robot-onboarding.md) |

## Verification Gates & CI

- **Local regression (`npm run regression`)**: runs 7-workspace `typecheck`, console production `build` (`index` `733.49 kB`, 0 chunk warnings), **14 unit check groups** (`show-protocol`, `field-model`, `radio-flasher`, `console-slim-check`, `link-topic-check`, `replay-osc-check`, `managed-sim-check`, `i18n-check`, `fieldmap-check`, `glb-check`, `formation-check`, `updatechannel-check`, `keypad-check`, `stage3d-zones-check`), optional `robot/roboatc-robot` Gradle test/compile, and **37 headless muted GUI smoke suites (480 checks)** with automatic shared multi-DS E-Stop reset between serial suites. Supports `-- --no-gui`, `-- --no-robot`, and `-- --quick`.
- **Five-package unit tests**: `show-protocol` (16), `multi-ds` (10), `field-model` (88), `fake-robot` (26), and `radio-flasher` (11).
- **Dress-rehearsal stress test (`npm run rehearsal -- --quick`)**: 7-stage end-to-end 6-robot rehearsal on isolated ports (default base `17000`) verifying the 150 s showcase show, dynamic perimeter gate, real NT4/DS/5900 traffic, combined conflict/intake-fail flow, 5900 director E-Stop fail-closed latch, and zero-leak cleanup.
- **GitHub Actions CI ([.github/workflows/ci.yml](../.github/workflows/ci.yml))**: triggered on `push` and `pull_request` to `beta` / `stable` with per-branch concurrency cancellation:
  - `node-and-checks` (`ubuntu-latest`, Node 22): `npm ci`, `npm run typecheck`, all 5 package unit test suites, `npm run build`, `npm run regression -- --no-gui --no-robot`, `osc-udp-bridge.mjs --self-test` (isolated ports `18788`/`18798`), ADR-0021 zero-Chrome runtime check, and public repository privacy hygiene gate.
  - `rust-check` (`macos-latest`): verifies `Cargo.lock` pins `rustls >= 0.23.45`, prepares clean-checkout `dist/` and `externalBin` sidecar placeholders, and runs `RUSTFLAGS="-D warnings" cargo test --locked` and `cargo check --locked`.

## Port Map

| Port | Protocol | Purpose |
|---|---|---|
| `5810` (`/5811` TLS) | NT4 WebSocket | Telemetry, show clock, zones, commands, and dispatch (real robots) |
| `TCP 1740` | FRC DS | roboRIO → DS connection management (tagged data; real-hardware capture pending) |
| `UDP 1110` | FRC DS | DS → roboRIO control packets (20 ms / 50 Hz heartbeat) |
| `UDP 1150` | FRC DS | roboRIO → DS status packets (20 ms) |
| `5898` | Local HTTP + SSE | `@roboatc/radio-flasher` single-radio programmer API (`127.0.0.1` only, ADR-0032) |
| `5899` | Local WebSocket | `multi-ds` master control API (`127.0.0.1` only, ADR-0002) |
| `5900` | Wired LAN WebSocket | Optional `multi-ds` multi-station monitor & all-terminal E-Stop hub (`--lan-host`, token + CIDR guard) |
| `15810` | Local NT4 | AdvantageScope aggregation forwarder (`npm run aggregate`) |
| `15890` | Local HTTP | Optional `sim/fake-robot` managed-fleet controller (`npm run sim:managed`, `127.0.0.1` only) |
| `18320` → `53000`/`8000` | Local WS → UDP | Optional `osc-udp-bridge.mjs` (`127.0.0.1:18320`) forwarding OSC 1.0 UDP to QLab (`53000`) or lighting desks (`8000`) |

**Simulator local ports** (bound to `127.0.0.1`; team band `9001–9009`, derived from `team % 100`):
- Robot NT4 servers: `15801–15809`
- Robot DS endpoints: `15101–15109`
- Logical DS local sockets: `15001–15009` (single socket send/receive; real-robot mode binds a separate `1150` status socket via `LogicalDsConfig.statusPort`).
- Dress rehearsal stress test (`npm run rehearsal`): isolated port base `17000` (`17001–17006`, `17101–17106`, `17801–17806`, `17899`, `17900`).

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

## Stage Four Zones, 3D Overlays & Dynamic Perimeter Gate

1. **Four zone kinds** (`StageZoneConfig`):
   - `performance`: main show floor (up to `1.5 m/s` cap; low speed during perimeter check).
   - `interaction`: audience-adjacent zone with an explicit speed cap (draft default `0.8 m/s`, configurable per venue and must be confirmed on real robots).
   - `safety`: outer staff ring; `entry: 'forbid'`, `maxSpeedMps: 0`, cannot be relaxed by overrides, checked against the full rotated robot OBB.
   - `entry-exit`: backstage staging wings (draft default `0.6 m/s`; forbidden during normal show, allowed in `entry_exit` mode).
2. **3D stage overlays (`stage3dOverlays.ts`) & lazy loading (`Stage3DLazy.tsx`)**:
   - Floor, grid, four-zone fills/outlines, trails, perimeter paths/progress, conflict halos, robot status halos, and geofence each occupy strictly increasing Y heights (`STAGE3D_LAYER_Y`, `depthWrite: false`) to prevent z-fighting.
   - `Stage3D` and its `three` / `@react-three/fiber` vendor chunks load lazily when the user opens 3D view, cutting initial entry payload by `-42.2%` (`1,268.89 kB → 733.49 kB`).
3. **Dynamic perimeter self-check (`perimeterCheck.ts`) & Preflight hard gate (`PreflightPanel.tsx`)**:
   - Generates low-speed loop paths along the inner passable boundary of `safety` (draft default `0.5 m/s`, `0.15 m` extra margin).
   - State machine: `idle → running (static_check → running_loop → returning) → passed | failed | aborted`. Any safety intrusion, pose/heading error, drift, spacing violation, overspeed, low battery, link loss, timeout, or E-Stop fails closed.
   - Preflight blocks show start until `multi-DS`, Safety Ladder, show-file four elements, dynamic perimeter (`isPerimeterReadyToStart`), online fleet, battery (`<11.5 V` warn / `<11.0 V` fail), field map, path/zone checks, recording buffer, free disk (`<5 GB` warn / `<1 GB` fail), and start pose (`<= 0.15 m`) all pass.

## Runtime Dispatch, Media Sync, OSC & Post-Show Review

1. **Show start & conflict/yield dispatch**: Pass Preflight (and optional **Show mode** lock), enable via `multi-ds` (`127.0.0.1:5899`), send `arm` over NT4, then broadcast `start(tStartShowUs)` and 10 Hz `ShowClockSample`. When `DispatchController` detects a vision-route conflict, both robots decelerate and stop before the intersection unless the operator assigns priority A/B (keyboard, numpad, macro pad, WebHID, or screen deck). Once clear, `canAutoResumeAfterYield()` lets the yielding robot resume. Yield auto-resume never triggers if global E-Stop or single-robot stop is active or was latched.
2. **Live audio/video & stage LED window**: `useAudioSync` and `useVideoSync` follow `tShowUs + offsetS` at the active rehearsal rate (`0.25x`–`1.0x`), resyncing above `120 ms` (audio) or `150 ms` (video) drift. `?stageVideo=1` syncs over same-origin `BroadcastChannel('roboatc-stage-video')` (`500 ms` heartbeat, `2.5 s` timeout) and blacks out fail-closed on E-Stop, stop, blackout cue, or master disconnect.
3. **OSC 1.0 timecode & cue output (`oscTimecode.ts` + `scripts/osc-udp-bridge.mjs`)**: Encodes `/roboatc/timecode`, `/roboatc/cue/<kind>`, QLab `/cue/<id>/start` (or `/workspace/<ws>/cue/<id>/start`), `/roboatc/state`, and fail-closed E-Stop bursts (`/roboatc/estop` + `/panic` / `/workspace/<ws>/panic`). Both the scheduler and the UDP bridge latch E-Stop and refuse normal cues until explicit confirmed clear (`confirmed: true`), returning to `stopped` without emitting `/start`.
4. **Link quality, Topic browser, AV replay & diagnosis reports**:
   - `linkQuality.ts` tracks bounded-memory per-robot RTT (`min`/`avg`/`p95`/`max`), jitter, packet loss, NT4 throughput, and link events with `healthy` / `degraded` / `critical` alerts.
   - `topicBrowserModel.ts` builds a searchable NT4 topic tree with watch lists, sparklines, one-click pin-to-chart, and formula-safe CSV/JSON export.
   - `replayMediaSync.ts` locks local audio/video playback to JSONL or WPILOG replay time (`recording` or `show` clock, `0.25x`–`4x`, muted in-app by default without touching OS volume).
   - `diagnostics.ts` exports a zero-dependency zip bundle including `post-show-report.md` and summary JSON (perimeter results, footprint provenance, dispatch/yield summary, and sanitized logs).

## Safety Chain (Failure Modes)

- **Console UI crash or disconnect**: `multi-ds` disables all robots after the grace period (default `2 s`, configurable `>= 250 ms`, never off; LAN observer heartbeats never refresh the master timer).
- **`multi-ds` process crash**: The 20 ms DS UDP heartbeat stops; the roboRIO NI NetComm watchdog cuts actuator output within hundreds of milliseconds.
- **Robot code crash**: The `robotCode` trace bit drops in DS status packets and surfaces immediately on the console.
- **Show clock stall (`>750 ms`) or jump**: Robots stop or hold in place and report a fault; recovery requires `stop → arm → start`.
- **Wired LAN E-Stop (`5900`)**: Any authenticated terminal triggers full-fleet `lan.estop.trigger` (`scope: "all"`), even if the master UI disconnected. Clearing E-Stop requires explicit master `confirmed: true` and returns robots only to `disabled`.
- **Controlled `rebootRio` fallback (`5899` master only)**: `{ "type": "rebootRio", "team": <N>, "confirmed": true }` pulses FRC DS Request bit `0x08` (bounded `1.5 s`, clears on disconnect or E-Stop, forces `ENABLED=0` and `RESTART_CODE=0`).
- **Single-robot `0.0.0.0` bind safety**: `--config` permits `localAddress: "0.0.0.0"` only for single-robot bench testing; multi-robot configs colliding on `1110`/`1150` are rejected at startup.
- **Radio & Managed Sim interlocks**: Radio flashing is locked whenever a show is armed/running or any robot is enabled; Managed Sim blocks starts under dry-test lock, real hardware connections, active shows, readonly 5900 mode, or E-Stop, and enters `postEstopHold` after confirmed E-Stop clear.
- **Physical E-Stop**: Always independent of and superior to all software safety chains.

## Release & Distribution (ADR-0007 v2, ADR-0025)

```bash
npm run release -- <version>          # stable release → dist/release/
npm run release -- <version> beta     # rolling beta build → dist/release/
```

- macOS distribution supports three channels (browser `.dmg`, one-line terminal install, Homebrew Cask template in [roboatc.rb](../packaging/homebrew/roboatc.rb)) plus silent in-app updater (restart blocked while armed or running). See [RELEASE.md](./RELEASE.md).
- Linux (Ubuntu `.deb` + `AppImage`) prerequisites, Xvfb recipe, and offline AppImage notes live in [linux/setup.en.md](./linux/setup.en.md) and ADR-0025.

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
