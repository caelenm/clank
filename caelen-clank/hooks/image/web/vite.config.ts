import { defineConfig } from "vite"
import solid from "vite-plugin-solid"
import { licenses } from "./vite-licenses"
import { tsLibs } from "./vite-ts-libs"

// In development, `bun run dev` proxies /api and /clank to a running gateway (CLANK_GATEWAY, default :8090).
const gateway = process.env.CLANK_GATEWAY ?? "http://127.0.0.1:8090"

export default defineConfig({
  plugins: [solid(), tsLibs(), licenses()],
  worker: { format: "es", plugins: () => [tsLibs(), licenses(false)] },
  build: {
    target: "es2022",
    outDir: "dist",
    assetsDir: "assets",
    sourcemap: false,
    chunkSizeWarningLimit: 1500,
  },
  server: {
    proxy: {
      "/api": { target: gateway, changeOrigin: true },
      "/clank/api": { target: gateway, changeOrigin: true },
    },
  },
})
