// Engine registry. To replace the backend (e.g. LM Studio, Bionic, another
// service), add an adapter module here and set engine.type in the config.
import { OpenCodeEngine } from './opencode.js';
import { isLocalProvider } from '../providers.js';

const REGISTRY = {
  opencode: (config, ctx) => new OpenCodeEngine(config, ctx),
};

const KNOWN_ENGINES = Object.keys(REGISTRY);

/** The background-summary switch for the model the Architect is using right now. */
export function compactionBackgroundFor(config, engineConfig = {}) {
  const local = engineConfig.compactionBackgroundLocal === true;
  const cloud = engineConfig.compactionBackgroundCloud !== false;
  const ref = String(config?.roles?.architect?.ref || '');
  const providerId = ref.split('/')[0];
  const providers = Array.isArray(config?.engine?.opencode?.providers) ? config.engine.opencode.providers : [];
  const provider = providers.find((p) => String(p?.id || '') === providerId) || null;
  // No provider list, or a model the list does not know (the engine's own catalog): that
  // is a cloud model unless the ref says otherwise.
  const onThisMachine = provider ? isLocalProvider(provider) : false;
  return onThisMachine ? local : cloud;
}

export function createEngine(config, ctx) {
  const type = config?.engine?.type || 'opencode';
  const factory = REGISTRY[type];
  if (!factory) {
    throw new Error(`Unknown engine type "${type}". Known engines: ${KNOWN_ENGINES.join(', ')}`);
  }
  const engineConfig = { ...(config.engine?.[type] || {}) };
  // One engine, one compaction switch, and two answers to choose from: the model the
  // Architect is set to decides which one the engine is started with (see the settings
  // hint). A model whose provider is on this machine pays its summary on this card.
  engineConfig.compactionBackground = compactionBackgroundFor(config, engineConfig);
  // The adapter's own settings, plus the whole config under `whole`: a few decisions
  // belong to the harness, not the engine — whether SynaBrowse is switched on, for one —
  // and reaching back into a file to find that answer would be a second source of truth.
  return factory(engineConfig, { ...ctx, whole: config });
}
