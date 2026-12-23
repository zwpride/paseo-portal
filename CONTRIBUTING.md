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
