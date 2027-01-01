[简体中文](./RUNBOOK.zh-CN.md) | **English**

# RoboATC Show-Day Runbook

Operational checklist and failure decision trees for show day. Follow the sections in order for a safe start; when an alert fires, use the decision trees below.

> **Real-hardware boundary**: Offline simulation, multi-DS, wired-LAN monitoring, media sync, 5-variant mock radio flashing, localhost OSC 1.0 UDP bridging, managed simulation, the 6-robot dress rehearsal, and **37 headless muted GUI smoke suites (480 checks)** pass. On real hardware, read-only roboRIO NT4 telemetry has been verified; live motor enable, Safety Ladder progression, real-stage perimeter checks, multi-robot wired-LAN runs, physical radio flashing (Cudy TR1200 / legacy OM5P revisions), and venue QLab/lighting UDP links remain **pending bench and stage testing**. Keep dry-test lock on until bench checks pass.

---

## 1. Day-Before Setup Checklist

| # | Item | Action | Verify |
|---|---|---|---|
| 1 | Master host (Mac/Linux) | Charged + AC power connected; disable auto-sleep | Battery >= 80%, display awake |
| 2 | RoboATC app | Launch desktop app (install channels in [RELEASE.md](./RELEASE.md) / [linux/setup.en.md](./linux/setup.en.md)) | App starts clean; sidecars ready |
| 3 | macOS network permission | Allow **Local Network** prompt on first connection (not required on Linux) | Preflight shows `multi-DS` green |
| 4 | Robot radios | Program and verify one radio at a time in **Radio Flasher** (`127.0.0.1:5898`, see [radio-flashing.md](./radio-flashing.md)) on a wired Ethernet adapter; never touch Wi-Fi or VPN/TUN | Each robot reachable on `10.TE.AM.2`; `radioModel` recorded |
| 5 | Real-robot IP aliases | Multi-robot macOS: `sudo ./scripts/setup-aliases.sh add <iface> <teams...>` (single-robot bench config may use `"localAddress": "0.0.0.0"`) | `status` shows `OK` for every team |
| 6 | Guest robots (if any) | Complete [Guest Robot Onboarding](./guest-robot-onboarding.md): tape-measured bumpers + `settings.json` + OBB margin check (`>= 0.15 m`) | Zero bumper/zone conflicts |
| 7 | Wired LAN stations (`5900`) | Start `multi-ds` with `--lan-host <ip> --lan-port 5900 --lan-token <secret> --lan-cidr <subnet>`; open Director/Backstage views (`?lanRole=director&lanUrl=...&lanToken=...`) | All stations online; test one-click E-Stop |
| 8 | Physical keypad / WebHID | Plug in USB numpad, macro pad, or WebHID button board; verify key map in Radar panel | `F12` / `Numpad0` / `Space` latch E-Stop; priority A/B respond |
| 9 | Audio, video & stage LED | Import local audio/video, verify offsets & cues, open `?stageVideo=1` on the LED output display (`F` for fullscreen) | Sync follows clock; E-Stop triggers instant black screen |
| 10 | OSC 1.0 bridge (if used) | Run `npm run osc-bridge -- --target-host <ip> --target-port 53000` (QLab) or `8000` (lighting); verify `/roboatc/timecode` and E-Stop `/panic` | Venue desk receives cues; E-Stop latches bridge |
| 11 | Offline rehearsal & backup | Run `npm run rehearsal -- --quick` or verify the show in **Managed Sim** / 2.5-minute showcase template; save `roboatc-show-bundle` to USB; check `npm run aggregate` (`:15810`) if using AdvantageScope | Rehearsal passes; bundle on USB |

---

## 2. Show-Day Preflight (30 Minutes Before Doors)

1. **Open RoboATC** and check top status indicators for `multi-DS` (`127.0.0.1:5899`), NT4 robot links (`5810`), and wired-LAN stations (`5900`, if enabled).
2. **Check Link Quality & NT4 Topic Browser**:
   - Confirm every active robot reads `healthy` in **Link Quality** (RTT `< 30 ms`, jitter `< 10 ms`, loss `< 2%`, zero recent disconnects).
   - If a subsystem looks stale, inspect live values in the **Topic Browser** before enabling motors.
3. **Verify stage four zones** in Radar or 3D view (3D loads on demand):
   - Confirm `safety` ring matches physical staff barriers (robots strictly forbidden).
   - Confirm `interaction` speed cap and `entry-exit` boundaries match venue briefing (field-confirmed on real robots; never use unverified speeds near an audience).
4. **Verify Safety Ladder & Dry-Test Lock**:
   - During wiring or robot placement, keep **Dry-test lock** ON (and never leave Managed Sim running when switching to real robots).
   - For first movement after power-up or code changes, step through `P1` (5%) → `P2` (25%) → `P3` (100% of `1.5 m/s` cap).
5. **Run Dynamic Low-Speed Perimeter Check** (Preflight hard gate):
   - Clear the stage floor; staff stay inside the outer `safety` ring.
   - Start the perimeter check (`static_check → running_loop → returning`).
   - Confirm every active robot completes the inner-boundary loop with zero safety-zone intrusions, zero spacing violations, and returns to its start pose.
6. **Review Preflight Panel** (all items green before start):
   - [ ] `multi-DS` connected
   - [ ] Safety Ladder at intended show tier
   - [ ] Show-file four elements present (paths, audio, video, perimeter)
   - [ ] Dynamic perimeter self-check passed (`passed`, 100% of active fleet)
   - [ ] All active robots online and within `0.15 m` of path start
   - [ ] Battery voltage healthy (`<11.5 V` warn; `<11.0 V` swap battery before start)
   - [ ] Zero path / OBB / stage-zone violations
   - [ ] Free disk space `>= 5 GB` (`<1 GB` blocks recording)
   - [ ] Previous recording exported or buffer clean
7. **Enter Show Mode** (optional lock): forces `1.0x` playback rate, hides editing and radio flashing, keeps global E-Stop prominent.

---

## 3. Running the Show

1. Confirm all people are behind the `safety` zone boundary and LED window (`?stageVideo=1`) shows clean standby black.
2. Click **Start Show** — all robots start on the shared show clock; audio, video, OSC timecode (if connected), and automatic recording start in sync.
3. Live controls during the show:
   - **Hold / Resume**: freezes or resumes the show clock (and synced media) while robots hold position.
   - **Conflict prediction & priority dispatch**: when a vision task (such as YOLO pickup) causes a predicted intersection, the radar and 3D stage highlight the conflict halo and ETA countdown.
     - Without operator input, both robots decelerate and stop before the conflict point.
     - Press **Priority A** (`Numpad+` / `Q`) or **Priority B** (`Numpad-` / `E`) on the keypad or screen deck. The yielding robot waits, then auto-resumes once the priority robot clears the conflict zone.
   - **Stalled intake / task switch**: select the robot (`Numpad1`–`6` / `1`–`6`) and press **Cancel intake & switch task** (`Numpad*` / `X`).
   - **Single-robot stop** (only when `--enable-single-stop` is enabled): select robot and press `Numpad.` / `S`. Isolated from global E-Stop; never auto-resumes.
   - **Global E-Stop**: `Space`, `F12`, `Numpad0`, WebHID E-Stop, or the E-Stop button on **any** master/director/backstage/observer terminal. Latches immediately across the entire fleet, blacks out the stage LED window, and sends `/roboatc/estop` + `/panic` over the OSC bridge.
   - **`N` key**: drop a timestamped rehearsal cue note into the log.
   - **End Show**: full stop + disable.

> **Critical rule**: Yield auto-resume **never** applies after global E-Stop or single-robot stop. Clearing E-Stop requires explicit master confirmation (`confirmed: true`) and leaves robots `disabled` until manually re-enabled.

---

## 4. After the Show

1. Review the recording in **Recordings** with synchronized local audio/video (muted in-app by default so playback does not disturb the venue; adjust in-app volume without changing OS volume).
2. Export the **JSONL log**, **WPILOG** (opens in AdvantageScope), and **Diagnostic Bundle** (includes structured `post-show-report.md` with perimeter metrics, footprint sources, and conflict/yield summary).
3. Export Link Quality or Topic Browser snapshots (CSV/JSON) if any network jitter or drop occurred.
4. Quitting with unexported data triggers a safeguard prompt; export before closing.
5. Keep robots disabled and remove power before handling mechanisms.

---

## 5. Failure Decision Trees

### Robot offline / lost
```
Card, radar, or Link Quality shows robot offline / critical
├── Was the robot moving?
│   └── Yes → robot stops on its own (clock loss >750 ms + DS watchdog)
├── Check power breaker, Ethernet/radio LEDs, and IP route (numeric IP, no .local)
├── Power-cycle roboRIO if needed
│   └── After reconnect: card returns to "disabled" → re-verify pose → segment rerun or restart
└── Unrecoverable → park robot off stage, remove from active fleet, re-run Preflight
```

### Global E-Stop latched (or roboRIO refuses to clear E-Stop)
```
Global E-Stop active (latched across all robots; LED blacked out; OSC bridge latched)
├── Confirm stage is physically clear and identify why E-Stop was triggered
├── On Master console only: explicit two-step Clear E-Stop (confirmed: true)
│   └── Robots return to "disabled" (never auto-enable or auto-resume)
└── If a specific roboRIO image stays E-Stopped after restartCode:
    ├── Localhost 5899 master fallback: issue confirmed rebootRio (Request 0x08, 1.5 s pulse)
    └── Or physically power-cycle the roboRIO, wait for link + disabled state, then re-run Preflight
```

### `multi-DS` process lost (`5899`)
```
Console shows "multi-DS disconnected"
├── Robots have stopped (20 ms DS heartbeat stopped → NetComm watchdog cut output)
├── Desktop Tauri app → backend panel: Stop, then Start
├── Browser dev mode → restart `npm run ds` in terminal
└── Port conflict → check listeners: lsof -i :5899 -i :5900
```

### Wired LAN station disconnected (`5900`)
```
Director / Backstage station shows heartbeat lost
├── Master console and show continue safely (observer drops never refresh or break master)
├── Check Ethernet cable, switch port, pairing token, and --lan-cidr subnet
└── Note: even if the master UI disconnects, an already-connected 5900 station can still trigger global E-Stop on multi-DS
```

### Stage LED window blacked out or out of sync (`?stageVideo=1`)
```
LED window switches to pure black
├── Check reason: E-Stop latched? Show stopped? Blackout cue active? Master disconnected >2.5 s?
├── If unintentional disconnect → reopen or refresh ?stageVideo=1 from Master (same origin)
└── Never bypass fail-closed blackout during an active E-Stop
```

### OSC bridge E-Stop latched or venue desk misses cues (`18320`)
```
QLab / lighting desk stops receiving cues or bridge shows estopLatched
├── Check if global E-Stop was triggered (bridge refuses normal cues until explicit clearEstop confirmed:true)
├── Verify target host IP, UDP port (53000 QLab / 8000 lighting), and wired LAN route
├── Confirm bridge process is running (`npm run osc-bridge`) or run `--self-test` offline
└── Never clear OSC E-Stop latch before the stage itself is cleared
```

### Radio Flasher locked or Cudy `10.TE.AM.2` binding not active (`5898`)
```
Radio Flasher buttons disabled or robot not found on 10.TE.AM.2
├── Buttons disabled → disarm show and disable all robots first (safety interlock)
├── Selected Wi-Fi or VPN/TUN adapter → switch to a physical wired Ethernet adapter
├── Cudy TR1200 missing roboRIO (00:80:2F) → verify cable is in LAN (not WAN) and roboRIO is imaged
└── Binding saved but IP not assigned → trigger DHCP OFF → ON bounce in Advanced settings, then re-verify
```

### Console UI crash / white screen
```
Master UI unresponsive or closed
├── Robots stop automatically (multi-DS 2 s grace timer disables fleet; >750 ms clock loss stops motion)
├── Reopen RoboATC → edits recover from autosave; crash recovery banner prompts export if needed
└── Re-run Preflight → re-arm → resume from the current segment
```

### Clock-jump warning or zone violation fault
```
Robot reports "clock jump" or "safety zone violation"
├── Safety chain worked as designed — robot stopped or held position
├── For clock jump: check host CPU stall or sleep settings
├── For zone violation: inspect stage zone polygon vs. real robot odometry/bumper constants
└── Recovery: stop → fix root cause → re-verify perimeter/Preflight → arm → start
```

### Low battery (`<11.0 V`)
```
Preflight or telemetry shows <11.0 V
├── Before show → swap battery, re-place robot within 0.15 m of start, re-verify Preflight
└── During show → finish only if short segment and voltage stays above brownout; otherwise hold/end show and swap
```

---

## 6. Suggested Staffing

| Role | Count | Duties |
|---|---|---|
| Master Operator | 1 | Runs Master console, Preflight, perimeter check, Link Quality watch, keypad priority dispatch, Start/Hold/E-Stop |
| Director / Backstage Monitor | 1–2 | Watches wired-LAN `5900` read-only view, cues stage/AV/OSC, holds independent one-click E-Stop |
| Field Safety / Mechanic | 1+ | Stays inside outer `safety` ring, handles robot placement, battery swaps, and physical E-Stop |

Physical E-Stop always overrides software E-Stop. Any crew member may stop the show immediately if safety is in doubt.
