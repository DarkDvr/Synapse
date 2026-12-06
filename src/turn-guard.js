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

import { toolSignature, loopStrike, LOOP_WINDOW, LOOP_NUDGE } from './loop-detect.js';
// One definition of a target: offsets and limits included, so paging a file is not a loop.
import { toolTarget } from './runs.js';
import { backgroundShells, mirrorShells, mirrorSteer } from './shell-mirror.js';
import { silentStop, refusedStop, turnClosed } from './silent-turn.js';

// A command that took longer than this gets one sentence from the harness: a click or a
// read is not worth one, and the model cannot see a clock from inside a tool call.
const LONG_COMMAND_MS = 60_000;

// A turn that has produced nothing at all for this long is not working: it is waiting on a
// model that is not answering — still loading, or stuck behind a server that never replies.
// The operator's rule (6 Dec): say so once, in the chat, and give up.
const NO_RESPONSE_MS = 180_000;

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
  // Called once, when the turn closes: `{ silent }` is the verdict of `silentStop`
  // (src/silent-turn.js), or null when the turn said or did something. The API is the
  // caller that decides what to do about a silent one; a guard that ended the turn
  // itself would be a second idea of how a chat continues.
  onTurnEnd = null,
  now = () => Date.now(),
  setInterval: setTimer = setInterval,
  clearInterval: clearTimer = clearInterval,
} = {}) {
  let timer = null;
  let stopped = false;
  // Set when the turn is being stopped on purpose (the operator's Stop): the watcher
  // still has to die, but the end it is watching is not a fault to report.
  let discarded = false;
  let window = [];
  const seen = new Set();
  const toldShells = new Set();
  let strikes = 0;
  let lastNudge = 0;
  let told = false;
  // One sentence per turn about a long command, so a run of them is not a lecture.
  let toldLong = false;
  // Ticks spent waiting for the `idle` that closes a turn the engine says is over.
  let closingTicks = 0;
  // When this guard started watching, and whether the silence has already been reported.
  const startedAt = now();
  let toldNoResponse = false;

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
            onTurnEnd({ sessionId, dir, silent, refused, messages: list });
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
      // be told "no response" three minutes later.
      const fresh = list.filter((m) => !since || Number(m?.created || 0) >= since);
      const answered = fresh.some((m) => (m?.parts || []).length > 0 || Boolean(m?.error));
      if (!answered && since && !toldNoResponse && now() - startedAt >= NO_RESPONSE_MS) {
        toldNoResponse = true;
        const seconds = Math.round((now() - startedAt) / 1000);
        const line =
          `No response from the model within ${seconds} seconds. The turn has been stopped — ` +
          'the model may still be loading, or its server may not be answering.';
        log.warn?.(line);
        try {
          await engine.synthetic?.(sessionId, `[harness] ${line}`, { description: 'no response' });
        } catch (err) {
          log.warn?.(`could not post the no-response note: ${err.message}`);
        }
        try {
          await engine.interrupt(sessionId);
        } catch {
          // The turn may already be gone: the note is what mattered.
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

      if (!loops) return;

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
    /** For a test: run one poll now. */
    poll: tick,
    state: () => ({ strikes, window: window.length, stopped, discarded }),
  };
}
