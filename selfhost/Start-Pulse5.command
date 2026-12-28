#!/bin/sh
set -eu
cd "$(dirname "$0")"
umask 077
fail() { printf '%s\n' "$1" >&2; exit 1; }
[ -f app/local.mjs ] || fail '请先完整解压到可写入的文件夹。'
case "$(uname -m)" in
  arm64) cpu=arm64
    archive=a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14
    checksum=83f766c7d54f39f0f8f99bf6ae4364c1db505399c2fb270155d3d975d2789c37 ;;
  x86_64) cpu=x64
    archive=584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272
    checksum=2e7ddcf69ddc3c213d7bf1e9d01cfa979e8b2d55473968f74c3f2f8d7de987b1 ;;
  *) fail '仅支持 Apple 芯片与 64 位 Intel Mac。' ;;
esac
runtime="./runtime/$cpu/node"
check_file() {
  [ -f "$2" ] && [ "$(shasum -a 256 "$2" | cut -d ' ' -f 1)" = "$1" ]
}
if [ ! -f "$runtime" ]; then
  [ -f app/download-runtime ] || fail '运行文件缺失。请重新解压完整安装包。'
  echo '初次启动，正在从 nodejs.org 下载并校验本机运行环境…'
  dist="node-v24.24.0-darwin-$cpu"
  mkdir -p "runtime/$cpu"
  temp="$(mktemp -d "./runtime/$cpu/load.XXXXXXXX")"
  trap 'rm -rf "$temp"' EXIT
  /usr/bin/curl -fL --proto '=https' --proto-redir '=https' --retry 2 --connect-timeout 15 --max-time 300 -o "$temp/node.tgz" "https://nodejs.org/dist/v24.24.0/$dist.tar.gz"
  check_file "$archive" "$temp/node.tgz" || fail '下载文件校验失败，已停止。'
  tar -xzf "$temp/node.tgz" -C "$temp" "$dist/bin/node" "$dist/LICENSE"
  check_file "$checksum" "$temp/$dist/bin/node" || fail '运行文件校验失败。'
  mv "$temp/$dist/LICENSE" "runtime/$cpu/LICENSE"
  mv "$temp/$dist/bin/node" "$runtime"
  rm -rf "$temp"
  trap - EXIT
fi
check_file "$checksum" "$runtime" || fail '未通过运行文件校验，请重新下载原始包。'
[ -x "$runtime" ] || chmod u+x "$runtime"
unset NODE_OPTIONS NODE_PATH NODE_TLS_REJECT_UNAUTHORIZED
echo '正在启动 Pulse5 本机版…'
exec "$runtime" --use-system-ca --dns-result-order=ipv4first --enable-network-family-autoselection --disable-warning=ExperimentalWarning app/local.mjs
