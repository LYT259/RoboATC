/**
 * LinkQualityPanel —— §10.6 完整链路质量诊断面板。
 *
 * 特性：
 *  - 复用 Sparkline.tsx 绘制每台机器人的 RTT 与抖动（Jitter）实时迷你曲线；
 *  - 展示每机 RTT（min/avg/p95/max）、丢包率、NT4 吞吐（msg/s）、心跳/DS/NT4/时钟健康徽章；
 *  - 断连/重连事件流支持按机器人、通道（NT4/DS/时钟/位姿/急停）与严重度筛选；
 *  - 内置面向真机台架/演出现场排障的可操作告警提示（IP/路由/权限/时钟/电源）；
 *  - 全部界面文案支持经 props 注入（Wave 2 无缝接 10 语），默认提供简体中文；
 *  - 严格复用中性灰浅/深 CSS token（linkTopicTools.css，ADR-0022）。
 */
import { useMemo, useState } from 'react';
import type { RobotId } from '@roboatc/show-protocol';
import { Sparkline } from './Sparkline';
import type { Strings } from './ui-strings';
import type {
  FleetLinkSummary,
  LinkAlertCode,
  LinkDiagnosticAlert,
  LinkEvent,
  LinkEventChannel,
  LinkEventKind,
  LinkHealthGrade,
  RobotLinkMetrics,
} from './linkQuality';
import './linkTopicTools.css';

export interface LinkQualityStrings {
  title: string;
  subtitle: (windowSec: number) => string;
  resetBtn: string;
  gradeHealthy: string;
  gradeDegraded: string;
  gradeCritical: string;
  gradeIdle?: string;
  standbyHint?: string;
  kpiFleetHealth: string;
  kpiFleetP95Rtt: string;
  kpiFleetLoss: string;
  kpiFleetThroughput: string;
  kpiRecentDisconnects: string;
  noRobotsHint: string;
  alertsTitle: (count: number) => string;
  alertsAllClear: string;
  badgeNtOn: string;
  badgeNtOff: string;
  badgeNtIdle: string;
  badgeDsOn: string;
  badgeDsOff: string;
  badgeDsEstop: string;
  badgeDsUnknown: string;
  badgeClockOn: string;
  badgeClockOff: string;
  badgePoseLive: string;
  badgePoseStale: string;
  metricRttLast: string;
  metricRttMin: string;
  metricRttAvg: string;
  metricRttP95: string;
  metricRttMax: string;
  metricJitter: string;
  metricLoss: string;
  metricThroughput: string;
  metricDisconnects: string;
  chartRttLabel: string;
  chartJitterLabel: string;
  chartWaiting: string;
  eventsTitle: (shown: number, total: number) => string;
  eventsEmpty: string;
  filterAllRobots: string;
  filterAllChannels: string;
  filterAllSeverities: string;
  filterCritOnly: string;
  filterWarnUp: string;
  channelNt4: string;
  channelDs: string;
  channelClock: string;
  channelPose: string;
  channelSafety: string;
  eventKindLabel: (kind: LinkEventKind) => string;
  alertTitle: (alert: LinkDiagnosticAlert) => string;
  alertActionHint: (code: LinkAlertCode) => string;
  justNow: string;
  secondsAgo: (sec: number) => string;
  minutesAgo: (min: number, sec: number) => string;
}

export const DEFAULT_LINK_QUALITY_STRINGS: LinkQualityStrings = {
  title: '链路质量诊断',
  subtitle: (windowSec) => `滑动窗口 ${windowSec}s · NT4 / DS / 演出时钟综合监测`,
  resetBtn: '清空统计',
  gradeHealthy: '健康',
  gradeDegraded: '降级',
  gradeCritical: '严重告警',
  gradeIdle: '未连接 / 待机',
  standbyHint: '暂无已连接机器人，当前处于离线待机状态。',
  kpiFleetHealth: '机队健康',
  kpiFleetP95Rtt: '全队 P95 RTT',
  kpiFleetLoss: '最高丢包率',
  kpiFleetThroughput: 'NT4 总吞吐',
  kpiRecentDisconnects: '窗口断连',
  noRobotsHint: '暂无已监测机器人。连接模拟或真机后将自动采集 RTT、抖动、丢包与断连事件。',
  alertsTitle: (count) => `现场排障告警（${count}）`,
  alertsAllClear: '所有已连接机器人链路状态正常，未发现丢包、高延迟或断连异常。',
  badgeNtOn: 'NT4 在线',
  badgeNtOff: 'NT4 断连',
  badgeNtIdle: 'NT4 未启',
  badgeDsOn: 'DS 在线',
  badgeDsOff: 'DS 断链',
  badgeDsEstop: '已急停',
  badgeDsUnknown: 'DS —',
  badgeClockOn: '时钟同步',
  badgeClockOff: '时钟超时',
  badgePoseLive: '位姿实时',
  badgePoseStale: '位姿停滞',
  metricRttLast: '当前 RTT',
  metricRttMin: '最小',
  metricRttAvg: '均值',
  metricRttP95: 'P95',
  metricRttMax: '最大',
  metricJitter: '抖动',
  metricLoss: '丢包率',
  metricThroughput: 'NT4 吞吐',
  metricDisconnects: '窗口断连',
  chartRttLabel: 'RTT 趋势',
  chartJitterLabel: '抖动趋势',
  chartWaiting: '采样中…',
  eventsTitle: (shown, total) => `断连 / 重连事件时间线（${shown}/${total}）`,
  eventsEmpty: '当前筛选条件下暂无链路事件。',
  filterAllRobots: '全部机器人',
  filterAllChannels: '全部通道',
  filterAllSeverities: '全部级别',
  filterCritOnly: '仅严重',
  filterWarnUp: '告警及以上',
  channelNt4: 'NT4',
  channelDs: 'DS',
  channelClock: '时钟',
  channelPose: '位姿',
  channelSafety: '安全',
  eventKindLabel: (kind) => {
    switch (kind) {
      case 'nt_connected':
        return 'NT4 已重连';
      case 'nt_disconnected':
        return 'NT4 断开连接';
      case 'ds_linked':
        return 'DS 链路恢复';
      case 'ds_lost':
        return 'DS 心跳丢失';
      case 'clock_linked':
        return '演出时钟恢复同步';
      case 'clock_lost':
        return '演出时钟超时断链';
      case 'pose_live':
        return '位姿流恢复';
      case 'pose_stale':
        return '位姿流停滞（>1s）';
      case 'estop_asserted':
        return '触发急停锁存';
      case 'estop_cleared':
        return '急停已手动解除';
    }
  },
  alertTitle: (alert) => {
    switch (alert.code) {
      case 'nt_disconnected':
        return `机器人 #${alert.robot} NT4 断连`;
      case 'ds_lost':
        return `机器人 #${alert.robot} DS 控制链路丢失`;
      case 'clock_lost':
        return `机器人 #${alert.robot} 演出时钟超时（>750ms）`;
      case 'estop_latched':
        return `机器人 #${alert.robot} 处于急停锁存状态`;
      case 'pose_stale':
        return `机器人 #${alert.robot} 位姿流停滞`;
      case 'high_rtt':
        return `机器人 #${alert.robot} RTT 偏高（${alert.metricValue?.toFixed(1) ?? '?'} ms ≥ ${alert.thresholdValue ?? '?'} ms）`;
      case 'high_jitter':
        return `机器人 #${alert.robot} 延迟抖动偏高（${alert.metricValue?.toFixed(1) ?? '?'} ms ≥ ${alert.thresholdValue ?? '?'} ms）`;
      case 'packet_loss':
        return `机器人 #${alert.robot} 出现丢包（${alert.metricValue?.toFixed(1) ?? '?'}% ≥ ${alert.thresholdValue ?? '?'}%）`;
      case 'frequent_disconnects':
        return `机器人 #${alert.robot} 窗口内反复断连（${alert.metricValue ?? '?'} 次）`;
      case 'robot_fault':
        return `机器人 #${alert.robot} 上报故障：${alert.detail ?? '未知'}`;
      case 'low_battery':
        return `机器人 #${alert.robot} 电压偏低（${alert.metricValue?.toFixed(1) ?? '?'}V < ${alert.thresholdValue ?? '?'}V）`;
    }
  },
  alertActionHint: (code) => {
    switch (code) {
      case 'nt_disconnected':
        return '核查网线/USB 物理连接、数字 IP（10.TE.AM.2:5810）、macOS 本地网络授权，及代理 TUN 路由是否劫持私网段。';
      case 'ds_lost':
        return '核查 multi-DS 进程运行状态、网卡 /24 网段别名（或单机 0.0.0.0 绑定）以及 UDP 1110/1150 端口连通性。';
      case 'clock_lost':
        return '机器人端超 750ms 未收时钟已安全停机；检查演控端时钟发布与无线链路阻塞。';
      case 'estop_latched':
        return '急停锁存生效中，机器人保持强制失能；请现场确认机械与周边安全后再手动解除。';
      case 'pose_stale':
        return 'NT4 在线但未收到新位姿；检查机器人用户代码是否正常运行并持续发布 /roboatc/<队号>/pose。';
      case 'high_rtt':
        return '排查 2.4/5GHz 信道干扰、无线电天线遮挡或 VPN/TUN 绕行，必要时切有线直连确认基线。';
      case 'high_jitter':
        return '网络抖动会影响队形同步精度；检查无线电供电、周边热点拥挤及电脑节能休眠策略。';
      case 'packet_loss':
        return '优先排查网线水晶头、无线电 PoE/电源接头与射频干扰，避免带丢包状态上电使能。';
      case 'frequent_disconnects':
        return '短时多次掉线高度疑似电池压降重启（brownout）或接口松动，请先检查电池与主断路器。';
      case 'robot_fault':
        return '查看机器人端控制台日志或导出诊断包定位具体子系统故障。';
      case 'low_battery':
        return '电压过低易引发无线电与 roboRIO 掉电重连，请及时更换满电电池。';
    }
  },
  justNow: '刚刚',
  secondsAgo: (sec) => `${sec.toFixed(1)}s 前`,
  minutesAgo: (min, sec) => `${min}m${String(sec).padStart(2, '0')}s 前`,
};

export function linkQualityStringsFromI18n(s: Strings): LinkQualityStrings {
  return {
    title: s.lqTitle,
    subtitle: s.lqSubtitle,
    resetBtn: s.lqResetBtn,
    gradeHealthy: s.lqGradeHealthy,
    gradeDegraded: s.lqGradeDegraded,
    gradeCritical: s.lqGradeCritical,
    gradeIdle: `${s.wsOffline} · ${s.msimStateIdle}`,
    standbyHint: s.lqNoRobotsHint,
    kpiFleetHealth: s.lqKpiFleetHealth,
    kpiFleetP95Rtt: s.lqKpiFleetP95Rtt,
    kpiFleetLoss: s.lqKpiFleetLoss,
    kpiFleetThroughput: s.lqKpiFleetThroughput,
    kpiRecentDisconnects: s.lqKpiRecentDisconnects,
    noRobotsHint: s.lqNoRobotsHint,
    alertsTitle: s.lqAlertsTitle,
    alertsAllClear: s.lqAlertsAllClear,
    badgeNtOn: s.lqBadgeNtOn,
    badgeNtOff: s.lqBadgeNtOff,
    badgeNtIdle: s.lqBadgeNtIdle,
    badgeDsOn: s.lqBadgeDsOn,
    badgeDsOff: s.lqBadgeDsOff,
    badgeDsEstop: s.lqBadgeDsEstop,
    badgeDsUnknown: s.lqBadgeDsUnknown,
    badgeClockOn: s.lqBadgeClockOn,
    badgeClockOff: s.lqBadgeClockOff,
    badgePoseLive: s.lqBadgePoseLive,
    badgePoseStale: s.lqBadgePoseStale,
    metricRttLast: s.lqMetricRttLast,
    metricRttMin: s.lqMetricRttMin,
    metricRttAvg: s.lqMetricRttAvg,
    metricRttP95: s.lqMetricRttP95,
    metricRttMax: s.lqMetricRttMax,
    metricJitter: s.lqMetricJitter,
    metricLoss: s.lqMetricLoss,
    metricThroughput: s.lqMetricThroughput,
    metricDisconnects: s.lqMetricDisconnects,
    chartRttLabel: s.lqChartRttLabel,
    chartJitterLabel: s.lqChartJitterLabel,
    chartWaiting: s.lqChartWaiting,
    eventsTitle: s.lqEventsTitle,
    eventsEmpty: s.lqEventsEmpty,
    filterAllRobots: s.lqFilterAllRobots,
    filterAllChannels: s.lqFilterAllChannels,
    filterAllSeverities: s.lqFilterAllSeverities,
    filterCritOnly: s.lqFilterCritOnly,
    filterWarnUp: s.lqFilterWarnUp,
    channelNt4: s.lqChannelNt4,
    channelDs: s.lqChannelDs,
    channelClock: s.lqChannelClock,
    channelPose: s.lqChannelPose,
    channelSafety: s.lqChannelSafety,
    eventKindLabel: (kind) => {
      switch (kind) {
        case 'nt_connected':
          return s.lqEvNtConnected;
        case 'nt_disconnected':
          return s.lqEvNtDisconnected;
        case 'ds_linked':
          return s.lqEvDsLinked;
        case 'ds_lost':
          return s.lqEvDsLost;
        case 'clock_linked':
          return s.lqEvClockLinked;
        case 'clock_lost':
          return s.lqEvClockLost;
        case 'pose_live':
          return s.lqEvPoseLive;
        case 'pose_stale':
          return s.lqEvPoseStale;
        case 'estop_asserted':
          return s.lqEvEstopAsserted;
        case 'estop_cleared':
          return s.lqEvEstopCleared;
      }
    },
    alertTitle: (alert) => {
      const val = alert.metricValue !== undefined ? alert.metricValue.toFixed(1) : '?';
      const th = alert.thresholdValue !== undefined ? String(alert.thresholdValue) : '?';
      switch (alert.code) {
        case 'nt_disconnected':
          return s.lqAlertNtDisconnected(alert.robot);
        case 'ds_lost':
          return s.lqAlertDsLost(alert.robot);
        case 'clock_lost':
          return s.lqAlertClockLost(alert.robot);
        case 'estop_latched':
          return s.lqAlertEstopLatched(alert.robot);
        case 'pose_stale':
          return s.lqAlertPoseStale(alert.robot);
        case 'high_rtt':
          return s.lqAlertHighRtt(alert.robot, val, th);
        case 'high_jitter':
          return s.lqAlertHighJitter(alert.robot, val, th);
        case 'packet_loss':
          return s.lqAlertPacketLoss(alert.robot, val, th);
        case 'frequent_disconnects':
          return s.lqAlertFreqDisconnects(alert.robot, alert.metricValue ?? 0);
        case 'robot_fault':
          return s.lqAlertRobotFault(alert.robot, alert.detail ?? '?');
        case 'low_battery':
          return s.lqAlertLowBattery(alert.robot, val, th);
      }
    },
    alertActionHint: (code) => {
      switch (code) {
        case 'nt_disconnected':
          return s.lqHintNtDisconnected;
        case 'ds_lost':
          return s.lqHintDsLost;
        case 'clock_lost':
          return s.lqHintClockLost;
        case 'estop_latched':
          return s.lqHintEstopLatched;
        case 'pose_stale':
          return s.lqHintPoseStale;
        case 'high_rtt':
          return s.lqHintHighRtt;
        case 'high_jitter':
          return s.lqHintHighJitter;
        case 'packet_loss':
          return s.lqHintPacketLoss;
        case 'frequent_disconnects':
          return s.lqHintFreqDisconnects;
        case 'robot_fault':
          return s.lqHintRobotFault;
        case 'low_battery':
          return s.lqHintLowBattery;
      }
    },
    justNow: s.lqJustNow,
    secondsAgo: s.lqSecondsAgo,
    minutesAgo: s.lqMinutesAgo,
  };
}

export interface LinkQualityPanelProps {
  summary: FleetLinkSummary;
  robotNames?: Record<number, string>;
  selectedRobot?: RobotId | null;
  onSelectRobot?: (robot: RobotId | null) => void;
  onReset?: () => void;
  i18n?: Strings;
  strings?: Partial<LinkQualityStrings>;
  compact?: boolean;
  className?: string;
}

function fmtMs(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '—';
  return v >= 100 ? `${v.toFixed(0)}ms` : `${v.toFixed(1)}ms`;
}

function fmtPct(v: number): string {
  if (!Number.isFinite(v)) return '0.0%';
  return `${v.toFixed(1)}%`;
}

function fmtRate(v: number): string {
  if (!Number.isFinite(v)) return '0/s';
  return v >= 100 ? `${v.toFixed(0)}/s` : `${v.toFixed(1)}/s`;
}

function fmtRelativeTime(tMs: number, nowMs: number, s: LinkQualityStrings): string {
  if (!Number.isFinite(tMs) || !Number.isFinite(nowMs)) return '—';
  const diffSec = Math.max(0, (nowMs - tMs) / 1000);
  if (diffSec < 1) return s.justNow;
  if (diffSec < 60) return s.secondsAgo(diffSec);
  const m = Math.floor(diffSec / 60);
  const sec = Math.floor(diffSec % 60);
  return s.minutesAgo(m, sec);
}

type LinkDisplayGrade = LinkHealthGrade | 'idle';

function gradeText(grade: LinkHealthGrade, s: LinkQualityStrings): string {
  if (grade === 'critical') return s.gradeCritical;
  if (grade === 'degraded') return s.gradeDegraded;
  return s.gradeHealthy;
}

function resolveRobotDisplayGrade(m: RobotLinkMetrics): LinkDisplayGrade {
  if (m.grade === 'critical') return 'critical';
  if (m.grade === 'degraded') return 'degraded';
  const hasLiveLink = m.ntConnected === true || m.dsLinked === true;
  if (!hasLiveLink) return 'idle';
  if (m.live === false) return 'degraded';
  return 'healthy';
}

function resolveFleetDisplayGrade(summary: FleetLinkSummary): LinkDisplayGrade {
  if (summary.robots.length === 0) return 'idle';
  if (summary.worstGrade === 'critical') return 'critical';
  if (summary.worstGrade === 'degraded') return 'degraded';
  let hasHealthyOnline = false;
  let hasDegraded = false;
  for (const r of summary.robots) {
    const g = resolveRobotDisplayGrade(r);
    if (g === 'critical') return 'critical';
    if (g === 'degraded') hasDegraded = true;
    else if (g === 'healthy') hasHealthyOnline = true;
  }
  if (hasDegraded) return 'degraded';
  return hasHealthyOnline ? 'healthy' : 'idle';
}

function displayGradeClass(grade: LinkDisplayGrade): string {
  return grade === 'idle' ? 'is-neutral' : `is-${grade}`;
}

function displayGradeText(grade: LinkDisplayGrade, s: LinkQualityStrings): string {
  if (grade === 'idle') return s.gradeIdle ?? s.badgeNtIdle;
  return gradeText(grade, s);
}

function channelText(ch: LinkEventChannel, s: LinkQualityStrings): string {
  switch (ch) {
    case 'nt4':
      return s.channelNt4;
    case 'ds':
      return s.channelDs;
    case 'clock':
      return s.channelClock;
    case 'pose':
      return s.channelPose;
    case 'safety':
      return s.channelSafety;
  }
}

export function LinkQualityPanel({
  summary,
  robotNames,
  selectedRobot = null,
  onSelectRobot,
  onReset,
  i18n,
  strings,
  compact = false,
  className = '',
}: LinkQualityPanelProps): JSX.Element {
  const S = useMemo<LinkQualityStrings>(
    () => ({
      ...(i18n ? linkQualityStringsFromI18n(i18n) : DEFAULT_LINK_QUALITY_STRINGS),
      ...strings,
    }),
    [i18n, strings],
  );

  const [eventRobotFilter, setEventRobotFilter] = useState<'all' | RobotId>('all');
  const [eventChannelFilter, setEventChannelFilter] = useState<'all' | LinkEventChannel>('all');
  const [eventSeverityFilter, setEventSeverityFilter] = useState<'all' | 'warn' | 'critical'>('all');

  const robotList = summary.robots;
  const activeRobotFilter = selectedRobot !== null ? selectedRobot : eventRobotFilter;

  const filteredEvents = useMemo<LinkEvent[]>(() => {
    const out: LinkEvent[] = [];
    for (let i = summary.events.length - 1; i >= 0; i--) {
      const ev = summary.events[i]!;
      if (activeRobotFilter !== 'all' && ev.robot !== activeRobotFilter) continue;
      if (eventChannelFilter !== 'all' && ev.channel !== eventChannelFilter) continue;
      if (eventSeverityFilter === 'critical' && ev.severity !== 'critical') continue;
      if (eventSeverityFilter === 'warn' && ev.severity === 'info') continue;
      out.push(ev);
    }
    return out;
  }, [summary.events, activeRobotFilter, eventChannelFilter, eventSeverityFilter]);

  const visibleAlerts = useMemo<LinkDiagnosticAlert[]>(() => {
    if (selectedRobot === null) return summary.alerts;
    return summary.alerts.filter((a) => a.robot === selectedRobot);
  }, [summary.alerts, selectedRobot]);

  const windowSec = Math.max(1, Math.round(summary.windowMs / 1000));
  const fleetDisplayGrade = useMemo(() => resolveFleetDisplayGrade(summary), [summary]);
  const fleetCounts = useMemo(() => {
    let healthy = 0;
    let degraded = 0;
    let critical = 0;
    for (const r of robotList) {
      const g = resolveRobotDisplayGrade(r);
      if (g === 'healthy') healthy++;
      else if (g === 'degraded') degraded++;
      else if (g === 'critical') critical++;
    }
    return { healthy, degraded, critical };
  }, [robotList]);

  const formatRobotLabel = (id: RobotId): string => {
    const custom = robotNames?.[id];
    return custom ? `#${id} ${custom}` : `#${id}`;
  };

  return (
    <section
      className={`ltt-panel lq-panel ${compact ? 'is-compact' : ''} ${className}`.trim()}
      data-testid="link-quality-panel"
      aria-label={S.title}
    >
      <header className="ltt-header">
        <div className="ltt-title-group">
          <h2 className="ltt-title">{S.title}</h2>
          <span
            className={`ltt-pill ${displayGradeClass(fleetDisplayGrade)}`}
            data-testid="lq-fleet-grade"
            data-grade={fleetDisplayGrade}
          >
            {displayGradeText(fleetDisplayGrade, S)}
          </span>
          <span className="ltt-subtitle">{S.subtitle(windowSec)}</span>
        </div>
        <div className="ltt-header-actions">
          {onReset && (
            <button type="button" className="ltt-btn" onClick={onReset} data-testid="lq-reset-btn">
              {S.resetBtn}
            </button>
          )}
        </div>
      </header>

      <div className="lq-kpi-grid" data-testid="lq-kpi-grid">
        <div className="lq-kpi-card">
          <span className="lq-kpi-label">{S.kpiFleetHealth}</span>
          <strong className="lq-kpi-value">
            <span className={fleetCounts.healthy > 0 ? 'ltt-tone-ok' : ''}>{fleetCounts.healthy}</span>
            <span className="lq-kpi-sep">/</span>
            <span className={fleetCounts.degraded > 0 ? 'ltt-tone-warn' : ''}>{fleetCounts.degraded}</span>
            <span className="lq-kpi-sep">/</span>
            <span className={fleetCounts.critical > 0 ? 'ltt-tone-bad' : ''}>{fleetCounts.critical}</span>
          </strong>
        </div>
        <div className="lq-kpi-card">
          <span className="lq-kpi-label">{S.kpiFleetP95Rtt}</span>
          <strong className="lq-kpi-value">{fmtMs(summary.fleetP95RttMs)}</strong>
        </div>
        <div className="lq-kpi-card">
          <span className="lq-kpi-label">{S.kpiFleetLoss}</span>
          <strong className={`lq-kpi-value ${summary.fleetMaxLossPct >= 10 ? 'ltt-tone-bad' : summary.fleetMaxLossPct >= 2 ? 'ltt-tone-warn' : ''}`}>
            {fmtPct(summary.fleetMaxLossPct)}
          </strong>
        </div>
        <div className="lq-kpi-card">
          <span className="lq-kpi-label">{S.kpiFleetThroughput}</span>
          <strong className="lq-kpi-value">{fmtRate(summary.totalMsgPerSec)}</strong>
        </div>
        <div className="lq-kpi-card">
          <span className="lq-kpi-label">{S.kpiRecentDisconnects}</span>
          <strong className={`lq-kpi-value ${summary.recentDisconnectCount > 0 ? 'ltt-tone-warn' : ''}`}>
            {summary.recentDisconnectCount}
          </strong>
        </div>
      </div>

      {visibleAlerts.length > 0 ? (
        <div className="lq-alerts" role="alert" data-testid="lq-alerts">
          <div className="lq-section-head">
            <h3>{S.alertsTitle(visibleAlerts.length)}</h3>
          </div>
          <ul className="lq-alert-list">
            {visibleAlerts.map((alert) => (
              <li key={alert.id} className={`lq-alert-item is-${alert.severity}`}>
                <div className="lq-alert-title">{S.alertTitle(alert)}</div>
                <div className="lq-alert-hint">{S.alertActionHint(alert.code)}</div>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        robotList.length > 0 && (
          fleetDisplayGrade === 'healthy' && fleetCounts.healthy > 0 ? (
            <div className="lq-all-clear" role="status" data-testid="lq-all-clear">
              {S.alertsAllClear}
            </div>
          ) : (
            <div className="lq-standby-notice" role="status" data-testid="lq-standby-notice">
              {S.standbyHint ?? S.noRobotsHint}
            </div>
          )
        )
      )}

      {robotList.length === 0 ? (
        <p className="ltt-empty" data-testid="lq-empty">{S.noRobotsHint}</p>
      ) : (
        <div className="lq-robot-grid" data-testid="lq-robot-grid">
          {robotList.map((m) => (
            <RobotLinkCard
              key={m.robot}
              metrics={m}
              label={formatRobotLabel(m.robot)}
              selected={selectedRobot === m.robot}
              onSelect={onSelectRobot ? () => onSelectRobot(selectedRobot === m.robot ? null : m.robot) : undefined}
              strings={S}
            />
          ))}
        </div>
      )}

      <div className="lq-events-section" data-testid="lq-events-section">
        <div className="lq-section-head lq-events-head">
          <h3>{S.eventsTitle(filteredEvents.length, summary.events.length)}</h3>
          <div className="lq-event-filters">
            {selectedRobot === null && (
              <select
                className="ltt-select"
                aria-label={S.filterAllRobots}
                value={eventRobotFilter === 'all' ? 'all' : String(eventRobotFilter)}
                onChange={(e) => setEventRobotFilter(e.target.value === 'all' ? 'all' : Number(e.target.value))}
                data-testid="lq-filter-robot"
              >
                <option value="all">{S.filterAllRobots}</option>
                {robotList.map((r) => (
                  <option key={r.robot} value={String(r.robot)}>
                    {formatRobotLabel(r.robot)}
                  </option>
                ))}
              </select>
            )}
            <select
              className="ltt-select"
              aria-label={S.filterAllChannels}
              value={eventChannelFilter}
              onChange={(e) => setEventChannelFilter(e.target.value as 'all' | LinkEventChannel)}
              data-testid="lq-filter-channel"
            >
              <option value="all">{S.filterAllChannels}</option>
              <option value="nt4">{S.channelNt4}</option>
              <option value="ds">{S.channelDs}</option>
              <option value="clock">{S.channelClock}</option>
              <option value="pose">{S.channelPose}</option>
              <option value="safety">{S.channelSafety}</option>
            </select>
            <select
              className="ltt-select"
              aria-label={S.filterAllSeverities}
              value={eventSeverityFilter}
              onChange={(e) => setEventSeverityFilter(e.target.value as 'all' | 'warn' | 'critical')}
              data-testid="lq-filter-severity"
            >
              <option value="all">{S.filterAllSeverities}</option>
              <option value="warn">{S.filterWarnUp}</option>
              <option value="critical">{S.filterCritOnly}</option>
            </select>
          </div>
        </div>

        {filteredEvents.length === 0 ? (
          <p className="ltt-empty">{S.eventsEmpty}</p>
        ) : (
          <ul className="lq-event-list" data-testid="lq-event-list">
            {filteredEvents.slice(0, 80).map((ev) => (
              <li key={ev.id} className={`lq-event-row is-${ev.severity}`}>
                <span className="lq-event-time">{fmtRelativeTime(ev.tMs, summary.generatedAtMs, S)}</span>
                <span className="lq-event-robot">{formatRobotLabel(ev.robot)}</span>
                <span className={`lq-event-channel is-${ev.severity}`}>{channelText(ev.channel, S)}</span>
                <span className="lq-event-desc">
                  {S.eventKindLabel(ev.kind)}
                  {ev.detail ? ` · ${ev.detail}` : ''}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

function safeSparkPoints(points: readonly { tMs: number; v: number }[]): Array<{ tMs: number; v: number }> {
  const out: Array<{ tMs: number; v: number }> = [];
  const start = Math.max(0, points.length - 240);
  for (let i = start; i < points.length; i++) {
    const p = points[i]!;
    if (Number.isFinite(p.tMs) && Number.isFinite(p.v)) out.push(p);
  }
  return out;
}

function RobotLinkCard({
  metrics: m,
  label,
  selected,
  onSelect,
  strings: S,
}: {
  metrics: RobotLinkMetrics;
  label: string;
  selected: boolean;
  onSelect?: () => void;
  strings: LinkQualityStrings;
}): JSX.Element {
  const ntClass =
    m.ntConnected === true ? 'is-healthy' : m.linked === false ? 'is-neutral' : 'is-critical';
  const ntLabel =
    m.ntConnected === true ? S.badgeNtOn : m.linked === false ? S.badgeNtIdle : S.badgeNtOff;

  const dsClass = m.estopped
    ? 'is-critical'
    : m.dsLinked === true
      ? 'is-healthy'
      : m.dsLinked === false
        ? 'is-critical'
        : 'is-neutral';
  const dsLabel = m.estopped
    ? S.badgeDsEstop
    : m.dsLinked === true
      ? S.badgeDsOn
      : m.dsLinked === false
        ? S.badgeDsOff
        : S.badgeDsUnknown;

  const rttSpark = safeSparkPoints(m.rttSeries);
  const jitterSpark = safeSparkPoints(m.jitterSeries);
  const cardGrade = resolveRobotDisplayGrade(m);

  return (
    <article
      className={`lq-robot-card ${displayGradeClass(cardGrade)} ${selected ? 'is-selected' : ''}`}
      data-testid={`lq-robot-card-${m.robot}`}
      data-grade={cardGrade}
    >
      <div className="lq-card-head">
        {onSelect ? (
          <button type="button" className="lq-robot-name-btn" onClick={onSelect}>
            <strong>{label}</strong>
          </button>
        ) : (
          <strong className="lq-robot-name">{label}</strong>
        )}
        <span className={`ltt-pill ${displayGradeClass(cardGrade)}`}>
          {displayGradeText(cardGrade, S)}
        </span>
      </div>

      <div className="lq-badges">
        <span className={`ltt-badge ${ntClass}`}>{ntLabel}</span>
        <span className={`ltt-badge ${dsClass}`}>{dsLabel}</span>
        {m.clockLinked !== null && (
          <span className={`ltt-badge ${m.clockLinked ? 'is-healthy' : 'is-critical'}`}>
            {m.clockLinked ? S.badgeClockOn : S.badgeClockOff}
          </span>
        )}
        {m.live !== null && (
          <span className={`ltt-badge ${m.live ? 'is-healthy' : 'is-degraded'}`}>
            {m.live ? S.badgePoseLive : S.badgePoseStale}
          </span>
        )}
        {m.batteryVolts !== null && m.batteryVolts > 0 && (
          <span
            className={`ltt-badge ${m.batteryVolts < 11.0 ? 'is-critical' : m.batteryVolts < 11.5 ? 'is-degraded' : 'is-neutral'}`}
          >
            {m.batteryVolts.toFixed(1)}V
          </span>
        )}
      </div>

      <dl className="lq-rtt-row">
        <div>
          <dt>{S.metricRttLast}</dt>
          <dd>{fmtMs(m.rtt.lastMs)}</dd>
        </div>
        <div>
          <dt>{S.metricRttMin}</dt>
          <dd>{fmtMs(m.rtt.minMs)}</dd>
        </div>
        <div>
          <dt>{S.metricRttAvg}</dt>
          <dd>{fmtMs(m.rtt.avgMs)}</dd>
        </div>
        <div>
          <dt>{S.metricRttP95}</dt>
          <dd>{fmtMs(m.rtt.p95Ms)}</dd>
        </div>
        <div>
          <dt>{S.metricRttMax}</dt>
          <dd>{fmtMs(m.rtt.maxMs)}</dd>
        </div>
      </dl>

      <div className="lq-secondary-row">
        <span>
          <small>{S.metricJitter}</small> <b>{fmtMs(m.jitterMs)}</b>
        </span>
        <span>
          <small>{S.metricLoss}</small>{' '}
          <b className={m.packetLossPct >= 10 ? 'ltt-tone-bad' : m.packetLossPct >= 2 ? 'ltt-tone-warn' : ''}>
            {fmtPct(m.packetLossPct)}
          </b>
        </span>
        <span>
          <small>{S.metricThroughput}</small> <b>{fmtRate(m.msgPerSec)}</b>
        </span>
        <span>
          <small>{S.metricDisconnects}</small>{' '}
          <b className={m.disconnectsInWindow > 0 ? 'ltt-tone-warn' : ''}>{m.disconnectsInWindow}</b>
        </span>
      </div>

      <div className="lq-sparklines">
        <div className="lq-spark-box">
          <div className="lq-spark-head">
            <span>{S.chartRttLabel}</span>
            <span>{fmtMs(m.rtt.lastMs)}</span>
          </div>
          <div className="lq-spark-canvas is-rtt">
            {rttSpark.length >= 2 ? (
              <Sparkline data={rttSpark} width={120} height={24} />
            ) : (
              <span className="lq-spark-empty">{S.chartWaiting}</span>
            )}
          </div>
        </div>
        <div className="lq-spark-box">
          <div className="lq-spark-head">
            <span>{S.chartJitterLabel}</span>
            <span>{fmtMs(m.jitterMs)}</span>
          </div>
          <div className="lq-spark-canvas is-jitter">
            {jitterSpark.length >= 2 ? (
              <Sparkline data={jitterSpark} width={120} height={24} />
            ) : (
              <span className="lq-spark-empty">{S.chartWaiting}</span>
            )}
          </div>
        </div>
      </div>
    </article>
  );
}
