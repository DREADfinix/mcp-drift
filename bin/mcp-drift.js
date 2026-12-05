#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { queryServer } from '../lib/rpc.js';
import {
  SEVERITIES,
  buildBaseline,
  compareBaseline,
  duplicateToolNames,
  severityRank,
} from '../lib/diff.js';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const USAGE = `mcp-drift ${VERSION} — detect silent changes in live MCP tool definitions

Usage:
  mcp-drift snapshot <name> [options] -- <server command...>
  mcp-drift check    <name> [options] -- <server command...>
  mcp-drift list     [options]
  mcp-drift show     <name> [options]

Options:
  --dir <path>        baseline directory (default: .mcp-drift)
  --timeout <ms>      per-request timeout (default: 10000)
  --fail-on <level>   check exit code threshold: info|low|medium|high|critical (default: medium)
  --json              machine-readable output
  --sarif             SARIF 2.1.0 output (check only)
  -h, --help          show this help
  -v, --version       show version

Examples:
  mcp-drift snapshot filesystem -- npx -y @modelcontextprotocol/server-filesystem /tmp
  mcp-drift check filesystem --json -- npx -y @modelcontextprotocol/server-filesystem /tmp

A baseline is trust-on-first-use: capture it from a server you have reviewed,
commit it, and run check in CI after any dependency update.`;

function fail(message) {
  const error = new Error(message);
  error.usage = true;
  throw error;
}

function takeValue(argv, index, flag) {
  const value = argv[index];
  if (value === undefined || value === '--') fail(`${flag} needs a value`);
  return value;
}

function parseArgs(argv) {
  const options = {
    dir: '.mcp-drift',
    timeout: 10000,
    failOn: 'medium',
    json: false,
    sarif: false,
    help: false,
    version: false,
    command: [],
  };
  const positional = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--':
        options.command = argv.slice(i + 1);
        i = argv.length;
        break;
      case '--dir':
        options.dir = takeValue(argv, ++i, arg);
        break;
      case '--timeout': {
        const raw = takeValue(argv, ++i, arg);
        const value = Number(raw);
        if (!Number.isInteger(value) || value <= 0) fail(`--timeout must be a positive integer, got ${raw}`);
        options.timeout = value;
        break;
      }
      case '--fail-on':
        options.failOn = takeValue(argv, ++i, arg);
        break;
      case '--json':
        options.json = true;
        break;
      case '--sarif':
        options.sarif = true;
        break;
      case '-h':
      case '--help':
        options.help = true;
        break;
      case '-v':
      case '--version':
        options.version = true;
        break;
      default:
        if (arg.startsWith('-')) fail(`unknown option: ${arg}`);
        positional.push(arg);
    }
  }

  if (!SEVERITIES.includes(options.failOn)) {
    fail(`--fail-on must be one of ${SEVERITIES.join('|')}, got ${options.failOn}`);
  }
  return { options, positional };
}

function validateName(name) {
  if (!name) fail('a server name is required');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    fail('server name may only contain letters, digits, dot, underscore and dash');
  }
}

function baselinePath(dir, name) {
  return join(resolve(dir), `${name}.json`);
}

function readBaseline(dir, name) {
  const path = baselinePath(dir, name);
  if (!existsSync(path)) {
    fail(`no baseline for "${name}" at ${path}. Run: mcp-drift snapshot ${name} -- <server command...>`);
  }
  let baseline;
  try {
    baseline = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    fail(`baseline at ${path} is not valid JSON: ${err.message}`);
  }
  if (baseline?.schemaVersion !== 1 || typeof baseline?.tools !== 'object') {
    fail(`baseline at ${path} has an unsupported format; re-run snapshot`);
  }
  return { baseline, path };
}

function safe(text) {
  return String(text)
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '')
    .replace(/[\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, '');
}

function printChange(change) {
  process.stdout.write(`  [${change.severity.toUpperCase()}] ${safe(change.tool)} — ${change.type}\n`);
  for (const reason of change.reasons) {
    process.stdout.write(`      - ${safe(reason)}\n`);
  }
}

function printHuman(report, failOn) {
  process.stdout.write(`mcp-drift check: ${safe(report.baseline)} (baseline ${report.createdAt})\n`);
  if (report.changes.length === 0) {
    process.stdout.write('result: OK — no drift\n');
    return;
  }
  process.stdout.write(`changes: ${report.changes.length}\n`);
  for (const change of report.changes) printChange(change);
  const { critical, high, medium, low, info } = report.summary;
  process.stdout.write(`summary: ${critical} critical, ${high} high, ${medium} medium, ${low} low, ${info} info\n`);
  const failed = severityRank(report.maxSeverity) >= severityRank(failOn);
  process.stdout.write(`result: ${failed ? 'DRIFT DETECTED' : 'drift below threshold'} (fail-on ${failOn})\n`);
}

function toSarif(report, name) {
  const level = { critical: 'error', high: 'error', medium: 'warning', low: 'note', info: 'note' };
  const ruleIds = [...new Set(report.changes.map((change) => change.type))].sort();
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'mcp-drift',
            version: VERSION,
            informationUri: 'https://github.com/DREADfinix/mcp-drift',
            rules: ruleIds.map((id) => ({ id, name: id, shortDescription: { text: id } })),
          },
        },
        results: report.changes.map((change) => ({
          ruleId: change.type,
          level: level[change.severity],
          message: { text: safe(`[${change.severity}] ${change.tool}: ${change.reasons.join('; ')}`) },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: `.mcp-drift/${name}.json` },
                region: { startLine: 1 },
              },
            },
          ],
        })),
      },
    ],
  };
}

async function cmdSnapshot(name, options) {
  validateName(name);
  if (options.command.length === 0) fail(`snapshot needs the server command after --`);

  const result = await queryServer(options.command, { timeout: options.timeout, clientVersion: VERSION });

  const duplicates = duplicateToolNames(result.tools);
  if (duplicates.length > 0) {
    fail(`server advertises duplicate tool name(s): ${duplicates.join(', ')}`);
  }
  if (result.tools.some((tool) => !tool || typeof tool !== 'object' || typeof tool.name !== 'string' || tool.name.length === 0)) {
    fail('server advertises a tool without a valid name');
  }

  const baseline = buildBaseline({
    name,
    command: options.command,
    serverInfo: result.serverInfo,
    protocolVersion: result.protocolVersion,
    tools: result.tools,
  });

  const dir = resolve(options.dir);
  mkdirSync(dir, { recursive: true });
  const path = baselinePath(dir, name);
  writeFileSync(path, JSON.stringify(baseline, null, 2) + '\n');

  if (options.json) {
    process.stdout.write(JSON.stringify({ baseline: path, tools: result.tools.length, server: result.serverInfo, protocolVersion: result.protocolVersion }, null, 2) + '\n');
  } else {
    process.stdout.write(`snapshot: ${path}\n`);
    process.stdout.write(`tools: ${result.tools.length}\n`);
    if (result.serverInfo) process.stdout.write(`server: ${safe(result.serverInfo.name)} ${safe(result.serverInfo.version ?? '')}\n`);
  }
}

async function cmdCheck(name, options) {
  validateName(name);
  if (options.command.length === 0) fail(`check needs the server command after --`);

  const { baseline } = readBaseline(options.dir, name);
  const result = await queryServer(options.command, { timeout: options.timeout, clientVersion: VERSION });
  const report = compareBaseline(baseline, result, { command: options.command });

  if (options.sarif) {
    process.stdout.write(JSON.stringify(toSarif(report, name), null, 2) + '\n');
  } else if (options.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    printHuman(report, options.failOn);
  }

  if (severityRank(report.maxSeverity) >= severityRank(options.failOn)) {
    process.exitCode = 1;
  }
}

function cmdList(options) {
  const dir = resolve(options.dir);
  if (!existsSync(dir)) {
    process.stdout.write(options.json ? '[]\n' : 'no baselines\n');
    return;
  }
  const files = readdirSync(dir).filter((file) => file.endsWith('.json')).sort();
  const rows = [];
  for (const file of files) {
    try {
      const baseline = JSON.parse(readFileSync(join(dir, file), 'utf8'));
      rows.push({
        name: baseline.server?.name ?? file.replace(/\.json$/, ''),
        createdAt: baseline.createdAt,
        tools: Object.keys(baseline.tools ?? {}).length,
        command: baseline.server?.command ?? [],
      });
    } catch {
      rows.push({ name: file, error: 'unreadable baseline' });
    }
  }
  if (options.json) {
    process.stdout.write(JSON.stringify(rows, null, 2) + '\n');
    return;
  }
  if (rows.length === 0) {
    process.stdout.write('no baselines\n');
    return;
  }
  for (const row of rows) {
    process.stdout.write(`${safe(row.name)}\t${row.tools ?? '?'} tools\t${safe(row.createdAt ?? '')}\n`);
  }
}

function cmdShow(name, options) {
  validateName(name);
  const { baseline, path } = readBaseline(options.dir, name);
  if (options.json) {
    process.stdout.write(JSON.stringify(baseline, null, 2) + '\n');
    return;
  }
  process.stdout.write(`baseline: ${path}\n`);
  process.stdout.write(`captured: ${baseline.createdAt}\n`);
  process.stdout.write(`command: ${(baseline.server?.command ?? []).map(safe).join(' ')}\n`);
  const server = baseline.server?.serverInfo;
  if (server) process.stdout.write(`server: ${safe(server.name)} ${safe(server.version ?? '')}\n`);
  process.stdout.write(`tools (${Object.keys(baseline.tools).length}):\n`);
  for (const toolName of Object.keys(baseline.tools).sort()) {
    process.stdout.write(`  ${safe(toolName)}\n`);
  }
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help') {
    process.stdout.write(USAGE + '\n');
    return;
  }
  if (argv[0] === '-v' || argv[0] === '--version') {
    process.stdout.write(VERSION + '\n');
    return;
  }

  const command = argv[0];
  const { options, positional } = parseArgs(argv.slice(1));
  if (options.help) {
    process.stdout.write(USAGE + '\n');
    return;
  }
  if (options.version) {
    process.stdout.write(VERSION + '\n');
    return;
  }

  if (command === 'snapshot' || command === 'check' || command === 'show') {
    if (positional.length > 1) fail(`unexpected arguments: ${positional.slice(1).join(' ')}`);
    const name = positional[0];
    if (command === 'snapshot') return cmdSnapshot(name, options);
    if (command === 'check') return cmdCheck(name, options);
    return cmdShow(name, options);
  }
  if (command === 'list') {
    if (positional.length > 0) fail(`unexpected arguments: ${positional.join(' ')}`);
    return cmdList(options);
  }
  fail(`unknown command: ${command}\n\n${USAGE}`);
}

main().catch((err) => {
  process.stderr.write(`mcp-drift: ${safe(err.message)}\n`);
  if (err.stderr) process.stderr.write(`${safe(err.stderr)}\n`);
  process.exitCode = 2;
});
