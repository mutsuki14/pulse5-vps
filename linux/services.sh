# Shared by the installer and the installed administration commands (bash).
# Only pass fixed service names. Never leave the install or web lock in a daemon.
openrc=no
if [[ -f /etc/alpine-release ]]; then openrc=yes; fi

service_enabled() {
  if [[ $openrc == yes ]]; then
    [[ -L /etc/runlevels/default/$1 ]]
  else
    systemctl is-enabled --quiet "$1.service"
  fi
}
service_running() {
  if [[ $openrc == yes ]]; then
    rc-service "$1" status >/dev/null 2>&1
  else
    systemctl is-active --quiet "$1.service"
  fi
}
service_enable() {
  if [[ $openrc == yes ]]; then
    service_enabled "$1" || rc-update add "$1" default
  else
    systemctl enable "$1.service"
  fi
}
service_restart() {
  if [[ $openrc == yes ]]; then
    if service_running "$1"; then
      rc-service "$1" restart 8>&- 9>&-
    else
      rc-service "$1" start 8>&- 9>&-
    fi
  else
    systemctl restart "$1.service"
  fi
}
restart_active_web() {
  if [[ $openrc == yes ]]; then
    if service_running pulse5-web; then service_restart pulse5-web; fi
  else
    systemctl try-restart pulse5-web.service
  fi
}
service_disable() {
  if [[ $openrc == yes ]]; then
    if service_enabled "$1"; then rc-update del "$1" default || return 1; fi
    rc-service "$1" stop 8>&- 9>&-
  else
    systemctl disable --now "$1.service"
  fi
}
renew_schedule() {
  if [[ $openrc == yes ]]; then
    if [[ $1 == on ]]; then
      service_enable pulse5-renew && service_restart pulse5-renew
    else
      service_disable pulse5-renew
    fi
  elif [[ $1 == on ]]; then
    systemctl enable --now pulse5-renew.timer
  else
    systemctl disable --now pulse5-renew.timer
  fi
}
service_status() {
  if [[ $openrc == yes ]]; then
    rc-service "$1" status
  else
    systemctl status --no-pager "$1.service"
  fi
}
service_logs() {
  if [[ $openrc == yes ]]; then
    if [[ -r /var/log/messages ]]; then
      { grep -E 'pulse5(-web|-renew|-update)?(\[[0-9]+\])?:' /var/log/messages || :; } | tail -n 80
    else
      logread | { grep -E 'pulse5(-web|-renew|-update)?(\[[0-9]+\])?:' || :; } | tail -n 80
    fi
  else
    journalctl -u pulse5.service -u pulse5-web.service -u pulse5-renew.service -u pulse5-update.service -n 80 --no-pager
  fi
}
as_backend() {
  if [[ $openrc == yes ]]; then
    su-exec pulse5 "$@"
  else
    runuser -u pulse5 -- "$@"
  fi
}
backend_ready() {
  local pid
  service_running pulse5 || return 1
  if [[ $openrc == yes ]]; then
    pid=$(rc-service pulse5 worker_pid 2>/dev/null) || return 1
  else
    pid=$(systemctl show -p MainPID --value pulse5.service) || return 1
  fi
  # On Alpine each release uses the same /usr/bin/node. Verify the app too.
  [[ $pid =~ ^[1-9][0-9]*$ ]] || return 1
  as_backend /bin/bash -c '[[ /proc/$1/exe -ef /opt/pulse5/current/node &&
    /proc/$1/cwd -ef /opt/pulse5/current/app ]]' bash "$pid" || return 1
  curl --noproxy '*' -fsS --max-time 2 http://127.0.0.1:8787/_pulse/health 2>/dev/null | grep -q '"ok":true'
}
