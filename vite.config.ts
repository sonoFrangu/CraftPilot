import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const AGENT_PORT = Number(process.env.CRAFTPILOT_AGENT_PORT || 4010);

export default defineConfig({
  // Electron loads the bundle over http from the local agent, but relative asset
  // paths keep the build usable from any mount point.
  base: "./",
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    // In development the dashboard still calls /api, so Vite forwards it to the
    // agent running inside the Electron main process.
    proxy: {
      "/api": {
        target: `http://127.0.0.1:${AGENT_PORT}`,
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
    chunkSizeWarningLimit: 900,
  },
});
