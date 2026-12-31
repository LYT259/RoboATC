[简体中文](./README.zh-CN.md) | **English**

# @roboatc/multi-ds

A homegrown multi-DS: one process runs N logical Driver Stations (default = the sim topology's 9001–9009 band; the show requirement is a 4–6 robot fleet), each sending enable heartbeats (FRC DS protocol) to its roboRIO, plus an optional wired-Ethernet LAN multi-station hub (§10.10 / §10.26).

## Process contract (ADR-0002)

- Independent Node process: `npm run ds` (entry `src/main.ts`; for real-robot addressing add `-- --config <file>`, see below);
- Exposes a localhost WebSocket control API to the master console UI (port **5899**, backward-compatible with `MultiDsControl` / `MultiDsStatusMsg` in `@roboatc/show-protocol`);
- Does not depend on the master UI staying alive: after the master UI crashes/disconnects/stalls beyond the grace period (default 2 s, tunable via `--grace-ms >= 250`, cannot be disabled), all robots are automatically disabled (observer heartbeats never refresh the master grace timer);
- The protocol implementation references only facts from `docs/protocol/ds-protocol-2026.md` and FRCture / ds-rs (MIT/Apache-2.0);
  **Copying OpenDS code is forbidden** — a license red line, see CLAUDE.md.

## LAN multi-station hub (§10.10 / §10.26 / ADR-0014)

Enable the wired-switch LAN hub via `--lan-host`:

```bash
npm run ds -- \
  --lan-host 0.0.0.0 \
  --lan-port 5900 \
  --lan-token <pairing-secret> \
  --lan-cidr 192.168.10.0/24 \
  --enable-single-stop
```

- **Single-master division preserved**: at most one active `master` holds fleet enable/disable/clear-estop/progress-publishing authority. By default, remote LAN clients cannot claim `master` (`--allow-lan-master` is off by default), and duplicate master claims are rejected with an alert.
- **Read-only director & backstage subscriptions**: `director`, `backstage`, `observer`, and `standby` terminals authenticate with the pairing token (constant-time check) and LAN CIDR guard on port 5900 using the canonical `@roboatc/show-protocol` `lan-monitor.ts` wire protocol (`lan.hello` / `lan.welcome` / `lan.heartbeat` / `lan.heartbeat.ack` / `lan.snapshot` / `lan.snapshot.request` / `lan.alert` / `lan.error`), receiving real-time fleet robot status, stage zones (`entry-exit`, etc.), task/show progress, terminal roster, and alerts. Localhost port 5899 remains 100% backward-compatible with `MultiDsControl` / `MultiDsStatusMsg`.
- **One-click global E-Stop from any connected terminal**: any authenticated terminal (`master` / `director` / `backstage` / `observer` / `standby`) can send `lan.estop.trigger` (`scope: "all"`, receiving `lan.estop.ack`) on port 5900 or `{ "type": "estopAll" }` on localhost 5899 with zero robot selection and zero confirmation. Even if `selectedRobotIgnored` / `selectedTeam` / `team` is present, global E-Stop always hard-stops every robot directly through `DsBackend.estop`. Repeated or concurrent E-Stop presses are idempotently latched and audited — never toggled off.
- **Isolated optional single-robot stop**: gated behind `--enable-single-stop` (default off) and separated from global E-Stop (`{ "type": "stopRobot", "team": <N> }` / `clearSingleStop`). Requires an explicit known team, disables only that robot and holds it out of `enableAll`, never affects other robots, never downgrades an active E-Stop, and is forbidden for read-only stations by default.
- **No auto-resume after E-Stop**: yield auto-resume (`resumeAfterYield`) is hard-blocked while E-Stop is active and remains blocked after `clearEstop` / `clearEstopAll` / `lan.estop.clear` until an explicit manual re-enable succeeds. `lan.estop.clear` / `clearEstopAll` requires `{ "confirmed": true }` from the master and returns robots only to `disabled`.

## Protocol backend abstraction (§10.14 / ADR-0016, wired 2026-09-18)

`src/backend.ts` defines the `DsBackend` interface plus a registry; `src/main.ts` obtains its backend through
`requireBackend(ROBORIO_BACKEND_ID)` and never touches `LogicalDs`, sockets or packet layout. A future Systemcore
backend registers under its own id and the control API / grace-period watchdog / LAN hub / status broadcast stay untouched.

Invariants of the roboRIO backend (`RoboRioDsBackend`): instances are created **once from the endpoint list** at
construction; a command naming a team the backend does not own is refused with a warning — it never lazily spawns
an un-started LogicalDs (an instance with no socket silently drops every packet, including e-stop).

## Real-robot addressing (--config, landed 2026-08-29)

The default remains the sim topology (127.0.0.1 + port separation, regression baseline unchanged). Real-robot deployment uses a JSON config:

```json
{ "robots": [{
    "team": 9999,
    "localAddress": "10.TE.AM.5",
    "robotAddress": "roboRIO-TEAMNO-FRC.local",
    "controlPort": 1110, "robotPort": 1110, "statusPort": 1150
}] }
```

`npm run ds -- --config ds-endpoints.json`. Omitted ports fall back to the FRC defaults (control 1110 / status 1150, see ds-protocol-2026.md). `localAddress` is this machine's address on the robot network (from DHCP, the `10.TE.AM.5` alias set up by `scripts/setup-aliases.sh`, or `0.0.0.0` for single-robot auto-IP bench testing — multi-robot configs sharing ports 1110/1150 must use distinct `localAddress` values and are validated at startup). Localhost `5899` master sessions also expose a confirmation-gated `rebootRio` (`{ "type": "rebootRio", "team": <N>, "confirmed": true }`, Request bit `0x08`, bounded 1.5 s pulse cleared on link drop, never enables or allows auto-resume) as a fallback if a roboRIO image requires a reboot to clear an E-Stop latch.

## Safety checklist (every change to this package must pass item by item and record it in the commit message)

1. Process killed with `kill -9` → all robots disabled within ~1 s? (DS watchdog path; no "keep enabled gracefully" logic allowed)
   — verified on sim 2026-08-18: ✓ (512 ms, gate 3 of `npm run probe:ds`)
2. Grace period after master UI disconnect/stall expires → all disabled? Grace period tunable (`>= 250 ms`) but cannot be turned off, and observer pings never refresh it?
3. estop cannot be reset by any automatic logic or repeat E-Stop click; only explicit master `clearEstop` / `clearEstopAll({ confirmed: true })` / `lan.estop.clear({ confirmed: true })`, returning to `disabled` and never triggering auto-resume?
4. No reconnect/hot-swap optimization may skip or delay the heartbeat period; transport stays fail-closed on unlinked robots and network jitter timeouts (never auto-re-enabling when link recovers)?
5. May any control command lazily create a "phantom" LogicalDs (a team outside the endpoint list, never `start()`ed → no socket → every packet, e-stop included, silently dropped)?
   It must not: the backend routes by team, refuses unknown teams with a warning and hub alert, and instances are fixed at construction.
6. LAN hub enforces pairing token (constant-time), same-LAN/CIDR subnet restriction, and read-only vs. master privilege separation while keeping one-click `estopAll` available to every authenticated terminal (even if master already disconnected)?
7. Optional single-robot stop (`stopRobot`) is strictly isolated from global E-Stop (`estopAll`) — disabled unless opted in, requires a valid team, affects only that team, and never clears or weakens an E-Stop latch?
