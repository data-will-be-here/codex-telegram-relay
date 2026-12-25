import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, message } from './helpers.js';

for (const status of ['idle', 'active']) for (const change of ['detach', 'reattach', 'missing topic']) {
  test(`an input waiting on an ${status} snapshot cannot dispatch after ${change}`, async () => {
    const f = await fixture();
    try {
      const session = f.codex.sessions[0]!;
      session.status = status;
      if (status === 'active') f.codex.histories.set(session.id, [{ id: 'ongoing', status: 'inProgress', items: [] }]);
      const read = f.codex.read.bind(f.codex);
      f.codex.read = async id => {
        const snapshot = await read(id);
        f.codex.read = read;
        if (change === 'missing topic') f.state.missingTopic(f.state.binding(id)!);
        else {
          f.codex.sessions = f.codex.sessions.filter(s => s.id !== id);
          await f.bridge.discover();
          if (change === 'reattach') { f.codex.sessions.push(session); await f.bridge.discover(); }
        }
        return snapshot;
      };
      await f.bridge.update(message(1));
      assert.equal(f.codex.writes.length, 0);
      assert.equal(f.state.reply(session.id), undefined);
      if (change === 'reattach') {
        await f.bridge.update(message(2));
        assert.deepEqual(f.codex.writes.map(w => w.method), [status === 'idle' ? 'start' : 'steer']);
      }
    } finally { f.close(); }
  });
}
