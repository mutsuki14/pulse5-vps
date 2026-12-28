#!/bin/bash
# Single-admin public entrance. Run only from the installed, root-owned copy.
set +x
set -Eeuo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
export LC_ALL=C.UTF-8
umask 077
die(){ printf '%s\n' "$*" >&2; exit 1; }
[[ $EUID -eq 0 ]] || die '请使用 sudo pulse5 public'
cd /
source /usr/local/lib/pulse5/services.sh
cfg=/etc/pulse5
web=$cfg/web
run=/opt/pulse5/current
node=$run/node
acme=/opt/pulse5/certbot/bin/certbot
if [[ $openrc == yes ]]; then acme=/usr/bin/certbot; fi
store=$cfg/acme
command=${1:-public}
shift || true
exec 8>/run/pulse5-web.lock
flock -w 60 8 || die '公网配置正在更新，请稍后重试。'
stage=$(mktemp -d "$cfg/web-setup.XXXXXXXX")
cleanup(){
  if [[ ! -e "$web" && -d "$stage/previous" ]]; then mv "$stage/previous" "$web"; fi
  rm -rf -- "$stage"
}
trap cleanup EXIT
prompt() {
  IFS= read -r -p "$1" "$2" </dev/tty || die '请在 VPS 交互终端里运行。'
}
read_login() {
  local user password repeated
  export -n password repeated
  prompt '管理用户名（3–32 位英文字母、数字、点、下划线或连字符）: ' user
  IFS= read -rs -p '设置独立的管理密码（14–128 个字符，输入时隐藏）: ' password </dev/tty
  printf '\n'
  IFS= read -rs -p '再次输入密码: ' repeated </dev/tty
  printf '\n'
  [[ "$password" == "$repeated" ]] || die '两次密码不一致。'
  printf '%s\n' "$password" | "$node" "$run/app/web-credentials.mjs" "$user" > "$stage/login.json"
  unset password repeated
  chmod 0600 "$stage/login.json"
}
validate_endpoint() {
  "$node" "$run/app/web.mjs" --validate "$host" "$port"
}
read_endpoint(){
  [[ -s "$web/endpoint.env" ]] || die '尚未配置公网，请先执行 sudo pulse5 public。'
  host=$(sed -n 's/^WEB_HOST=//p' "$web/endpoint.env")
  port=$(sed -n 's/^WEB_PORT=//p' "$web/endpoint.env")
  validate_endpoint
}
setup_acme() {
  if [[ $openrc == yes ]]; then
    (umask 022; apk add --no-cache 'certbot>=5.4') ||
      die '无法安装 Certbot，请检查 Alpine 3.24 的 community 软件源是否启用。也可选择导入现有证书。'
    [[ -x "$acme" ]] || die '未找到 /usr/bin/certbot。'
  elif [[ ! -x "$acme" ]]; then
    apt-get update
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends python3-venv ca-certificates
    python3 -m venv /opt/pulse5/certbot
    /opt/pulse5/certbot/bin/python -m pip --isolated install --disable-pip-version-check 'certbot>=5.4'
  fi
}
certbot_run() {
  "$acme" "$@" --config-dir "$store" --work-dir /var/lib/pulse5-certbot --logs-dir /var/log/pulse5-certbot --cert-name "pulse5-$host"
}
take_certs(){
  local chain=$1 priv=$2
  [[ "$chain" == /* && "$priv" == /* && -f "$chain" && -f "$priv" ]] || die '请输入证书完整链和私钥的绝对文件路径。'
  install -m 0600 "$chain" "$stage/fullchain.pem"
  install -m 0600 "$priv" "$stage/privkey.pem"
  "$node" "$run/app/web.mjs" --certificate "$host" "$stage/fullchain.pem" "$stage/privkey.pem"
}
managed_certs() {
  take_certs "$store/live/pulse5-$host/fullchain.pem" "$store/live/pulse5-$host/privkey.pem"
}
healthy(){
  local i
  for i in {1..12}; do
    if service_running pulse5-web &&
      curl --noproxy '*' -fsS --max-time 3 --connect-to "$host:$port:127.0.0.1:$port" "https://$host:$port/_pulse/login" 2>/dev/null | grep -q 'name="username"'; then
      return 0
    fi
    sleep 1
  done
  return 1
}
set_timer(){
  if [[ -f "$web/managed" ]]; then
    renew_schedule on
  else
    renew_schedule off
  fi
}
enable_web(){
  local enabled=no
  if service_enabled pulse5-web; then enabled=yes; fi
  install -d -m 0700 "$stage/next"
  install -m 0600 "$stage"/{endpoint.env,login.json,fullchain.pem,privkey.pem} "$stage/next/"
  if [[ -f "$stage/managed" ]]; then touch "$stage/next/managed"; fi
  if [[ -d "$web" ]]; then mv "$web" "$stage/previous"; fi
  mv "$stage/next" "$web"
  if service_enable pulse5-web && service_restart pulse5-web && healthy && set_timer; then
    echo "公网管理地址 https://$host:$port/live"
    echo "请在云安全组和防火墙放行 TCP $port。8787 仅供本机使用。"
    return
  fi
  service_disable pulse5-web || true
  renew_schedule off || true
  mv "$web" "$stage/failed"
  if [[ -d "$stage/previous" ]]; then
    mv "$stage/previous" "$web"
    if [[ $enabled == yes ]]; then service_enable pulse5-web && service_restart pulse5-web && set_timer; fi
  fi
  die 'HTTPS 验证未通过。请检查证书链、端口及 pulse5 logs 的日志。'
}
case "$command" in
  public)
    host=${1:-}
    port=${2:-}
    if [[ -z $host ]]; then prompt '公网 IPv4 或域名（无需 https:// 和端口）: ' host; fi
    if [[ -z $port ]]; then prompt 'HTTPS 端口 [38443]: ' port; fi
    host=${host,,}
    port=${port:-38443}
    validate_endpoint
    printf 'WEB_HOST=%s\nWEB_PORT=%s\n' "$host" "$port" > "$stage/endpoint.env"
    [[ -S /run/pulse5/console.sock ]] || die '无法连接后台，请检查 sudo pulse5 status 并升级主服务。'
    read_login
    prompt '证书方式 [1 自动申请并续期，2 已有证书，默认 1]: ' mode
    case "${mode:-1}" in
      1)
        echo '自动模式通过 Let’s Encrypt 签发公开证书。请先放行 TCP 80 并保持可供证书验证，不能由其他服务占用。'
        echo '证书中的域名或 IP 会被公开记录。订户协议见 https://letsencrypt.org/repository/'
        prompt '同意订户协议并申请证书请输入 yes: ' consent
        [[ $consent == yes ]] || die '未申请证书，原配置保持不变。'
        setup_acme
        ident=(-d "$host")
        if [[ $host =~ ^[0-9.]+$ ]]; then ident=(--ip-address "$host" --preferred-profile shortlived); fi
        certbot_run certonly --standalone --non-interactive --agree-tos --register-unsafely-without-email --keep-until-expiring "${ident[@]}"
        managed_certs
        touch "$stage/managed"
        ;;
      2)
        prompt '完整证书链 PEM 绝对路径: ' chain
        prompt '匹配的私钥 PEM 绝对路径: ' priv
        take_certs "$chain" "$priv"
        ;;
      *) die '无效的证书方式。' ;;
    esac
    enable_web
    ;;
  renew)
    [[ -e "$web/managed" ]] || exit 0
    read_endpoint
    certbot_run renew --non-interactive --quiet
    managed_certs
    if ! cmp -s "$stage/fullchain.pem" "$web/fullchain.pem" || ! cmp -s "$stage/privkey.pem" "$web/privkey.pem"; then
      mv "$stage/privkey.pem" "$web/privkey.pem"
      mv "$stage/fullchain.pem" "$web/fullchain.pem"
      restart_active_web
    fi
    ;;
  passwd)
    read_endpoint
    read_login
    mv "$stage/login.json" "$web/login.json"
    restart_active_web
    echo '已更新公网账号和密码，旧网页登录会话已失效。'
    ;;
  public-off)
    service_disable pulse5-web
    renew_schedule off
    echo '已关闭公网入口和证书续期。后台交易不受影响。'
    ;;
  public-status)
    read_endpoint
    echo "https://$host:$port/live"
    service_status pulse5-web
    ;;
  *) die '不支持的命令。' ;;
esac
