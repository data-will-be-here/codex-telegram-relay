import { accessSync, chmodSync, closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { integer, object, string } from './types.js';

export interface Config {
  version: 1;
  ownerId: number;
  botId?: number;
  botSetup?: { version: 1; pending: boolean; pairingUpdateId?: number; retryAt?: number };
  roots: string[];
  codexBinary: string;
  /** Missing selection retains legacy pinned-path and missing-file recovery behavior. */
  codexSelection?: { mode: 'fixed' } | { mode: 'auto'; source?: 'managed' | 'path' };
  sessionScope?: 'all' | 'selected';
  ignoredThreadIds?: string[];
  outgoingFiles?: boolean;
  /** Existing enabled installations and their pre-upgrade file jobs share the absent grant until the first revocation. */
  outgoingFileGrant?: string;
  newSessions?: { enabled?: boolean; autoProjects?: boolean; projects: string[]; scratchRoot?: string };
}

/** Defaults are computed for legacy installations too; reading config never creates directories. */
export function newSessionDefaults(config: Config, home: string): NonNullable<Config['newSessions']> {
  config.newSessions ??= { enabled: true, autoProjects: true, projects: config.roots.slice(0, 100) };
  if (!config.newSessions.scratchRoot) {
    let root = join(dirname(resolve(home)), 'codex-telegram-conversations');
    for (let parent = root;;) {
      if (existsSync(join(parent, '.git'))) { root = join(homedir(), 'Codex', 'Conversations'); break; }
      const next = dirname(parent); if (next === parent) break; parent = next;
    }
    config.newSessions.scratchRoot = root;
  }
  return config.newSessions;
}

export function dataDirectory(): string {
  return resolve(process.env.CODEX_TELEGRAM_RELAY_HOME ??
    (process.platform === 'win32'
      ? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'codex-telegram-relay')
      : join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'codex-telegram-relay')));
}

export function privateDirectory(path: string): void {
  if (existsSync(path) && (!lstatSync(path).isDirectory() || lstatSync(path).isSymbolicLink())) {
    throw new Error('Relay data directory must be a real directory, not a link.');
  }
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

export function protectWindowsDirectory(path: string): void {
  if (process.platform !== 'win32') return;
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // Replace access rules, preserving audit policy. /grant:r alone replaces only our own entry.
  const script = `
$ErrorActionPreference = 'Stop'
$privateStage = 'identity'
try {
$privateSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$privateRoot = $env:CODEX_RELAY_PRIVATE_DIRECTORY
$privateStage = 'inventory'
$privateTargets = @($privateRoot)
foreach ($privateName in @('config.json','config.lock','bot.token','bot-setup.retry','state.sqlite','state.sqlite-wal','state.sqlite-shm','relay.lock')) {
  $privateFile = Join-Path $privateRoot $privateName
  if (Test-Path -LiteralPath $privateFile) { $privateTargets += $privateFile }
}
foreach ($privateCacheName in @('attachments','outgoing')) {
$privateCache = Join-Path $privateRoot $privateCacheName
if (Test-Path -LiteralPath $privateCache) {
  $privateCacheItem = Get-Item -LiteralPath $privateCache -Force
  if (($privateCacheItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -or !$privateCacheItem.PSIsContainer) { throw 'Invalid private cache' }
  $privateTargets += $privateCache
  $privateTargets += @(Get-ChildItem -LiteralPath $privateCache -Force | Where-Object { $_.Name -match '^(?:[a-f0-9-]{36}|[a-f0-9]{64})\\.[a-z0-9]{1,10}$' } | ForEach-Object { $_.FullName })
}
}
foreach ($privateTarget in $privateTargets) {
  $privateStage = 'read'
  $privateItem = Get-Item -LiteralPath $privateTarget -Force
  if ($privateItem.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Private paths must not be links' }
  $privateAcl = Get-Acl -LiteralPath $privateTarget
  $privateStage = 'rules'
  $privateAcl.SetAccessRuleProtection($true, $false)
  foreach ($privateOldRule in @($privateAcl.GetAccessRules($true, $false, [System.Security.Principal.SecurityIdentifier]))) { $privateAcl.RemoveAccessRuleSpecific($privateOldRule) }
  if ($privateItem.PSIsContainer) {
    $privateRule = New-Object System.Security.AccessControl.FileSystemAccessRule($privateSid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
  } else {
    $privateRule = New-Object System.Security.AccessControl.FileSystemAccessRule($privateSid, 'FullControl', 'Allow')
  }
  $privateStage = 'owner'
  if ($privateAcl.GetOwner([System.Security.Principal.SecurityIdentifier]) -ne $privateSid) { $privateAcl.SetOwner($privateSid) }
  $privateAcl.AddAccessRule($privateRule)
  $privateStage = 'write'
  if ($privateItem.PSIsContainer) { [IO.Directory]::SetAccessControl($privateTarget, $privateAcl) }
  else { [IO.File]::SetAccessControl($privateTarget, $privateAcl) }
  $privateStage = 'verify'
  $privateActual = Get-Acl -LiteralPath $privateTarget
  $privateRules = @($privateActual.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
  if (!$privateActual.AreAccessRulesProtected -or $privateRules.Count -ne 1 -or $privateRules[0].IdentityReference -ne $privateSid -or $privateRules[0].AccessControlType -ne 'Allow' -or $privateRules[0].FileSystemRights -ne 'FullControl') { throw 'Private ACL verification failed' }
}
} catch {
  $privateFailure = $_.Exception
  if ($privateFailure.InnerException) { $privateFailure = $privateFailure.InnerException }
  [Console]::Out.WriteLine('ACL_FAILURE/' + $privateStage + '/' + $privateFailure.GetType().Name + '/' + $privateFailure.HResult)
  exit 1
}
`;
  const env: NodeJS.ProcessEnv = { ...process.env, CODEX_RELAY_PRIVATE_DIRECTORY: path };
  // npm can inherit PS7 module paths that Windows PowerShell 5.1 cannot load.
  for (const key of Object.keys(env)) if (key.toUpperCase() === 'PSMODULEPATH') delete env[key];
  try { execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 30_000, env }); }
  catch (error) {
    const stdout = object(error).stdout;
    const code = Buffer.isBuffer(stdout) ? /ACL_FAILURE\/[a-z]+\/[A-Za-z][A-Za-z0-9]+\/-?\d+/u.exec(stdout.toString('utf8'))?.[0] : undefined;
    throw new Error(`Cannot protect private relay files on Windows${code ? ` (${code})` : ''}. Check directory ownership and access permissions.`);
  }
}

export function privateRead(path: string, maxBytes = 64 * 1024): string {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) throw new Error('Invalid private configuration file.');
  if (process.platform !== 'win32' && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.())) {
    throw new Error('Private configuration must belong to the current user and have mode 0600.');
  }
  return readFileSync(path, 'utf8');
}

/** Non-secret preferences: local file producers never need the bot credential. */
export function readConfig(home: string): Config {
  return parseConfig(home, privateRead(join(home, 'config.json')));
}

function parseConfig(home: string, text: string): Config {
  const raw = object(JSON.parse(text));
  if (raw.sessionScope !== undefined && raw.sessionScope !== 'all' && raw.sessionScope !== 'selected') throw new Error('Invalid session scope in configuration.');
  if (raw.version !== 1 || !Number.isSafeInteger(raw.ownerId) || Number(raw.ownerId) <= 0 ||
      !Array.isArray(raw.roots) || (raw.sessionScope !== 'all' && raw.roots.length === 0) || !raw.roots.every(x => typeof x === 'string' && isAbsolute(x))) {
    throw new Error('Invalid configuration; run setup again.');
  }
  if (raw.outgoingFiles !== undefined && typeof raw.outgoingFiles !== 'boolean') throw new Error('Invalid outgoing file setting.');
  const config: Config = { version: 1, ownerId: Number(raw.ownerId), roots: raw.roots as string[], codexBinary: string(raw.codexBinary) };
  if (raw.botId !== undefined) {
    const botId = integer(raw.botId);
    if (botId === undefined || botId <= 0) throw new Error('Invalid bot ID in configuration.');
    config.botId = botId;
  }
  if (raw.botSetup !== undefined) {
    const setup = object(raw.botSetup);
    if (config.botId === undefined || setup.version !== 1 || typeof setup.pending !== 'boolean') throw new Error('Invalid bot setup in configuration.');
    config.botSetup = { version: 1, pending: setup.pending };
    if (setup.pairingUpdateId !== undefined) {
      const id = integer(setup.pairingUpdateId);
      // The next polling offset must still be a safe integer.
      if (id === undefined || id < 0 || id >= Number.MAX_SAFE_INTEGER) throw new Error('Invalid bot pairing update ID.');
      config.botSetup.pairingUpdateId = id;
    }
    if (setup.retryAt !== undefined) {
      const retryAt = integer(setup.retryAt);
      if (retryAt === undefined || retryAt < 0) throw new Error('Invalid bot setup retry time.');
      config.botSetup.retryAt = retryAt;
    }
  }
  if (raw.codexSelection !== undefined) {
    const selection = object(raw.codexSelection);
    if (selection.mode === 'fixed' && selection.source === undefined) config.codexSelection = { mode: 'fixed' };
    else if (selection.mode === 'auto' && (selection.source === undefined || selection.source === 'managed' || selection.source === 'path')) {
      config.codexSelection = { mode: 'auto', ...(selection.source === undefined ? {} : { source: selection.source }) };
    } else throw new Error('Invalid Codex executable selection in configuration.');
  }
  if (raw.sessionScope === 'all' || raw.sessionScope === 'selected') config.sessionScope = raw.sessionScope;
  if (raw.outgoingFiles !== undefined) config.outgoingFiles = raw.outgoingFiles;
  if (raw.outgoingFileGrant !== undefined) {
    if (typeof raw.outgoingFileGrant !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(raw.outgoingFileGrant)) {
      throw new Error('Invalid outgoing file grant.');
    }
    config.outgoingFileGrant = raw.outgoingFileGrant;
  }
  if (raw.newSessions !== undefined) {
    const creation = object(raw.newSessions);
    if ((creation.enabled !== undefined && typeof creation.enabled !== 'boolean') ||
        (creation.autoProjects !== undefined && typeof creation.autoProjects !== 'boolean') || !Array.isArray(creation.projects) || creation.projects.length > 100 ||
        !creation.projects.every(path => typeof path === 'string' && isAbsolute(path)) ||
        (creation.scratchRoot !== undefined && (typeof creation.scratchRoot !== 'string' || !isAbsolute(creation.scratchRoot)))) {
      throw new Error('Invalid new-session configuration.');
    }
    config.newSessions = { ...(typeof creation.enabled === 'boolean' ? { enabled: creation.enabled } : {}), projects: [...new Set(creation.projects as string[])],
      ...(typeof creation.autoProjects === 'boolean' ? { autoProjects: creation.autoProjects } : {}),
      ...(typeof creation.scratchRoot === 'string' ? { scratchRoot: creation.scratchRoot } : {}) };
  }
  if (raw.ignoredThreadIds !== undefined) {
    if (!Array.isArray(raw.ignoredThreadIds) || raw.ignoredThreadIds.length > 1000 || !raw.ignoredThreadIds.every(id => typeof id === 'string' && id.length > 0 && id.length <= 128)) {
      throw new Error('Invalid ignored session list.');
    }
    config.ignoredThreadIds = [...new Set(raw.ignoredThreadIds as string[])];
  }
  newSessionDefaults(config, home);
  return config;
}

export function loadConfig(home: string, options: { codexBinary?: string; recoverBinary?: boolean; deferBinary?: boolean } = {}): { config: Config; token: string; binaryChanged: boolean } {
  const config = readConfig(home);
  const savedBinary = config.codexBinary;
  let binary: string = options.codexBinary ?? savedBinary;
  if (options.codexBinary !== undefined) config.codexSelection = { mode: 'fixed' };
  if (!options.deferBinary) {
    try { binary = config.codexSelection ? codexCandidates(config, options.codexBinary)[0]!.binary : validateBinary(options.codexBinary ?? savedBinary); }
    catch (error) {
      // An existing but invalid executable is a configuration/security error, not permission to replace it.
      if (config.codexSelection || !options.recoverBinary || options.codexBinary !== undefined || !missingNativeBinary(savedBinary)) throw error;
      try { binary = findCodex(); }
      catch { throw new Error('The saved Codex executable is missing and no replacement was found. Install/start Codex, or run start --codex-bin PATH. Bot pairing and topics are preserved.'); }
    }
  }
  config.codexBinary = binary;
  return { config, token: readBotToken(home), binaryChanged: binary !== savedBinary };
}

export function readBotToken(home: string): string {
  const token = privateRead(join(home, 'bot.token'), 4096).trim();
  if (!/^\d{5,16}:[A-Za-z0-9_-]{20,200}$/u.test(token)) throw new Error('Invalid bot token file.');
  return token;
}

function checkPrivateTarget(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Refusing to write a configuration link or special file.');
}

/** Separate from state.sqlite and relay.lock. A process exit releases SQLite's OS lock.
 * Keep operations synchronous and take this lock before any state transaction. */
export function withConfigLock<T>(home: string, operation: () => T): T {
  privateDirectory(home);
  const path = join(home, 'config.lock');
  try { closeSync(openSync(path, 'wx', 0o600)); }
  catch (error) { if (object(error).code !== 'EEXIST') throw error; }
  checkPrivateTarget(path);
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const lock = new DatabaseSync(path);
  try {
    lock.exec('PRAGMA busy_timeout=10000; BEGIN IMMEDIATE');
    return operation();
  } finally { lock.close(); }
}

function atomicWrite(home: string, name: string, value: string): void {
  const path = join(home, name);
  checkPrivateTarget(path);
  const temporary = join(home, `.${name}.${randomUUID()}.tmp`);
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try { writeFileSync(fd, value); fsyncSync(fd); } finally { closeSync(fd); }
    // Windows may briefly deny replacement while a different process reads the old file.
    // Never truncate or remove the original as a fallback.
    for (let attempt = 0; ; attempt++) {
      try { renameSync(temporary, path); break; }
      catch (error) {
        if (process.platform !== 'win32' || attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(string(object(error).code))) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * 2 ** attempt);
      }
    }
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* The original is still intact. */ }
    throw error;
  }
}

/** A 429 can arrive before an owner exists. Keep only the deadline, never the unpaired token. */
export function savePrePairingPause(home: string, retryAt: number): void {
  atomicWrite(home, 'bot-setup.retry', String(retryAt));
}

export function botSetupDeadline(home: string, config?: Config): number {
  if (config?.botSetup) return config.botSetup.retryAt ?? 0;
  const file = join(home, 'bot-setup.retry');
  if (!existsSync(file)) return 0;
  const saved = Number(privateRead(file, 32));
  if (!Number.isSafeInteger(saved) || saved < 0) throw new Error('Invalid bot setup retry time.');
  return saved;
}

function serializeConfig(home: string, config: Config | Record<string, unknown>): string {
  const text = JSON.stringify(config, null, 2) + '\n';
  if (Buffer.byteLength(text) > 64 * 1024) throw new Error('Configuration exceeds the 64 KiB limit.');
  parseConfig(home, text);
  return text;
}

/** Check before polling and again under config.lock. Never attach a new owner to old deliveries. */
export function assertFreshSetup(home: string): void {
  const directory = lstatSync(home, { throwIfNoEntry: false });
  if (!directory) return;
  if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error('Relay data directory must be a real directory, not a link.');
  const names = readdirSync(home).map(name => name.toLowerCase());
  if (names.includes('config.json')) throw new Error('Configuration already exists. Use projects add PATH for a project or stop the relay and run npm start -- bot configure to finish bot setup.');
  if (names.some(name => name === 'bot.token' || name.startsWith('state.sqlite'))) {
    throw new Error('Existing relay data found without its configuration. Restore the complete profile or choose a separate directory for setup.');
  }
}

/** Initial pairing only. A second setup must not replace a completed pairing. */
export function saveConfig(home: string, config: Config, token?: string): void {
  withConfigLock(home, () => {
    checkPrivateTarget(join(home, 'config.json'));
    assertFreshSetup(home);
    checkPrivateTarget(join(home, 'bot.token'));
    protectWindowsDirectory(home);
    const text = serializeConfig(home, config);
    if (token !== undefined) atomicWrite(home, 'bot.token', token + '\n');
    atomicWrite(home, 'config.json', text);
  });
}

/** Apply one local change to the latest preferences without replacing pairing data. */
export function updateConfig(home: string, mutate: (current: Config) => void): Config {
  return withConfigLock(home, () => {
    checkPrivateTarget(join(home, 'config.json'));
    checkPrivateTarget(join(home, 'bot.token'));
    protectWindowsDirectory(home);
    const text = privateRead(join(home, 'config.json'));
    const before = parseConfig(home, text);
    const current = structuredClone(before);
    mutate(current);
    if (before.ownerId !== current.ownerId) throw new Error('Local preferences cannot change the paired owner.');
    if (before.botId !== undefined && before.botId !== current.botId) throw new Error('Local preferences cannot change the paired bot.');
    // Keep unknown fields and leave computed defaults implicit until that setting actually changes.
    const stored = object(JSON.parse(text));
    const keys = new Set([...Object.keys(before), ...Object.keys(current)] as (keyof Config)[]);
    for (const key of keys) if (!isDeepStrictEqual(before[key], current[key])) stored[key] = current[key];
    atomicWrite(home, 'config.json', serializeConfig(home, stored));
    return current;
  });
}

export type DirectoryAccess = 'allowed' | 'unavailable' | 'denied';

function containsDirectory(root: string, cwd: string): boolean {
  const diff = relative(root, cwd);
  return diff === '' || (!isAbsolute(diff) && diff !== '..' && !diff.startsWith(`..${sep}`));
}

/** A lexical match can justify waiting for a mount to return, never sending. */
export function sessionDirectoryAccess(cwd: string, config: Pick<Config, 'roots' | 'sessionScope' | 'newSessions'>, ownedScratch = false): DirectoryAccess {
  if (!isAbsolute(cwd)) return 'denied';
  const scratch = ownedScratch && config.newSessions?.scratchRoot;
  const roots = scratch ? [...config.roots, scratch] : config.roots;
  let candidate: string;
  try {
    candidate = realpathSync(cwd);
    if (!statSync(candidate).isDirectory()) return 'denied';
  } catch {
    return config.sessionScope === 'all' || roots.some(root => containsDirectory(root, cwd)) ? 'unavailable' : 'denied';
  }
  if (config.sessionScope === 'all') return 'allowed';
  let unavailable = false;
  for (const root of roots) {
    try {
      const current = realpathSync(root);
      // Setup and projects add store canonical paths. A redirected root must not extend consent.
      if (relative(root, current) === '' && containsDirectory(current, candidate)) return 'allowed';
    } catch {
      if (containsDirectory(root, candidate)) unavailable = true;
    }
  }
  return unavailable ? 'unavailable' : 'denied';
}

export function allowedDirectory(cwd: string, roots: readonly string[]): boolean {
  return sessionDirectoryAccess(cwd, { roots: [...roots] }) === 'allowed';
}

/** Automatic mode authorizes interactive session directories, without altering native execution policy. */
export function allowedSessionDirectory(cwd: string, config: Pick<Config, 'roots' | 'sessionScope' | 'newSessions'>, ownedScratch = false): boolean {
  return sessionDirectoryAccess(cwd, config, ownedScratch) === 'allowed';
}

function packageBinaries(root: string): string[] {
  const cpu = process.arch === 'arm64' ? 'aarch64' : process.arch === 'x64' ? 'x86_64' : '';
  const suffix = process.platform === 'win32' ? 'pc-windows-msvc' : process.platform === 'darwin' ? 'apple-darwin' : process.platform === 'linux' ? 'unknown-linux-musl' : '';
  if (!cpu || !suffix) return [];
  const triple = `${cpu}-${suffix}`;
  const roots = [join(root, 'vendor')];
  try {
    const manifest = createRequire(join(root, 'package.json')).resolve(`@openai/codex-${process.platform}-${process.arch}/package.json`);
    roots.unshift(join(dirname(manifest), 'vendor'));
  } catch { /* Older Codex packages bundled vendor files directly. */ }
  const binary = process.platform === 'win32' ? 'codex.exe' : 'codex';
  return roots.flatMap(vendor => [join(vendor, triple, 'bin', binary), join(vendor, triple, 'codex', binary)]);
}

function nativeBinary(path: string): string {
  const target = realpathSync(path);
  if (!statSync(target).isFile() || (process.platform === 'win32' && !target.toLowerCase().endsWith('.exe'))) throw new Error('Not a native executable.');
  if (process.platform !== 'win32') accessSync(target, constants.X_OK);
  const descriptor = openSync(target, 'r'); const header = Buffer.alloc(4);
  try { if (readSync(descriptor, header, 0, 4, 0) !== 4) throw new Error('Missing native executable header.'); }
  finally { closeSync(descriptor); }
  const magic = header.toString('hex');
  const valid = process.platform === 'win32' ? magic.startsWith('4d5a') : process.platform === 'darwin'
    ? ['feedface', 'cefaedfe', 'feedfacf', 'cffaedfe', 'cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca'].includes(magic)
    : magic === '7f454c46';
  if (!valid) throw new Error('A native executable is required; script wrappers are not supported.');
  return target;
}

export function validateBinary(path: string): string {
  if (!isAbsolute(path) || (process.platform === 'win32' && !path.toLowerCase().endsWith('.exe'))) throw new Error('Codex must be an absolute native executable path (.exe on Windows); batch/shell wrappers are not supported.');
  try {
    const target = realpathSync(path);
    if (process.platform !== 'win32' && basename(target) === 'codex.js' && basename(dirname(target)) === 'bin') {
      const root = dirname(dirname(target));
      if (object(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))).name === '@openai/codex') {
        for (const binary of packageBinaries(root)) { try { return nativeBinary(binary); } catch { /* Try the next supported package layout. */ } }
      }
    }
    return nativeBinary(target);
  } catch { throw new Error('Cannot locate a runnable native Codex executable. Check its installation or pass --codex-bin PATH.'); }
}

export interface CodexCandidate { binary: string; source: 'fixed' | 'managed' | 'path' | 'previous'; }

function missingNativeBinary(path: string): boolean {
  return isAbsolute(path) && !existsSync(path) && (process.platform !== 'win32' || path.toLowerCase().endsWith('.exe'));
}

function discoveredCodexCandidates(): CodexCandidate[] {
  const name = process.platform === 'win32' ? 'codex.exe' : 'codex';
  const candidates: CodexCandidate[] = [{ binary: join(resolve(process.env.CODEX_HOME ?? join(homedir(), '.codex')),
    'packages', 'app-server-daemon', 'current', 'bin', name), source: 'managed' }];
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    candidates.push({ binary: join(dir, name), source: 'path' });
    if (process.platform === 'win32') {
      candidates.push(...packageBinaries(join(dir, 'node_modules', '@openai', 'codex')).map(binary => ({ binary, source: 'path' as const })));
    }
  }
  return candidates;
}

/** Resolve anew at each connection attempt; this function never launches or saves a candidate. */
export function codexCandidates(config: Pick<Config, 'codexBinary' | 'codexSelection'>, override?: string): CodexCandidate[] {
  if (override !== undefined) return [{ binary: validateBinary(override), source: 'fixed' }];
  if (config.codexSelection?.mode !== 'auto') {
    try { return [{ binary: validateBinary(config.codexBinary), source: 'fixed' }]; }
    catch (error) {
      if (config.codexSelection?.mode === 'fixed' || !missingNativeBinary(config.codexBinary)) throw error;
    }
  }
  const raw = discoveredCodexCandidates();
  if (config.codexSelection?.mode === 'auto' && config.codexBinary) raw.push({ binary: config.codexBinary, source: 'previous' });
  const seen = new Set<string>(); const candidates: CodexCandidate[] = [];
  for (const candidate of raw) {
    try {
      const binary = validateBinary(candidate.binary); const key = process.platform === 'win32' ? binary.toLowerCase() : binary;
      if (!seen.has(key)) { seen.add(key); candidates.push({ binary, source: candidate.source }); }
    } catch { /* Automatic discovery may skip an unavailable/invalid installation; fixed paths never do. */ }
  }
  if (candidates.length) return candidates;
  throw new Error('Native Codex executable not found. Install Codex CLI, start a normal session, then run setup with --codex-bin PATH.');
}

export function findCodex(): string { return codexCandidates({ codexBinary: '', codexSelection: { mode: 'auto' } })[0]!.binary; }

export function configExists(home: string): boolean {
  return existsSync(join(home, 'config.json'));
}

export function ensureParent(path: string): void { privateDirectory(dirname(path)); }
