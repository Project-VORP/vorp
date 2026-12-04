import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [tailwindcss(), react()],
  clearScreen: false,
  server: {
    // Bind dual-stack. The default bound IPv6-only (::1) on this machine,
    // so a browser resolving localhost to 127.0.0.1 saw a dead port.
    host: true,
    port: 1420,
    strictPort: true,
    proxy: {
      "/api": {
        target: "https://projectvorp.com",
        changeOrigin: true,
        secure: true,
      },
    },
  },
  envPrefix: ["VITE_", "TAURI_"],
  build: {
    target: "esnext",
    minify: !process.env.TAURI_DEBUG ? "esbuild" : false,
    sourcemap: !!process.env.TAURI_DEBUG,
    rollupOptions: {
      input: {
        main: path.resolve(__dirname, "app.html"),
        // The website isn't part of the open-source repo, so it's optional.
        ...(fs.existsSync(path.resolve(__dirname, "index.html"))
          ? { landing: path.resolve(__dirname, "index.html") }
          : {}),
        "send-popup": path.resolve(__dirname, "send-popup.html"),
        "chat-window": path.resolve(__dirname, "chat-window.html"),
      },
    },
  },
});
