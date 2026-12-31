[简体中文](./0032-radio-flasher.zh-CN.md) | **English**

# ADR-0032: Built-In One-Click Robot Radio Programmer & Firmware Flasher

- **Status**: Accepted
- **Date**: 2026-12-31
- **Context**: RoboATC manages mixed fleets of FRC robots (home teams and guest robots) that use four distinct wireless radio hardware platforms: legacy white **OpenMesh OM5P** (`OM5P-AN` / `OM5P-AC`), **Vivid-Hosting VH-109** (black Wi-Fi 6E V1 / V1.5), **WestCoast Products Robot Radio V2** (`WCP-2212` / Vivid Technologies V2), and **Cudy AC1200 (`TR1200`)** portable routers. Requiring separate OS-specific tools (such as the Windows-only legacy OM5P utility) or manual browser steps for Cudy creates friction on macOS/Linux show-control hosts.

## Decision

1. **Standalone Sidecar Package (`packages/radio-flasher`, `@roboatc/radio-flasher`)**:
   - Follows the ADR-0002 / ADR-0007 v2 sidecar architecture used by `packages/multi-ds`.
   - Zero third-party npm dependencies (Node built-ins only), strictly Apache-2.0.
   - Listens exclusively on `127.0.0.1:5898` (configurable) with localhost-only CORS and Server-Sent Events (`GET /api/jobs/:id/events`) for real-time progress and redacted logs.
   - Enforces a strict **single active job mutex** (one physically connected radio at a time).
2. **Four Radio Drivers**:
   - **Vivid-Hosting VH-109 (`vh109`) & WCP Robot Radio V2 (`wcp-v2`)**: Native HTTP REST API (`GET /status`, `POST /configuration`, multipart `.img.enc` firmware upload with automatic SHA-256 verification). Enforces a **hard V1 vs V2 hardware mismatch guard** across both filename metadata and live `/status` fingerprints to prevent bricking.
   - **Cudy AC1200 (`cudy-tr1200`)**: Automated LuCI HTTP session pipeline implementing the full wiring/network workflow: login + CSRF token extraction, Wireless Router mode + auto-update OFF + WAN DHCP + 5 GHz SSID (`<group>-<team>`, e.g., `GL2C-1023`) + repeated-team default credentials, LAN IP `10.TE.AM.1/24` (supporting 1–5 digit team numbers up to `25499`, e.g., `12288 → 10.122.88.1`), automatic roboRIO MAC discovery by NI OUI `00:80:2F`, `IP/MAC Binding` to `10.TE.AM.2`, and automatic DHCP Server OFF → ON bounce recovery when binding does not immediately take effect. Includes a sanitized assisted-fallback parameter card if an uncaptured stock firmware revision alters LuCI endpoints.
   - **OpenMesh OM5P (`om5p`, `OM5P-AN` / `OM5P-AC`)**: Clean-room Apache-2.0 OpenWrt UCI configuration generator and HTTP/SSH/Telnet transport + running-OpenWrt `sysupgrade` with `AN`/`AC` guard. Never embeds or copies GPL `ap51-flash` code (Red Line 1); bare-metal bootloader flashing invokes a user-installed external `ap51-flash` binary only when explicitly selected.
3. **Automatic Temporary Wired IP Alias Management**:
   - Automatically adds/removes temporary same-subnet IP aliases (`192.168.69.2`, `192.168.10.2`, `192.168.1.2`, `10.TE.AM.5`) on a user-selected **wired Ethernet interface only** (batching into one macOS admin prompt when possible) and guarantees cleanup in `finally`.
   - Hard-blocks modifying Wi-Fi, loopback, or VPN/TUN (`utun*`) interfaces.
4. **Safety Interlock & Hardware-Free Verification**:
   - Console UI hard-locks all radio programming/flashing whenever a show is armed/running or any robot is enabled.
   - Ships with an in-process 4-radio mock simulator (`--mock`, ADR-0005) for deterministic offline unit tests and Playwright GUI smoke testing.
   - Successful programming records `radioModel` into the robot's local hardware profile (`roboatc.robots.radios`).

## Consequences & Real-Hardware Boundaries

- **Verified offline**: Team subnet math (1–5 digits), SHA-256 & V1/V2/AN-AC guards, Wi-Fi alias protection, password redaction, and full one-click configuration + firmware upgrade flows against all 4 simulated radios over HTTP/SSE and Console UI.
- **Pending real-hardware capture**: Stock Cudy TR1200 LuCI form field names across firmware revisions and legacy OM5P locked-firmware variants remain flagged for real-device capture; assisted fallback ensures operators are never blocked in the field.
