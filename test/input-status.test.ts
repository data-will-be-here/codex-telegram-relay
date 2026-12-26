import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Bridge } from '../src/bridge.js';
import { RpcError } from '../src/codex.js';
import { State } from '../src/state.js';
import { object } from '../src/types.js';
import { fixture, message, messageBody } from './helpers.js';

for (const stage of ['read', 'turns', 'attachment', 'reply journal', 'dispatch journal']) test(`a failure in ${stage} before dispatch is never an uncertain instruction`, async () => {
  const f = await fixture();
  try {
    const update = message(12);
    const timeout = async (): Promise<never> => { throw new RpcError('Synthetic timeout with private context', true); };
    if (stage === 'turns') {
      f.codex.sessions[0]!.status = 'active';
      f.codex.turns = timeout;
    } else if (stage === 'reply journal') {
      f.state.awaitReply = () => { throw new Error('Synthetic local storage failure'); };
    } else if (stage === 'dispatch journal') {
      f.state.beginInputWrite = () => { throw new Error('Synthetic local storage failure'); };
    } else {
      f.codex.read = timeout;
      if (stage === 'attachment') {
        delete object(update.message).text;
        object(update.message).document = { file_id: 'sample', file_name: 'example.txt' };
      }
    }
    await f.bridge.update(update); await f.bridge.update(update); await f.drain();
    assert.equal(f.state.inputStatus(12), 'not_sent');
    assert.equal(f.state.uncertainCount(), 0);
    assert.equal(f.state.offset(), 13);
    assert.equal(f.codex.writes.length, 0);
    assert.equal(f.state.reply('thread-a'), undefined);
    assert.equal(f.telegram.calls.some(c => c.method === 'setMessageReaction'), false);
    assert.equal(f.telegram.sent().length, 1);
    const notice = messageBody(f.telegram.sent()[0]!);
    assert.match(notice, /No instruction was sent/u);
    assert.doesNotMatch(notice, /Synthetic|uncertain|Do not resend/u);
  } finally { f.close(); }
});

test('a failed readiness check leaves a typed host answer available for an explicit retry', async () => {
  const f = await fixture();
  try {
    Object.assign(f.codex, { asyncQuestions: async () => [{ callId: 'retry', turnId: 'turn', questions: [{ title: 'Choose', options: ['A'] }] }] });
    await f.bridge.discover(); await f.drain();
    f.codex.sessions[0]!.status = 'active';
    f.codex.turns = async () => { throw new RpcError('Synthetic timeout', true); };
    await f.bridge.update(message(12, 101, 'A'));
    assert.equal(f.state.inputStatus(12), 'not_sent');
    assert.equal(f.state.asyncAnswered('thread-a', 'retry'), false);
    assert.equal(f.codex.writes.length, 0);

    f.codex.sessions[0]!.status = 'idle';
    await f.bridge.update(message(13, 101, 'B'));
    assert.equal(f.state.asyncAnswered('thread-a', 'retry'), true);
    assert.equal(f.codex.writes.length, 1);
    assert.equal(f.codex.writes[0]!.params.text, 'Question: Choose\nAnswer: B');
  } finally { f.close(); }
});

test('an unready native session is a preflight failure, with a clear no-send notice', async () => {
  const f = await fixture();
  try {
    f.codex.sessions[0]!.status = 'active';
    await f.bridge.update(message(12)); await f.drain();
    assert.equal(f.state.inputStatus(12), 'not_sent');
    assert.equal(f.codex.writes.length, 0);
    assert.match(messageBody(f.telegram.sent()[0]!), /No instruction was sent/u);
  } finally { f.close(); }
});

for (const outcome of ['rejected', 'uncertain']) test(`a ${outcome} native write retains its receipt and never replays after restart`, async () => {
  const f = await fixture();
  try {
    const update = message(12);
    const start = f.codex.start.bind(f.codex);
    let statusAtWrite;
    f.codex.start = async (...args) => {
      statusAtWrite = f.state.inputStatus(12);
      await start(...args);
      throw new RpcError(`Synthetic native error in ${f.projectA} for private input`, outcome === 'uncertain');
    };
    if (outcome === 'uncertain') await assert.rejects(f.bridge.update(update), RpcError);
    else await f.bridge.update(update);
    await f.bridge.update(update); await f.drain();
    assert.equal(statusAtWrite, 'dispatching');
    assert.equal(f.state.inputStatus(12), outcome);
    assert.equal(f.state.uncertainCount(), outcome === 'uncertain' ? 1 : 0);
    assert.equal(f.telegram.calls.some(c => c.method === 'setMessageReaction'), false);
    assert.equal(f.telegram.sent().length, 1);
    const notice = messageBody(f.telegram.sent()[0]!);
    assert.match(notice, outcome === 'uncertain' ? /Do not resend/u : /No instruction was accepted/u);
    assert.doesNotMatch(notice, /Synthetic|project-a|private input/u);

    f.bridge.close(); f.state.close();
    const reopened = new State(f.state.home);
    const bridge = new Bridge(f.bridge.config, reopened, f.codex, f.telegram);
    try {
      await bridge.discover(); await bridge.update(update);
      assert.equal(reopened.inputStatus(12), outcome);
      assert.equal(f.codex.writes.length, 1);
    } finally { bridge.close(); reopened.close(); }
  } finally { f.close(); }
});

for (const stage of ['receipt', 'turn tracking']) test(`a ${stage} failure after native acknowledgement preserves acceptance`, async () => {
  const f = await fixture();
  try {
    const update = message(12);
    const start = f.codex.start.bind(f.codex);
    f.codex.start = async (...args) => { await start(...args); return { turn: { id: 'accepted' } }; };
    let fault = false;
    if (stage === 'receipt') {
      const finish = f.state.finish.bind(f.state);
      f.state.finish = (id, status) => {
        if (status === 'done' && !fault) { fault = true; throw new Error('Synthetic local failure'); }
        finish(id, status);
      };
    } else {
      f.state.replyTurn = () => { fault = true; throw new Error('Synthetic local failure'); };
    }
    await f.bridge.update(update); await f.bridge.update(update); await f.drain();
    assert.ok(fault);
    assert.equal(f.state.inputStatus(12), 'done');
    assert.equal(f.state.uncertainCount(), 0);
    assert.equal(f.codex.writes.length, 1);
    assert.equal(f.telegram.calls.filter(c => c.method === 'setMessageReaction').length, 1);
    assert.equal(f.telegram.sent().length, 1);
    assert.match(messageBody(f.telegram.sent()[0]!), /Codex accepted your instruction/u);
  } finally { f.close(); }
});
