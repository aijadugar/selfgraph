# TypeScript development

Build, test, and release the npm package.

```bash
cd typescript
npm install
npm run lint && npm run typecheck && npm run build && npm test
```

- Integration tests run against whichever backends are reachable.
  `SELFGRAPH_TEST_STORES=neo4j,kuzu` selects some, and `ladybug` runs the Kuzu
  suites on `LadybugStore`. An unknown name stops the run, and a selected store
  that fails to start fails its suites instead of skipping them.
- The cross-language conformance test runs when `SELFGRAPH_PY` points at a Python
  that has `selfgraph` installed. `test/fixtures/generate_parity.py` regenerates
  the parity fixture.
- `npm run format` applies the Biome fixes that `npm run lint` checks.
- `npx tsx` cannot run a script that imports `src/`, since the code index imports
  its `.scm` query files, which only the build and the vitest configs load. Run
  `npm run build` and import `dist/index.js`, or name the script `*.probe.ts` under
  `scripts/probes/` and run `npx vitest run --config vitest.probe.config.ts <file>`
  from `typescript/`, as `scripts/probes/code_parity.py` does.
- A `ts-vX.Y.Z` GitHub release whose version matches `package.json` publishes to
  npm.
