# Alpine 3.24 installer helpers (bash). Never mix distro musl and glibc binaries.
alpine_dependencies() {
  apk add --no-cache bash ca-certificates coreutils curl flock gzip icu-data-full \
    'nodejs~24' su-exec tar tzdata
  hash -r
  [[ -x /sbin/supervise-daemon ]] || die 'OpenRC 缺少 supervise-daemon。'
  # Check the actual distro build before switching a running installation.
  /usr/bin/node --input-type=module -e '
    import { DatabaseSync } from "node:sqlite";
    const [major,minor] = process.versions.node.split(".").map(Number);
    if (major !== 24 || minor < 2 || !Intl.DateTimeFormat.supportedLocalesOf("zh-CN").length)
      throw Error("需要内置 SQLite 和完整 ICU 的 Node.js 24.2+");
    new Intl.DateTimeFormat("zh-CN",{timeZone:"Asia/Shanghai"}).format(new Date());
    const db = new DatabaseSync(":memory:");
    if (db.prepare("select 1 as n").get().n !== 1) throw Error("SQLite");
    db.close();
  '
}
alpine_user() {
  local name=$1 home=$2
  if ! id -u "$name" >/dev/null 2>&1; then
    addgroup -S "$name"
    adduser -S -D -H -s /sbin/nologin -h "$home" -G "$name" "$name"
  fi
  [[ $(id -u "$name") != 0 && $(id -gn "$name") == "$name" &&
     $(awk -F: -v name="$name" '$1==name{print $6 ":" $7}' /etc/passwd) == "$home:/sbin/nologin" ]] ||
    die "已有同名用户 $name，请核对账号、组、主目录和登录 shell。"
}
alpine_users() {
  alpine_user pulse5 /var/lib/pulse5
  alpine_user pulse5-web /nonexistent
  if [[ " $(id -Gn pulse5-web) " != *" pulse5 "* ]]; then addgroup pulse5-web pulse5; fi
}
alpine_services() {
  local name
  for name in pulse5 pulse5-web pulse5-renew pulse5-update; do
    install -m 0755 "linux/openrc/$name" "/etc/init.d/$name"
  done
  install -m 0755 linux/openrc/prepare linux/openrc/renew-loop /usr/local/lib/pulse5/
}
