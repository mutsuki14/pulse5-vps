import fs from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { build } from "vite";
import { build as bundle } from "esbuild";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

await fs.rm("dist", { recursive: true, force: true });
const archive = await fs.readFile("server/archive.json.gz");
const rounds = JSON.parse(gunzipSync(archive));
if (
  rounds.length !== 38843 ||
  !rounds.every((r, i) => !i || r.t > rounds[i - 1].t)
)
  throw Error("Invalid archive");
const asset = "/assets/replay-20261226.bin";
await build({
  root: path.resolve("client"),
  configFile: false,
  envDir: false,
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve("client/src"),
      "@shared": path.resolve("shared"),
    },
  },
  define: { __REPLAY__: JSON.stringify(asset) },
  build: { outDir: path.resolve("dist/client"), emptyOutDir: true },
});
await fs.writeFile("dist/client" + asset, archive);
const html = await fs.readFile("dist/client/index.html", "utf8");
const vpsOnly = process.argv.includes("--vps");
if (!vpsOnly) {
  await bundle({
    entryPoints: ["server/worker.ts"],
    format: "esm",
    outfile: "dist/server/index.js",
    target: "es2022",
    bundle: true,
    platform: "browser",
    minify: true,
    define: {
      __SHELL__: JSON.stringify(html),
      __LAST_ROUND__: JSON.stringify(rounds.at(-1)),
    },
  });
}
const { buildSelfhost } = await import("./selfhost.mjs");
await buildSelfhost(html, rounds.at(-1), vpsOnly);
