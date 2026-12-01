#!/bin/bash
# WorkBuddyX — double-click installer for the desktop client.
# Must run in Terminal (not inside WorkBuddy's sandbox), because it registers a LaunchAgent.

set -u
cd "$(dirname "$0")" || exit 1

find_node() {
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi
  local candidate
  for candidate in \
    /opt/homebrew/bin/node \
    /usr/local/bin/node \
    "$HOME"/.workbuddy/binaries/node/versions/*/bin/node
  do
    if [ -x "$candidate" ]; then
      echo "$candidate"
      return 0
    fi
  done
  return 1
}

NODE="$(find_node)"
if [ -z "${NODE:-}" ]; then
  echo "没有找到 node。请先安装 Node.js 18+ 后重试。"
  echo
  read -r -p "按回车关闭…" _
  exit 1
fi

echo "使用 node: $NODE"
echo
"$NODE" wbx.mjs install
STATUS=$?
echo
if [ $STATUS -ne 0 ]; then
  read -r -p "安装未完成，按回车关闭…" _
  exit $STATUS
fi

read -r -p "现在重启 WorkBuddy 让端口生效？(y/N) " answer
if [ "$answer" = "y" ] || [ "$answer" = "Y" ]; then
  "$NODE" wbx.mjs restart
  echo
  echo "重启完成。稍等几秒后可以运行下面这条命令确认注入状态："
  echo "  \"$NODE\" wbx.mjs status"
fi
echo
read -r -p "按回车关闭…" _
