#!/bin/bash
# Build the macOS menu-bar app → per-arch .app/.dmg (Apple Silicon AND Intel).
# We build SEPARATE per-arch bundles (not universal): bun --compile binaries can't be lipo'd into a
# universal file (the appended JS trailer is dropped), so a universal app would ship a broken sidecar.
# Prereqs: bun, Rust + `rustup target add x86_64-apple-darwin aarch64-apple-darwin`, tauri-cli, icons.
#   ./build-app.sh            → both arches (two .dmgs)
#   ./build-app.sh --native   → host arch only (fast, dev)
#   ./build-app.sh --arm64 | --x86_64
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODE="${1:-both}"

need() { command -v "$1" >/dev/null 2>&1 || { echo "error: '$1' not found — $2"; exit 1; }; }
need bun "brew install bun"; need cargo "https://rustup.rs"; need tauri "npm i -g @tauri-apps/cli@^2"
BINDIR="$DIR/src-tauri/binaries"; mkdir -p "$BINDIR"
[ -f "$DIR/src-tauri/icons/icon.icns" ] || echo "  ! icons missing — (cd src-tauri && tauri icon /path/to/icon.png)"

# bun --compile(1.3.x, arm64 타깃)은 실행한 폴더에 ~59MB `.<hex>-00000000.bun-build` 임시 파일을 남긴다.
# 레포 루트에서 돌리면 빌드마다 하나씩 쌓여 211개·12GiB가 된 적이 있다(2026-12-02) → 빈 임시 폴더에서 실행하고 지운다.
bun_compile() { # <bun-target> <outfile>
  local tmp rc=0
  tmp="$(mktemp -d "${TMPDIR:-/tmp}/joule-bun.XXXXXX")"
  ( cd "$tmp" && bun build "$DIR/bin/cli.js" --compile --minify --target="$1" --outfile "$2" ) || rc=$?
  rm -rf "$tmp"
  return "$rc"
}

build_one() { # <triple> <bun-target>
  local triple="$1" bt="$2"
  # 로드된 빌드 식별: 버전(semver, tauri.conf.json/package.json)=사람용 이정표, 이 커밋 짧은 해시(+미커밋
  # 변경시 -dirty)=자동 빌드 지문. web/build.json은 ../web이 번들 리소스로 통째 복사되므로 앱에 그대로 실린다.
  local hash dirty=""
  hash="$(git -C "$DIR" rev-parse --short HEAD 2>/dev/null || echo dev)"
  [ -n "$(git -C "$DIR" status --porcelain 2>/dev/null)" ] && dirty="-dirty"
  printf '{"hash":"%s%s","builtAt":"%s"}\n' "$hash" "$dirty" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$DIR/web/build.json"
  echo "▶ [$triple] sidecar"
  bun_compile "$bt" "$BINDIR/joule-$triple"
  chmod +x "$BINDIR/joule-$triple"
  echo "▶ [$triple] smcd (앱 없이도 SMC 발행·분당 기록 유지하는 상주 데몬)"
  ( cd "$DIR/native/smcd" && cargo build --release --target "$triple" )
  cp "$DIR/native/smcd/target/$triple/release/joule-smcd" "$BINDIR/joule-smcd-$triple"
  chmod +x "$BINDIR/joule-smcd-$triple"
  echo "▶ [$triple] Tauri bundle"
  ( cd "$DIR" && tauri build --target "$triple" )
  echo "✅ [$triple] → src-tauri/target/$triple/release/bundle/"
}

case "$MODE" in
  --native) t="$(rustc -Vv | sed -n 's/host: //p')"; [ "${t%%-*}" = x86_64 ] && b=bun-darwin-x64 || b=bun-darwin-arm64; build_one "$t" "$b" ;;
  --arm64)  build_one aarch64-apple-darwin bun-darwin-arm64 ;;
  --x86_64) build_one x86_64-apple-darwin  bun-darwin-x64 ;;
  both|*)   build_one aarch64-apple-darwin bun-darwin-arm64; build_one x86_64-apple-darwin bun-darwin-x64
            echo "✅ both: Apple Silicon .dmg + Intel .dmg (distribute the matching one, or both)" ;;
esac
