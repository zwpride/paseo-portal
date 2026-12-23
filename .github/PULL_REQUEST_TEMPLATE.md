## Summary

<!-- Briefly describe what this PR changes and why. -->

## Type of change

- [ ] Bug fix
- [ ] Feature or UX improvement
- [ ] Security hardening
- [ ] Documentation / Marketplace listing
- [ ] Refactor / Tests

## Verification

Run the checks below and note the results:

- [ ] `npm run build:self-bundle && npm run typecheck && npm run check:bundles && npm test`
- [ ] Tested inside Paseo (`paseo plugin reload paseo-portal`) — note host OS / Paseo version if relevant
- [ ] Verified `client/locales/en.json` and `client/locales/zh-CN.json` keep exact key parity (if UI copy changed)
- [ ] Verified `OVERVIEW.md` and `OVERVIEW.zh-CN.md` stay compliant with Paseo Marketplace rules (if edited)

## Security & privacy checklist

- [ ] Upstream access remains loopback-only (`127.0.0.1` / `::1`) by default and local ingress checks are preserved
- [ ] No private hostnames, IP addresses, tokens, or personal filesystem paths added to code, docs, or screenshots
- [ ] `assets/self-install.tar.gz` remains unminified and built from this repository's source (if regenerated)

## Notes / Screenshots

<!-- Add before/after screenshots or follow-up notes if applicable. -->
