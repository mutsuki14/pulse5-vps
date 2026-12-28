#!/bin/bash
set -euo pipefail
mkdir -p release
test -s dist/vps/vps.mjs
cmp dist/vps/VERSION release/VERSION
LC_ALL=C tar --format=gnu --sort=name --owner=0 --group=0 --numeric-owner --mtime='2026-12-01 00:00Z' -C dist/vps -cf - . | gzip -n -9 > release/pulse5-linux.tar.gz
sha256sum release/pulse5-linux.tar.gz > release/SHA256SUMS

node --input-type=module <<'JS'
import {readFileSync,writeFileSync} from "node:fs";
import {validateTarget} from "./linux/update-source.mjs";
const version = readFileSync("release/VERSION","utf8").trim();
const sha256 = readFileSync("release/SHA256SUMS","utf8").split(" ")[0];
const notes = readFileSync("release/notes.txt","utf8").trim();
if(!validateTarget({version,sha256,commit:"0".repeat(40)}) || [...notes].length>=500) throw Error("Invalid version metadata");
writeFileSync("release/version.json", JSON.stringify({format:1,version,sha256,notes},null,2)+"\n");
JS
