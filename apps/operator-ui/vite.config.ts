import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { demoAuth } from "./demo-auth";

const proxy = (target: string, prefix: string) => ({
  target,
  changeOrigin: true,
  rewrite: (path: string) => path.replace(prefix, ""),
});

export default defineConfig({
  plugins: [react(), demoAuth()],
  css: { postcss: { plugins: [] } },
  server: {
    host: "0.0.0.0",
    allowedHosts: [".trycloudflare.com"],
    port: 5173,
    strictPort: true,
    proxy: {
      "/api/examination": proxy(process.env.EXAMINATION_API_URL ?? "http://localhost:3002", "/api/examination"),
      "/api/candidate": proxy(process.env.CANDIDATE_API_URL ?? "http://localhost:3001", "/api/candidate"),
      "/api/integration": proxy(process.env.INTEGRATION_API_URL ?? "http://localhost:3003", "/api/integration"),
    },
  },
});
