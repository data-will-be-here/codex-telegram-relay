import { closeSync, existsSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { withConfigLock } from './config.js';
import { object } from './types.js';

/** Configuration also needs the worker's exclusive lock, without opening or migrating the queue. */
export function acquireRelayLock(home: string): () => void {
  // Serialize stale-lock replacement. Release SQLite before waiting on any remote call.
  return withConfigLock(home, () => claim(home));
}

function claim(home: string): () => void {
  const path = join(home, 'relay.lock');
  const value = `${process.pid}:${randomUUID()}`;
  if (existsSync(path)) {
    if (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()) throw new Error('Invalid relay lock.');
    const old = readFileSync(path, 'utf8');
    const pid = Number(old.split(':')[0]);
    let alive = true;
    try { if (Number.isSafeInteger(pid) && pid > 0) process.kill(pid, 0); else throw new Error('Invalid lock PID.'); }
    catch (error) { if (object(error).code === 'ESRCH') alive = false; }
    if (alive) throw new Error('Another relay may already be running. Stop it before starting a second consumer.');
    if (readFileSync(path, 'utf8') !== old) throw new Error('Relay lock changed; try again.');
    unlinkSync(path);
  }
  const fd = openSync(path, 'wx', 0o600);
  try {
    try { writeFileSync(fd, value); } finally { closeSync(fd); }
  } catch (error) {
    unlinkSync(path);
    throw error;
  }
  return () => { if (existsSync(path) && readFileSync(path, 'utf8') === value) unlinkSync(path); };
}
