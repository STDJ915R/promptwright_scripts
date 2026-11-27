#!/usr/bin/env bash
# 在 promptwright 仓库根目录运行
set -euo pipefail
BASE_DIR="$(cd "$(dirname "$0")" && pwd)"
for p in content-null-change.patch case-compiler.patch agent-timeout-change.patch; do
  echo "==> $p"
  git apply --ignore-whitespace "$BASE_DIR/$p"
done
echo "==> 完成，请执行： pnpm install && pnpm --filter @promptwright/core build"
