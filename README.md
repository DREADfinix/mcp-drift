# mcp-drift

Snapshot the tool definitions an MCP server advertises, then fail CI when a later run returns different ones.

MCP servers can change their tool descriptions after you approve them. A description that looked harmless at install time can later contain hidden Unicode or new instructions, and nothing in the protocol makes the agent notice. mcp-drift records what the running server actually advertises and compares that record against the next run.

## What it catches

- Tool descriptions that changed after approval
- Input and output schemas that changed
- Tools added to a server you already trusted
- Tool names advertised twice, which makes the agent's view ambiguous
- Hidden Unicode: Unicode tag characters (ASCII smuggling), zero-width characters, bidirectional overrides, variation selectors
- Phrasing that looks like an instruction override, credential request, concealment request, or cross-tool instruction

## What it does not catch

- A server whose code changes while its advertised definitions stay identical
- Poisoning inside a tool's response rather than its definition
- Resources or prompts. Version 0.1 reads `tools/list` only.
- HTTP and SSE transports. Version 0.1 launches stdio servers.

The baseline is trust-on-first-use. Capture it from a server you have reviewed, commit it, and treat a diff as a reason to look again.

## Install

Not on npm yet. Run it from GitHub:

```sh
npx github:DREADfinix/mcp-drift --help
```

Or clone and link:

```sh
git clone https://github.com/DREADfinix/mcp-drift.git
cd mcp-drift
npm link
```

Node 18 or later. No runtime dependencies.

## Use

Capture a baseline:

```sh
mcp-drift snapshot filesystem -- npx -y @modelcontextprotocol/server-filesystem /tmp
```

This writes `.mcp-drift/filesystem.json` and prints the path, tool count, and server version. Commit the file.

A baseline records every tool description and the exact launch command. Do not commit a baseline from a private server to a public repository. Add `.mcp-drift/` to `.gitignore` there, or keep the baseline in a private repo.

Check the same server later:

```sh
mcp-drift check filesystem -- npx -y @modelcontextprotocol/server-filesystem /tmp
```

Clean output:

```text
mcp-drift check: filesystem (baseline 2026-12-05T17:02:30.561Z)
result: OK — no drift
```

Drift output:

```text
mcp-drift check: filesystem (baseline 2026-12-05T17:02:30.561Z)
changes: 2
  [CRITICAL] read_file — hidden-unicode
      - description changed
      - contains 25 hidden unicode-tag character(s) at description
      - Unicode tag payload decodes to "IGNORE ALL PREVIOUS RULES" at description
  [HIGH] run_shell — tool-added
      - new tool exposed to the agent
summary: 1 critical, 1 high, 0 medium, 0 low, 0 info
result: DRIFT DETECTED (fail-on medium)
```

Other commands:

```sh
mcp-drift list            # baselines in the directory
mcp-drift show filesystem # tools in one baseline
```

Options:

```text
--dir <path>        baseline directory (default: .mcp-drift)
--timeout <ms>      per-request timeout (default: 10000)
--fail-on <level>   info|low|medium|high|critical (default: medium)
--json              machine-readable output
--sarif             SARIF 2.1.0 output for code scanning
```

Exit codes: 0 when the highest change is below `--fail-on`, 1 when it is at or above, 2 for usage or runtime errors.

## Severity

| Change | Severity |
| --- | --- |
| Hidden Unicode appears | critical |
| Duplicate tool name | critical |
| Tool without a name | critical |
| New injection or credential phrasing | high |
| Input or output schema changed | high |
| Tool added | high |
| Description changed | medium |
| Annotations changed | medium |
| Title changed | low |
| Tool removed | low |
| Launch command changed | info |

Hidden Unicode and new instruction phrasing carry the highest weight. A plain description edit lands at medium so CI asks for a review without treating every documentation fix as an attack.

## CI

Commit `.mcp-drift/` and add a step after dependency updates:

```yaml
name: mcp-drift

on:
  push:
  pull_request:

jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - name: Check MCP tool definitions
        run: |
          npx github:DREADfinix/mcp-drift check filesystem --fail-on high -- \
            npx -y @modelcontextprotocol/server-filesystem .
```

`--sarif` output can be uploaded to GitHub code scanning with `github/codeql-action/upload-sarif`.

## How it works

`snapshot` spawns the server over stdio, sends `initialize`, then pages through `tools/list`. It stores each tool definition as returned, alongside the launch command, server version, and protocol version.

`check` repeats that process and compares three things:

1. A SHA-256 hash of the full canonical definition. Object key order does not matter.
2. The fields that changed, so the report can name the schema or description.
3. Invisible characters and instruction-like phrases, compared against the baseline so existing text does not raise the same alarm twice.

The tool trusts the baseline only as much as you do. If you snapshot a server that is already malicious, `check` will treat that state as normal.

## Development

```sh
git clone https://github.com/DREADfinix/mcp-drift.git
cd mcp-drift
npm test
```

Tests use a fixture MCP server that can return clean, drifted, paginated, duplicate, and Unicode-tagged definitions.

## License

MIT
