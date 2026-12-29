# Sourced only inside scripts/alpine-smoke.sh's disposable container.
[[ -f /.dockerenv && $PWD == /src && -f /tmp/wizard.py ]] || exit 2
[[ -L /etc/runlevels/default/pulse5-update && -S /run/pulse5-update/manager.sock ]]
su-exec pulse5-web:pulse5 sh -c 'test ! -w /run/pulse5-update/manager.sock'
install -m 0644 /tmp/fullchain.pem /usr/local/share/ca-certificates/update-test.crt
update-ca-certificates
# Simulate only the remote source, using the real check, SHA and package parser.
mkdir -m 0755 /tmp/feed
cat >/tmp/feed/mock.mjs <<'JS'
import {readFileSync} from "node:fs";
globalThis.fetch=async(url)=>{
  if(process.getuid()===0)throw Error("network client ran as root");
  if(url==="https://api.github.com/repos/mutsuki14/pulse5-vps/commits/main")return new Response("a".repeat(40));
  for(const name of ["version.json","pulse5-linux.tar.gz"])
    if(url==="https://raw.githubusercontent.com/mutsuki14/pulse5-vps/"+"a".repeat(40)+"/release/"+name)
      return new Response(readFileSync("/tmp/feed/"+name));
  throw Error("Unexpected URL");
};
JS
chmod 0644 /tmp/feed/mock.mjs
sed -i '1i import "/tmp/feed/mock.mjs";' /usr/local/lib/pulse5/update-transfer.mjs
db=/var/lib/pulse5/.pulse/local.sqlite
su-exec pulse5 node --input-type=module - "$db" <<'JS'
import {DatabaseSync} from "node:sqlite";
const db=new DatabaseSync(process.argv[2]);
db.exec("INSERT INTO pulse_live_orders(id,owner,t,side,price,shares,cost,daily,venue,mode,condition_id,status,claimed) VALUES ('test-only','offline',300,1,0.5,2,100,500,'gate','test','offline','matched',304)");
db.close();
JS
sha256sum /etc/pulse5/recovery.key /etc/pulse5/service.env /var/lib/pulse5/.pulse/local-key.txt "$web"/* > /tmp/pre-update.sha
auth_update() {
  printf '%s' "$password" | https -H "Origin: $origin" -d username=smoke --data-urlencode password@- \
    -c /tmp/session -o /dev/null "$origin/_pulse/login"
}
update_api() {
  https -b /tmp/session -H "Origin: $origin" -H 'X-Pulse5: 1' -H 'Content-Type: application/json' \
    -d "$1" "$origin/api/live/update"
}
phase_is() {
  update_api '{"op":"status"}' | grep -q "\"phase\":\"$1\""
}
finished() {
  grep -q "\"phase\":\"$1\"" /var/lib/pulse5-update/state.json
}
test_update() {
  local target=$1 expected=$2 result=$3 hash
  mkdir -m 0755 "/tmp/$target"
  tar -xzf release/pulse5-linux.tar.gz -C "/tmp/$target"
  echo "$target" >"/tmp/$target/VERSION"
  if [[ $result == rolledBack ]]; then echo 'process.exit(1)' >"/tmp/$target/web.mjs"; fi
  LC_ALL=C tar --format=gnu --sort=name --owner=0 --group=0 --numeric-owner -C "/tmp/$target" -cf - . | gzip -n > /tmp/feed/pulse5-linux.tar.gz
  hash=$(sha256sum /tmp/feed/pulse5-linux.tar.gz | cut -d' ' -f1)
  printf '{"format":1,"version":"%s","sha256":"%s","notes":"test"}' "$target" "$hash" >/tmp/feed/version.json
  chmod 0644 /tmp/feed/version.json /tmp/feed/pulse5-linux.tar.gz
  auth_update
  update_api '{"op":"check"}' | grep -q '"phase":"checking"'
  wait_for phase_is available || { cat /var/lib/pulse5-update/state.json; return 1; }
  update_api "{\"op\":\"apply\",\"commit\":\"$(printf 'a%.0s' {1..40})\",\"version\":\"$target\",\"sha256\":\"$hash\"}" | grep -q '"phase":"queued"'
  wait_for finished "$result" || { cat /var/lib/pulse5-update/state.json; return 1; }
  healthy
  auth_update
  phase_is "$result"
  [[ $(cat /opt/pulse5/current/app/VERSION) == "$expected" ]]
  sha256sum -c --status /tmp/pre-update.sha
  su-exec pulse5 node --input-type=module - "$db" <<'JS'
import {DatabaseSync} from "node:sqlite";
const db=new DatabaseSync(process.argv[2]);
if(db.prepare("SELECT cost FROM pulse_live_orders WHERE id='test-only' AND status='matched'").get()?.cost!==100) process.exit(1);
db.close()
JS
  [[ ! -e /var/lib/pulse5-update/transaction ]]
  for snapshot in /var/lib/pulse5-update/snapshot-*; do
    sha256sum -c --status "$snapshot/checksums"
    tar -tf "$snapshot/data.tar" | grep -qx '.pulse/local.sqlite'
    tar -tf "$snapshot/config.tar" | grep -qx 'pulse5/web/login.json'
  done
  echo "Web update $result. Ledger, settings, credentials and archives verified."
}
test_update 900.0.1 900.0.1 success
# Updating must leave the default window alone. Simulate explicit opt-in
# against this container's disposable ledger before the rollback exercise.
su-exec pulse5 node --input-type=module - "$db" <<'JS'
import assert from "node:assert/strict";
const dir = "/opt/pulse5/current/app";
process.chdir(dir);
const {openDatabase} = await import(dir + "/sqlite.mjs");
const ledger = openDatabase(process.argv[2]);
assert.equal(ledger.configureLateEntry(false), false);
assert.equal(ledger.configureLateEntry(true), true);
await ledger.prepare(`INSERT INTO pulse_live_orders
  (id,owner,t,side,price,shares,cost,daily,venue,mode,condition_id,status,claimed,account,step)
  VALUES('late-test','offline',600,-1,0.6,5,320,500,'gate','strict','offline','matched',779,?,1)`).bind("b".repeat(64)).run();
ledger.close();
JS
sleep 10
test_update 900.0.2 900.0.1 rolledBack
su-exec pulse5 node --input-type=module - "$db" <<'JS'
import assert from "node:assert/strict";
const dir = "/opt/pulse5/current/app";
process.chdir(dir);
const {openDatabase} = await import(dir + "/sqlite.mjs");
const ledger = openDatabase(process.argv[2]);
assert.equal(ledger.configureLateEntry(false), true);
assert.equal((await ledger.prepare("SELECT claimed-t AS age FROM pulse_live_orders WHERE id='late-test'").first()).age, 179);
ledger.close();
console.log("Late order timestamp and ledger verified after rollback.");
JS
