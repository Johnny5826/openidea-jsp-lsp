#!/usr/bin/env bash
set -eu

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
LSP_HOME="${OPENIDEA_JSP_LSP_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/OpenIDEA-JSP-LSP}"
TARGET_DIR="${TARGET_DIR:-$LSP_HOME/server}"
CACHE_DIR="${CACHE_DIR:-$LSP_HOME/cache}"

case "$(uname -s)" in
  Darwin) DEFAULT_CONFIG="$HOME/Library/Application Support/ai.l0ng.openidea" ;;
  *) DEFAULT_CONFIG="${XDG_CONFIG_HOME:-$HOME/.config}/ai.l0ng.openidea" ;;
esac
OPENIDEA_CONFIG="${OPENIDEA_CONFIG:-$DEFAULT_CONFIG}"
LANGUAGE_FILE="$OPENIDEA_CONFIG/languages/jsp.toml"
INFO="$TARGET_DIR/install-info.json"

if [ -f "$LANGUAGE_FILE" ]; then
  rm -f "$LANGUAGE_FILE"
  echo "已移除语言定义: $LANGUAGE_FILE"
else
  echo "语言定义不存在: $LANGUAGE_FILE"
fi

if [ -f "$INFO" ] && command -v node >/dev/null 2>&1; then
  BACKUP="$(node -e "try{console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).backup||'')}catch(e){}" "$INFO")"
  if [ -n "$BACKUP" ] && [ -f "$BACKUP" ]; then
    mkdir -p "$(dirname "$LANGUAGE_FILE")"
    cp "$BACKUP" "$LANGUAGE_FILE"
    echo "已恢复原语言定义: $BACKUP"
  fi
fi

REMOVE_SERVER="${REMOVE_SERVER:-0}"
REMOVE_CACHE="${REMOVE_CACHE:-0}"
if [ "$REMOVE_SERVER" = "1" ]; then rm -rf "$TARGET_DIR"; echo "已删除语言服务器: $TARGET_DIR"; fi
if [ "$REMOVE_CACHE" = "1" ]; then rm -rf "$CACHE_DIR"; echo "已删除缓存: $CACHE_DIR"; fi

echo "请完全退出 OpenIDEA 后重新启动。"
