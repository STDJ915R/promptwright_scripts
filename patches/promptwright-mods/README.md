# promptwright-mods — 一套可复现的本地改造补丁

本目录是 [promptwright](https://github.com/sahajamit/promptwright) 的一组增量补丁，
**不修改被测系统**，全部改动都在 promptwright 自身。

基准提交（必须打在这个 HEAD 上）：

    52317cf7d00f46a383f137839e57efb24f22d9d9

## 三个补丁与顺序

| 顺序 | 文件 | 作用 |
|---|---|---|
| 1 | `content-null-change.patch` | 本地模型（Ollama）会返回 `content: null`，Copilot runtime 直接报错。这里新增一个回环代理把它改写成 `""`，并补上 config/provider 的解析 |
| 2 | `case-compiler.patch` | 核心：把一次录制编译成**确定性的 case.json**（无模型回放）。含 actions/assertions 编译、分支内联、脚本模式、Cases 面板、`case:*` CLI |
| 3 | `agent-timeout-change.patch` | agent 单次运行超时 5 分钟 → 24 小时；并在“只有文本、没有工具调用”导致回合结束时自动续跑 |

**顺序不能换**（第 1、2 个都改了 `packages/core/src/index.ts` 的同一行，第 2 个已包含第 1 个的那处改动）。

## 应用

```bash
git checkout 52317cf
git apply --ignore-whitespace patches/promptwright-mods/content-null-change.patch
git apply --ignore-whitespace patches/promptwright-mods/case-compiler.patch
git apply --ignore-whitespace patches/promptwright-mods/agent-timeout-change.patch
pnpm install
pnpm --filter @promptwright/core build
```

Windows 双击：`apply-all.cmd`（需要在该仓库根目录运行）。

`--ignore-whitespace` 不能省：Windows 检出常带 CRLF，不加会报 `patch does not apply`。

## 回滚

```bash
git apply -R --ignore-whitespace patches/promptwright-mods/agent-timeout-change.patch
git apply -R --ignore-whitespace patches/promptwright-mods/case-compiler.patch
git apply -R --ignore-whitespace patches/promptwright-mods/content-null-change.patch
```

（或直接 `git checkout .` 回到基准提交）

## 目录内容

```
promptwright-mods/
├─ content-null-change.patch     补丁 1
├─ case-compiler.patch           补丁 2（主体，约 176 KB / 24 个文件）
├─ agent-timeout-change.patch    补丁 3
├─ CHANGELOG-详细说明.txt        44 条改动说明（每条的起因、改法、验证结果）
├─ 新机部署步骤.txt              另一台机器上的完整部署手册
├─ models/                       Ollama Modelfile（三个本地模型变体）
├─ apply-all.cmd                 Windows 一键打补丁
└─ apply-all.sh                  Linux/WSL 一键打补丁
```

## 已知前提

- Node.js 24、pnpm 11、Google Chrome、Playwright（`playwright install chromium`）
- 本地模型走 Ollama 时，`config.yaml` 里需要 `normalizeNullContent: true`
- `pnpm-lock.yaml` 未包含在补丁里：打完补丁请自行 `pnpm install`
- 上游为 MIT License，版权归原作者；本补丁集为衍生修改

## 验证过的场景

- 录制 → 编译 → 回放（纯 Playwright，不调用任何模型）
- 分支用例（“有没有某个按钮”二选一，可嵌套）
- 脚本式提示词（`动作：` / `断言：` 行直接编译成 case.json）
- 表单批量填写（固定 CSS 选择器，如 `tr:nth-child(K)>>input.el-input__inner`）
- 失败步骤保留为 optional：功能上线后同一条脚本自动生效
