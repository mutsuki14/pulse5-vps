#!/bin/bash
# Run from an inspected checkout or unpacked source archive.
set -Eeuo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
die(){ printf '%s\n' "$*" >&2; exit 1; }
[[ $EUID -eq 0 ]] || die '请以 root 身份运行 sh install.sh'
setup_public=no
if [[ ${1:-} == --public ]]; then setup_public=yes; shift; fi
if [[ $setup_public == no && $# -ne 0 ]] || (( $# > 2 )); then die '用法 sh install.sh [--public [公网IPv4或域名 [端口]]]'; fi
source linux/services.sh
if [[ $openrc == yes ]]; then
  source linux/alpine.sh
else
  [[ -d /run/systemd/system && -f /etc/debian_version ]] || die '支持 Alpine 3.24（OpenRC）、Debian 12+ 和 Ubuntu 22.04+（systemd）。'
  [[ $(systemctl --version | awk 'NR==1{print $2}') -ge 249 ]] || die '需要 systemd 249 或更新版本。'
fi
case "$(uname -m)" in
  x86_64) arch=x64; sha=e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17 ;;
  aarch64|arm64) arch=arm64; sha=1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31 ;;
  *) die '仅支持 x86_64 和 ARM64。' ;;
esac
if [[ $openrc == yes ]]; then
  alpine_dependencies
elif ! command -v curl >/dev/null || ! command -v xz >/dev/null || [[ ! -s /etc/ssl/certs/ca-certificates.crt ]]; then
  apt-get update
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates curl xz-utils
fi
exec 9>/run/pulse5-install.lock
flock -n 9 || die '另一个安装任务正在运行。'
umask 077
app=/opt/pulse5
cfg=/etc/pulse5
pkg=release/pulse5-linux.tar.gz
[[ -s "$pkg" ]] || die '发行包不存在，请先执行 pnpm package:vps。'
sha256sum --check --strict release/SHA256SUMS
if [[ $openrc == yes ]]; then
  alpine_users
elif ! id -u pulse5 >/dev/null 2>&1; then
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
if [[ $openrc == yes ]]; then
  ln -s /usr/bin/node "$stage/node"
else
  node=node-v24.24.0-linux-$arch
  cache="$app/$node.tar.xz"
  if [[ ! -f "$cache" ]] || ! echo "$sha  $cache" | sha256sum -c --status; then
    curl --proto '=https' --proto-redir '=https' --fail --show-error --silent --location --retry 3 --max-time 240 \
      "https://nodejs.org/dist/v24.24.0/$node.tar.xz" -o "$stage/node.tar.xz"
    echo "$sha  $stage/node.tar.xz"|sha256sum --check
    mv "$stage/node.tar.xz" "$cache"
  fi
  tar -xJf "$cache" -C "$stage" --strip-components=2 "$node/bin/node"
  chmod 0755 "$stage/node"
fi
chmod 0755 "$stage"
mkdir -m 0755 "$stage/app"
tar --no-same-owner --no-same-permissions -xzf "$pkg" -C "$stage/app"
chmod -R u=rwX,go=rX "$stage/app"
[[ -s "$stage/app/vps.mjs" ]] || die '发行包不完整。'
"$stage/node" --check "$stage/app/vps.mjs"
"$stage/node" "$stage/app/web.mjs" --validate 127.0.0.1 38443
if [[ ! -f "$cfg/recovery.key" ]]; then
  [[ ! -e /var/lib/pulse5/.pulse/execution.enc && ! -e /var/lib/pulse5/.pulse/pushplus.enc ]] || die '服务凭据丢失，请恢复原 recovery.key 后重试。'
  head -c 32 /dev/urandom > "$cfg/recovery.key.new"
  chmod 0400 "$cfg/recovery.key.new"
  mv "$cfg/recovery.key.new" "$cfg/recovery.key"
fi
[[ $(stat -c %s "$cfg/recovery.key") -eq 32 ]] || die '服务凭据长度不正确。'
if [[ ! -e "$cfg/service.env" ]]; then echo PULSE_RECOVER_SIGNER=1 > "$cfg/service.env"; fi
install -d -m 0755 /usr/local/bin
install -m 0755 linux/pulse5 /usr/local/bin/pulse5
install -d -m 0755 /usr/local/lib/pulse5
install -m 0755 linux/public.sh /usr/local/lib/pulse5/public.sh
install -m 0644 linux/services.sh linux/update-*.mjs /usr/local/lib/pulse5/
install -m 0755 linux/update-apply.sh /usr/local/lib/pulse5/
install -d -m 0700 -o root -g root /var/lib/pulse5-update
if [[ $openrc == yes ]]; then
  alpine_services
else
  install -m 0644 linux/pulse5-update.service linux/pulse5.service linux/pulse5-web.service linux/pulse5-renew.service linux/pulse5-renew.timer /etc/systemd/system/
fi
prev=$(readlink -f "$app/current" || true)
switch_release(){ ln -s "$1" "$app/next.$$"; mv -Tf "$app/next.$$" "$app/current"; }
switch_release "$stage"
stage=
if [[ $openrc == no ]]; then systemctl daemon-reload; fi
service_enable pulse5
restart_backend(){
  service_restart pulse5 || return 1
  for i in {1..35}; do
    if backend_ready; then
      return 0
    fi
    sleep 1
  done
  return 1
}
if restart_backend; then
  echo 'Pulse5 后台已启动。'
  service_enable pulse5-update
  service_restart pulse5-update
  for i in {1..15}; do
    if service_running pulse5-update && [[ -S /run/pulse5-update/manager.sock ]]; then break; fi
    sleep 1
  done
  if ! service_running pulse5-update || [[ ! -S /run/pulse5-update/manager.sock ]]; then
    die '后台已启动，但更新服务不可用，请检查 pulse5 logs。'
  fi
  if service_enabled pulse5-web; then
    service_restart pulse5-web
    if [[ $openrc == yes && -f "$cfg/web/managed" ]]; then renew_schedule on; fi
    echo '已保留 HTTPS 设置，执行 pulse5 public-status 查看地址和状态。'
  elif [[ "$setup_public" == no && -t 0 && -t 1 && ! -e "$cfg/web/endpoint.env" ]]; then
    read -rp '现在配置公网 HTTPS 管理入口？[Y/n] ' answer
    if [[ "${answer,,}" != n && "${answer,,}" != no ]]; then setup_public=yes; fi
  fi
  if [[ "$setup_public" == yes ]]; then
    /usr/local/bin/pulse5 public "$@"
  elif ! service_enabled pulse5-web; then
    echo '公网入口未开启。执行 pulse5 public 设置 HTTPS 地址和账号。'
    echo '本机备用地址 http://127.0.0.1:8787/live ，使用 pulse5 admin-key 查阅本机管理密钥。'
  fi
  exit 0
fi
if [[ "$prev" == "$app"/releases/* && -f "$prev/app/vps.mjs" ]]; then
  switch_release "$prev"
  if restart_backend; then
    if service_enabled pulse5-web; then service_restart pulse5-web || true; fi
    echo '新版健康检查失败，已切回上一版程序，请核对服务状态和日志。' >&2
  else
    echo '上一版也未通过健康检查，请检查日志。' >&2
  fi
fi
die '健康检查未通过，请运行 pulse5 logs。'
