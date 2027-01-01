import { readFile, readdir, writeFile, mkdir } from "node:fs/promises";
import { zipSync, strToU8 } from "fflate";
import { build as bundle } from "esbuild";

export async function buildSelfhost(html, last, vpsOnly = false) {
  const out = {};
  function add(name, content, exec = false) {
    if (Object.hasOwn(out, name)) throw Error("Duplicate ZIP member");
    out[name] = [
      typeof content === "string" ? strToU8(content) : content,
      {
        os: 3,
        attrs: (exec ? 0o100755 : 0o100644) * 65536,
        mtime: new Date(2026, 11, 1),
      },
    ];
  }
  const app = await bundle({
    entryPoints: ["server/worker.ts"],
    format: "esm",
    target: "es2022",
    bundle: true,
    platform: "browser",
    write: false,
    define: {
      __SHELL__: JSON.stringify(
        html.replace("<head>", '<head><meta name="pulse-private" content="1">'),
      ),
      __LAST_ROUND__: JSON.stringify(last),
    },
  });
  add("app.mjs", app.outputFiles[0].contents);
  // Node-only dependency graph. No background controller is imported by the hosted Worker.
  const background = await bundle({
    entryPoints: ["server/live/entry.ts"],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node24",
    minify: true,
    write: false,
    banner: {
      js: 'import {createRequire as pulseRequire} from "node:module"; const require=pulseRequire(import.meta.url);',
    },
    define: { __SHELL__: '""', __LAST_ROUND__: JSON.stringify(last) },
  });
  add("background.mjs", background.outputFiles[0].contents);
  for (const name of ["local.mjs", "worker.mjs"])
    add(name, await readFile("selfhost/" + name));
  add("sqlite.mjs", await readFile("scripts/sqlite.mjs"));
  add("licenses/Node.txt", await readFile("selfhost/Node-LICENSE.txt"));
  add("download-runtime", "24.24.0");
  add(".gitignore", ".pulse/\n*.log\n*.sqlite*\n");
  for (const file of await readdir("drizzle")) {
    if (/^\d{4}_[a-z0-9_-]+\.sql$/.test(file))
      add("drizzle/" + file, await readFile("drizzle/" + file));
  }
  for (const file of await readdir("dist/client/assets")) {
    if (!/^[a-zA-Z0-9_.-]+\.(css|js|woff2|bin)$/.test(file))
      throw Error("Unexpected asset " + file);
    add("public/assets/" + file, await readFile("dist/client/assets/" + file));
  }
  add("public/pulse.png", await readFile("dist/client/pulse.png"));
  add(
    "licenses/JetBrains-Mono.txt",
    await readFile("JetBrains-Mono-LICENSE.txt"),
  );
  const notices = [];
  for (const entry of await readdir("node_modules/.pnpm")) {
    const packageName = entry.replace(/@[^@]+(?:_.*)?$/, "").replace("+", "/");
    if (
      !packageName ||
      packageName === "node_modules" ||
      packageName.includes("..")
    )
      continue;
    const dir = "node_modules/.pnpm/" + entry + "/node_modules/" + packageName;
    try {
      const files = await readdir(dir);
      const license = files.find((n) =>
        /^(license|licence)(?:\.md|\.txt)?$/i.test(n),
      );
      if (!license) continue;
      const pkg = JSON.parse(await readFile(dir + "/package.json", "utf8"));
      notices.push(
        pkg.name +
          " " +
          pkg.version +
          "\n" +
          (await readFile(dir + "/" + license, "utf8")),
      );
    } catch {}
  }
  add("licenses/Third-party.txt", notices.join("\n\n"));
  // Linux runs this same application under systemd. Keep the extra management
  // endpoint, recovery vault and PushPlus transport out of desktop archives.
  for (const [name, [bytes]] of Object.entries(out)) {
    const dest = "dist/vps/" + name;
    await mkdir(dest.slice(0, dest.lastIndexOf("/")), { recursive: true });
    await writeFile(dest, bytes);
  }
  for (const name of [
    "vps.mjs",
    "update-client.mjs",
    "vault.mjs",
    "pushplus.mjs",
    "web.mjs",
    "web-credentials.mjs",
    "web-login.mjs",
  ])
    await writeFile("dist/vps/" + name, await readFile("selfhost/" + name));
  await bundle({
    entryPoints: ["server/worker.ts"],
    platform: "browser",
    target: "es2022",
    bundle: true,
    format: "esm",
    outfile: "dist/vps/app.mjs",
    define: {
      __SHELL__: JSON.stringify(
        html.replace(
          "<head>",
          '<head><meta name="pulse-private" content="1"><meta name="pulse-vps" content="1">',
        ),
      ),
      __LAST_ROUND__: JSON.stringify(last),
    },
  });
  const releaseVersion = (await readFile("release/VERSION", "utf8")).trim();
  if (
    !/^(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}$/.test(releaseVersion)
  )
    throw Error("Invalid release/VERSION: " + JSON.stringify(releaseVersion));
  await writeFile("dist/vps/VERSION", releaseVersion + "\n");
  if (vpsOnly) return;
  const guide = await readFile("selfhost/guide.md");
  for (const [system, ext] of [
    ["Windows", "cmd"],
    ["Mac", "command"],
  ]) {
    const root = "Pulse5-" + system + "/";
    const entries = Object.fromEntries(
      Object.entries(out).map(([key, value]) => [root + "app/" + key, value]),
    );
    const launcher = "Start-Pulse5." + ext;
    let script = await readFile("selfhost/" + launcher, "utf8");
    if (system === "Windows") script = script.replace(/\r?\n/g, "\r\n");
    entries[root + launcher] = [
      strToU8(script),
      { os: 3, attrs: 0o100755 * 65536, mtime: new Date(2026, 11, 1) },
    ];
    entries[root + "README.txt"] = [
      guide,
      { os: 3, attrs: 0o100644 * 65536, mtime: new Date(2026, 11, 1) },
    ];
    await writeFile(
      "dist/client/assets/Pulse5-" + system + "-Lite.zip",
      zipSync(entries, { level: 6 }),
    );
  }
}
