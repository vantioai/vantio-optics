# Publishing a sealed npm tarball by hand

This repository does not publish from a pull request. `.github/workflows/publish.yml` is `workflow_dispatch` only, and its publish jobs stay `if: false`. Do not dispatch that workflow from this change.

`promote_npm.mjs` publishes one sealed tarball and then checks that the registry serves the same bytes. It never packs or rebuilds. The allowlist is `@vantio/cli`, `@vantio/agent-sdk`, and `@vantio/optics-mcp`.

The npm account uses two-factor authentication: web or security-key, or a one-time code. A publish from a terminal therefore needs `--interactive`.

## Interactive publish

Run it from the repository checkout. A relative `--artifact` path is resolved against your current directory before npm runs.

```bash
node scripts/release/promote_npm.mjs --publish --interactive \
  --package @vantio/cli \
  --version <version> \
  --source-commit <full sha> --checkout-sha <full sha> \
  --artifact <path to sealed .tgz> \
  --expected-sha256 <sealed sha256> \
  --github-run-id <succeeded release-gate run id>
```

- `--interactive` connects npm to your terminal, so its 2FA link or code prompt reaches you. Without it, npm's output is captured and the prompt never appears. That run ends `PUBLISH_FAILED`.
- `--interactive` is refused when `CI` is set to anything but empty or `false` (`CI=true`, `CI=1`, ...). CI publishes do not use it.
- If npm exits non-zero (for example, the 2FA wait ends after the upload went through), the script polls the registry within its usual bounds. If the version appears, it runs the full byte compare. If not, the run ends `PUBLISH_FAILED`. It never uploads twice.
- Under WSL there is usually no browser npm can open. When `BROWSER` is unset, the script sets `BROWSER=echo` for npm, so npm prints the link. Open it in your Windows browser.
- After npm accepts the upload, the script polls the registry and compares the downloaded tarball with the sealed one: SHA-256, size, `dist.shasum`, `dist.integrity`, and file list. Success is `RELEASE_RESULT {"status":"PUBLISHED_VERIFIED","mode":"publish_interactive",...}`.

## Manual fallback, then verify

If you publish with `npm publish <sealed .tgz>` yourself, run the same registry check afterwards. Nothing is uploaded:

```bash
node scripts/release/promote_npm.mjs --verify-published \
  --package @vantio/cli \
  --version <version> \
  --source-commit <full sha> --checkout-sha <full sha> \
  --artifact <path to sealed .tgz> \
  --expected-sha256 <sealed sha256>
```

Success is `PUBLISHED_VERIFIED` with `"mode":"verify_only"`. Different bytes are `HASH_MISMATCH`, exit 1.
