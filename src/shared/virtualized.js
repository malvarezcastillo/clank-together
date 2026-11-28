// Functions marked // VIRTUALIZED: exist in the original only as a protector stub, so neither the
// byte comparison nor peer review can judge them, and a stub-shaped placeholder scores higher than
// the real body. Their source is admin-only: this finds every way a submission touches them.

import { VIRTUALIZED_RE } from './freetext.js';

const FUNCTION_RE = /^\s*\/\/\s*FUNCTION\s*:\s*(fn_\d+)\b/;

/**
 * The functions of `text` that carry a VIRTUALIZED marker in their annotation block, as
 * `Map<fn id, { marker, body }>`: the marker line and the definition (from the annotation block to
 * the closing brace that ends it, comments and blank lines ignored for comparison).
 */
export function virtualizedFunctions(text) {
  const out = new Map();
  if (typeof text !== 'string') return out;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = FUNCTION_RE.exec(lines[i]);
    if (!m) continue;
    let start = i;
    while (start > 0 && /^\s*\/\//.test(lines[start - 1])) start--;
    let end = i;
    while (end + 1 < lines.length && /^\s*\/\//.test(lines[end + 1])) end++;
    let marker = null;
    for (let j = start; j <= end; j++) {
      if (VIRTUALIZED_RE.test(lines[j].trim())) marker = lines[j].trim();
    }
    if (!marker) continue;
    out.set(m[1], { marker, body: definitionAfter(lines, end + 1) });
  }
  return out;
}

/** The definition starting at `from`: up to the brace that closes its first opening brace. */
function definitionAfter(lines, from) {
  let depth = 0;
  let opened = false;
  const body = [];
  for (let i = from; i < lines.length; i++) {
    const line = lines[i];
    body.push(line.trim());
    for (const ch of line) {
      if (ch === '{') {
        depth++;
        opened = true;
      } else if (ch === '}') {
        depth--;
      }
    }
    if (opened && depth <= 0) break;
  }
  return body.filter((l) => l !== '').join('\n');
}

/**
 * The VIRTUALIZED functions a submission adds, removes or changes, compared with the base:
 * `[{ file, id, change: 'added' | 'removed' | 'marker' | 'body' }]`. `files` maps paths to the
 * submitted text (null for a deleted file), `baseFiles` the same paths to their text on the base.
 */
export function virtualizedChanges(files, baseFiles) {
  const out = [];
  for (const [file, text] of Object.entries(files)) {
    const before = virtualizedFunctions(baseFiles[file] ?? null);
    const after = virtualizedFunctions(typeof text === 'string' ? text : null);
    for (const [id, now] of after) {
      const was = before.get(id);
      if (!was) out.push({ file, id, change: 'added' });
      else if (was.marker !== now.marker) out.push({ file, id, change: 'marker' });
      else if (was.body !== now.body) out.push({ file, id, change: 'body' });
    }
    for (const id of before.keys()) {
      if (!after.has(id)) out.push({ file, id, change: 'removed' });
    }
  }
  return out;
}
