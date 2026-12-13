# Roadmap: observed policy manifest and observation digest

**Status: Roadmap preview. Not released.** These two outputs are in a draft pull request. They can change or be removed. Nothing here is available to customers yet.

Optics observes. It does not block, withhold or enforce. Neither output below is a policy, neither is signed, and nothing reads either one as a rule. `live_enforcement` stays `NOT_PROVEN`.

## Contract A: `vantio policy suggest` (VAN-643, VAN-541, VAN-542)

`vantio policy suggest` reads local Optics run files and writes one JSON document with the schema id `vantio.optics.observed_policy_manifest.v1`. It is an unsigned draft of what was observed. A human trims it. Signing is a separate step outside this command, and this command never signs.

Fields that never change:

| Field | Value |
| --- | --- |
| `schema` | `vantio.optics.observed_policy_manifest.v1` |
| `pe_loadable` | `false` |
| `auto_promote` | `false` |
| `auto_enforce_from_observation` | `false` |
| `signed` | `false` |
| `complete_allow_list` | `false` |
| `live_enforcement` | `NOT_PROVEN` |

The command checks every one of these before it writes, and writes nothing if one is wrong. These flags are written by the producer, so a consumer must not rely on them alone. The Phantom Engine side that will refuse this schema is VAN-700 (Roadmap, not built).

Other fields:

- `read.catalog_path`: the catalog the command read, `@vantio/cli/bin/llm-hosts.cjs`. Each `reach` entry says `provider-catalog` or `not-in-catalog`.
- `read.hmac_path`: the HMAC file the command read, `$VANTIO_HOME/mcp-observations.jsonl` (`~/.vantio` when `VANTIO_HOME` is unset). MCP observation values are HMACs under a per-process key, so the command counts them (`read.hmac_records`) and copies none. `read.hmac_file` is `read` or `absent`.
  Both paths are written relative to the package or to `VANTIO_HOME`, so no home folder or user name is written. An empty path fails.
- `read.runs`: one row per input, with its environment label, source, operator-supplied image digest and run file count.
- `forbidden_payload_keys`: the keys a run file must never carry. The list is named from the run record schema, which says a record is "Metadata only: never prompts, completions, bodies or header values", plus query strings, raw URLs and credentials. A run file with any of these keys, at any depth, stops the command and no manifest is written.
- `gaps`: mandatory and non-empty. It always lists `socket_sampling_20ms_short_connections`, `single_writer_pid`, `no_file_open_sensor`, `no_dns_observation` and `no_browser_observation`, plus `observed_calls_only`, `port_often_absent` and `mcp_hmac_per_process_key`.
- `entries`: one row per host (with port, or `port: absent`) or program. Every entry has `environments` and `observed_in` (environment and trace id per run), so the source of each entry is labelled.

Merge rule across environments: an entry is marked `draft-candidate` only when the target environment saw it, or `ci` saw it on an input whose `--run-image` equals `--image`, and the run record says `origin: real`. Every other entry stays visible as `unreviewed`, with a reason. A host seen only in `dev` is not a candidate unless `dev` is the target. A candidate is a suggestion for a human. It is not promoted.

Refusals (exit 1, nothing written):

| Code | When |
| --- | --- |
| `SUGGEST_REFUSES_SIGN` | A signing flag, or an output name that looks signed |
| `UNREADABLE` | failUnreadable: a run file or the HMAC file cannot be read or parsed, is a symbolic link or not a regular file, or is a run record that does not match its schema or is newer than this reader |
| `FORBIDDEN_PAYLOAD_KEY` | A run file carries a forbidden payload key |
| `MANIFEST_REFUSED` | A Contract A rule does not hold on the document about to be written |
| `ENVIRONMENT_REFUSED`, `IMAGE_REFUSED` | An unknown environment label, or an image digest that is not `sha256:` plus 64 hex digits |

## Contract B: `vantio prove --observation-digest` (VAN-644)

`vantio prove --from=<run file> --observation-digest` prints `{ "document": ..., "digest": ... }`. It also works with `--run` or the most recent run.

- `document.schema` is `vantio.optics.observation_digest.v1`.
- `document.completeness` is always `"partial"`, on purpose: Optics never sees everything (see `gaps`). The run record's own state is kept apart in `document.record.record_completeness`.
- `document.gaps` is mandatory and lists the same five gap ids as Contract A, plus `unsigned_local_file`. It sits inside `document`, so it is in the hashed bytes.
- `digest.value` is the SHA-256 of the canonical JSON of `document`. The `digest` block itself is not hashed.
- Canonical JSON is the form defined in `docs/PROTOCOL-0.1.md` (vantio-enterprise-private): UTF-8, object keys sorted by code point, no insignificant whitespace, lists kept in order, whole numbers only. The tests check golden vectors made by that repository's implementation.
- `document.observation` holds host names, call counts and program paths only. No call path, query, body, header or prompt.

The digest is **unsigned**. `vantio prove` does not sign it, and it does not turn an observation into a rule or promote it into enforcement. The digest shows that a document was not changed after it was made. It does not show which program wrote the run file.
