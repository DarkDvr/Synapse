// The Architect's own turn has no run, so nothing was watching it.
//
// A delegated run is watched by the runner: a stall clock, a loop guard, a limit on how
// many times it may be rescued. The operator's own turn — the Architect in Single mode, or
// any chat the operator drives — had none of that, because there is nothing to wait on: the
// page sends a prompt and the engine works. So the loop guard could be switched on and still
// catch nothing, which is exactly what happened on 12–13 Nov: the model re-read one README
// slice for half an hour with the switch on.
//
// This is the missing watcher, and it is deliberately gentle:
//
//   - it only watches a session the engine says is **active**, and stops when it is not;
//   - it nudges by **steer**, which joins the live turn at its next step. It never
//     interrupts, never ends the turn and never sends anything after one — a turn that
//     has ended is a turn the operator is reading, not one to wake;
//   - one nudge per `quietMs`, and a note to the operator at the third, so the model is
//     given a chance to change course before anyone is told it is stuck.
//
// It also watches the *end* of the turn, which is a third job and the one it was
// missing. When the engine's `idle` closes the turn, `onTurnEnd` is told what the last
// step held — and a turn whose last step held neither words nor a tool call is a turn
// that stopped mid-work (2 Dec, twice in one session). The guard does not act on that
// itself: it says so, and the caller decides.
//
// The detection is the runner's own rule (`loop-detect.js`): the same call four times, or
// the same answer three times, in a window of twelve. Nothing is invented here.

import { toolSignature, loopStrike, LOOP_WINDOW, LOOP_NUDGE, stepRate, rateStrike, rateNudge } from './loop-detect.js';
// The loop that never calls a tool: one whole sentence, copied many times, inside a step
// that keeps streaming. See src/reasoning-loop.js for why this is not "repetition".
import { createReasoningLoop, loopNote } from './reasoning-loop.js';
import { EV } from '../web/events.js';
// One definition of a target: offsets and limits included, so paging a file is not a loop.
import { toolTarget } from './runs.js';
import { backgroundShells, mirrorShells, mirrorSteer } from './shell-mirror.js';
import { silentStop, refusedStop, turnClosed } from './silent-turn.js';
import { noResponseMs } from './model-wait.js';
// The lease's line, shared with the worker brief and the tool description: a command
// longer than this gets one sentence from the harness. It was one minute once, and a
// two-minute command — a suite, an install, a scan — earned a lecture about a wait the
// brief was not even asking about, which teaches a model to skip harness notes. A click
// or a read is never worth a sentence, and the model cannot see a clock from inside a
// tool call.
import { LONG_COMMAND_MS } from './long-command.js';

// A turn that has produced nothing at all for its provider's window is not working:
// it is waiting on a model that is not answering. The operator's rule (6 Dec): say
// so once, in the chat, and give up. The window is the provider's — six minutes
// for a local model loading its weights, ten for a cloud server — and for a cloud
// turn it is counted from the last engine event, so a provider that is retrying or
// starting a step is not called silent. See src/model-wait.js.

/** `95000` -> `2 minutes`: the words the note uses. */
const longLabel = (ms) => {
  const seconds = Math.round(Number(ms) / 1000);
  if (seconds < 90) return `${seconds} seconds`;
  const minutes = Math.round(seconds / 60);
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
};

export function createTurnGuard({
  engine,
  sessionId,
  dir = '',
  log = console,
  notify = null,
  everyMs = 4000,
  quietMs = 90_000,
  strikesBeforeTelling = 3,
  // Only calls made after this send are watched. Without it the first poll read the
  // whole chat and could nudge a fresh turn for the previous one's last twelve calls.
  since = 0,
  // The loop guard may be switched off; the background-output mirror may not. It is not a
  // guard — it is the copy of a file the model cannot read (17 Nov), and every mode needs
  // it, including the operator's own chat.
  loops = true,
  // The reasoning half: a step that copies one whole sentence and never calls a tool. It is
  // not part of `loops` — that half is a judgement call and this one is not, so it has its
  // own switch (`worker.reasoningGuard`). `false` turns it off; an object overrides its
  // thresholds (a test uses its own).
  reasoningLoop = true,
  // The pace half: off unless the operator switched it on, with its own absolute line.
  rateGuard = false,
  rateMax = 200,
  // Called once, when the turn closes: `{ silent }` is the verdict of `silentStop`
  // (src/silent-turn.js), or null when the turn said or did something. The API is the
  // caller that decides what to do about a silent one; a guard that ended the turn
  // itself would be a second idea of how a chat continues.
  onTurnEnd = null,
  now = () => Date.now(),
  setInterval: setTimer = setInterval,
  clearInterval: clearTimer = clearInterval,
  // Is the model behind a server on this machine? A local load gets the short
  // window; a cloud provider gets the long one, counted from its last event.
  // Locality is also the gate for every loop detector: cloud models think
  // verbosely and decode fast without being stuck, so these findings are only
  // evidence about a model running on this machine.
  local = false,
  // The newest engine event for this session, in ms. The engine scheduling a retry
  // or starting a step is work even when the transcript has nothing yet.
  activityAt = null,
  // The model's own name, for the sentence the operator reads. Empty means the
  // generic "the model"/"the provider": a name nobody supplied is not invented.
  modelName = '',
  // A test, or a caller with its own number. Zero means "use the provider's".
  windowMs = 0,
} = {}) {
  let timer = null;
  let stopped = false;
  // Set when the turn is being stopped on purpose (the operator's Stop): the watcher
  // still has to die, but the end it is watching is not a fault to report.
  let discarded = false;
  let window = [];
  const seen = new Set();
  // The steps already measured for pace, so a poll does not count one twice.
  const rateSeen = new Set();
  const toldShells = new Set();
  let strikes = 0;
  let lastNudge = 0;
  let told = false;
  // One sentence per turn about a long command, so a run of them is not a lecture.
  let toldLong = false;
  // Ticks spent waiting for the `idle` that closes a turn the engine says is over.
  let closingTicks = 0;
  // Locality is a hard gate, not another switch: a cloud model is never measured
  // by any loop rule, whatever the operator's local-model switches say.
  const loopsLocal = local === true && loops;
  const paceLocal = loopsLocal && rateGuard;
  // The reasoning loop: its buffer, whether it has already stopped this turn, and how many
  // times it has had to. Its switch is its own (`worker.reasoningGuard`): the shapes the
  // other half watches are a judgement call, and this one is not. A cloud provider never
  // gets the detector at all, so no reasoning delta is buffered for it.
  const reasoning = local === true && reasoningLoop
    ? createReasoningLoop(reasoningLoop === true ? {} : reasoningLoop)
    : null;
  let looped = false;
  let loopStops = 0;
  // When this guard started watching, and whether the silence has already been reported.
  const startedAt = now();
  let toldNoResponse = false;
  // A local model either loads inside its window or it does not, so the clock runs
  // from the send. A cloud provider is a queue: its clock runs from the last thing
  // the engine did, and is reset by a retry, a step, or a tool.
  const silenceLimit = Number(windowMs) > 0 ? Number(windowMs) : noResponseMs({ local });
  const lastEventAt = () => {
    try {
      return Number(activityAt?.()) || 0;
    } catch {
      /* no clock supplied: count the silence from the send */
      return 0;
    }
  };
  const silenceFrom = () => (local ? startedAt : Math.max(startedAt, lastEventAt()));

  const stop = () => {
    stopped = true;
    if (timer) {
      clearTimer(timer);
      timer = null;
    }
  };
  /** The turn is being ended on purpose: die quietly, and report nothing. */
  const discard = () => {
    discarded = true;
    stop();
  };

  const tick = async () => {
    if (stopped) return;
    try {
      // The transcript first, because the end of a turn is a message in it (`idle`),
      // and that is the one signal that arrives whether or not the session is still
      // listed as active. The old order asked "is it active?" first and stopped there,
      // so the turn's own last step was never read — and a turn that ended with
      // nothing in it looked exactly like one that had finished (2 Dec).
      const messages = await engine.getMessages(sessionId).catch(() => null);
      const list = Array.isArray(messages) ? messages : [];
      if (since && turnClosed(list, since)) {
        const silent = onTurnEnd && !discarded ? silentStop(list, { since }) : null;
        // A turn that stopped on the harness's own refusal is not silent: it called a tool
        // and was told no. It gets its own rescue, because the way out is different —
        // carry on, or ask the operator for that one step.
        const refused = onTurnEnd && !discarded && !silent ? refusedStop(list, { since }) : null;
        stop();
        if (onTurnEnd && !discarded) {
          try {
            onTurnEnd({ sessionId, dir, silent, refused, looped, messages: list });
          } catch (err) {
            log.warn?.(`the end of the turn in ${sessionId} could not be read: ${err.message}`);
          }
        }
        return;
      }
      const active = await engine.listActiveSessions().catch(() => []);
      if (!Array.isArray(active) || !active.includes(sessionId)) {
        // The engine says this session is no longer active and the transcript has no
        // `idle` after the turn began. That is normally a chat that went away — deleted,
        // or its engine stopped — but for one poll it is also what a turn looks like
        // while the engine is writing its own end marker. Give that three ticks, then
        // stop: a guard that keeps polling would nudge the next turn for the last one's
        // repeats.
        closingTicks += 1;
        if (!onTurnEnd || !since || closingTicks >= 3) stop();
        return;
      }
      closingTicks = 0;
      if (!messages) return;

      // Nothing has arrived since the send. A model that is still loading its weights and a
      // server that never answers look exactly alike from here, and a turn that waits for
      // ever is how a chat sits "working" on nothing. The operator's rule (6 Dec): say it
      // once, in the chat, then give up — the model not answering is not ours to fix.
      //
      // An **error** is not silence: the engine's refusal or failure is drawn in the chat as
      // it arrives, and a turn that already told the operator what went wrong must not also
      // be told "no response" minutes later.
      const fresh = list.filter((m) => !since || Number(m?.created || 0) >= since);
      const answered = fresh.some((m) => (m?.parts || []).length > 0 || Boolean(m?.error));
      const silence = now() - silenceFrom();
      if (!answered && since && !toldNoResponse && silence >= silenceLimit) {
        toldNoResponse = true;
        const seconds = Math.round(silence / 1000);
        // Stop first, so the note can say truthfully what happened. A healthy engine
        // interrupts at once; a wedged one must not hold the note back for its own
        // thirty-second request timeout.
        const stopped = await Promise.race([
          Promise.resolve(engine.interrupt?.(sessionId)).then(() => true).catch(() => false),
          new Promise((resolve) => {
            const timer = setTimeout(() => resolve(false), 5000);
            timer.unref?.();
          }),
        ]);
        const tail = local
          ? 'it may still be loading, or its server is not answering'
          : 'it may be overloaded or unreachable';
        const named = String(modelName || '').replace(/\s+/g, ' ').trim();
        const who = named || (local ? 'the model' : 'the provider');
        // What was stopped, and what was not. The interrupt ends this chat's turn — the one
        // session this guard watches — and nothing else: a delegated run is a session of its
        // own, keeps working, and the runner wakes this chat when it reports. "The turn has
        // been stopped" read as the whole project stopping, while the project visibly kept
        // working (operator, 14 Dec: "it actually doesn't stop the project").
        const what = stopped
          ? "Synapse stopped waiting on this chat's turn"
          : "Synapse stopped waiting on this chat's turn, but could not reach the engine to end it - press Stop in the composer";
        const line =
          `No response from ${who} within ${seconds} seconds. ${what} - ${tail}. ` +
          `Only this chat's turn is affected: a run that is going carries on.`;
        log.warn?.(line);
        try {
          await engine.synthetic?.(sessionId, `[harness] ${line}`, { description: 'no response' });
        } catch (err) {
          log.warn?.(`could not post the no-response note: ${err.message}`);
          // The engine is the thing that is wedged. The page still has to hear it.
          try { notify?.({ kind: 'note', title: 'No Response', body: line, ts: now() }); } catch { /* ignore */ }
        }
        stop();
        return;
      }

      // A backgrounded command writes its output under the harness, where the model may
      // not read it. Copy it into the project and tell this turn where — once per shell.
      // This runs even when the loop guard is switched off: it is not a guard, it is the
      // copy (17 Nov, a QC run ended "waiting" on a file it could not open).
      const shells = backgroundShells(messages);
      if (shells.length) {
        mirrorShells(dir, shells, { log });
        for (const shell of shells) {
          if (toldShells.has(shell.id)) continue;
          toldShells.add(shell.id);
          try {
            await engine.prompt(sessionId, `[harness] ${mirrorSteer(shell.id)}`, { delivery: 'steer' });
          } catch (err) {
            log.warn?.(`could not tell ${sessionId} where the background output was copied: ${err.message}`);
          }
        }
      }
      // A command that took minutes, without a lease: say so once, while the turn is
      // still live. The model cannot see the clock from inside a tool call, so the one
      // thing that teaches it to declare the next one is a sentence after this one — and
      // the harness already has the number (`ms` is the engine's own start and end).
      // The check runs before the de-duplication below, because a part is first seen
      // while it is still running and only later carries its duration (3 Dec).
      if (!toldLong) {
        const long = messages
          .filter((m) => {
            const created = Number(m?.created || 0);
            return !since || !created || created >= since;
          })
          .flatMap((m) => m?.parts || [])
          .find((part) => part?.name && /shell/i.test(part.name) && Number(part.ms) >= LONG_COMMAND_MS);
        const leased = messages.some((m) =>
          (m?.parts || []).some((part) => part?.name && /lease/i.test(part.name)),
        );
        if (long && !leased) {
          toldLong = true;
          const label = longLabel(Number(long.ms));
          log.info(`a command ran for ${label} in ${sessionId} without a lease — asking for one next time`);
          try {
            await engine.prompt(
              sessionId,
              `[harness] That command ran for ${label}. Next time it is the same shape, call lease ` +
                'with your estimate before you start it: Synapse then waits for it instead of calling ' +
                'the silence a stall.',
              { delivery: 'steer' },
            );
          } catch (err) {
            log.warn?.(`could not ask ${sessionId} to lease a long command: ${err.message}`);
          }
        }
      }

      // Everything below this line is loop detection: the pace and tool-call
      // shapes are judged only for a model on this machine. Silence, shell
      // mirroring and long-command notes above stay active for cloud turns.
      if (!loopsLocal) return;

      // The pace half, when the operator has switched it on: a model that repeats itself
      // decodes faster, but a model that is merely fast is not a loop, so the line is
      // theirs to set and off until they do (8 Dec).
      if (paceLocal) {
        for (const message of messages) {
          if (message?.type !== 'assistant' || !message.id || rateSeen.has(message.id)) continue;
          if (!message.raw?.time?.streamed) continue;
          rateSeen.add(message.id);
          const fast = rateStrike(stepRate(message), { max: rateMax });
          if (!fast) continue;
          const at = now();
          if (at - lastNudge < quietMs) continue;
          lastNudge = at;
          strikes += 1;
          log.warn?.(
            `loop guard: ${Math.round(fast.rate)} tok/s against a line of ${rateMax} in ${sessionId} — nudging the turn`,
          );
          try {
            await engine.prompt(sessionId, `[harness] ${rateNudge(fast.rate, rateMax)}`, { delivery: 'steer' });
          } catch (err) {
            log.warn?.(`loop guard: the speed nudge did not reach ${sessionId}: ${err.message}`);
          }
          if (!told && strikes >= strikesBeforeTelling) {
            told = true;
            notify?.({
              kind: 'note',
              title: 'This Looks Like A Loop',
              body:
                `The model is writing at ${Math.round(fast.rate)} tokens a second, past the ${rateMax} that no ` +
                `model here sustains — that is repetition, not work. It has been nudged ${strikes} times; Stop ` +
                'is in the composer if it does not recover.',
              ts: at,
            });
          }
        }
      }
      for (const message of messages) {
        const created = Number(message?.created || 0);
        if (since && created && created < since) continue;
        for (const part of message?.parts || []) {
          if (part?.type !== 'tool' || !part.name) continue;
          const id = String(part.id || '');
          if (id && seen.has(id)) continue;
          if (id) seen.add(id);
          const input = typeof part.input === 'object' && part.input ? part.input : {};
          // The runner's own target rule, not a second, weaker one: this guard used to
          // compare only the path, so five reads of *different slices* of one file struck
          // as "the same target 4 times" (13 Nov).
          const target = toolTarget(input);
          const call = toolSignature({
            name: String(part.name),
            target: String(target ?? ''),
            output: String(part.output ?? ''),
          });
          if (!call.sig.split('\u0000')[1]) continue; // no target, no signature
          window.push(call);
          if (window.length > LOOP_WINDOW) window.shift();
          const strike = loopStrike(window);
          if (!strike) continue;
          const at = now();
          if (at - lastNudge < quietMs) continue;
          lastNudge = at;
          strikes += 1;
          const struck = strike.tool || part.name;
          const what =
            strike.kind === 'output'
              ? `${struck} returned the same answer ${strike.times} times`
              : `${struck} was called on the same target ${strike.times} times`;
          log.warn?.(`loop guard: ${what} in ${sessionId} — nudging the turn`);
          try {
            await engine.prompt(sessionId, `[harness] ${LOOP_NUDGE}`, { delivery: 'steer' });
            // The calls that struck are spent: a later part must not re-fire the same
            // strike every quiet period, and must not be blamed for it.
            window = [];
          } catch (err) {
            log.warn?.(`loop guard: the nudge did not reach ${sessionId}: ${err.message}`);
          }
          if (!told && strikes >= strikesBeforeTelling) {
            told = true;
            notify?.({
              kind: 'note',
              title: 'This Looks Like A Loop',
              body: `${what}. The model has been nudged ${strikes} times; Stop is in the composer if it does not recover.`,
              ts: at,
            });
          }
        }
      }
    } catch (err) {
      // A guard must never take a turn down with it.
      log.warn?.(`loop guard: ${err.message}`);
    }
  };

  /**
   * Stop a step that is only repeating itself, and give the model one chance to move.
   *
   * It cannot be nudged the way a tool loop is: a steer joins the turn at its *next* step,
   * and a reasoning loop is one step that will not end. So the step is interrupted first —
   * the operator's Stop, pressed for them — and the nudge is a synthetic message after it,
   * which is a fresh step with the same conversation in front of it. Once per turn: a
   * second loop in the same turn is told to the operator and left alone, because the nudge
   * is the idea and repeating it is not a second idea.
   */
  const act = async (hit, chars) => {
    const at = now();
    loopStops += 1;
    const first = loopStops === 1;
    const what = loopNote(hit);
    log.warn?.(
      `reasoning loop in ${sessionId}: ${what} — ${chars} characters of thinking and no tool call; stopping the step`,
    );
    const stopped = await Promise.race([
      Promise.resolve(engine.interrupt?.(sessionId)).then(() => true).catch(() => false),
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), 5000);
        timer.unref?.();
      }),
    ]);
    let carried = false;
    if (first) {
      try {
        await engine.synthetic?.(sessionId, `[harness] ${LOOP_NUDGE}`, { description: 'loop' });
        carried = true;
      } catch (err) {
        log.warn?.(`reasoning loop: the nudge did not reach ${sessionId}: ${err.message}`);
      }
    }
    // Two notes at most: the first says what was done, the second says it did not help. A
    // third would be the harness repeating itself, which is the fault it is reporting.
    if (loopStops > 2) return;
    notify?.({
      kind: 'note',
      title: first && carried ? 'Stopped A Reasoning Loop' : 'A Reasoning Loop Would Not Stop',
      body:
        `The model ${what} without calling a tool, after ${Math.round(chars / 1000)}k characters of thinking. ` +
        (stopped
          ? 'The step was stopped'
          : 'Synapse could not stop it — press Stop in the composer') +
        (carried ? ', and it has been told to carry on from where the work stands.' : '.'),
      ts: at,
    });
  };

  /**
   * One reasoning delta from the engine, while this turn runs.
   *
   * Deltas are the only place a loop is visible before it ends: the transcript carries the
   * reasoning of a *finished* step, and this loop's step is the one that never finishes.
   */
  const observe = (ev) => {
    if (!reasoning || stopped || !ev || ev.type !== EV.reasoningDelta) return;
    const hit = reasoning.push(ev?.raw?.data?.delta);
    if (!hit) return;
    const chars = reasoning.length;
    reasoning.reset();
    looped = true;
    act(hit, chars).catch((err) => log.warn?.(`reasoning loop: ${err.message}`));
  };

  return {
    start() {
      if (timer || stopped) return this;
      timer = setTimer(() => {
        tick();
      }, everyMs);
      return this;
    },
    stop,
    /** The turn was ended on purpose: stop, and do not report its end. */
    discard,
    /** One engine event for this session: the reasoning loop is read here (10 Dec). */
    observe,
    /** For a test: run one poll now. */
    poll: tick,
    state: () => ({ strikes, window: window.length, stopped, discarded, looped }),
  };
}
