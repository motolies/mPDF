/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { testCacheDir } from './scripts/test-cache.ts';

export default defineConfig({
  plugins: [react()],
  // Vitest 결과 캐시만 checkout 안 프로세스별 경로(target/tests/<PID>/)에 둡니다.
  // 개발 런처는 자기 캐시 경로(target/dev/<ID>/vite)를 따로 넘기고, vite build 는 기본 경로를 씁니다.
  cacheDir: process.env.VITEST ? testCacheDir('app') : undefined,
  // Rust 빌드 오류가 Vite 출력에 가려지지 않게 합니다.
  clearScreen: false,
  server: {
    // 개발 런처(scripts/dev.mjs)가 직접 바인딩한 주소를 Tauri 에 넘깁니다.
    // Vite 를 직접 띄울 때도 loopback 에만 열고, 포트가 사용 중이면 다음 포트로 옮깁니다.
    host: '127.0.0.1',
    port: 1420,
    strictPort: false,
    watch: {
      ignored: ['**/src-tauri/**', '**/crates/**', '**/target/**', '**/spikes/**'],
    },
  },
  envPrefix: ['VITE_', 'TAURI_ENV_*'],
  build: {
    // Windows 는 WebView2(Chromium), macOS 는 WKWebView(Safari) 입니다.
    target: process.env.TAURI_ENV_PLATFORM === 'windows' ? 'chrome123' : 'safari18',
    minify: !process.env.TAURI_ENV_DEBUG,
    sourcemap: !!process.env.TAURI_ENV_DEBUG,
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.{ts,tsx}'],
  },
});
