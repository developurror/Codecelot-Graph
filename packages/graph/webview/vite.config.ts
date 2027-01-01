import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The extension host serves the built files from dist/webview and rewrites
// asset paths, so asset URLs stay relative ("./").
export default defineConfig({
  plugins: [react()],
  base: "./",
  build: {
    outDir: "../dist/webview",
    emptyOutDir: true,
  },
});
