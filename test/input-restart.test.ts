import { test } from 'node:test';
import assert from 'node:assert/strict';
import { State } from '../src/state.js';
import { temporary } from './helpers.js';

test('restart distinguishes a preflight interruption from a possible write and never replays either', () => {
  const temp = temporary();
  let state = new State(temp.dir);
  try {
    assert.ok(state.admit(7, 101, true));
    state.awaitReply('thread-a', 7, null);
    assert.ok(state.admit(8, 102, true));
    state.beginInputWrite(8);
    assert.throws(() => state.beginInputWrite(8));
    state.close(); state = new State(temp.dir);
    assert.equal(state.inputStatus(7), 'not_sent');
    assert.equal(state.reply('thread-a'), undefined);
    assert.equal(state.inputStatus(8), 'uncertain');
    assert.equal(state.uncertainCount(), 1);
    assert.equal(state.admit(7, 101, true), false);
    assert.equal(state.admit(8, 102, true), false);
    assert.throws(() => state.beginInputWrite(7));
    assert.throws(() => state.beginInputWrite(8));
  } finally { state.close(); temp.close(); }
});
