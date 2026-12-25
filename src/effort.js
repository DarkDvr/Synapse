// Which thinking effort reaches the engine, and which engine selector carries it.
//
// One resolver for every model-carrying path: the Architect's chat, role/model switches,
// workers and role wakes. The provider owns the ladder; the engine owns the selectors.
import { fetchModelThinking, mappedThinkingLevels, variantIdsOf } from './providers.js';

// One answer per model for a minute: a turn must not ask the provider again for the same
// ladder on every send. Injected `ask` bypasses it (tests and callers with their own cache).
const levelCache = new Map(); // ref -> { at, levels, known }

async function providerLevelsFor(ref, config) {
  const hit = levelCache.get(ref);
  if (hit && Date.now() - hit.at < 60_000) return hit;
  const [id, ...rest] = String(ref || '').split('/');
  const modelId = rest.join('/');
  const provider = (config?.engine?.opencode?.providers || []).find((p) => String(p.id) === String(id));
  let answer = { levels: [], known: false };
  if (provider && /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])/i.test(String(provider.baseURL || ''))) {
    try {
      answer = await fetchModelThinking({ baseURL: provider.baseURL, apiKey: provider.apiKey }, modelId);
    } catch {
      // A provider that cannot be asked is not a reason to change the level it was given.
      answer = { levels: [], known: false };
    }
  }
  const out = { at: Date.now(), levels: answer.levels, known: answer.known };
  levelCache.set(ref, out);
  return out;
}

/**
 * The engine variant id to send for a saved provider rung, or '' when nothing is sent.
 *
 * The saved value is the provider's word (the UI's choice). The engine only takes its own
 * variant ids; `mappedThinkingLevels` translates by ladder position, so `xhigh` reaches the
 * engine as its strongest selector and `high` as the next one. A stale level the provider
 * no longer reports falls to the same starting rung the card shows: one below the top for
 * a ladder of three, otherwise the strongest. Silence from the provider is not a verdict.
 */
export async function levelForSend(ref, saved, { config, cache, log = () => {}, ask = null } = {}) {
  const want = String(saved || '').trim();
  if (!want) return '';
  const answer = ask ? await ask(ref, config) : await providerLevelsFor(ref, config);
  const levels = Array.isArray(answer) ? answer : Array.isArray(answer?.levels) ? answer.levels : [];
  const known = Array.isArray(answer) ? false : Boolean(answer?.known);
  // The server lists this model and declares no levels: Synapse has no lever on its
  // thinking. Sending a level would be a guess dressed as a setting (7 Dec).
  if (known && !levels.length) {
    log(`thinking effort "${want}" is not sent: ${ref} reports no thinking levels`);
    return '';
  }
  const engineVariants = cache?.get?.(ref)?.variants || [];
  const advertised = variantIdsOf(engineVariants);
  const engineKnown = advertised.length > 0;
  if (!known && !levels.length) {
    // Provider unreachable: only a catalog that explicitly contradicts the word can
    // reject it. No catalog answer at all leaves the saved word alone.
    if (!engineKnown || advertised.includes(want)) return want;
    log(`thinking effort "${want}" is not advertised by the engine for ${ref}; not sent`);
    return '';
  }
  // The switch is not a rung: keep the engine-id requirement for `off` as before.
  if (want === 'off') {
    if (engineKnown && !advertised.includes('off')) {
      log(`thinking effort "off" is not advertised by the engine for ${ref}; not sent`);
      return '';
    }
    return 'off';
  }
  const mapped = mappedThinkingLevels(levels, engineKnown ? engineVariants : null);
  if (!mapped.length) {
    log(
      `thinking effort "${want}" is not sent: ${ref} reports (${levels.join(', ') || 'no levels'}) ` +
        `and the engine advertises (${advertised.join(', ') || 'nothing'})`,
    );
    return '';
  }
  const direct = mapped.find((m) => m.word === want);
  if (direct) return direct.engine;
  if (!engineKnown) {
    // A model with no engine variant list on file cannot be translated safely: do not
    // guess at a replacement provider word.
    log(
      `thinking effort "${want}" is not one ${ref} reports (${levels.join(', ')}); ` +
        "the engine's variants for this model are not on file, so no replacement is guessed",
    );
    return '';
  }
  const usable = mapped.map((m) => m.word);
  const chosen = usable.length >= 3 ? usable[1] : usable[0];
  const pick = mapped.find((m) => m.word === chosen);
  log(
    `thinking effort "${want}" is not one ${ref} reports (${levels.join(', ')}); ` +
      `using "${chosen}" (engine variant "${pick.engine}")`,
  );
  return pick.engine;
}
