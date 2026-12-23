# Contributing to Paseo Portal

Thank you for helping improve **Paseo Portal** (`0.4.0`). We welcome bug reports, compatibility notes for web apps and frameworks, documentation fixes, and pull requests.

## Development setup

1. Requirements:
   - Node.js `>= 22`
   - Paseo `>= 0.22.0` (with plugins enabled)
   - `npm` available on `PATH`
2. Install dependencies:
   ```bash
   npm install
   ```
3. Load or reload your local checkout in Paseo during development:
   ```bash
   paseo plugin reload paseo-portal
   ```

## Required verification before opening a PR

Run the full check suite from the repository root:

```bash
npm run build:self-bundle && npm run typecheck && npm run check:bundles && npm test
```

What each step verifies:
- `npm run build:self-bundle`: rebuilds the unminified, human-readable `assets/self-install.tar.gz` archive used for explicit user-confirmed peer installs (kept unminified for transparent security review).
- `npm run typecheck`: TypeScript type checking across client, server, shared code, and tests.
- `npm run check:bundles`: ensures client bundles contain no Node built-in imports and server bundles compile cleanly under Paseo rules.
- `npm test`: runs the Vitest suite (including RPC bridge, security ingress checks, peer installer, Marketplace lint checks, and client UI helper tests).

## Marketplace listing rules (`OVERVIEW.md` / `OVERVIEW.zh-CN.md`)

When editing `OVERVIEW.md` or `OVERVIEW.zh-CN.md`, keep them compliant with Paseo's publishing rules:
- Plain factual prose and sentence-case headings.
- Do not include install commands (`paseo plugin add`, `paseo plugin install`, `npm install`, `npm i`, `npm run`).
- Do not include version strings (such as `v1.x` or `v0.x`), badges, changelogs, marketing language, license/contributing sections, or em dashes (`—`).

## Pull request guidelines

- Keep PRs focused and small when possible; explain the user-visible behavior and any security implications.
- Keep `client/locales/en.json` and `client/locales/zh-CN.json` in exact key parity.
- Do not commit private hostnames, IP addresses, tokens, or local user paths in code, docs, tests, or screenshots.
- Regenerate screenshots with `scripts/generate-screenshots.py` if you update UI layout or visual hierarchy.
- Keep changes clean-room under the Apache-2.0 license (see [LICENSE](LICENSE) and [NOTICE](NOTICE)).

---

## 简体中文指南

欢迎为 **Paseo Portal**（`0.4.0`）贡献代码、文档改进、框架兼容性反馈或 Bug 报告！

1. **本地开发与热重载**：要求 Node.js `>= 22`、Paseo `>= 0.22.0` 与 `npm`。克隆后执行 `npm install`，修改代码后运行 `paseo plugin reload paseo-portal`。
2. **提交 PR 前必跑校验**：
   ```bash
   npm run build:self-bundle && npm run typecheck && npm run check:bundles && npm test
   ```
3. **市场清单规范**：编辑 `OVERVIEW.md` / `OVERVIEW.zh-CN.md` 时不要写入安装命令（`paseo plugin add`、`paseo plugin install`、`npm install`、`npm i`、`npm run`）、版本号（`v0.x` / `v1.x`）、徽章、更新日志、营销词或破折号（`—`）。
4. **PR 约定**：保持改动聚焦；同步更新 `client/locales/en.json` 与 `client/locales/zh-CN.json` 确保键集合完全一致；不要提交任何私有主机名、IP、令牌或本地路径；若修改了界面布局，请用 `scripts/generate-screenshots.py` 重新生成中英文截图；遵循 [Apache-2.0](LICENSE) 洁净室规范。
