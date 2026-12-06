## Summary

<!-- Explain what this change does and why. -->

## Checklist

- [ ] `pnpm check` passes (`format:check`, `lint`, `typecheck`, `test`)
- [ ] New `/api/*` routes are registered in `apps/server/src/authz-matrix.test.ts` (and scoped if bearer-compatible)
- [ ] Security-relevant changes update `docs/threat-model.md` (preserving existing table widths)
- [ ] Docker/server/compose changes pass `docker/smoke-test.sh`
- [ ] Shared Android code changes (`nlp`, `themes`, `shared`, `filter-query`) ran `build:android`
