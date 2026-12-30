// Offline, deterministic input. Build reference.mjs once with pnpm bench.
// The timed command should include neither a package manager nor a compiler.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { referenceWindow } from "../dist/bench/reference.mjs";

const size = Number(process.argv[2] ?? 720);
assert.ok(size === 240 || size === 720, "Use a 240 or 720 minute window");
const input = JSON.parse(readFileSync("server/lastBars.json", "utf8"));
const t = Math.floor(input.at(-1).t / 300) * 300;
const past = input.filter((bar) => bar.t < t).slice(-size);
const bars = input.filter((bar) => bar.t <= t).slice(-size);
assert.equal(bars.length, size);
const saved = referenceWindow(past, [], t - 1).rounds;
assert.equal(saved.at(-1)?.t, t - 300);

// Independent refreshes at +2 through +54 s. Hash both output rounds,
// including prior streaks, feature values, reviews and all three modes.
const digest = createHash("sha256");
for (let i = 0; i < 420; i++) {
  const next = referenceWindow(bars, saved, t + 2 + (i % 53));
  assert.equal(next.rounds.at(-1)?.t, t);
  digest.update(JSON.stringify(next.rounds));
}
console.log(digest.digest("hex"));
