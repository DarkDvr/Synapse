// Engine registry. To replace the backend (e.g. LM Studio, Bionic, another
// service), add an adapter module here and set engine.type in the config.
import { OpenCodeEngine } from './opencode.js';
import { compactionBackgroundFor } from '../compaction-choice.js';
import { loadConfig } from '../config.js';
export { compactionBackgroundFor };

const REGISTRY = {
  opencode: (config, ctx) => new OpenCodeEngine(config, ctx),
};

const KNOWN_ENGINES = Object.keys(REGISTRY);

export function createEngine(config, ctx) {
  const type = config?.engine?.type || 'opencode';
  const factory = REGISTRY[type];
  if (!factory) {
    throw new Error(`Unknown engine type "${type}". Known engines: ${KNOWN_ENGINES.join(', ')}`);
  }
  const engineConfig = { ...(config.engine?.[type] || {}) };
  // The compaction choice is not resolved here: the engine asks compactionBackgroundFor at
  // every start, from the config on disk, so a model switch takes effect on the next
  // engine start (src/engines/opencode.js).
  // The adapter's own settings, plus the whole config under `whole`: a few decisions
  // belong to the harness, not the engine — whether SynaBrowse is switched on, for one —
  // and reaching back into a file to find that answer would be a second source of truth.
  // `configNow` is the live reader: the compaction choice is asked again at every engine
  // start, so switching the Architect's model takes effect then (9 Dec).
  return factory(engineConfig, {
    ...ctx,
    whole: config,
    configNow: () => {
      const read = loadConfig();
      return (read && read.config) || read || null;
    },
  });
}
