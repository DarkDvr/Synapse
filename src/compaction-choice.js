// Which of the two compaction switches this engine gets.
//
// The engine has ONE global switch: `compaction.background` at the top level of its config,
// with nothing per model (checked against the published schema, 9 Dec). So a machine that
// serves cloud models and local ones at once cannot have both behaviours live — something
// has to choose. The choice follows the **Architect's** model: a local Architect pays its
// summaries inside the turn, a cloud Architect gets them written ahead.
//
// `src/engines/opencode.js` asks for this at every engine start, from the config on disk, so
// switching the Architect's model takes effect the next time the engine starts. Multi mode
// uses the same one answer for every role, because the engine has nothing finer.
import { isLocalProvider } from './providers.js';

export function compactionBackgroundFor(config, opts = {}) {
  const local = opts.compactionBackgroundLocal === true;
  const cloud = opts.compactionBackgroundCloud !== false;
  const ref = String(config?.roles?.architect?.ref || '');
  const providerId = ref.split('/')[0];
  const providers = Array.isArray(config?.engine?.opencode?.providers) ? config.engine.opencode.providers : [];
  const provider = providers.find((p) => String(p?.id || '') === providerId) || null;
  // A provider the list does not know is the engine's own catalog: cloud, unless the row
  // declares otherwise.
  const onThisMachine = provider ? isLocalProvider(provider) : false;
  return onThisMachine ? local : cloud;
}
