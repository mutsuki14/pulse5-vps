#!/usr/bin/env bash
# Run from the repository root. No published ports, Docker socket, .git or
# host credentials are available inside the disposable test container.
set -euo pipefail
mounts=()
for path in install.sh linux release scripts selfhost; do
  mounts+=(--mount "type=bind,src=$PWD/$path,dst=/src/$path,readonly")
done
docker run --rm --init -i "${mounts[@]}" -w /src alpine:3.24 sh -ec '
  apk add --no-cache openrc openssl </dev/null
  # Docker already provides the mounts. Do not attempt host filesystem setup.
  echo "rc_sys=\"docker\"" >> /etc/rc.conf
  echo "rc_pulse5_need=\"!localmount\"" >> /etc/rc.conf
  echo "rc_pulse5_web_need=\"!localmount\"" >> /etc/rc.conf
  openrc default </dev/null
  sh install.sh </dev/null
  exec /bin/bash -se -o pipefail
' <<'ALPINE'
set -u
umask 077
wait_for() {
  for i in {1..45}; do
    if "$@" 2>/dev/null; then return 0; fi
    sleep 1
  done
  echo "Timed out waiting for $1" >&2
  pulse5 logs >&2 || true
  return 1
}
healthy() {
  [[ -S /run/pulse5/console.sock ]] && pulse5 health | grep -q '"ok":true'
}
[[ -L /etc/runlevels/default/pulse5 ]]
pulse5 status
wait_for healthy
pulse5 stop
pulse5 restart
wait_for healthy

# Only the backend is running. Never send a signal to the OpenRC supervisor.
old=$(pidof node)
[[ $old =~ ^[0-9]+$ && $(awk '/^Uid:/{print $3}' "/proc/$old/status") == "$(id -u pulse5)" ]]
kill -KILL "$old"
recovered() {
  [[ $(pidof node) != "$old" ]] && healthy
}
wait_for recovered

# Supply an ephemeral local certificate and login record, without ACME.
web=/etc/pulse5/web
mkdir -m 0700 "$web"
printf 'WEB_HOST=127.0.0.1\nWEB_PORT=38443\n' >"$web/endpoint.env"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=127.0.0.1 \
  -addext subjectAltName=IP:127.0.0.1 -keyout "$web/privkey.pem" -out "$web/fullchain.pem" 2>/dev/null
password=$(openssl rand -hex 24)
printf '%s\n' "$password" | node /opt/pulse5/current/app/web-credentials.mjs smoke >"$web/login.json"
rc-update add pulse5-web default
rc-service pulse5-web start
origin=https://127.0.0.1:38443
https() { curl --noproxy '*' --max-time 5 --cacert "$web/fullchain.pem" -fsS "$@"; }
login_page() { https "$origin/live" | grep -q 'name="username"'; }
wait_for login_page
[[ $(printf '%s' "$password" | https -H "Origin: $origin" -d username=smoke \
  --data-urlencode password@- -o /dev/null -w '%{http_code}' "$origin/_pulse/login") == 303 ]]
[[ -s /run/pulse5-credentials/recovery.key && -s /run/pulse5-web-credentials/privkey.pem ]]
su-exec pulse5 sh -c 'test ! -r /run/pulse5-web-credentials/privkey.pem'
su-exec pulse5-web:pulse5 sh -c 'test ! -r /run/pulse5-credentials/recovery.key && test ! -r /var/lib/pulse5/.pulse/local.sqlite'
pulse5 public-off
healthy
rc-service pulse5 stop
rc-service pulse5 start
wait_for healthy
rc-service pulse5 stop

# Exercise the packaged Unix-socket transport and authenticated API directly.
node scripts/web-smoke.mjs
echo 'Alpine 3.24 OpenRC smoke test passed'
ALPINE
