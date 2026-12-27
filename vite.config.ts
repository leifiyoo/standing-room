import { defineConfig } from "vite";

// Relative paths: the dist folder runs on any static host, in subfolders too.
export default defineConfig({
  base: "./",
  worker: { format: "es" },
  build: { target: "es2022", assetsInlineLimit: 0 },
});
