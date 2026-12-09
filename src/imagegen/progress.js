//
// The renderer's live step, kept in one place so the chat card and the rail row say the same
// thing. ComfyUI's socket is the only source (no HTTP route carries a step count), and it
// sends the sampler's own `progress` {value, max} to the client that queued the prompt.
//
// Nothing is invented: before the sampler reports, this is null and the card says "Drawing…";
// once the graph finishes, the event clears it. A sample older than `staleMs` is dropped —
// a socket that died must not leave a stale "7 / 9" on screen for ever.
let progress = null;
let updatedAt = 0;

/** Fold one ComfyUI event into the live step. Returns the new value. */
export function applyComfyEvent(event, now = Date.now()) {
  const type = String(event?.type || '');
  const data = event?.data || {};
  if (type === 'progress') {
    const steps = Number(data.max) || 0;
    const step = Number(data.value) || 0;
    if (steps > 0) {
      progress = { step: Math.max(0, Math.min(step, steps)), steps, node: String(data.node || '') };
      updatedAt = now;
    }
    return progress;
  }
  if (type === 'execution_start') {
    progress = { step: 0, steps: 0, node: '' };
    updatedAt = now;
    return progress;
  }
  // `executing` with a null node is the graph finishing; success and errors are the same
  // news for this line.
  if (type === 'executing' && (data.node === null || data.node === undefined)) {
    clearComfyProgress();
    return null;
  }
  if (type === 'execution_success' || type === 'execution_error' || type === 'execution_interrupted') {
    clearComfyProgress();
    return null;
  }
  return progress;
}

/** The live step, or null when there is none or the last one is stale. */
export function comfyProgress({ staleMs = 30_000, now = Date.now() } = {}) {
  if (!progress) return null;
  if (now - updatedAt > staleMs) {
    progress = null;
    return null;
  }
  return progress;
}

export function clearComfyProgress() {
  progress = null;
  updatedAt = 0;
}
