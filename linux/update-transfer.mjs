// Invoked as nobody. No configuration, token, database or user's URL is needed.
import {
  checkLatest,
  downloadBundle,
  validateTarget,
} from "./update-source.mjs";

try {
  const [action, version, commit, sha256] = process.argv.slice(2);
  const latest = await checkLatest();
  if (action === "check") process.stdout.write(JSON.stringify(latest));
  else if (
    action === "download" &&
    validateTarget({ version, commit, sha256 }) &&
    version === latest.version &&
    commit === latest.commit &&
    sha256 === latest.sha256
  ) {
    process.stdout.write(await downloadBundle(latest));
  } else process.exitCode = 42;
} catch (e) {
  process.exitCode =
    { NETWORK: 40, LIMIT: 41, INTEGRITY: 43, METADATA: 44, SIZE: 44 }[e.code] ??
    40;
}
