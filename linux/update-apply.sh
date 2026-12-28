#!/bin/bash
# A short, fixed release transaction. Never run an installer from GitHub.
set -Eeuo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077
cd /
lib=/usr/local/lib/pulse5
source "$lib/services.sh"
app=/opt/pulse5
state=/var/lib/pulse5-update
txn=$state/transaction
exec 9>/run/pulse5-install.lock
flock -n 9 || exit 73
exec 8>/run/pulse5-web.lock
flock -n 8 || exit 73

switch_to() {
  ln -s "$1" "$app/.next-$$" && mv -Tf "$app/.next-$$" "$app/current"
}
halt_service() {
  if [[ $openrc == yes ]]; then rc-service "$1" stop 8>&- 9>&-
  else systemctl stop "$1.service"; fi
}
gateway_ready() {
  local host port
  host=$(sed -n 's/^WEB_HOST=//p' /etc/pulse5/web/endpoint.env)
  port=$(sed -n 's/^WEB_PORT=//p' /etc/pulse5/web/endpoint.env)
  [[ $host =~ ^[a-z0-9.-]+$ && $port =~ ^[0-9]{4,5}$ ]] || return 1
  curl --noproxy '*' -fsS --max-time 3 --connect-to "$host:$port:127.0.0.1:$port" \
    "https://$host:$port/_pulse/login" 2>/dev/null | grep -q 'name="username"'
}
start_and_check() {
  local i
  service_restart pulse5 || return 1
  for i in {1..35}; do
    if backend_ready && [[ -S /run/pulse5/console.sock ]]; then break; fi
    sleep 1
  done
  backend_ready && [[ -S /run/pulse5/console.sock ]] || return 1
  if [[ $web == yes ]]; then
    service_restart pulse5-web || return 1
    for i in {1..16}; do
      if service_running pulse5-web && gateway_ready; then return 0; fi
      sleep 1
    done
    return 1
  fi
}
restore_program() {
  local current
  current=$(readlink -f "$app/current") || return 1
  [[ $current == "$previous" || $current == "$stage" ]] || return 1
  if [[ $current == "$stage" ]]; then switch_to "$previous" || return 1; fi
  start_and_check || return 1
  rm -f "$txn"
}
if [[ $1 == recover ]]; then
  [[ -f $txn ]] || exit 0
  read -r previous stage web < "$txn"
  [[ $previous =~ ^/opt/pulse5/releases/build-[A-Za-z0-9]+$ &&
     $stage =~ ^/opt/pulse5/releases/build-[A-Za-z0-9]+$ &&
     $web =~ ^(yes|no)$ ]] || exit 47
  restore_program >&2 || exit 47
  exit 49
fi
[[ $1 == apply && $# == 4 && ! -e $txn ]] || exit 46
version=$2 commit=$3 digest=$4
[[ $version =~ ^[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}$ &&
   $commit =~ ^[a-f0-9]{40}$ && $digest =~ ^[a-f0-9]{64}$ ]] || exit 43
previous=$(readlink -f "$app/current")
[[ $previous =~ ^/opt/pulse5/releases/build-[A-Za-z0-9]+$ ]] || exit 46
stage=$(mktemp -d "$app/releases/build-XXXXXXXX")
finish() {
  local result=$?
  trap - EXIT
  if [[ -f $txn ]]; then
    if restore_program >&2; then
      if [[ $result != 48 ]]; then result=49; fi
    else
      result=47
    fi
  fi
  if [[ ! -e $txn && $(readlink -f "$app/current") != "$stage" ]]; then rm -rf -- "$stage"; fi
  exit "$result"
}
trap finish EXIT
trap 'exit 46' INT TERM
echo downloading
# The network client has no permission to read the database or private config.
if [[ $openrc == yes ]]; then reader=(su-exec nobody); else reader=(runuser -u nobody --); fi
"${reader[@]}" "$previous/node" "$lib/update-transfer.mjs" download "$version" "$commit" "$digest" >"$stage/bundle.gz" 8>&- 9>&-
mkdir "$stage/app"
"$previous/node" "$lib/update-prepare.mjs" "$stage" "$previous" "$version" "$commit" "$digest"
rm "$stage/bundle.gz"
cp -P "$previous/node" "$stage/node"
if [[ ! -L $stage/node ]]; then chmod 0755 "$stage/node"; fi
chmod 0755 "$stage"
# Parsing only. Never evaluate the new application with elevated privileges.
for entry in vps web update-client worker; do
  as_backend "$stage/node" --check "$stage/app/$entry.mjs" 8>&- 9>&- || exit 43
done
backend_ready || exit 46
web=no
if service_running pulse5-web; then web=yes; fi
echo backup
# Journal before stopping. A recovered updater can always identify the previous
# release. Never restore the live ledger from an older snapshot automatically.
printf '%s %s %s\n' "$previous" "$stage" "$web" >"$txn.tmp"
mv "$txn.tmp" "$txn"
sync -f "$state"
if [[ $web == yes ]]; then halt_service pulse5-web >&2; fi
halt_service pulse5 >&2
if service_running pulse5; then exit 46; fi
# Open the archives as root; read mutable app files only under the app identity.
snap=$(mktemp -d "$state/snapshot-XXXXXXXX") || exit 48
as_backend tar -C /var/lib/pulse5 -cf - .pulse >"$snap/data.tar" 8>&- 9>&- || exit 48
tar -C /etc -cf "$snap/config.tar" pulse5 || exit 48
sha256sum "$snap/"*.tar >"$snap/checksums" || exit 48
sync -f "$snap" || exit 48
echo switching
switch_to "$stage"
sync -f "$app"
start_and_check >&2 || exit 49
rm -f "$txn"
# Keep the most recent complete snapshot, never delete live state or old binaries.
for item in "$state"/snapshot-*; do
  if [[ $item != "$snap" && -f $item/checksums ]]; then rm -rf -- "$item" || :; fi
done
