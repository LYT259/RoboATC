[简体中文](./0032-radio-flasher.zh-CN.md) | **English**

# ADR-0032: Built-In One-Click Robot Radio Programmer & Firmware Flasher

- **Status**: Accepted
- **Date**: 2026-12-31
- **Context**: RoboATC manages mixed fleets of FRC robots (home teams and guest robots) that use five distinct wireless radio hardware variants: legacy white **OpenMesh OM5P** (`OM5P-AN` single-radio 802.11n, `OM5P-AC` v1 dual-radio 802.11ac, and `OM5P-AC v2` signed U-Boot revision), **Vivid-Hosting VH-109** (black Wi-Fi 6E V1 / V1.5), **WestCoast Products Robot Radio V2 Global** (`WCP-2212`, 2.4 / 5 / 6 GHz), **WestCoast Products Robot Radio V2 China** (`WCP-2806`, 5 GHz + 2.4 GHz with 6 GHz disabled by default for China SRRC regulations plus official overseas temporary unlock), and **Cudy AC1200 (`TR1200`)** portable routers. Requiring separate OS-specific tools (such as the Windows-only legacy OM5P utility) or manual browser steps for Cudy creates friction on macOS/Linux show-control hosts.

## Decision

1. **Standalone Sidecar Package (`packages/radio-flasher`, `@roboatc/radio-flasher`)**:
   - Follows the ADR-0002 / ADR-0007 v2 sidecar architecture used by `packages/multi-ds`.
   - Zero third-party npm dependencies (Node built-ins only), strictly Apache-2.0.
   - Listens exclusively on `127.0.0.1:5898` (configurable) with localhost-only CORS and Server-Sent Events (`GET /api/jobs/:id/events`) for real-time progress and redacted logs.
   - Enforces a strict **single active job mutex** (one physically connected radio at a time).
2. **Five Radio Variant Drivers**:
   - **Vivid-Hosting VH-109 (`vh109`), WCP Robot Radio V2 Global (`wcp-v2`, `WCP-2212`), and WCP Robot Radio V2 China (`wcp-v2-cn`, `WCP-2806`)**: Native HTTP REST API (`GET /status`, `POST /configuration`, multipart `.img.enc` firmware upload with automatic SHA-256 verification). Enforces a **hard 3-way hardware mismatch guard** (`vh109` vs `wcp-v2` vs `wcp-v2-cn`) across both filename metadata and live `/status` fingerprints (while allowing unified V2 firmware packages on both V2 regional SKUs and blocking them on `vh109`). On `wcp-v2-cn`, enforces 5 GHz legal non-DFS channels (`36–48`, `149–165`) and blocks 6 GHz unless the operator explicitly opts into official overseas temporary unlock (e.g. FIRST Championship).
   - **Cudy AC1200 (`cudy-tr1200`)**: Automated LuCI HTTP session pipeline implementing the full wiring/network workflow: login + CSRF token extraction, Wireless Router mode + auto-update OFF + WAN DHCP + 5 GHz SSID (`<group>-<team>`, e.g., `GL2C-1023`) + repeated-team default credentials, LAN IP `10.TE.AM.1/24` (supporting 1–5 digit team numbers up to `25499`, e.g., `12288 → 10.122.88.1`), automatic roboRIO MAC discovery by NI OUI `00:80:2F`, `IP/MAC Binding` to `10.TE.AM.2`, and automatic DHCP Server OFF → ON bounce recovery when binding does not immediately take effect. Includes a sanitized assisted-fallback parameter card if an uncaptured stock firmware revision alters LuCI endpoints.
   - **OpenMesh OM5P (`om5p`: `OM5P-AN` / `OM5P-AC` v1 / `OM5P-AC v2`)**: Clean-room Apache-2.0 OpenWrt UCI configuration generator (single-radio `radio0` + `hwmode` for `OM5P-AN`, dual-radio `radio0`/`radio1` for `OM5P-AC` & `OM5P-AC v2`) and HTTP/SSH/Telnet transport + running-OpenWrt `sysupgrade` with 3-way `AN` / `AC v1` / `AC v2` filename & live sub-model guard. Never embeds or copies GPL `ap51-flash` code (Red Line 1); bare-metal bootloader flashing invokes a user-installed external `ap51-flash` binary only when explicitly selected.
3. **Automatic Temporary Wired IP Alias Management**:
   - Automatically adds/removes temporary same-subnet IP aliases (`192.168.69.2`, `192.168.10.2`, `192.168.1.2`, `10.TE.AM.5`) on a user-selected **wired Ethernet interface only** (batching into one macOS admin prompt when possible) and guarantees cleanup in `finally`.
   - Hard-blocks modifying Wi-Fi, loopback, or VPN/TUN (`utun*`) interfaces.
4. **Safety Interlock & Hardware-Free Verification**:
   - Console UI hard-locks all radio programming/flashing whenever a show is armed/running or any robot is enabled.
   - Ships with an in-process 5-variant mock simulator (`--mock`, ADR-0005) for deterministic offline unit tests and Playwright GUI smoke testing.
   - Successful programming records `radioModel` into the robot's local hardware profile (`roboatc.robots.radios`).

## Consequences & Real-Hardware Boundaries

- **Verified offline**: Team subnet math (1–5 digits), SHA-256 & 3-way Vivid (`vh109` / `wcp-v2` / `wcp-v2-cn`) & 3-way OM5P (`OM5P-AN` / `OM5P-AC` / `OM5P-AC-v2`) guards, China 6 GHz lock & overseas unlock flow, Wi-Fi alias protection, password redaction, and full one-click configuration + firmware upgrade flows against all 5 simulated radio variants over HTTP/SSE and Console UI.
- **Pending real-hardware capture**: Stock Cudy TR1200 LuCI form field names across firmware revisions and legacy OM5P locked-firmware variants remain flagged for real-device capture; assisted fallback ensures operators are never blocked in the field.
