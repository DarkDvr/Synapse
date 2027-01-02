// A turn can end without the page seeing a turn-over event: a hard Stop or a
// watchdog interrupts the engine, which ends the turn on `execution.interrupted`.
// The server's own idle answer must settle the waiting line, its placeholder post
// and the pane; otherwise "Thinking… 334s" stays under an idle composer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { idleTurnCanSettle, settleIdleView } from '../web/turn-live.js';

const read = (rel) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

test('only an authoritative idle answer with no other work can settle the live turn', () => {
  assert.equal(idleTurnCanSettle({ busyInfo: { busy: false } }), true);
  assert.equal(idleTurnCanSettle({ busyInfo: { busy: true } }), false, 'a busy turn is not settled');
  assert.equal(idleTurnCanSettle({ busyInfo: null }), false, 'a missing answer is not an idle answer');
  assert.equal(idleTurnCanSettle({ busyInfo: { busy: false }, run: { task: 't1' } }), false, 'a live worker blocks it');
  assert.equal(idleTurnCanSettle({ busyInfo: { busy: false }, streaming: true }), false, 'a send in flight blocks it');
  assert.equal(idleTurnCanSettle({ busyInfo: { busy: false }, compacting: true }), false, 'a manual compact blocks it');
  assert.equal(idleTurnCanSettle({ busyInfo: { busy: false }, lease: { waiting: true } }), false, 'a queued send blocks it');
  assert.equal(
    idleTurnCanSettle({ busyInfo: { busy: false }, resourceWait: { waiting: true } }),
    false,
    'a request waiting for CPU/GPU also blocks settling',
  );
});

test('the idle answer clears the waiting line, placeholder post and stale pane', () => {
  let ended = 0;
  let rendered = 0;
  const page = {
    wait: { phase: 'thinking', at: Date.now() },
    messages: [
      { id: 'u1', type: 'user', text: 'go' },
      { id: 'local-live-1', type: 'assistant', live: true, parts: [] },
    ],
    sessionTrace: { key: 'sess:s1', stream: { kind: 'think', text: 'still here' } },
  };
  const out = settleIdleView({
    state: page,
    endWait: () => {
      ended += 1;
      page.wait = null;
    },
    dropLivePost: () => {
      if (!page.messages.some((m) => String(m.id).startsWith('local-live-'))) return false;
      page.messages = page.messages.filter((m) => !String(m.id).startsWith('local-live-'));
      return true;
    },
    renderTranscript: () => {
      rendered += 1;
    },
  });
  assert.equal(out, true);
  assert.equal(ended, 1);
  assert.equal(page.wait, null);
  assert.deepEqual(page.messages.map((m) => m.id), ['u1'], 'the placeholder post outlived the turn');
  assert.deepEqual(page.sessionTrace, { key: '', stream: null }, 'the pane outlived the turn');
  assert.equal(rendered, 1);
  assert.equal(
    settleIdleView({
      state: page,
      endWait: () => {
        ended += 1;
      },
      dropLivePost: () => false,
      renderTranscript: () => {
        rendered += 1;
      },
    }),
    false,
    'an already settled chat was redrawn again',
  );
  assert.equal(ended, 1);
  assert.equal(rendered, 1);
});

test('the page wires the poll and stop.done to the same idle settlement', () => {
  const pending = read('web/pending.js');
  const app = read('web/app.js');
  assert.match(
    pending,
    /import \{ idleTurnCanSettle, ownTurnLive \} from '\.\/turn-live\.js'/,
    'the poll has no idle rule',
  );
  assert.match(pending, /wired\.settleIdleTurn\(\)/, 'an idle poll never settles the live turn');
  assert.match(pending, /busyInfo: state\.busyInfo,[\s\S]*run: currentRun\(\)/, 'the poll does not pass the server answer');
  assert.match(app, /pendingWiring\(\{[^}]*settleIdleTurn \}\)/, 'pending wiring was not given the settle callback');
  assert.match(app, /function settleIdleTurn\(\{ force = false \} = \{\}\)[\s\S]*idleTurnCanSettle\(\{/, 'settleIdleTurn has no authority guard');
  assert.match(app, /ev\.type === 'stop\.done'[\s\S]*settleIdleTurn\(\{ force: true \}\)/, 'stop.done leaves the waiting line up');
  assert.match(app, /EV\.executionInterrupted\) schedulePendingRefresh\(\)/, 'an interrupt does not ask the server which ending it was');
});

test('a turn that ends clears its busy answer immediately so the composer returns to Send', () => {
  const app = read('web/app.js');
  assert.match(
    app,
    /else if \(turnOver\(ev\.type\)\) \{\s*state\.busy = false;[\s\S]{0,500}state\.busyInfoSession === ev\.sessionId && state\.busyInfo\?\.kind === 'turn'[\s\S]{0,180}state\.busyInfo = \{ \.\.\.state\.busyInfo, busy: false \};/,
    'the finished turn can leave busyInfo.busy true until the next poll',
  );
});
