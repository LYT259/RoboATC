import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * 生产构建分包策略（无循环依赖 DAG）：
 *  - `three`        : Three.js 核心 + `three/examples/jsm/*`（OrbitControls / GLTFLoader）
 *  - `r3f-vendor`   : `@react-three/fiber` + `react-reconciler` + 3D 视图专用轻依赖
 *  - `opencc`       : 繁简转换字典（`opencc-js`）
 *  - `react-vendor` : React 运行时（`react` / `react-dom` / `scheduler`）
 *  - `i18n-locales` : 非默认手写多语词典包（纯数据无反向运行时依赖）
 *
 * 配合 `Stage3DLazy` 按需动态加载后，`Stage3D`、`three` 与 `r3f-vendor` 可完全脱离首屏主包。
 * 全部分包均为本地静态 ESM 资产，兼容 Tauri `frontendDist` 离线加载。
 */
function manualChunks(id: string): string | undefined {
  const normalized = id.replace(/\\/g, '/');

  if (normalized.includes('/node_modules/')) {
    if (normalized.includes('/node_modules/three/')) return 'three';
    if (
      normalized.includes('/node_modules/@react-three/') ||
      normalized.includes('/node_modules/react-reconciler/') ||
      normalized.includes('/node_modules/zustand/') ||
      normalized.includes('/node_modules/its-fine/') ||
      normalized.includes('/node_modules/react-use-measure/') ||
      normalized.includes('/node_modules/suspend-react/') ||
      normalized.includes('/node_modules/three-stdlib/')
    ) {
      return 'r3f-vendor';
    }
    if (normalized.includes('/node_modules/opencc-js/')) return 'opencc';
    if (
      normalized.includes('/node_modules/react/') ||
      normalized.includes('/node_modules/react-dom/') ||
      normalized.includes('/node_modules/scheduler/')
    ) {
      return 'react-vendor';
    }
    return undefined;
  }

  if (/\/src\/strings-[a-z0-9-]+\.ts$/.test(normalized)) {
    return 'i18n-locales';
  }

  return undefined;
}

export default defineConfig({
  plugins: [react()],
  build: {
    // `three` (~760kB) / `opencc` (~483kB) 属独立 vendor chunk；800kB 上限保持对主包膨胀的告警效力
    chunkSizeWarningLimit: 800,
    rollupOptions: {
      output: {
        manualChunks,
      },
    },
  },
});
