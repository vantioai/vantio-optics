#!/usr/bin/env node
/**
 * Docs match the package source (VAN-731). Ported from vantio-open-core's
 * docs release check, which stops running these when the Optics packages
 * leave open-core (VAN-729).
 *
 *   node scripts/check_docs_source.mjs          # every check, exit 1 on a problem
 *   node scripts/check_docs_source.mjs --json   # the same result as JSON
 *
 * Checks: public-exports-documented, env-vars-documented,
 * status-tokens-documented, supported-paths-match-catalogs,
 * public-packages-exclude-internal-docs. Specs: scripts/docs-source/*.json.
 * The npm packages are packed with `npm pack --dry-run`; nothing is written.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkDocsSource } from "./docs-source-lib.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const result = checkDocsSource(root);

if (process.argv.includes("--json")) {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} else {
  for (const check of result.checks) {
    process.stdout.write(`${check.ok ? "ok  " : "FAIL"} ${check.id}\n`);
    for (const problem of check.problems) process.stdout.write(`     ${problem}\n`);
  }
  process.stdout.write(result.ok ? "docs-source: every check passed\n" : "docs-source: FAILED\n");
}
process.exit(result.ok ? 0 : 1);
