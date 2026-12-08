// One thing at a time.
//
// The engine runs one step's tool calls in parallel, so a model that asks for three
// pictures at once sends three calls together. Without this they all ask the operator at
// once and all render at once: three permission cards on one screen, for one GPU that can
// only draw one (8 Dec). A queue is the renderer's real shape — one card, one render, then
// the next call's card.
//
// A job that throws or is refused does not poison the queue: the tail is re-anchored on a
// settled promise, so the next call runs and gets its own answer.
export function createQueue() {
  let tail = Promise.resolve();
  /**
   * Run `fn` when everything ahead of it has finished. Returns `fn`'s own promise, so the
   * caller sees its result or its error — the queue only decides *when*.
   */
  return function enqueue(fn) {
    const run = tail.then(() => fn());
    tail = run.then(
      () => {},
      () => {},
    );
    return run;
  };
}
