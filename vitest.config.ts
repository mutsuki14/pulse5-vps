import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";

export default defineConfig({
  plugins: [react()],
  test: {
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/selfhost/*.test.mjs",
      "**/scripts/update-*.test.mjs",
    ],
  },
  resolve: {
    alias: { "@shared": resolve("shared"), "@": resolve("client/src") },
  },
  oxc: { jsx: { runtime: "automatic" } },
});
