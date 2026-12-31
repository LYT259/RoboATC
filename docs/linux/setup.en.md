[简体中文](./setup.md) | **English**

# Linux (Ubuntu) Setup & Platform Differences

RoboATC supports Ubuntu Linux from the same codebase as macOS. macOS remains the primary show-control host, while Ubuntu provides a full development, simulation, backup console, and packaging environment. Linux distribution choices are documented in [ADR-0025](../decisions/0025-linux-distribution.md).

> **Real-hardware boundary**: Headless simulation, unit tests, console builds, Xvfb GUI verification, native Wayland GUI launch, and `.deb` / `AppImage` packaging have been verified on Ubuntu 26.04 LTS (`x86_64`). Live multi-robot enable on real roboRIO hardware over Linux is **pending real-robot bench testing**.

## Verified Compatibility Matrix (Ubuntu 26.04 LTS · x86_64)

| Area | Status | Notes |
|---|---|---|
| `npm install` / `typecheck` / `build` / unit tests | Verified | Requires Node `>= 23.6` |
| Headless `sim` + `ds` + `probe` / `probe:ds` loop | Verified | Runs over `127.0.0.1` ports; no display or IP aliases needed |
| `tauri:dev` GUI under Xvfb (headless/SSH) | Verified | Requires the X11/WebKit flags in §3.2 |
| Native Wayland desktop session (GNOME) | Verified | Runs out of the box with no extra `WEBKIT_*` flags |
| `.deb` package install (`apt install`) & launch | Verified | See §6 for bundle target flags |
| `AppImage` build (online or offline chain) & launch | Verified | Needs `libfuse2` or `APPIMAGE_EXTRACT_AND_RUN=1` |
| mDNS (`avahi-daemon` + `libnss-mdns`) | Verified | Resolves `.local` hosts out of the box on Ubuntu Desktop (prefer numeric IPs on show day) |
| Real-robot live enable on Linux | Pending bench test | Read-only networking and secondary IPs work; motor enable awaits bench run |

## 1. Node.js (`>= 23.6` Required)

`package.json` requires Node `>= 23.6` because `npm run sim`, `npm run ds`, and test scripts run `.ts` files directly with native type stripping.

Ubuntu apt repositories may ship Node 22.x, which is too old. Install Node 24 LTS via the official tarball (no `sudo` required) or `nvm`:

```bash
V=v24.11.1
curl -fsSLO "https://nodejs.org/dist/$V/node-$V-linux-x64.tar.xz"
mkdir -p ~/.local && tar -xJf "node-$V-linux-x64.tar.xz" -C ~/.local
mv ~/.local/node-$V-linux-x64 ~/.local/node24 && rm "node-$V-linux-x64.tar.xz"
export PATH="$HOME/.local/node24/bin:$PATH"   # persist in ~/.profile
```

If downloads from official registries are slow in your network region, configure an npm mirror (`npm config set registry ...`), Node binary mirror, or local apt mirror as needed.

## 2. Headless Development & Verification (No GUI Needed)

The entire non-GUI workflow matches macOS:

```bash
npm install
npm run typecheck
npm run build
npm run regression -- --no-robot --no-gui
npm test -w @roboatc/multi-ds
npm test -w @roboatc/fake-robot
```

For interactive simulation over SSH or headless hosts, run `npm run sim`, `npm run ds`, and `npm run probe` / `npm run probe:ds`. Simulator endpoints bind to `127.0.0.1` on separate ports (NT4 `15801–15809`, robot DS `15101–15109`, logical DS `15001–15009`), so no secondary IP aliases or display are required.

## 3. Tauri Desktop Shell (GUI Development & Packaging)

### 3.1 Toolchain & System Libraries

1. **Rust**: install via `rustup` (stable toolchain).
2. **Tauri v2 build dependencies** (Ubuntu 24.04 / 26.04):

```bash
sudo apt install -y libwebkit2gtk-4.1-dev build-essential curl wget file \
  libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev
```

3. **Optional tools**: `xvfb x11-apps imagemagick` (headless GUI verification and screenshots), `avahi-utils` (mDNS diagnostics).
4. **Runtime-only packages** (installing a prebuilt `.deb` without compiling):

```bash
sudo apt install -y libwebkit2gtk-4.1-0 libayatana-appindicator3-1 librsvg2-common
```

### 3.2 Headless / SSH GUI Verification Recipe

On a machine with a real GNOME Wayland desktop, RoboATC launches directly with no extra environment variables. When running GUI checks over SSH inside a virtual framebuffer (`Xvfb`), use:

```bash
export DISPLAY=:99 GDK_BACKEND=x11
export WEBKIT_DISABLE_DMABUF_RENDERER=1 WEBKIT_DISABLE_COMPOSITING_MODE=1 LIBGL_ALWAYS_SOFTWARE=1
export LANG=C.UTF-8 LC_ALL=C.UTF-8
Xvfb :99 -screen 0 1440x900x24 &
dbus-run-session -- npm run tauri:dev
```

Why each flag matters:
- `GDK_BACKEND=x11`: prevents GTK from attaching to an existing physical Wayland socket (`/run/user/$UID/wayland-0`) instead of Xvfb.
- `WEBKIT_DISABLE_DMABUF_RENDERER=1` + `WEBKIT_DISABLE_COMPOSITING_MODE=1` + `LIBGL_ALWAYS_SOFTWARE=1`: avoids blank WebKitGTK frames on GPU-less virtual displays. Not needed on real GPU desktops.
- `dbus-run-session`: provides a session bus for portal/WebKit initialization under bare SSH.
- `LANG=C.UTF-8`: avoids harmless UTF-8 window title conversion warnings.
- Inspect windows with `xlsclients` or `xwininfo -root -tree`, and capture screenshots with `import -window root out.png`. Under `APPIMAGE_EXTRACT_AND_RUN=1`, the X client name appears as `AppRun` rather than `roboatc`.

## 4. Secondary IP Aliases for Real Robots

For multi-robot real-hardware deployment, each logical DS binds its team's conventional `10.TE.AM.5` address (for example, team `9001` → `10.90.1.5`). For single-robot bench testing, `multi-ds --config` also accepts `"localAddress": "0.0.0.0"` so no alias is needed.

On Linux, add temporary aliases on your wired robot interface (`<iface>`, such as `eth0` or `enp0s31f6`):

```bash
# Add temporary secondary IP (lost on reboot or link bounce)
sudo ip addr add 10.90.1.5/24 dev <iface>

# Inspect configured addresses
ip -4 addr show dev <iface>

# Remove temporary alias
sudo ip addr del 10.90.1.5/24 dev <iface>
```

To persist aliases across reboots with NetworkManager (`nmcli`), add secondary IPv4 addresses to the wired connection profile and bring it up (`nmcli con mod "<conn>" +ipv4.addresses 10.90.1.5/24 && nmcli con up "<conn>"`). Note that `nmcli con up` briefly bounces the interface (1–2 seconds on Wi-Fi/Ethernet).

> On macOS, `scripts/setup-aliases.sh` automates `ifconfig` aliases. A dedicated Linux wrapper script is tracked alongside Linux packaging in ADR-0025.

## 5. Platform Differences vs. macOS

- **No Local Network permission dialog**: Linux has no equivalent to macOS 15+ TCC Local Network prompts.
- **Firewall (`ufw`)**: Outbound traffic (UDP `1110`/`1150` DS, TCP `5810` NT4, TCP `1740` DS) is allowed by default. The `multi-ds` master API binds strictly to `127.0.0.1:5899` and needs no firewall rule. If you enable the wired-LAN multi-station monitoring hub on port `5900` (`--lan-host`) or share a simulator/aggregator (`15810`) with another host, allow only the required port on the wired show interface (for example, `sudo ufw allow in on <iface> to any port 5900 proto tcp`).
- **mDNS**: Ubuntu Desktop includes `avahi-daemon` and `libnss-mdns`, so `roboRIO-XXXX-FRC.local` resolves out of the box. On show day, still prefer explicit numeric IPs (`10.TE.AM.2` / `172.22.11.2`) for deterministic routing and GradleRIO deploy.
- **Architecture**: Most Linux show/dev machines are `x86_64` (`amd64`); ARM64 Linux builds follow the same Tauri toolchain on `aarch64` hosts.

## 6. Packaging (`.deb` & `AppImage`)

In `apps/console/src-tauri/tauri.conf.json`, the default `bundle.targets` on `beta` currently lists `["dmg", "app"]` for macOS releases. On Linux, pass `--bundles` explicitly:

```bash
npm run tauri:build -- --bundles deb,appimage
# Output: apps/console/src-tauri/target/release/bundle/{deb,appimage}/
```

- **`.deb`**: Installs cleanly with `sudo apt install ./RoboATC_<version>_amd64.deb`.
- **`AppImage` runtime**: Requires `libfuse2` (`sudo apt install libfuse2` on Ubuntu 24.04+). In containers or FUSE-less environments, run with `APPIMAGE_EXTRACT_AND_RUN=1 ./RoboATC_<version>_amd64.AppImage`.
- **`AppImage` offline / restricted-network fallback**: Tauri downloads `linuxdeploy`, `AppRun`, `linuxdeploy-plugin-gtk.sh`, `linuxdeploy-plugin-gstreamer.sh`, `linuxdeploy-plugin-appimage`, and `type2-runtime` from GitHub. If GitHub asset downloads fail on a restricted network:
  1. Download those tools on a machine with proxy access (check URLs in Tauri's `Downloading` log lines).
  2. Place `linuxdeploy`, `AppRun`, the plugin scripts, and `plugin-appimage` into `~/.cache/tauri/`.
  3. Or extract the AppDir from the built `.deb` and run `appimagetool <AppDir> <out>.AppImage --runtime-file <runtime-x86_64>`.
- **AppStream metadata note (ADR-0025)**: When adding Linux AppStream metadata under `usr/share/metainfo`, use a hyphen-free reverse-DNS component ID matching the bundle identifier (`org.roboatc.console`), modern `<developer id>` tag, and `<launchable type="desktop-id">`, and validate with `appstreamcli validate` before running `appimagetool`.
- First full release build takes ~15–20 minutes on a 4-core machine because `Cargo.toml` uses `codegen-units = 1` for release optimization.

See also: [Architecture](../architecture.md) · [DS Protocol Notes](../protocol/ds-protocol-2026.md) · [ADR-0025](../decisions/0025-linux-distribution.md).
