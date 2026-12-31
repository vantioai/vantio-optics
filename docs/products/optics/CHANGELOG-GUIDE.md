# Changelog guide

This manual is version 1. It is a docs set. It does not bump `@vantio/cli`, `vantio-agent-sdk`, or any other package.

## Which history to read

| You installed | Read |
| --- | --- |
| `@vantio/cli@0.3.27` | The published CLI is 0.3.27. This tree is the unpublished 0.5.0 candidate. Node pages that name 0.3.24 describe that older release. |
| `vantio-agent-sdk==3.1.2` | [PYTHON-GUIDE.md](PYTHON-GUIDE.md) for the current PyPI release. |
| `vantio-agent-sdk==3.0.14` | The 3.0.14 sections of [PYTHON-GUIDE.md](PYTHON-GUIDE.md). That pin is older than PyPI latest. |
| A checkout of this repository | `pyproject.toml` says 3.2.0. That string is source. `pip install` does not install it. |

Package changelogs live next to the packages (`packages/vantio-agent-sdk-py/CHANGELOG.md`). This repository's history starts fresh and does not contain the older release tags. When a changelog line and the published package disagree, the published package wins.

## How to read the Python changelog without over-claiming

`3.0.14` is a packaging-metadata release. SDK behavior relative to 3.0.13 is unchanged. The telemetry gate in that tag sends from `shield()` unless `VANTIO_TELEMETRY_DISABLED=1` or `DO_NOT_TRACK=1`.

`3.0.15` in git is a documentation and gate correction that makes Python telemetry opt-in. Its changelog text says the payload schema, including the `hosts` field, is unchanged and also says telemetry stays off unless `VANTIO_TELEMETRY=1`. The gate change is real in that commit. The release was not what PyPI served. Do not tell operators that 3.0.15 is installed.

`3.1.0` records HTTP outcome fields, `ok` aligned to status, socket timing, and the opt-in telemetry gate. PyPI 3.1.1 is that behavior line. CLI 0.3.24 was not rebuilt to match later customer sentences. This tree's Python package is 3.2.0, which is not on PyPI. The PyPI latest on 2026-11-19 was 3.1.2.

## CLI history that still affects support

`0.3.27` is the current public CLI. It fixes Python wrap installation with `vantio-agent-sdk` and records HTTP status for Node `http`/`https`/`http2` calls. `0.3.24` was the public CLI before 0.3.26. It is free, local, and account-free. `vantio login` is not part of the help surface. `vantio logout` only deletes a leftover `config.json`.

Command `--json` output includes `schema` `vantio.optics.cli.v1` and `schema_status` `unstable-pre-1.0`. A key change bumps `schema` and is marked BREAKING in the changelog. `schema_status` means the JSON may still change before 1.0. It does not mean the Node run file contains `schema_status`. The Node run file does not.

## Manual changes

| Manual version | Meaning |
| --- | --- |
| 1 | Public manual under `docs/products/optics/`. Registry check 2026-11-19 (see [VERSION-METADATA.json](VERSION-METADATA.json)): CLI 0.3.27 and PyPI Python 3.1.2. This tree is CLI 0.5.0 (unpublished candidate) and Python 3.2.0. |

When a later manual version is cut, it should name the registry versions it was checked against. Keep published versions and source versions in separate columns.

## Words that changed

The product name in this manual is Vantio Optics. Older package summaries contain the phrase Sight Loop. Published Python run files still store `workflow` `sight_loop`. Support should recognize the string and should not use it as the name of the product.

Older published package summaries name a product and a price that are retired and not sold. Phantom Engine is Early Access. This manual does not document either as something to install or buy.
