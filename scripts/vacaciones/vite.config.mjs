// Vite del portal real con supabase simulado (el stub de scripts/cuentas) y el API de verificación como proxy. Lo arranca ui.js.
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
const aqui = path.dirname(fileURLToPath(import.meta.url));
const raiz = path.resolve(aqui, "../..");
export default defineConfig({
  root: path.join(raiz, "modules/portal/frontend"),
  configFile: false,
  cacheDir: path.join(os.tmpdir(), "vacaciones-historico-vite-cache"),
  plugins: [react()],
  define: { "import.meta.env.VITE_API_URL": JSON.stringify("/api") },
  server: {
    port: Number(process.env.VERIF_WEB_PORT || 5199), host: "127.0.0.1", strictPort: true, fs: { strict: false },
    proxy: { "/api": { target: `http://127.0.0.1:${process.env.VERIF_API_PORT || 4671}`, changeOrigin: true } },
  },
  resolve: {
    preserveSymlinks: true,
    alias: [
      { find: /^(\.\.\/)+lib\/supabase$/, replacement: path.join(aqui, "../cuentas/supabase-stub.js") },
      { find: "recharts", replacement: path.join(raiz, "node_modules/recharts") },
    ],
  },
});
