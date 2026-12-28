#!/bin/sh
# Bootstrap under BusyBox ash as well as bash. No sudo or bash needed on Alpine.
set -eu
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
cd "$(dirname "$0")"
if [ "$(id -u)" != 0 ]; then
  echo '请以 root 身份运行 sh install.sh，或使用 sudo sh install.sh。' >&2
  exit 1
fi
if [ -f /etc/alpine-release ]; then
  case "$(cat /etc/alpine-release)" in
    3.24|3.24.*) ;;
    *) echo 'Alpine 版本需要 3.24.x。' >&2; exit 1 ;;
  esac
  if [ ! -f /run/openrc/softlevel ] || ! command -v rc-service >/dev/null; then
    echo '需要已经启动 OpenRC 的 Alpine 3.24 VPS。' >&2
    exit 1
  fi
  if [ ! -x /bin/bash ]; then apk add --no-cache bash; fi
fi
exec /bin/bash linux/install.bash "$@"
