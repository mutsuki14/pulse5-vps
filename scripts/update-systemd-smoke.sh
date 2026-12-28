#!/bin/bash
# Only run on a fresh GitHub-hosted test VM. Never touch an existing installation.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted &&
   ${GITHUB_REPOSITORY:-} == mutsuki14/pulse5-vps && ! -e /opt/pulse5 &&
   ! -e /etc/pulse5 && ! -e /var/lib/pulse5 && ! -e /etc/systemd/system/pulse5.service ]]
sudo sh install.sh </dev/null
sudo systemctl is-active pulse5 pulse5-update
# Make only this test VM appear to run an older app compatible with this updater.
printf '0.0.1\n' | sudo tee /opt/pulse5/current/app/VERSION >/dev/null
sudo systemctl restart pulse5-update
sudo runuser -u pulse5 -- /opt/pulse5/current/node --input-type=module - "$GITHUB_SHA" "$(cat release/version.json)" <<'JS'
import assert from "node:assert/strict";
import {setTimeout as sleep} from "node:timers/promises";
const {updateCommand}=await import("/opt/pulse5/current/app/update-client.mjs");
const expected=JSON.parse(process.argv[3]);
async function request(op,fields={}){
  const response=await updateCommand({op,...fields});
  const state=await response.json();
  if(!response.ok)throw Error(state.error);
  return state;
}
async function wait(){
  for(let i=0;i<180;i++){
    await sleep(1000);
    const s=await request("status");
    if(!["checking","unavailable","queued","downloading","backup","switching"].includes(s.phase))return s;
  }
  throw Error("Update did not finish");
}
await sleep(1500);
let s;
for(let i=0;i<3;i++){
  await request("check");
  s=await wait();
  if(s.phase==="available")break;
  console.log(s.phase,s.message);
  await sleep(12000);
}
assert.equal(s.phase,"available");
if(s.latest.commit!==process.argv[2]){
  console.log("main has advanced. Skipping installation of a different commit.");
  process.exit(0);
}
const {commit,version,sha256}=s.latest;
assert.equal(version,expected.version);
assert.equal(sha256,expected.sha256);
assert.equal((await request("apply",{commit,version,sha256})).phase,"queued");
const result=await wait();
assert.equal(result.phase,"success",result.message);
assert.equal(result.current,version);
console.log("Verified public GitHub download and systemd update",version,commit);
JS
sudo pulse5 health
sudo systemctl is-active pulse5-update pulse5
