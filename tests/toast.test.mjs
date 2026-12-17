// Toast notices stay readable, hold while hovered, and resume their remaining time.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { TOAST_MS, toast } from '../web/toast.js';

function fakeClock() {
  let now = 0;
  let nextId = 0;
  const scheduled = new Map();
  const timers = {
    setTimeout(fn, ms) {
      const id = ++nextId;
      scheduled.set(id, { fn, due: now + Number(ms) });
      return id;
    },
    clearTimeout(id) {
      scheduled.delete(id);
    },
  };
  return {
    timers,
    now: () => now,
    advance(ms) {
      const target = now + ms;
      while (true) {
        let soonest = null;
        for (const [id, entry] of scheduled) {
          if (entry.due <= target && (!soonest || entry.due < soonest.entry.due)) {
            soonest = { id, entry };
          }
        }
        if (!soonest) break;
        now = soonest.entry.due;
        scheduled.delete(soonest.id);
        soonest.entry.fn();
      }
      now = target;
    },
  };
}

function mountRegion() {
  const region = {
    children: [],
    appendChild(el) {
      this.children.push(el);
      el.parent = this;
    },
  };
  class FakeToast {
    constructor() {
      this.listeners = new Map();
      this.connected = true;
    }
    addEventListener(type, fn) {
      this.listeners.set(type, fn);
    }
    remove() {
      this.connected = false;
      this.parent.children = this.parent.children.filter((el) => el !== this);
    }
    get isConnected() {
      return this.connected;
    }
    hover(type) {
      this.listeners.get(type)?.();
    }
  }
  return {
    region,
    document: {
      getElementById(id) {
        return id === 'toastRegion' ? region : null;
      },
      createElement() {
        return new FakeToast();
      },
    },
  };
}

test('a toast runs about 30% longer and waits until the pointer leaves', () => {
  const clock = fakeClock();
  const dom = mountRegion();
  const old = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, now: Date.now, document: globalThis.document };
  globalThis.setTimeout = clock.timers.setTimeout;
  globalThis.clearTimeout = clock.timers.clearTimeout;
  Date.now = clock.now;
  globalThis.document = dom.document;
  try {
    assert.equal(TOAST_MS, 6800, 'the default is about 30% longer than 5200ms');

    const ordinary = toast('Saved', 'The changes are in effect.');
    clock.advance(TOAST_MS - 1);
    assert.equal(ordinary.isConnected, true, 'the notice disappeared before its full time');
    clock.advance(1);
    assert.equal(ordinary.isConnected, false, 'the notice stayed past its full time');

    const held = toast('Permission Needed', 'Another project is waiting.');
    clock.advance(1000);
    held.hover('mouseenter');
    clock.advance(TOAST_MS * 10);
    assert.equal(held.isConnected, true, 'a hovered notice disappeared while the pointer was still on it');
    held.hover('mouseleave');
    clock.advance(TOAST_MS - 1001);
    assert.equal(held.isConnected, true, 'a hovered notice lost its remaining time');
    clock.advance(1);
    assert.equal(held.isConnected, false, 'a hovered notice did not leave after the pointer left');
  } finally {
    globalThis.setTimeout = old.setTimeout;
    globalThis.clearTimeout = old.clearTimeout;
    Date.now = old.now;
    globalThis.document = old.document;
  }
});
