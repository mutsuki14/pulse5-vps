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
  echo "rc_pulse5_renew_need=\"!localmount\"" >> /etc/rc.conf
  echo "rc_pulse5_update_need=\"!localmount\"" >> /etc/rc.conf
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
old=$(rc-service pulse5 worker_pid)
[[ $old =~ ^[0-9]+$ && $(awk '/^Uid:/{print $3}' "/proc/$old/status") == "$(id -u pulse5)" ]]
kill -KILL "$old"
recovered() {
  [[ $(rc-service pulse5 worker_pid) != "$old" ]] && healthy
}
wait_for recovered

# Use the real wizard with a disposable certificate. No contact with an ACME CA.
(umask 022; apk add --no-cache 'certbot>=5.4' python3 </dev/null)
certbot --version
certbot --help all > /tmp/certbot-help
grep -q -- '--ip-address' /tmp/certbot-help
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=127.0.0.1 \
  -addext subjectAltName=IP:127.0.0.1 -keyout /tmp/privkey.pem -out /tmp/fullchain.pem 2>/dev/null
export CURL_CA_BUNDLE=/tmp/fullchain.pem
web=/etc/pulse5/web
cat > /tmp/wizard.py <<'PYTHON'
import errno, os, pty, select, sys
password = sys.stdin.buffer.readline().strip()
op = sys.argv[1]
args = ["pulse5", op]
values = [b"smoke", password, password]
if op == "public":
    args += ["127.0.0.1", "38443"]
    values += [b"2", b"/tmp/fullchain.pem", b"/tmp/privkey.pem"]
pid, fd = pty.fork()
if not pid:
    os.execvp(args[0], args)
buf = b""
while True:
    if not select.select([fd], [], [], 45)[0]:
        raise RuntimeError("Wizard timeout")
    try:
        chunk = os.read(fd, 4096)
    except OSError as exc:
        if exc.errno == errno.EIO:
            break
        raise
    if not chunk:
        break
    buf += chunk
    if values and buf.endswith(b": "):
        os.write(fd, values.pop(0) + b"\n")
        buf = b""
_, status = os.waitpid(pid, 0)
if status or values:
    raise RuntimeError("Wizard failed with %d prompts remaining: %s" %
        (len(values), buf.replace(password, b"[redacted]").decode("utf8", "replace")[-750:]))
PYTHON
password=$(openssl rand -hex 24)
printf '%s\n' "$password" | python3 /tmp/wizard.py public
pulse5 public-status
origin=https://127.0.0.1:38443
https() { curl --noproxy '*' --max-time 5 --cacert "$web/fullchain.pem" -fsS "$@"; }
login_page() { https "$origin/live" | grep -q 'name="username"'; }
wait_for login_page
check_login() {
  [[ $(printf '%s' "$1" | https -H "Origin: $origin" -d username=smoke \
    --data-urlencode password@- -o /dev/null -w '%{http_code}' "$origin/_pulse/login") == 303 ]]
}
check_login "$password"
sha256sum /etc/pulse5/recovery.key /var/lib/pulse5/.pulse/local-key.txt "$web"/* >/tmp/config.sha
sh install.sh </dev/null
sha256sum -c --status /tmp/config.sha
wait_for login_page
check_login "$password"
password=$(openssl rand -hex 24)
printf '%s\n' "$password" | python3 /tmp/wizard.py passwd
wait_for login_page
check_login "$password"
source scripts/update-smoke.sh
# Check the renewal service lifecycle, without creating an ACME account.
touch "$web/managed"
rc-update add pulse5-renew default
rc-service pulse5-renew start
rc-service pulse5-renew status
[[ -s /run/pulse5-credentials/recovery.key && -s /run/pulse5-web-credentials/privkey.pem ]]
su-exec pulse5 sh -c 'test ! -r /run/pulse5-web-credentials/privkey.pem'
su-exec pulse5-web:pulse5 sh -c 'test ! -r /run/pulse5-credentials/recovery.key && test ! -r /var/lib/pulse5/.pulse/local.sqlite'
# Exercise the full replacement and restart logic using a staged local ACME
# result. Only the issuer is simulated. No traffic to a certificate authority.
backend=$(rc-service pulse5 worker_pid)
live=/etc/pulse5/acme/live/pulse5-127.0.0.1
mkdir -p "$live"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=127.0.0.1 \
  -addext subjectAltName=IP:127.0.0.1 -keyout "$live/privkey.pem" -out "$live/fullchain.pem" 2>/dev/null
cat >/tmp/issuer <<'ISSUER'
#!/bin/sh
test "$1" = renew && test "$2" = --non-interactive && test "$3" = --quiet
ISSUER
chmod 0700 /tmp/issuer
sed 's|acme=/usr/bin/certbot|acme=/tmp/issuer|' /usr/local/lib/pulse5/public.sh >/tmp/renew-check
grep -q 'acme=/tmp/issuer' /tmp/renew-check
bash /tmp/renew-check renew
cmp "$live/fullchain.pem" "$web/fullchain.pem"
wait_for login_page
check_login "$password"
[[ $backend == "$(rc-service pulse5 worker_pid)" ]]
pulse5 public-off
[[ ! -L /etc/runlevels/default/pulse5-renew && ! -L /etc/runlevels/default/pulse5-web ]]
healthy
rc-service pulse5 stop
rc-service pulse5 start
wait_for healthy
rc-service pulse5 stop

rc-service pulse5-update stop
# Exercise the packaged Unix-socket transport and authenticated API directly.
node scripts/vps-smoke.mjs
node scripts/web-smoke.mjs
echo 'Alpine 3.24 OpenRC smoke test passed'
ALPINE
