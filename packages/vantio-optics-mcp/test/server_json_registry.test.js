/**
 * server.json is valid for the MCP Registry (VAN-730).
 *
 * test/fixtures/mcp-registry-server.schema.2025-12-11.json is the registry's
 * own copy of the server.json schema, byte for byte:
 * github.com/modelcontextprotocol/registry, tag v1.8.27 (c1b054e7),
 * internal/validators/schemas/2025-12-11.json. mcp-publisher v1.8.27 sets
 * CurrentSchemaVersion to 2025-12-11 (pkg/model/constants.go).
 *
 * Besides the schema, this checks what `mcp-publisher publish` and the
 * registry check for an npm package: name, version and identifier match
 * package.json (`mcpName` is how npm proves ownership), the name is in the
 * io.github.vantioai namespace that GitHub OIDC from vantioai/vantio-optics
 * may publish to, the version is not a range, the repository URL is a
 * GitHub repository URL, and there are no keys the registry would drop.
 * Reads files only; no network.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = join(HERE, "..");
const REPO = join(PKG, "..", "..");
const SCHEMA_FILE = join(HERE, "fixtures", "mcp-registry-server.schema.2025-12-11.json");
const SCHEMA_SHA256 = "2e1e2dc758185bfc91023df4e5ace0e1c1bdb7b7b3d6614bb9ac6b9e9a9c2f68";
const SCHEMA_URL = "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json";

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const SERVER = readJson(join(PKG, "server.json"));
const MANIFEST = readJson(join(PKG, "package.json"));
const SCHEMA = readJson(SCHEMA_FILE);

// ajv and ajv-formats are dependencies of @modelcontextprotocol/sdk, which
// this package already depends on; resolve them from there.
const sdkRequire = createRequire(fileURLToPath(import.meta.resolve("@modelcontextprotocol/sdk/server/mcp.js")));
const Ajv = sdkRequire("ajv").default;
const addFormatsModule = sdkRequire("ajv-formats");
const addFormats = addFormatsModule.default ?? addFormatsModule;
const ajv = new Ajv({ allErrors: true, strict: false });
addFormats(ajv);
const validateSchema = ajv.compile(SCHEMA);

/** Schema errors as "path message" strings; [] when valid. */
export function schemaErrors(server) {
  return validateSchema(server) ? [] : validateSchema.errors.map((e) => `${e.instancePath || "/"} ${e.message}`);
}

const DEFS = SCHEMA.definitions;
const KNOWN = {
  server: Object.keys(DEFS.ServerDetail.properties),
  repository: Object.keys(DEFS.Repository.properties),
  package: Object.keys(DEFS.Package.properties),
};

// The registry's checks (internal/validators/validators.go, utils.go at v1.8.27).
const GITHUB_URL = /^https?:\/\/(www\.)?github\.com\/[\w.-]+\/[\w.-]+\/?$/;
const COMPARATOR_RANGE = /^\s*(?:\^|~|>=|<=|>|<|=)\s*v?\d+(?:\.\d+){0,3}(?:-[0-9A-Za-z.-]+)?\s*$/;
const HYPHEN_RANGE = /^\s*v?\d+(?:\.\d+){0,3}(?:-[0-9A-Za-z.-]+)?\s-\s*v?\d+(?:\.\d+){0,3}(?:-[0-9A-Za-z.-]+)?\s*$/;
const OR_RANGE = /^\s*(?:v?\d+(?:\.\d+){0,3}(?:-[0-9A-Za-z.-]+)?\s*)(?:\|\|\s*v?\d+(?:\.\d+){0,3}(?:-[0-9A-Za-z.-]+)?\s*)+$/;
const DOTTED_VERSION_LIKE = /^\s*(?:v?\d+|x|X|\*)(?:\.(?:\d+|x|X|\*)){1,2}(?:-[0-9A-Za-z.-]+)?\s*$/;
/** looksLikeVersionRange from validators.go, with the same four expressions. */
export function looksLikeRange(version) {
  const v = version.trim();
  if (v === "") return false;
  if (COMPARATOR_RANGE.test(v) || HYPHEN_RANGE.test(v) || OR_RANGE.test(v)) return true;
  return DOTTED_VERSION_LIKE.test(v) && /[xX*]/.test(v);
}

/** What the registry and this repository require beyond the schema; [] when fine. */
export function registryProblems(server, manifest) {
  const out = [];
  const unknown = (where, obj, keys) => {
    for (const key of Object.keys(obj ?? {})) if (!keys.includes(key)) out.push(`${where}: unknown key ${key}`);
  };
  unknown("server", server, KNOWN.server);
  unknown("repository", server.repository, KNOWN.repository);
  for (const pkg of server.packages ?? []) unknown("package", pkg, KNOWN.package);

  if (server.$schema !== SCHEMA_URL) out.push(`$schema is ${server.$schema}`);
  if (server.name !== manifest.mcpName) out.push(`name ${server.name} is not package.json mcpName ${manifest.mcpName}`);
  if (!String(server.name).startsWith("io.github.vantioai/")) out.push(`name ${server.name} is outside io.github.vantioai/`);
  if (server.version !== manifest.version) out.push(`version ${server.version} is not package.json ${manifest.version}`);
  if (server.version === "latest" || looksLikeRange(String(server.version))) out.push(`version ${server.version} is a range`);

  const pkgs = server.packages ?? [];
  if (pkgs.length !== 1) out.push(`${pkgs.length} packages, expected 1`);
  for (const pkg of pkgs) {
    if (pkg.registryType !== "npm") out.push(`registryType ${pkg.registryType}`);
    if (pkg.identifier !== manifest.name) out.push(`identifier ${pkg.identifier} is not ${manifest.name}`);
    if (pkg.version !== manifest.version) out.push(`package version ${pkg.version} is not ${manifest.version}`);
    if (pkg.transport?.type !== "stdio") out.push(`transport ${pkg.transport?.type}`);
    if ("registryBaseUrl" in pkg && pkg.registryBaseUrl !== "https://registry.npmjs.org") {
      out.push(`registryBaseUrl ${pkg.registryBaseUrl}`);
    }
  }

  const repo = server.repository ?? {};
  if (repo.source !== "github") out.push(`repository source ${repo.source}`);
  if (!GITHUB_URL.test(String(repo.url))) out.push(`repository url ${repo.url} is not a GitHub repository URL`);
  if (repo.url !== "https://github.com/vantioai/vantio-optics") out.push(`repository url ${repo.url}`);
  if (repo.subfolder !== "packages/vantio-optics-mcp") out.push(`repository subfolder ${repo.subfolder}`);
  if (!/^https:\/\/[^\s"'<>]+$/.test(String(server.websiteUrl))) out.push(`websiteUrl ${server.websiteUrl}`);
  return out;
}

test("the schema fixture is the registry's 2025-12-11 schema, byte for byte", () => {
  assert.equal(createHash("sha256").update(readFileSync(SCHEMA_FILE)).digest("hex"), SCHEMA_SHA256);
  assert.equal(SCHEMA.$id, SCHEMA_URL);
});

test("server.json is valid for the registry schema 2025-12-11", () => {
  assert.deepEqual(schemaErrors(SERVER), []);
});

test("server.json matches package.json and the registry rules, at the package version", () => {
  assert.deepEqual(registryProblems(SERVER, MANIFEST), []);
  assert.equal(SERVER.version, MANIFEST.version);
  assert.equal(SERVER.packages[0].version, MANIFEST.version);
  assert.ok(existsSync(join(REPO, SERVER.repository.subfolder, "package.json")));
  assert.ok(MANIFEST.files.includes("server.json"), "server.json ships in the npm package");
});

test("negative: schema violations are caught", () => {
  const long = { ...SERVER, description: "x".repeat(101) };
  assert.deepEqual(schemaErrors(long), ["/description must NOT have more than 100 characters"]);
  const noSlash = { ...SERVER, name: "io.github.vantioai.vantio-optics" };
  assert.equal(schemaErrors(noSlash).length, 1);
  const { version: _v, ...noVersion } = SERVER;
  assert.deepEqual(schemaErrors(noVersion), ["/ must have required property 'version'"]);
  const noTransport = { ...SERVER, packages: [{ registryType: "npm", identifier: "@vantio/optics-mcp", version: MANIFEST.version }] };
  assert.equal(schemaErrors(noTransport).length > 0, true);
});

test("negative: registry and package mismatches are caught", () => {
  const withRepo = (repository) => ({ ...SERVER, repository });
  // The key the registry ignores: its Repository object has `subfolder`.
  const old = withRepo({ url: SERVER.repository.url, source: "github", subdirectory: "packages/vantio-optics-mcp" });
  assert.deepEqual(registryProblems(old, MANIFEST), [
    "repository: unknown key subdirectory",
    "repository subfolder undefined",
  ]);
  assert.deepEqual(schemaErrors(old), [], "the schema alone accepts the unknown key");

  const stale = { ...SERVER, version: "0.1.2", packages: [{ ...SERVER.packages[0], version: "0.1.2" }] };
  assert.deepEqual(registryProblems(stale, MANIFEST), [
    `version 0.1.2 is not package.json ${MANIFEST.version}`,
    `package version 0.1.2 is not ${MANIFEST.version}`,
  ]);
  assert.deepEqual(registryProblems({ ...SERVER, version: `^${MANIFEST.version}` }, { ...MANIFEST, version: `^${MANIFEST.version}` }), [
    `version ^${MANIFEST.version} is a range`,
    `package version ${MANIFEST.version} is not ^${MANIFEST.version}`,
  ]);
  assert.deepEqual(registryProblems(SERVER, { ...MANIFEST, mcpName: undefined }), [
    "name io.github.vantioai/vantio-optics is not package.json mcpName undefined",
  ]);
  assert.deepEqual(registryProblems({ ...SERVER, name: "io.github.someone/vantio-optics" }, { ...MANIFEST, mcpName: "io.github.someone/vantio-optics" }), [
    "name io.github.someone/vantio-optics is outside io.github.vantioai/",
  ]);
  const openCore = withRepo({ ...SERVER.repository, url: "https://github.com/vantioai/vantio-open-core" });
  assert.deepEqual(registryProblems(openCore, MANIFEST), ["repository url https://github.com/vantioai/vantio-open-core"]);
  assert.deepEqual(registryProblems(withRepo({ ...SERVER.repository, url: "https://vantio.ai/optics" }), MANIFEST), [
    "repository url https://vantio.ai/optics is not a GitHub repository URL",
    "repository url https://vantio.ai/optics",
  ]);
  assert.deepEqual(registryProblems({ ...SERVER, $schema: SCHEMA_URL.replace("2025-12-11", "2025-10-17") }, MANIFEST).length, 1);
  assert.equal(looksLikeRange("0.2.0"), false);
  assert.equal(looksLikeRange("0.2.0-rc.1"), false);
  for (const range of ["~0.2.0", ">=0.2.0", "0.x", "0.2.*", "0.1 - 0.2", "0.1 || 0.2"]) assert.equal(looksLikeRange(range), true, range);
});
