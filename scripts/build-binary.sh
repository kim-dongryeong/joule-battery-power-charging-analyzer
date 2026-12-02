#!/bin/bash
# Build a single self-contained executable (no Node needed at runtime) with Bun.
# Output: dist/joule  +  dist/web/  (assets ship alongside the binary).
#   run:  ./dist/joule serve     ./dist/joule sample
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="$DIR/dist"

if ! command -v bun >/dev/null 2>&1; then
  echo "error: 'bun' not found."
  echo "  install:  curl -fsSL https://bun.sh/install | bash"
  echo "  (alternatives: 'deno compile' or Node 21+ '--experimental-sea' — see TAURI.md/README)"
  exit 1
fi

# Per-arch: pass 'x64' or 'arm64' to cross-compile (bun cross-compiles fine). NOTE: you can NOT
# lipo two bun --compile binaries into one universal file — bun appends the JS bundle as a trailer
# that `lipo -create` drops, breaking the result. Ship per-arch binaries instead.
case "${1:-host}" in
  x64)   BT=bun-darwin-x64 ;;
  arm64) BT=bun-darwin-arm64 ;;
  *)     BT=bun ;;
esac
# dist/ 전체를 지우지 않는다 — release.sh가 dist/release-<버전>/에 배포 파일을 두기 때문.
# 이 스크립트의 결과물만 지운다(남겨 두면 cp -R이 dist/web/web을 만들고, 소스에서 지운 웹 파일이 남는다).
rm -rf "$OUT/joule" "$OUT/web"; mkdir -p "$OUT/data"
echo "▶ compiling bin/cli.js ($BT) → $OUT/joule"
# bun --compile은 실행한 폴더에 ~59MB `.<hex>-00000000.bun-build` 임시 파일을 남긴다 → 빈 임시 폴더에서 실행하고 지운다.
BUNTMP="$(mktemp -d "${TMPDIR:-/tmp}/joule-bun.XXXXXX")"
rc=0; ( cd "$BUNTMP" && bun build "$DIR/bin/cli.js" --compile --minify --target="$BT" --outfile "$OUT/joule" ) || rc=$?
rm -rf "$BUNTMP"; [ "$rc" = 0 ] || exit "$rc"
cp -R "$DIR/web" "$OUT/web"     # static viewer assets, read next to the executable

echo
echo "✅ built: $OUT/joule"
echo "   ship $OUT/joule together with $OUT/web/ (and a data/ dir is created on first run)"
echo "   try:  $OUT/joule serve  →  http://localhost:4317"
