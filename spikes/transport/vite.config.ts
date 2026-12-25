import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// 스파이크용 Vite 설정입니다. Tauri 개발 서버 포트를 고정하고 화면 지우기를 끕니다.
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  build: { target: "safari16", outDir: "dist" },
});
