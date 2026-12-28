#!/bin/bash
set -euo pipefail
mkdir -p release
test -s dist/vps/vps.mjs
tar --sort=name --owner=0 --group=0 --numeric-owner --mtime='2026-12-01 00:00Z' -C dist/vps -cf - . | gzip -n -9 > release/pulse5-linux.tar.gz
sha256sum release/pulse5-linux.tar.gz > release/SHA256SUMS
