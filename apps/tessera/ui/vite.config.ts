import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import solid from "vite-plugin-solid";
import { chunks, helperWithTheApp, oneKindOfModule } from "./build/chunks.mjs";
import { firstLoadBudget } from "./build/first-load-budget.mjs";
import { recoverableParts } from "./build/recoverable-parts.mjs";
import { startPage } from "./build/start-page.mjs";
import { startupAudit } from "./build/startup-audit.mjs";
import { startupBudget } from "./build/startup-budget.mjs";
import { touchHover } from "./build/touch-hover.mjs";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string };
// Tessera's public home: `repository` in the workspace Cargo.toml, the one
// place it is set (the Rust code reads it from there too).
const cargo = readFileSync(new URL("../../../Cargo.toml", import.meta.url), "utf8");
const repo = /^repository\s*=\s*"([^"]+)"/m.exec(cargo)?.[1];
if (!repo) throw new Error("Cargo.toml has no `repository`");

// The mock server (dev/mock-server.mjs) or a real `tessera serve` listens on 7878.
const backend = process.env.TESSERA_BACKEND ?? "http://127.0.0.1:7878";

// What a start may load, in bytes and in files. Fixed limits, not moving ones.
const { budgets } = JSON.parse(readFileSync(new URL("./tests/fixtures/first-load-budget.json", import.meta.url), "utf8"));
const audited = startupBudget(startupAudit(), firstLoadBudget(budgets));

export default defineConfig({
  base: "./",
  plugins: [touchHover(), audited.audit, solid(), oneKindOfModule(), helperWithTheApp(), startPage(), recoverableParts(), audited.budget],
  define: { __APP_VERSION__: JSON.stringify(pkg.version), __TESSERA_REPO__: JSON.stringify(repo.replace(/\/+$/, "")) },
  clearScreen: false,
  server: {
    port: 5173,
    strictPort: true,
    host: process.env.TAURI_DEV_HOST || false,
    // The apps refuse fetches anywhere but their own channel (no `data:`
    // URLs either); the dev server does the same so tests catch it.
    headers: { "Content-Security-Policy": "connect-src 'self' http: https: ws: wss:" },
    proxy: {
      "/api": { target: backend, ws: true, changeOrigin: true },
      // Whiteboard pages (`board_link`) and their bundled libraries. The pages keep this
      // address as their Host: their policy names the libraries' folder on it.
      "/board/": { target: backend, changeOrigin: false },
      "/board-lib/": { target: backend, changeOrigin: true },
      // Previews of a note's HTML (`preview_page`).
      "/preview/": { target: backend, changeOrigin: false },
    },
  },
  build: {
    outDir: "dist",
    target: "es2022",
    sourcemap: false,
    cssMinify: true,
    rolldownOptions: { output: { codeSplitting: chunks } },
    chunkSizeWarningLimit: 900,
  },
});
