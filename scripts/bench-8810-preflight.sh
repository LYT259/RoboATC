#!/usr/bin/env bash
# Team 8810 单 Mac 真机首测只读预检脚本（不修改任何系统设置、不执行 sudo、不部署机器人）。
#
# 用法：
#   ./scripts/bench-8810-preflight.sh [auto|lan|usb] [iface] [--offline]
# 示例：
#   ./scripts/bench-8810-preflight.sh auto        # 单机 DHCP 自动适配 0.0.0.0（免 sudo 别名）
#   ./scripts/bench-8810-preflight.sh lan         # 静态别名 10.88.10.5（绕开 OM5P DHCP 卡死）
#   ./scripts/bench-8810-preflight.sh lan en7
#   ./scripts/bench-8810-preflight.sh lan --offline
#   ./scripts/bench-8810-preflight.sh usb

set -u

MODE="lan"
IFACE=""
OFFLINE=0

for arg in "$@"; do
  case "$arg" in
    auto|lan|usb) MODE="$arg" ;;
    --offline) OFFLINE=1 ;;
    -h|--help)
      sed -n '2,12p' "$0"
      exit 0
      ;;
    *)
      if [ -z "$IFACE" ]; then
        IFACE="$arg"
      else
        echo "未知参数: $arg" >&2
        exit 2
      fi
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

PASS_COUNT=0
WARN_COUNT=0
FAIL_COUNT=0

ok()   { PASS_COUNT=$((PASS_COUNT + 1)); printf '[PASS] %s\n' "$1"; }
warn() { WARN_COUNT=$((WARN_COUNT + 1)); printf '[WARN] %s\n' "$1"; }
fail() { FAIL_COUNT=$((FAIL_COUNT + 1)); printf '[FAIL] %s\n' "$1"; }
info() { printf '[INFO] %s\n' "$1"; }

if [ "$MODE" = "auto" ]; then
  TARGET_IP="10.88.10.2"
  ALT_TARGET_IP="172.22.11.2"
  LOCAL_BIND_IP="0.0.0.0"
  CONFIG_REL="scripts/bench-8810-auto.json"
elif [ "$MODE" = "lan" ]; then
  TARGET_IP="10.88.10.2"
  ALT_TARGET_IP="172.22.11.2"
  LOCAL_BIND_IP="10.88.10.5"
  CONFIG_REL="scripts/bench-8810-lan.json"
else
  TARGET_IP="172.22.11.2"
  ALT_TARGET_IP="10.88.10.2"
  LOCAL_BIND_IP="172.22.11.1"
  CONFIG_REL="scripts/bench-8810-usb.json"
fi

SUGGEST_IF="${IFACE:-<iface>}"

has_line() {
  printf '%s\n' "$1" | grep -Fqx -- "$2"
}

scutil_flag_on() {
  printf '%s\n' "$1" | awk -v key="$2" '$1 == key && $2 == ":" && $3 == "1" { found=1 } END { exit(found ? 0 : 1) }'
}

no_proxy_has_token() {
  printf '%s' "$1" | tr ',' '\n' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' | grep -Fqx -- "$2"
}

echo "=== RoboATC Team 8810 单 Mac 真机预检（mode=${MODE}, target=${TARGET_IP}, offline=${OFFLINE}）==="

# 1. 代理、系统豁免与终端环境变量检查（支持 Clash-Neo 在线共存）
NEO_PROXY_RUNNING=0
if pgrep -f '[n]eo-proxy' >/dev/null 2>&1; then
  NEO_PROXY_RUNNING=1
  info "检测到 neo-proxy（Clash-Neo）正在运行：不要求强制退出，改按路由出口与代理私网豁免判定能否在线共存"
else
  ok "未检测到 neo-proxy（Clash-Neo 未运行）"
fi

SYS_PROXY_ACTIVE=0
SYS_PROXY_EXEMPT_OK=1
if command -v scutil >/dev/null 2>&1; then
  SCUTIL_PROXY_OUT="$(scutil --proxy 2>/dev/null || true)"
  if [ -z "$SCUTIL_PROXY_OUT" ]; then
    SYS_PROXY_EXEMPT_OK=0
    warn "无法读取 scutil --proxy 输出（请手动核对系统代理私网豁免 10.0.0.0/8 与 172.16.0.0/12）"
  else
    ACTIVE_PROXIES=""
    if scutil_flag_on "$SCUTIL_PROXY_OUT" "HTTPEnable"; then
      ACTIVE_PROXIES="${ACTIVE_PROXIES:+$ACTIVE_PROXIES/}HTTP"
    fi
    if scutil_flag_on "$SCUTIL_PROXY_OUT" "HTTPSEnable"; then
      ACTIVE_PROXIES="${ACTIVE_PROXIES:+$ACTIVE_PROXIES/}HTTPS"
    fi
    if scutil_flag_on "$SCUTIL_PROXY_OUT" "SOCKSEnable"; then
      ACTIVE_PROXIES="${ACTIVE_PROXIES:+$ACTIVE_PROXIES/}SOCKS"
    fi
    PAC_ENABLED=0
    if scutil_flag_on "$SCUTIL_PROXY_OUT" "ProxyAutoConfigEnable"; then
      PAC_ENABLED=1
      ACTIVE_PROXIES="${ACTIVE_PROXIES:+$ACTIVE_PROXIES/}PAC"
    fi

    if [ -n "$ACTIVE_PROXIES" ]; then
      SYS_PROXY_ACTIVE=1
      SCUTIL_EXCEPTIONS="$(printf '%s\n' "$SCUTIL_PROXY_OUT" | awk '
        /ExceptionsList[[:space:]]*:[[:space:]]*<array>/ { in_list=1; next }
        in_list && /^[[:space:]]*\}/ { in_list=0; next }
        in_list {
          sub(/^[[:space:]]*[0-9]+[[:space:]]*:[[:space:]]*/, "", $0)
          sub(/[[:space:]]+$/, "", $0)
          if ($0 != "") print $0
        }
      ')"
      MISSING_EXEMPT=""
      if ! has_line "$SCUTIL_EXCEPTIONS" "10.0.0.0/8"; then
        MISSING_EXEMPT="${MISSING_EXEMPT:+$MISSING_EXEMPT, }10.0.0.0/8"
      fi
      if ! has_line "$SCUTIL_EXCEPTIONS" "172.16.0.0/12"; then
        MISSING_EXEMPT="${MISSING_EXEMPT:+$MISSING_EXEMPT, }172.16.0.0/12"
      fi
      LOOPBACK_MISSING=""
      if ! has_line "$SCUTIL_EXCEPTIONS" "127.0.0.1"; then
        LOOPBACK_MISSING="${LOOPBACK_MISSING:+$LOOPBACK_MISSING, }127.0.0.1"
      fi
      if ! has_line "$SCUTIL_EXCEPTIONS" "localhost"; then
        LOOPBACK_MISSING="${LOOPBACK_MISSING:+$LOOPBACK_MISSING, }localhost"
      fi

      if [ -z "$MISSING_EXEMPT" ]; then
        SYS_PROXY_EXEMPT_OK=1
        if [ -z "$LOOPBACK_MISSING" ]; then
          ok "scutil --proxy 系统代理（${ACTIVE_PROXIES}）ExceptionsList 已豁免 10.0.0.0/8、172.16.0.0/12 及本机回环（127.0.0.1 / localhost）"
        else
          warn "scutil --proxy 系统代理（${ACTIVE_PROXIES}）已豁免 10.0.0.0/8 与 172.16.0.0/12，但 ExceptionsList 缺少本机回环（${LOOPBACK_MISSING}），可能影响 5899/5900 本地通信"
        fi
      else
        SYS_PROXY_EXEMPT_OK=0
        fail "scutil --proxy 系统代理（${ACTIVE_PROXIES}）已开启，但 ExceptionsList 缺少私网豁免（${MISSING_EXEMPT}）；请在代理忽略列表补充 10.0.0.0/8 与 172.16.0.0/12"
      fi
      if [ "$PAC_ENABLED" -eq 1 ]; then
        info "提示：检测到 PAC 代理开启，请确认 PAC 规则同样放行 10.0.0.0/8 与 172.16.0.0/12"
      fi
    else
      SYS_PROXY_EXEMPT_OK=1
      ok "macOS 系统代理未开启（scutil --proxy 无活动的 HTTP/HTTPS/SOCKS/PAC 代理）"
    fi
  fi
else
  info "未找到 scutil 命令（跳过 macOS 系统代理检查）"
fi

ENV_PROXY_NAMES=""
for var_name in HTTP_PROXY HTTPS_PROXY http_proxy https_proxy ALL_PROXY all_proxy; do
  eval "var_val=\${${var_name}:-}"
  if [ -n "$var_val" ]; then
    ENV_PROXY_NAMES="${ENV_PROXY_NAMES:+$ENV_PROXY_NAMES, }${var_name}"
  fi
done

ENV_PROXY_BLOCKED=0
ENV_PROXY_WARN=0
if [ -z "$ENV_PROXY_NAMES" ]; then
  ok "终端代理环境变量（HTTP_PROXY / HTTPS_PROXY / ALL_PROXY）未设置"
else
  NO_PROXY_COMBINED="${NO_PROXY:-}"
  if [ -n "${no_proxy:-}" ]; then
    NO_PROXY_COMBINED="${NO_PROXY_COMBINED:+$NO_PROXY_COMBINED,}${no_proxy}"
  fi
  ENV_MISSING=""
  if ! no_proxy_has_token "$NO_PROXY_COMBINED" "*" \
    && ! no_proxy_has_token "$NO_PROXY_COMBINED" "10.0.0.0/8" \
    && ! no_proxy_has_token "$NO_PROXY_COMBINED" "10.88.10.0/24" \
    && ! no_proxy_has_token "$NO_PROXY_COMBINED" "10.88.10.2"; then
    ENV_MISSING="${ENV_MISSING:+$ENV_MISSING, }10.0.0.0/8"
  fi
  if ! no_proxy_has_token "$NO_PROXY_COMBINED" "*" \
    && ! no_proxy_has_token "$NO_PROXY_COMBINED" "172.16.0.0/12" \
    && ! no_proxy_has_token "$NO_PROXY_COMBINED" "172.22.11.0/24" \
    && ! no_proxy_has_token "$NO_PROXY_COMBINED" "172.22.11.2"; then
    ENV_MISSING="${ENV_MISSING:+$ENV_MISSING, }172.16.0.0/12"
  fi
  if ! no_proxy_has_token "$NO_PROXY_COMBINED" "*" \
    && { ! no_proxy_has_token "$NO_PROXY_COMBINED" "127.0.0.1" || ! no_proxy_has_token "$NO_PROXY_COMBINED" "localhost"; }; then
    ENV_MISSING="${ENV_MISSING:+$ENV_MISSING, }127.0.0.1/localhost"
  fi

  if [ -n "$ENV_MISSING" ]; then
    ENV_PROXY_BLOCKED=1
    fail "检测到终端代理环境变量（${ENV_PROXY_NAMES}）且 NO_PROXY 缺少豁免（${ENV_MISSING}）；连车或部署前请在当前终端执行：unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy ALL_PROXY all_proxy"
  else
    ENV_PROXY_WARN=1
    warn "检测到终端代理环境变量（${ENV_PROXY_NAMES}），虽已配置 NO_PROXY，但部分 Java/Gradle/Node 客户端对 CIDR 豁免解析不一致；建议当前终端先执行：unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy ALL_PROXY all_proxy"
  fi
fi

# 2. Mac Wi-Fi 保持开启检查
WIFI_DEV=""
if command -v networksetup >/dev/null 2>&1; then
  WIFI_DEV="$(networksetup -listallhardwareports 2>/dev/null | awk '/Hardware Port: Wi-Fi/{getline; print $2; exit}')"
  if [ -n "$WIFI_DEV" ]; then
    WIFI_STATE="$(networksetup -getairportpower "$WIFI_DEV" 2>/dev/null || true)"
    case "$WIFI_STATE" in
      *": On"*)
        ok "Wi-Fi（${WIFI_DEV}）保持开启"
        ;;
      *)
        warn "Wi-Fi（${WIFI_DEV}）当前非开启状态（${WIFI_STATE:-unknown}）——现场请保持 Wi-Fi 开启"
        ;;
    esac
  else
    info "未识别 Wi-Fi 硬件端口（跳过 Wi-Fi 状态检查）"
  fi
fi

# 3. UDP 1110/1150 与控制台端口占用检查（防止与另一款 DS 冲突导致单播静默 0 收包）
PORT_CONFLICT=0
for spec in "UDP:1110" "UDP:1150" "TCP:5899" "TCP:5900"; do
  OUT="$(lsof -nP -i"${spec}" 2>/dev/null | tail -n +2 || true)"
  if [ -n "$OUT" ]; then
    PORT_CONFLICT=1
    fail "端口 ${spec} 已被占用（单 Mac 切换 DS 前务必彻底退出前一个实例）："
    printf '%s\n' "$OUT" | sed 's/^/       /'
  fi
done
if [ "$PORT_CONFLICT" -eq 0 ]; then
  ok "关键端口空闲（UDP 1110 / UDP 1150 / TCP 5899 / TCP 5900）"
fi

# 4. 本机绑定 IP 与路由检查
LOCAL_IPS="$(ifconfig 2>/dev/null | awk '/^[a-z0-9]+:/{iface=$1; sub(/:$/, "", iface)} /inet /{print iface, $2}' || true)"
LAN_SUBNET_HIT="$(printf '%s\n' "$LOCAL_IPS" | awk '$2 ~ /^10\.88\.10\./ {print $1 " " $2; exit}')"

if [ "$MODE" = "auto" ]; then
  if [ -n "$LAN_SUBNET_HIT" ]; then
    ok "已检测到 10.88.10.x 网段地址（${LAN_SUBNET_HIT}），bench-8810-auto.json（0.0.0.0）可直接免 sudo 启动"
  elif [ "$OFFLINE" -eq 1 ]; then
    warn "未检测到 10.88.10.x 地址（离线预检正常）；连上 OM5P/网线拿到 DHCP 地址后即可直连，若 DHCP 卡 169.254 再用 setup-aliases.sh"
  else
    fail "未检测到 10.88.10.x 地址（可能 OM5P DHCP 未响应）；可改加静态别名：sudo ./scripts/setup-aliases.sh add ${SUGGEST_IF} 8810"
  fi
else
  BIND_HIT="$(printf '%s\n' "$LOCAL_IPS" | awk -v ip="$LOCAL_BIND_IP" '$2 == ip {print $1; exit}')"
  if [ -n "$BIND_HIT" ]; then
    ok "本机已持有配置绑定地址 ${LOCAL_BIND_IP}（接口 ${BIND_HIT}）"
  else
    if [ "$MODE" = "lan" ]; then
      if [ -n "$LAN_SUBNET_HIT" ]; then
        warn "未检测到 ${LOCAL_BIND_IP}，但已有同网段 DHCP 地址（${LAN_SUBNET_HIT}）；可直接改用 scripts/bench-8810-auto.json（免 sudo），或运行 sudo ./scripts/setup-aliases.sh add ${SUGGEST_IF} 8810"
      elif [ "$OFFLINE" -eq 1 ]; then
        warn "未检测到 ${LOCAL_BIND_IP}（离线预检正常）；接上有线网卡后运行：sudo ./scripts/setup-aliases.sh add ${SUGGEST_IF} 8810（或 DHCP 通时直用 bench-8810-auto.json）"
      else
        fail "未检测到 ${LOCAL_BIND_IP}（bench-8810-lan.json 绑定将报 EADDRNOTAVAIL）；请先运行：sudo ./scripts/setup-aliases.sh add ${SUGGEST_IF} 8810"
      fi
    else
      USB_SUBNET_HIT="$(printf '%s\n' "$LOCAL_IPS" | awk '$2 ~ /^172\.22\.11\./ {print $1 " " $2; exit}')"
      if [ -n "$USB_SUBNET_HIT" ]; then
        warn "检测到 USB 同网段地址（${USB_SUBNET_HIT}），但与模板默认 ${LOCAL_BIND_IP} 不同——请核对或临时调整配置"
      elif [ "$OFFLINE" -eq 1 ]; then
        warn "未检测到 ${LOCAL_BIND_IP}（离线预检正常；插入 roboRIO USB Device 口后自动获取）"
      else
        fail "未检测到 roboRIO USB 接口地址 ${LOCAL_BIND_IP}（确认插在 roboRIO USB Device 口而非 USB-A Host 口）"
      fi
    fi
  fi
fi

# 列出可用有线/USB 端口供现场快速查找接口名
if command -v networksetup >/dev/null 2>&1; then
  WIRED_PORTS="$(networksetup -listallhardwareports 2>/dev/null | awk '
    /^Hardware Port:/ { port = substr($0, 16) }
    /^Device:/ {
      dev = $2
      if (port ~ /(Ethernet|LAN|USB|AX88|RTL|Belkin|UGREEN|Thunderbolt)/) {
        print "  - " dev " (" port ")"
      }
    }' || true)"
  if [ -n "$WIRED_PORTS" ]; then
    info "本机可用有线/USB 网卡候选："
    printf '%s\n' "$WIRED_PORTS"
  fi
fi

# 路由与连通性检查
ROUTE_OUT="$(route -n get "$TARGET_IP" 2>/dev/null || true)"
ROUTE_IF="$(printf '%s\n' "$ROUTE_OUT" | awk '/^[[:space:]]*interface:/{print $2; exit}')"
ROUTE_DEST="$(printf '%s\n' "$ROUTE_OUT" | awk '/^[[:space:]]*destination:/{print $2; exit}')"
ROUTE_MASK="$(printf '%s\n' "$ROUTE_OUT" | awk '/^[[:space:]]*mask:/{print $2; exit}')"
ROUTE_DESC=""
if [ -n "$ROUTE_DEST" ] && [ -n "$ROUTE_MASK" ]; then
  ROUTE_DESC="dest=${ROUTE_DEST} mask=${ROUTE_MASK}"
elif [ -n "$ROUTE_DEST" ]; then
  ROUTE_DESC="dest=${ROUTE_DEST}"
fi

ROUTE_KIND="none"
if [ -n "$ROUTE_IF" ]; then
  case "$ROUTE_IF" in
    utun*)
      ROUTE_KIND="utun"
      if [ "$MODE" = "usb" ]; then
        fail "到 ${TARGET_IP} 的路由命中虚拟隧道接口 ${ROUTE_IF}（${ROUTE_DESC:-TUN}），TCP 会立刻触发假通（FAKE-CONNECTED）。可执行解法（二选一）：① 插入 roboRIO USB Device（USB-B）口获取 172.22.11.0/24（以 /24 覆盖 utun 的 /1；改走有线 LAN 则跑 sudo ./scripts/setup-aliases.sh add ${SUGGEST_IF} 8810 以 /24 覆盖 /5）；② 或在 Clash-Neo 仅关闭 TUN 模式、保留系统代理开启让 AI 继续在线"
      else
        fail "到 ${TARGET_IP} 的路由命中虚拟隧道接口 ${ROUTE_IF}（${ROUTE_DESC:-TUN}），TCP 会立刻触发假通（FAKE-CONNECTED）。可执行解法（二选一）：① 插线拿到 10.88.10.0/24 或运行 sudo ./scripts/setup-aliases.sh add ${SUGGEST_IF} 8810（以 /24 覆盖 utun 的 /5）；② 或在 Clash-Neo 仅关闭 TUN 模式、保留系统代理开启让 AI 继续在线"
      fi
      ;;
    tun*|tap*|ppp*|ipsec*)
      ROUTE_KIND="vpn_other"
      fail "到 ${TARGET_IP} 的路由命中虚拟隧道接口 ${ROUTE_IF}（${ROUTE_DESC:-VPN}），请插线建立目标 /24 物理路由或关闭对应 VPN 隧道"
      ;;
    lo*)
      ROUTE_KIND="loopback"
      fail "到 ${TARGET_IP} 的路由落在本机回环 ${ROUTE_IF}，无法到达机器人"
      ;;
    *)
      if [ -n "$WIFI_DEV" ] && [ "$ROUTE_IF" = "$WIFI_DEV" ]; then
        ROUTE_KIND="wifi"
        if [ "$OFFLINE" -eq 1 ]; then
          info "到 ${TARGET_IP} 当前默认走 Wi-Fi（${ROUTE_IF}，未命中 utun），连车拿到同网段地址或加静态别名后将切到物理有线/USB 网卡"
        else
          warn "到 ${TARGET_IP} 的路由目前走 Wi-Fi（${ROUTE_IF}），未走物理有线/USB 接口"
        fi
      else
        ROUTE_KIND="physical"
        ok "到 ${TARGET_IP} 的路由出口为物理有线/USB 接口 ${ROUTE_IF}（${ROUTE_DESC:-直连}，已绕过 utun 与 Wi-Fi）"
      fi
      ;;
  esac
else
  if [ "$OFFLINE" -eq 1 ]; then
    info "当前无到 ${TARGET_IP} 的直连路由（离线预检正常）"
  else
    warn "无法解析到 ${TARGET_IP} 的路由"
  fi
fi

# Clash-Neo 在线共存综合判定
if [ "$NEO_PROXY_RUNNING" -eq 1 ]; then
  if [ "$ROUTE_KIND" = "physical" ] && [ "$SYS_PROXY_EXEMPT_OK" -eq 1 ] && [ "$ENV_PROXY_BLOCKED" -eq 0 ]; then
    if [ "$ENV_PROXY_WARN" -eq 0 ]; then
      ok "Clash-Neo 在线共存安全（AI 可保持联网，机器人流量已绕过 utun，系统代理已豁免私网）"
    else
      info "Clash-Neo 路由与系统代理豁免已满足共存条件（AI 可保持联网，机器人流量已绕过 utun），建议同时在当前终端 unset 代理环境变量"
    fi
  elif [ "$ROUTE_KIND" = "wifi" ] && [ "$OFFLINE" -eq 1 ] && [ "$SYS_PROXY_EXEMPT_OK" -eq 1 ] && [ "$ENV_PROXY_BLOCKED" -eq 0 ]; then
    info "Clash-Neo 系统代理在线且目标路由未命中 utun（可能已关闭 TUN 模式）；连车后请复核路由切至物理有线/USB 接口"
  elif [ "$ROUTE_KIND" != "utun" ]; then
    info "Clash-Neo 运行中，尚未同时满足「目标路由走物理口 + 代理已豁免私网」，请先处理上方提示后再连车"
  fi
fi

# 备用通路检查：提醒一律使用数字 IP 并在部署时显式锁定单目标
ALT_ROUTE_IF="$(route -n get "$ALT_TARGET_IP" 2>/dev/null | awk '/^[[:space:]]*interface:/{print $2; exit}' || true)"
case "$ALT_ROUTE_IF" in
  utun*)
    info "备用通路 ${ALT_TARGET_IP} 当前路由仍命中 ${ALT_ROUTE_IF}：控制台/探针一律填数字 IP ${TARGET_IP}（勿用 .local），Gradle 部署务必加 -PdeployHost=${TARGET_IP}"
    ;;
esac

if [ "$OFFLINE" -eq 1 ]; then
  info "已指定 --offline，跳过 ping ${TARGET_IP}"
else
  if ping -c 2 -W 500 "$TARGET_IP" >/dev/null 2>&1; then
    ok "ping ${TARGET_IP} 可达"
  else
    warn "ping ${TARGET_IP} 未响应（确认上电、网线/USB 口与静态别名）"
  fi
fi

# 5. 校验 multi-ds 编址模板 JSON
if command -v node >/dev/null 2>&1; then
  NODE_VER="$(node -v)"
  ok "Node 运行时就绪：${NODE_VER}"
  if (cd "$ROOT_DIR" && node -e '
    const fs = require("node:fs");
    for (const rel of ["scripts/bench-8810-auto.json", "scripts/bench-8810-lan.json", "scripts/bench-8810-usb.json"]) {
      const data = JSON.parse(fs.readFileSync(rel, "utf8"));
      if (!Array.isArray(data.robots) || data.robots.length !== 1) throw new Error(rel + " robots 数量非 1");
      const r = data.robots[0];
      if (r.team !== 8810 || r.controlPort !== 1110 || r.robotPort !== 1110 || r.statusPort !== 1150) {
        throw new Error(rel + " 队号或端口字段不符合 8810 / 1110 / 1150");
      }
    }
  ') >/dev/null 2>&1; then
    ok "三套 multi-ds 8810 模板校验通过（scripts/bench-8810-{auto,lan,usb}.json）"
  else
    fail "scripts/bench-8810-{auto,lan,usb}.json 模板校验失败"
  fi
else
  fail "未找到 node 命令"
fi

# 6. WPILib JDK 与机器人端 8810 配置检查
WPILIB_JDK="${JAVA_HOME:-$HOME/wpilib/2026/jdk}"
if [ -x "$WPILIB_JDK/bin/java" ]; then
  ok "WPILib 2026 JDK 就绪（${WPILIB_JDK}）"
else
  warn "未检测到 WPILib 2026 JDK（期望 \$HOME/wpilib/2026/jdk）——后半段部署 robot/roboatc-robot 需要它"
fi

GRADLE_PROPS="$ROOT_DIR/robot/roboatc-robot/gradle.properties"
if [ -f "$GRADLE_PROPS" ] && grep -Eq '^[[:space:]]*teamNumber[[:space:]]*=[[:space:]]*8810[[:space:]]*$' "$GRADLE_PROPS"; then
  ok "robot/roboatc-robot/gradle.properties 默认队号已配置为 8810"
else
  warn "robot/roboatc-robot/gradle.properties 默认队号非 8810（部署时请显式传 -PteamNumber=8810）"
fi

# 7. 桌面端 /Applications/RoboATC.app 检查
APP_PATH="/Applications/RoboATC.app"
if [ -d "$APP_PATH" ]; then
  APP_VER="$(defaults read "$APP_PATH/Contents/Info.plist" CFBundleShortVersionString 2>/dev/null || echo unknown)"
  if codesign --verify --deep --strict "$APP_PATH" >/dev/null 2>&1; then
    ok "/Applications/RoboATC.app 已安装（v${APP_VER}，codesign --deep --strict 通过）"
  else
    warn "/Applications/RoboATC.app 已安装（v${APP_VER}），但 codesign --verify --deep --strict 未通过"
  fi
else
  warn "/Applications/RoboATC.app 未安装（现场也可用 npm run dev 启动浏览器版）"
fi

echo "=== 汇总：PASS=${PASS_COUNT} WARN=${WARN_COUNT} FAIL=${FAIL_COUNT} ==="
echo "下一步（确认架空与安全检查后）："
echo "  npm run ds -- --config ${CONFIG_REL} --lan-host 127.0.0.1 --lan-port 5900 --lan-token bench8810 --lan-cidr 127.0.0.1/32"
echo "  # 控制台/探针一律使用数字 IP ${TARGET_IP}；获授权部署时附带 -PteamNumber=8810 -PdeployHost=${TARGET_IP}"

if [ "$FAIL_COUNT" -gt 0 ]; then
  exit 1
fi
exit 0
