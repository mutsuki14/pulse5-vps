// Run only locally installed code. The download contains app data, never a
// privileged installer, service definition, or replacement Node executable.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { unpackBundle } from "./update-unpack.mjs";
import { newer, validateTarget } from "./update-source.mjs";
const [stage, previous, version, commit, sha256] = process.argv.slice(2);
try {
  if (
    !validateTarget({ version, commit, sha256 }) ||
    !newer(version, readFileSync(join(previous, "app/VERSION"), "utf8").trim())
  )
    throw Error();
  const data = readFileSync(join(stage, "bundle.gz"));
  if (createHash("sha256").update(data).digest("hex") !== sha256) throw Error();
  unpackBundle(data, join(stage, "app"), version);
  // A program-only rollback must be safe for the live ledger. Changes to the
  // SQL migrations require an explicit server-side upgrade.
  const migrations = (dir) =>
    readdirSync(join(dir, "app/drizzle"))
      .sort()
      .map((f) => [
        f,
        createHash("sha256")
          .update(readFileSync(join(dir, "app/drizzle", f)))
          .digest("hex"),
      ]);
  if (
    JSON.stringify(migrations(previous)) !== JSON.stringify(migrations(stage))
  )
    process.exitCode = 45;
} catch {
  process.exitCode = 43;
}
