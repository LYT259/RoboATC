/**
 * exportHelpers —— 演出日志与复盘报告浏览器侧纯导出辅助（按需懒加载 diagnostics / wpilog-export 降主包）。
 */
import type { PostShowReportContext } from '../diagnostics';

export function downloadBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  // Safari 对即时吊销的 blob URL 有中止下载的历史问题，延迟吊销
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export function timestampForFilename(): string {
  const now = new Date();
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
}

export function downloadJsonl(text: string): void {
  downloadBlob(
    new Blob([text], { type: 'application/jsonl' }),
    `showlog-${timestampForFilename()}.jsonl`,
  );
}

/** JSONL → CSV（§9.4 甄别纳入:pose 流表格化,复盘数据共享） */
export function downloadCsv(jsonl: string): void {
  const rows: string[] = ['tRecMs,type,robot,tShowS,xM,yM,headingRad,value,channel'];
  for (const line of jsonl.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try {
      const r = JSON.parse(s) as Record<string, unknown>;
      if (r.type === 'pose') {
        rows.push([r.tRecMs, 'pose', r.robot, (Number(r.tShowUs) / 1e6).toFixed(3), r.xM, r.yM, r.headingRad, '', ''].join(','));
      } else if (r.type === 'mech') {
        rows.push([r.tRecMs, 'mech', r.robot, '', '', '', '', r.value, r.channel].join(','));
      }
    } catch { /* 坏行跳过 */ }
  }
  downloadBlob(new Blob([rows.join('\n')], { type: 'text/csv' }), `showlog-${timestampForFilename()}.csv`);
}

/** JSONL + 四项扩展事实 → Markdown 演后复盘报告（按需加载 diagnostics 剥离首屏主包） */
export function downloadShowReport(
  jsonl: string,
  lineCount: number,
  extra?: Omit<PostShowReportContext, 'showLogJsonl' | 'lineCount'>,
): void {
  void import('../diagnostics').then(({ buildPostShowReportMarkdown }) => {
    const md = buildPostShowReportMarkdown({
      showLogJsonl: jsonl,
      lineCount,
      ...extra,
    });
    downloadBlob(new Blob([md], { type: 'text/markdown' }), `show-report-${timestampForFilename()}.md`);
  });
}

export function downloadWpilog(jsonl: string): void {
  void import('../wpilog-export').then(({ jsonlToWpilog }) => {
    const blob = jsonlToWpilog(jsonl);
    if (blob) downloadBlob(blob, `showlog-${timestampForFilename()}.wpilog`);
  });
}
