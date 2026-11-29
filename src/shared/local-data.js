// File-local storage has no linkage across objects. Match the entire decorated local name,
// including its lexical scope and type, not its initial bytes or the VA in the caller.
const scopedLocal = /^(?:\?[\w$]+@\?|\?\?__J\?)/;
const namespaceTag = /@\?A0x[0-9a-f]{8}@/g;
// MSVC numbers the hidden init-guard flag of a function-local static ($S<n>) per object, in the
// order it meets them, so every edit earlier in the unit renumbers it. The counter is not part
// of the identity: the rest of the name (scope, owner, type) is.
const initGuard = /^\?\$S\d+@/;
const basename = path => path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);

function tagged(name) {
  const counted = initGuard.test(name);
  const base = counted ? name.replace(initGuard, '?$S#@') : name;
  const tags = base.match(namespaceTag);
  if (!tags) return counted ? base : null;
  // Only a single anonymous namespace identity may change within a name.
  return tags.every(tag => tag === tags[0]) ? base.replaceAll(tags[0], '@?A@') : null;
}

// For a move we require an externally linked owner, not just another Foo.obj. Recognize
// simple MSVC function-local encodings with an unambiguous standalone function name.
function enclosingFunction(name) {
  const m = /^\?[\w$]+@\?(?:\d|[A-P]+@)\?(\?\w+@(?:\w+@)*@)([A-Z][\w@]*Z)@4[\w?$@]+$/.exec(name);
  if (!m) return null;
  const [, scope, type] = m;
  if (!/\d/.test(type)) return scope + type;
  // A scoped function returning a reference/pointer to its own class: the local name
  // occupies one name-backref slot before the function and its class. Don't renumber
  // digits in arbitrary signatures; they can also refer to earlier argument types.
  const self = /^([A-Z]{3,5}[UV])2(@XZ)$/.exec(type);
  if (self && /^\?\w+@\w+@@$/.test(scope)) return scope + self[1] + '1' + self[2];
  return null;
}

function unique(index, key, id) {
  if (!index.has(key)) index.set(key, id);
  else if (index.get(key) !== id) index.set(key, null);
}

/** Adds comparison-only keys to the shared decorated name index. Ambiguous keys stay unusable. */
export function addLocalDataCandidate(index, { decorated, id }) {
  if (!decorated) return;
  const split = decorated.indexOf('.obj|');
  if (split < 0) return;
  const unit = decorated.slice(0, split + 4), name = decorated.slice(split + 5);
  if (!scopedLocal.test(name)) return;
  const canonical = tagged(name);
  if (canonical) unique(index, `local-tag:${unit}|${canonical}`, id);
  else if (enclosingFunction(name)) unique(index, `local-owner:${basename(unit)}|${name}`, id);
}

/** Returns a local name -> DB ID fallback. Never persists aliases or examines the caller's target. */
export function createLocalDataLookup({ obj, unitObj, functions, bindings, symbols, nameIndex }) {
  const prefix = unitObj + '|';
  let definitions;
  const cache = new Map();
  function identify(name) {
    if (!scopedLocal.test(name)) return null;
    const canonical = tagged(name), owner = canonical ? null : enclosingFunction(name);
    if (!canonical && !owner) return null;
    const key = canonical ? `local-tag:${prefix}${canonical}` : `local-owner:${basename(unitObj)}|${name}`;
    const id = nameIndex.get(key);
    if (!id) return null;
    const target = symbols.get(id);
    if (target?.kind !== 'global' || target.addr == null || !target.decorated) return null;
    // Confirm the indexed identity against this version's symbol record before using it.
    const split = target.decorated.indexOf('.obj|');
    if (split < 0) return null;
    const oldUnit = target.decorated.slice(0, split + 4), oldName = target.decorated.slice(split + 5);
    if (canonical ? oldUnit !== unitObj || tagged(oldName) !== canonical : oldName !== name || basename(oldUnit) !== basename(unitObj)) return null;
    // Both sides must be unique, even when the current compiler emitted two differently
    // tagged statics that would otherwise normalize to the same spelling.
    if (!definitions) {
      definitions = new Map();
      for (const s of obj.dataSymbols()) {
        if (s.storageClass !== 3 || !scopedLocal.test(s.name)) continue;
        const section = obj.section(s.section);
        if (!section || section.isCode || !/^\.(?:bss|data|rdata|tls)(?:\$|$)/.test(section.name)) continue;
        unique(definitions, tagged(s.name) ?? s.name, s);
      }
    }
    const def = definitions.get(canonical ?? name);
    if (!def || def.name !== name) return null;
    if (owner) {
      const fn = functions.get(owner), ownerId = bindings.get(owner);
      const recorded = ownerId && symbols.get(ownerId);
      if (fn?.isStatic !== false || recorded?.kind !== 'function' || recorded.decorated !== owner ||
          recorded.addr == null || !fn.relocs.some(r => r.symbol === def)) return null;
    }
    return id;
  }
  return qualified => {
    if (!qualified.startsWith(prefix)) return null;
    if (!cache.has(qualified)) cache.set(qualified, identify(qualified.slice(prefix.length)));
    return cache.get(qualified);
  };
}
