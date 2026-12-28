import { createServer } from "node:http";
import { mkdirSync, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { openDatabase } from "./sqlite.mjs";
if (!existsSync("dist/server/index.js")) await import("./build.mjs");
const { default: worker } = await import("../dist/server/index.js");
mkdirSync(".local", { recursive: true });
const DB = openDatabase(".local/preview.sqlite");
const types = {
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".zip": "application/zip",
  ".bin": "application/octet-stream",
};
const env = {
  DB,
  ASSETS: {
    async fetch(req) {
      const file = new URL(req.url).pathname;
      if (!/^\/(?:assets\/[a-zA-Z0-9_.-]+|pulse\.png)$/.test(file))
        return new Response("Not found", { status: 404 });
      try {
        return new Response(await readFile("dist/client" + file), {
          headers: { "content-type": types[extname(file)] },
        });
      } catch {
        return new Response("Not found", { status: 404 });
      }
    },
  },
};
const arg = (key) =>
  process.argv.includes(key)
    ? process.argv[process.argv.indexOf(key) + 1]
    : undefined;
const port = Number(arg("--port") || process.env.PORT || 4173);
const host = arg("--host") || "127.0.0.1";
createServer(async (req, res) => {
  try {
    const headers = new Headers(req.headers);
    for (const key of [...headers.keys()])
      if (key.startsWith("oai-authenticated-user-")) headers.delete(key);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = new Request("http://" + req.headers.host + req.url, {
      method: req.method,
      headers,
      body: chunks.length ? Buffer.concat(chunks) : undefined,
    });
    const response = await worker.fetch(request, env, {
      waitUntil(work) {
        work.catch(console.error);
      },
    });
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch {
    res.writeHead(500);
    res.end("Preview failed");
  }
}).listen(port, host, () => console.log("Pulse5 preview ready on " + port));
