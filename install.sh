#!/bin/bash
# Run from an inspected checkout or unpacked source archive.
set -Eeuo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
die(){ printf '%s\n' "$*" >&2; exit 1; }
[[ $EUID -eq 0 ]] || die '请运行 sudo bash install.sh'
[[ -d /run/systemd/system && -f /etc/debian_version ]] || die '需要使用 systemd 的 Debian 12+ 或 Ubuntu 22.04+。'
[[ $(systemctl --version | awk 'NR==1{print $2}') -ge 249 ]] || die '需要 systemd 249 或更新版本。'
case "$(uname -m)" in
  x86_64) arch=x64; sha=e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17 ;;
  aarch64|arm64) arch=arm64; sha=1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31 ;;
  *) die '仅支持 x86_64 和 ARM64。' ;;
esac
if ! command -v curl >/dev/null || ! command -v xz >/dev/null || [[ ! -s /etc/ssl/certs/ca-certificates.crt ]]; then
  apt-get update
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates curl xz-utils
fi
exec 9>/run/lock/pulse5-install.lock
flock -n 9 || die '另一个安装任务正在运行。'
umask 077
app=/opt/pulse5
cfg=/etc/pulse5
pkg=release/pulse5-linux.tar.gz
[[ -s "$pkg" ]] || die '发行包不存在，请先执行 pnpm package:vps。'
sha256sum --check --strict release/SHA256SUMS
if ! id -u pulse5 >/dev/null 2>&1; then
  useradd --system --user-group --home-dir /var/lib/pulse5 --shell /usr/sbin/nologin --no-create-home pulse5
else
  [[ "$(id -u pulse5)" != 0 && "$(id -gn pulse5)" = pulse5 && "$(getent passwd pulse5|cut -d: -f6-7)" = /var/lib/pulse5:/usr/sbin/nologin ]] || die '已有同名用户，请先核对。'
fi
install -d -m 0755 "$app" "$app/releases"
install -d -m 0700 "$cfg"
install -d -m 0700 -o pulse5 -g pulse5 /var/lib/pulse5
stage=$(mktemp -d "$app/releases/build-XXXXXXXX")
clean_stage(){ if [[ -n "${stage:-}" ]]; then rm -rf -- "$stage"; fi; }
trap clean_stage EXIT
node=node-v24.24.0-linux-$arch
cache="$app/$node.tar.xz"
if [[ ! -f "$cache" ]] || ! echo "$sha  $cache" | sha256sum -c --status; then
  curl --proto '=https' --proto-redir '=https' --fail --show-error --silent --location --retry 3 --max-time 240 \
    "https://nodejs.org/dist/v24.24.0/$node.tar.xz" -o "$stage/node.tar.xz"
  echo "$sha  $stage/node.tar.xz"|sha256sum --check
  mv "$stage/node.tar.xz" "$cache"
fi
tar -xJf "$cache" -C "$stage" --strip-components=2 "$node/bin/node"
chmod 0755 "$stage" "$stage/node"
mkdir -m 0755 "$stage/app"
tar --no-same-owner --no-same-permissions -xzf "$pkg" -C "$stage/app"
chmod -R u=rwX,go=rX "$stage/app"
[[ -s "$stage/app/vps.mjs" ]] || die '发行包不完整。'
"$stage/node" --check "$stage/app/vps.mjs"
if [[ ! -f "$cfg/recovery.key" ]]; then
  [[ ! -e /var/lib/pulse5/.pulse/execution.enc && ! -e /var/lib/pulse5/.pulse/pushplus.enc ]] || die '服务凭据丢失，请恢复原 recovery.key 后重试。'
  head -c 32 /dev/urandom > "$cfg/recovery.key.new"
  chmod 0400 "$cfg/recovery.key.new"
  mv "$cfg/recovery.key.new" "$cfg/recovery.key"
fi
[[ $(stat -c %s "$cfg/recovery.key") -eq 32 ]] || die '服务凭据长度不正确。'
if [[ ! -e "$cfg/service.env" ]]; then echo PULSE_RECOVER_SIGNER=1 > "$cfg/service.env"; fi
install -m 0755 linux/pulse5 /usr/local/bin/pulse5
install -m 0644 linux/pulse5.service /etc/systemd/system/pulse5.service
prev=$(readlink -f "$app/current" || true)
switch_release(){ ln -s "$1" "$app/next.$$"; mv -Tf "$app/next.$$" "$app/current"; }
switch_release "$stage"
stage=
systemctl daemon-reload
systemctl enable pulse5.service
systemctl restart pulse5.service
for i in {1..35}; do
  if systemctl is-active --quiet pulse5.service && [[ "$(readlink -f /proc/$(systemctl show -p MainPID --value pulse5.service)/exe || true)" = "$(readlink -f "$app/current/node")" ]] && curl -fsS --max-time 2 http://127.0.0.1:8787/_pulse/health 2>/dev/null | grep -q '"ok":true'; then
    echo 'Pulse5 已启动。通过 sudo pulse5 admin-key 在服务器上查看管理密钥。'
    echo '在个人电脑运行 ssh -NT -L 127.0.0.1:8787:127.0.0.1:8787 用户名@VPS地址'
    echo '保持 SSH 连接，在本机浏览器访问 http://127.0.0.1:8787/live'
    exit 0
  fi
  sleep 1
done
if [[ "$prev" == "$app"/releases/* && -f "$prev/app/vps.mjs" ]]; then
  switch_release "$prev"
  systemctl restart pulse5.service
  echo '新版健康检查失败，已切回上一版程序，请核对服务状态和日志。' >&2
fi
die '健康检查未通过，请运行 sudo pulse5 logs。'
