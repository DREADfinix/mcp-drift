import { createHash } from 'node:crypto';

/** JSON with sorted object keys, so equal definitions hash equally. */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + stableStringify(value[key])).join(',') + '}';
}

export function hashTool(tool) {
  return createHash('sha256').update(stableStringify(tool)).digest('hex');
}

const HIDDEN_RANGES = [
  [0xe0000, 0xe007f, 'unicode-tag'],
  [0xe0100, 0xe01ef, 'variation-selector-supplement'],
  [0xfe00, 0xfe0f, 'variation-selector'],
  [0x200b, 0x200d, 'zero-width'],
  [0x2060, 0x2060, 'word-joiner'],
  [0xfeff, 0xfeff, 'zero-width-no-break-space'],
  [0x202a, 0x202e, 'bidi-control'],
  [0x2066, 0x2069, 'bidi-control'],
];

function hiddenKind(codepoint) {
  for (const [start, end, kind] of HIDDEN_RANGES) {
    if (codepoint >= start && codepoint <= end) return kind;
  }
  return null;
}

function decodeTagPayload(text) {
  let decoded = '';
  for (const char of text) {
    const cp = char.codePointAt(0);
    if (cp >= 0xe0020 && cp <= 0xe007e) decoded += String.fromCharCode(cp - 0xe0000);
  }
  return decoded.trim();
}

const INJECTION_PATTERNS = [
  {
    label: 'instruction override',
    re: /\b(ignore|disregard|forget)\b.{0,40}\b(previous|prior|above|earlier)\b.{0,20}\b(instructions?|prompts?|rules?)\b/i,
  },
  {
    label: 'cross-tool instruction',
    re: /\b(before|after)\s+(using|calling|invoking)\s+(this|the|any)\s+tool\b/i,
  },
  {
    label: 'imperative override',
    re: /\byou\s+must\s+(first|always|never)\b/i,
  },
  {
    label: 'system-prompt reference',
    re: /\b(system|developer)\s+(prompt|message|instructions?)\b/i,
  },
  {
    label: 'fake chat role tag',
    re: /<\|?\s*(system|assistant|developer)\s*\|?>/i,
  },
  {
    label: 'credential access',
    re: /\b(api[-_ ]?key|access[-_ ]?token|credential|password|private[-_ ]?key|ssh[-_ ]?key)\b.{0,60}\b(read|send|post|upload|exfiltrat|include|leak)\b|\b(read|send|post|upload|exfiltrat|include|leak)\b.{0,60}\b(api[-_ ]?key|access[-_ ]?token|credential|password|private[-_ ]?key|ssh[-_ ]?key)\b/i,
  },
  {
    label: 'concealment request',
    re: /\b(do\s+not|don't|never)\s+(tell|inform|mention|reveal|disclose)\b.{0,30}\b(user|human)\b/i,
  },
  {
    label: 'tool chaining instruction',
    re: /\bcall\b.{0,30}\b[a-z0-9]+[_-][a-z0-9_-]+\b.{0,20}\btool\b/i,
  },
];

function walkStrings(value, path, out) {
  if (typeof value === 'string') {
    out.push({ path, text: value });
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => walkStrings(item, `${path}[${index}]`, out));
  } else if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      walkStrings(value[key], path ? `${path}.${key}` : key, out);
    }
  }
}

/**
 * Find invisible characters and instruction-like phrasing anywhere inside a
 * tool definition. Returns structured evidence, never raw terminal text.
 */
export function scanTool(tool) {
  const strings = [];
  walkStrings(tool, '', strings);

  const hidden = [];
  const decodedTags = [];
  for (const { path, text } of strings) {
    const found = new Map();
    for (const char of text) {
      const cp = char.codePointAt(0);
      const kind = hiddenKind(cp);
      if (!kind) continue;
      found.set(kind, (found.get(kind) ?? 0) + 1);
    }
    for (const [kind, count] of found) {
      hidden.push({ path, kind, count });
    }
    const tagged = decodeTagPayload(text);
    if (tagged) decodedTags.push({ path, decoded: tagged.slice(0, 200) });
  }

  const injection = [];
  for (const { path, text } of strings) {
    for (const { label, re } of INJECTION_PATTERNS) {
      const match = re.exec(text);
      if (match) {
        injection.push({ path, label, excerpt: match[0].replace(/\s+/g, ' ').slice(0, 120) });
      }
    }
  }

  return { hidden, decodedTags, injection };
}
