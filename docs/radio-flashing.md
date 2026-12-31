[简体中文](./radio-flashing.zh-CN.md) | **English**

# One-Click Robot Radio Programmer

RoboATC includes a built-in single-radio programming and firmware upgrade workbench (`Radio Flasher` in the left sidebar and quick links on each robot card) powered by the local `@roboatc/radio-flasher` service (`127.0.0.1:5898`).

> **Safety interlock**: Radio programming and firmware upgrades are disabled whenever a show is armed/running or any robot is enabled.

## Supported Radios

| Radio | Model ID | Default Management IP | One-Click Configuration | Firmware Upgrade |
|---|---|---|---|---|
| **OpenMesh OM5P** (white: `OM5P-AN` single-radio 802.11n, `OM5P-AC` v1 dual-radio 802.11ac, `OM5P-AC v2` signed U-Boot) | `om5p` | `192.168.1.1` / `10.TE.AM.1` | OpenWrt UCI over HTTP / SSH / Telnet (`2.4G AP`, `5G AP`, `Bridge`, 4 Mbps limit; accurate `radio0` vs `radio1` mapping) | Online `.bin` `sysupgrade` (3-way `AN` / `AC v1` / `AC v2` guard) or user-installed external `ap51-flash` CLI (no GPL code bundled) |
| **Vivid-Hosting VH-109** (black Wi-Fi 6E V1 / V1.5) | `vh109` | `192.168.69.1` / `radio.local` | Official REST API (`TEAM_ROBOT_RADIO`, `TEAM_ACCESS_POINT`, `NO_BRIDGE`, 6 GHz + optional 2.4 GHz) | `.img.enc` upload + SHA-256 + strict V1/V2 mismatch guard |
| **WCP Robot Radio V2 Global** (`WCP-2212`, outside China) | `wcp-v2` | `192.168.69.1` / `radio.local` | Official Vivid-Hosting REST API (`6 GHz` / `5 GHz` + optional `2.4 GHz`) + V2 Global verification | `.img.enc` upload + SHA-256 + strict V1 / V2-Global / V2-CN guard |
| **WCP Robot Radio V2 China** (`WCP-2806`, China SKU) | `wcp-v2-cn` | `192.168.69.1` / `radio.local` | Official Vivid-Hosting REST API, defaults to **5 GHz** (non-DFS channels `36–48`, `149–165`) + `2.4 GHz` with 6 GHz locked by default; opt-in toggle for official overseas temporary 6 GHz unlock | `.img.enc` upload + SHA-256 + strict V1 / V2-Global / V2-CN guard (accepts WCP-2806 or unified V2 images) |
| **Cudy AC1200** (`TR1200`, orange portable router) | `cudy-tr1200` | `192.168.10.1` → `10.TE.AM.1` | Automated LuCI pipeline: admin password, Wireless Router, auto-update OFF, WAN DHCP, 5 GHz SSID (`<group>-<team>`), LAN IP `10.TE.AM.1`, automatic roboRIO MAC discovery (`00:80:2F`), `IP/MAC Binding` → `10.TE.AM.2`, auto DHCP bounce recovery | Local `.bin` upload via LuCI + SHA-256 |

## Team Number → IP Rules (1–5 Digits)

- **4-digit team** (e.g. `1023`): Radio / LAN IP `10.10.23.1`, roboRIO `10.10.23.2`, mask `255.255.255.0`.
- **5-digit team** (e.g. `12288`, split first 3 digits + last 2 digits, max `25499`): Radio / LAN IP `10.122.88.1`, roboRIO `10.122.88.2`.

## Cudy AC1200 (TR1200) Wiring Checklist

1. **Materials**: Cudy AC1200 (`TR1200`) router + Ethernet cable, `12V DC → 5V 2A+` buck converter, 2-Pin to Type-C adapter.
2. **Power wiring**:
   - Buck output: **Yellow (+)** to Type-C adapter `+`, **Black (-)** to `-` (verify polarity markings on the adapter).
   - Buck input: **Red (+)** to 12V distribution `+`, **Black (-)** to `-`.
   - Plug the 2-Pin Type-C adapter into the Cudy power port.
3. **Ethernet wiring**: Connect roboRIO to the router **LAN** port (**never WAN**).
4. **Troubleshooting**:
   - If the roboRIO is not detected (`00:80:2F` missing / Driver Station shows `None found`), image the roboRIO firmware first and verify the cable is in **LAN**.
   - If `10.TE.AM.2` binding does not take effect immediately, RoboATC automatically toggles the DHCP server OFF and back ON (can also be triggered manually in Advanced settings).

## Temporary Ethernet Alias Protection

When **Auto-manage temporary wired IP alias** is checked:
- If your host already has an IP in the target `/24`, RoboATC reuses it with **zero password prompts**.
- Otherwise, RoboATC asks once for admin privileges to add temporary aliases on the **selected wired Ethernet interface only** and removes them automatically when the job finishes, fails, or is cancelled.
- **Wi-Fi, loopback, and VPN/TUN (`utun*`) interfaces are hard-blocked** and never modified.

## Development & Offline Simulation

```bash
npm run radio:mock   # Starts 127.0.0.1:5898 with built-in mock radios (all 5 variants)
npm run radio        # Starts 127.0.0.1:5898 in live hardware mode
```
