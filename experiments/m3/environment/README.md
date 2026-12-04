# M3 dependency environment

- `package-lock.v1.json` is a byte-for-byte copy of the `package-lock.json` that protocol v1 froze (its SHA-256 is the `package-lock.json` entry of `../manifest-v1.json`). The archive never changes.
- `lockfile-updates.json` is the append-only log of later changes to the live `package-lock.json`. It is empty today. Each entry records `date`, `reason`, the changed `packages` (`name`, `from`, `to`), `auditBefore`, `auditAfter`, `lockSha256Before` and `lockSha256After`. The first entry starts from the v1 hash and every next entry starts from the previous `lockSha256After`.
- `npm run ci:manifest` accepts the live `package-lock.json` only if it equals the v1 archive or the `lockSha256After` of the last logged entry; anything else fails as an unlogged lockfile change.

To rebuild the exact v1 dependency tree, work in a scratch clone (never in the working repository): copy `package-lock.v1.json` over `package-lock.json`, then run `npm ci --ignore-scripts --no-audit --no-fund`. Never run `npm install`, `npm update` or `npm audit fix` there.

The policy is in `docs/ci.md`, section "Dependency and lockfile policy".
