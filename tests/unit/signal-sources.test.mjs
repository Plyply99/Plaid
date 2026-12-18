import { test } from 'node:test';
import assert from 'node:assert/strict';
import GLib from 'gi://GLib';
import { makeSelf } from '../helpers.mjs';

function withFakeSources(fn) {
  const orig = { timeout_add: GLib.timeout_add, idle_add: GLib.idle_add, source_remove: GLib.source_remove };
  let next = 100;
  const callbacks = new Map();
  const removed = [];
  GLib.timeout_add = (_priority, _ms, cb) => { const id = next++; callbacks.set(id, cb); return id; };
  GLib.idle_add = (_priority, cb) => { const id = next++; callbacks.set(id, cb); return id; };
  GLib.source_remove = (id) => { removed.push(id); return true; };
  try {
    return fn({ callbacks, removed });
  } finally {
    GLib.timeout_add = orig.timeout_add;
    GLib.idle_add = orig.idle_add;
    GLib.source_remove = orig.source_remove;
  }
}

test('Signals: removeSource untracks once and removeAllSources drains the set', () => {
  withFakeSources(({ removed }) => {
    const self = makeSelf();
    const t1 = self.signals.addTimeout(50, () => GLib.SOURCE_REMOVE);
    const i1 = self.signals.addIdle(() => GLib.SOURCE_CONTINUE);
    const t2 = self.signals.addTimeout(75, () => GLib.SOURCE_CONTINUE);
    assert.deepEqual([...self._sourceIds].sort((a, b) => a - b), [t1, i1, t2].sort((a, b) => a - b));

    self.signals.removeSource(t2);
    self.signals.removeSource(t2);
    assert.deepEqual(removed, [t2]);
    assert.equal(self._sourceIds.has(t2), false);

    self.signals.removeAllSources();
    assert.deepEqual(removed.sort((a, b) => a - b), [t1, i1, t2].sort((a, b) => a - b));
    assert.equal(self._sourceIds.size, 0);
  });
});

test('Signals: one-shot callbacks auto-untrack when they return SOURCE_REMOVE', () => {
  withFakeSources(({ callbacks, removed }) => {
    const self = makeSelf();
    const id = self.signals.addTimeout(10, () => GLib.SOURCE_REMOVE);
    assert.equal(self._sourceIds.has(id), true);
    assert.equal(callbacks.get(id)(), GLib.SOURCE_REMOVE);
    assert.equal(self._sourceIds.has(id), false);
    self.signals.removeSource(id);
    assert.deepEqual(removed, []);
  });
});

test('Signals: repeating callbacks stay tracked until removed', () => {
  withFakeSources(({ callbacks, removed }) => {
    const self = makeSelf();
    const id = self.signals.addTimeout(10, () => GLib.SOURCE_CONTINUE);
    assert.equal(callbacks.get(id)(), GLib.SOURCE_CONTINUE);
    assert.equal(self._sourceIds.has(id), true);
    self.signals.removeSource(id);
    assert.deepEqual(removed, [id]);
    assert.equal(self._sourceIds.size, 0);
  });
});
