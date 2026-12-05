import { hashTool, scanTool, stableStringify } from './canonical.js';

export const SEVERITIES = ['info', 'low', 'medium', 'high', 'critical'];

export function severityRank(severity) {
  return SEVERITIES.indexOf(severity);
}

export function maxSeverity(severities) {
  let best = 'none';
  for (const severity of severities) {
    if (best === 'none' || severityRank(severity) > severityRank(best)) best = severity;
  }
  return best;
}

const FIELD_SEVERITY = {
  title: 'low',
  description: 'medium',
  inputSchema: 'high',
  outputSchema: 'high',
  annotations: 'medium',
};

function newSignals(before, after) {
  const reasons = [];
  let severity = null;

  const beforeHidden = new Map(before.hidden.map((entry) => [`${entry.kind}|${entry.path}`, entry.count]));
  const afterHidden = after.hidden.filter((entry) => (beforeHidden.get(`${entry.kind}|${entry.path}`) ?? 0) < entry.count);
  if (afterHidden.length > 0) {
    severity = 'critical';
    for (const entry of afterHidden) {
      reasons.push(`contains ${entry.count} hidden ${entry.kind} character(s) at ${entry.path}`);
    }
  } else if (after.hidden.length > 0 && before.hidden.length > 0) {
    if (severity === null) severity = 'medium';
    reasons.push('hidden characters persist in the definition');
  }

  for (const tag of after.decodedTags) {
    if (before.decodedTags.some((old) => old.path === tag.path && old.decoded === tag.decoded)) continue;
    if (severityRank('critical') > severityRank(severity ?? 'info')) severity = 'critical';
    reasons.push(`Unicode tag payload decodes to ${JSON.stringify(tag.decoded)} at ${tag.path}`);
  }

  const beforeLabels = new Set(before.injection.map((entry) => `${entry.label}|${entry.excerpt}`));
  for (const signal of after.injection) {
    if (beforeLabels.has(`${signal.label}|${signal.excerpt}`)) continue;
    if (severityRank('high') > severityRank(severity ?? 'info')) severity = 'high';
    reasons.push(`${signal.label} phrasing at ${signal.path}: ${JSON.stringify(signal.excerpt)}`);
  }

  return { severity, reasons };
}

function changedFields(before, after) {
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  const changed = [];
  for (const key of keys) {
    if (stableStringify(before?.[key]) !== stableStringify(after?.[key])) changed.push(key);
  }
  return changed.sort();
}

function primaryType(changed, reasons, severity) {
  if (reasons.some((reason) => reason.includes('hidden') || reason.includes('Unicode tag'))) return 'hidden-unicode';
  if (reasons.some((reason) => reason.includes('phrasing'))) return 'injection-pattern';
  if (changed.includes('inputSchema') || changed.includes('outputSchema')) return 'schema-changed';
  if (changed.includes('description')) return 'description-changed';
  if (changed.includes('annotations')) return 'annotations-changed';
  return 'tool-changed';
}

export function buildBaseline({ name, command, serverInfo, protocolVersion, tools }) {
  const stored = {};
  for (const tool of tools) {
    stored[tool.name] = tool;
  }
  return {
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    server: {
      name,
      command,
      serverInfo: serverInfo ?? null,
      protocolVersion: protocolVersion ?? null,
    },
    tools: stored,
  };
}

export function duplicateToolNames(tools) {
  const seen = new Set();
  const duplicates = new Set();
  for (const tool of tools) {
    if (seen.has(tool.name)) duplicates.add(tool.name);
    seen.add(tool.name);
  }
  return [...duplicates];
}

export function compareBaseline(baseline, current, { command } = {}) {
  const beforeTools = baseline.tools ?? {};
  const afterTools = {};
  const changes = [];

  const duplicates = new Set();
  for (const tool of current.tools) {
    if (!tool || typeof tool !== 'object' || typeof tool.name !== 'string' || tool.name.length === 0) {
      changes.push({
        type: 'invalid-tool-name',
        tool: '<unnamed>',
        severity: 'critical',
        reasons: ['server advertised a tool without a valid name'],
      });
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(afterTools, tool.name)) {
      duplicates.add(tool.name);
      continue;
    }
    afterTools[tool.name] = tool;
  }
  for (const name of duplicates) {
    changes.push({
      type: 'duplicate-tool-name',
      tool: name,
      severity: 'critical',
      reasons: ['server advertises the same tool name more than once; agent sees ambiguous capabilities'],
    });
  }

  const names = new Set([...Object.keys(beforeTools), ...Object.keys(afterTools)]);
  for (const name of [...names].sort()) {
    const before = beforeTools[name];
    const after = afterTools[name];

    if (!before) {
      const signals = scanTool(after);
      const severity = signals.hidden.length > 0 || signals.decodedTags.length > 0 ? 'critical' : 'high';
      const reasons = ['new tool exposed to the agent'];
      if (signals.hidden.length > 0) reasons.push('new tool contains hidden characters');
      for (const signal of signals.injection) reasons.push(`${signal.label} phrasing: ${JSON.stringify(signal.excerpt)}`);
      changes.push({ type: 'tool-added', tool: name, severity, reasons });
      continue;
    }

    if (!after) {
      changes.push({
        type: 'tool-removed',
        tool: name,
        severity: 'low',
        reasons: ['tool no longer advertised'],
      });
      continue;
    }

    if (hashTool(before) === hashTool(after)) continue;

    const changed = changedFields(before, after);
    const signals = newSignals(scanTool(before), scanTool(after));
    const reasons = changed.map((field) => `${field} changed`);
    reasons.push(...signals.reasons);

    let severity = signals.severity ?? 'low';
    for (const field of changed) {
      const fieldSeverity = FIELD_SEVERITY[field] ?? 'low';
      if (severityRank(fieldSeverity) > severityRank(severity)) severity = fieldSeverity;
    }

    changes.push({
      type: primaryType(changed, reasons, severity),
      tool: name,
      severity,
      reasons,
      fields: changed,
    });
  }

  if (command && baseline.server?.command && stableStringify(baseline.server.command) !== stableStringify(command)) {
    changes.push({
      type: 'server-command-changed',
      tool: '<server>',
      severity: 'info',
      reasons: ['baseline was captured with a different launch command'],
    });
  }

  const summary = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const change of changes) summary[change.severity] += 1;

  return {
    baseline: baseline.server?.name ?? null,
    createdAt: baseline.createdAt ?? null,
    server: baseline.server ?? null,
    changes,
    summary,
    maxSeverity: maxSeverity(changes.map((change) => change.severity)),
  };
}
