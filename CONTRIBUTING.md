# Contributing

Thanks for helping. Small, focused pull requests are easiest to review.

- `npm ci`, then `npm run typecheck` and `npm test` must pass. CI also scans every change for secrets.
- Tests use fake trackers and code hosts (`test/fakeTrackers.ts`); don't add tests that need real accounts.
- New tracker or code host: implement `src/tracker/types.ts` or `src/githost/types.ts` and pass the shared contract tests (`test/trackerContract.test.ts`).
- New stack: add `stacks/<id>.yaml` and any agent packs it needs, then run `npm run check:agents`.
- Never commit `.env`, tokens, keys, or anything from `data/`. Use `example.com` addresses and made-up names in tests and docs.
- By contributing you agree your work is released under the [MIT license](LICENSE).
