import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import path from "node:path";

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test/setup.ts"],
    include: [
      "src/**/*.{test,spec}.{ts,tsx}",
      "packages/**/*.{test,spec}.ts",
      "apps/**/*.{test,spec}.ts",
    ],
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "@ports": path.resolve(__dirname, "./packages/ports"),
      "@core": path.resolve(__dirname, "./packages/core"),
      "@db": path.resolve(__dirname, "./packages/db"),
      "@adapters-gemini": path.resolve(__dirname, "./packages/adapters-gemini"),
      "@gateway": path.resolve(__dirname, "./apps/gateway"),
    },
  },
});
