/**
 * Secret value file storage for `hwip_ask(secret: true)` (protocol `secret-ask.md`).
 *
 * Each received secret is written once to `~/.hwip/secrets/<eventId>` (dir 0700,
 * file 0600, O_CREAT | O_EXCL | O_NOFOLLOW, raw UTF-8 bytes with no trailing
 * newline). Errors never include the secret value, raw exception messages, or
 * an underlying `cause`.
 */

import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { EVENT_ID_SHAPE } from './api-client.js';

/** Secret files expire 24 hours after creation (protocol `secret-ask.md`). */
export const SECRET_FILE_TTL_MS = 24 * 60 * 60 * 1000;

/** Directory holding one-off secret answer files (`~/.hwip/secrets`). */
export const secretsDir = (home: string = homedir()): string =>
  join(home, '.hwip', 'secrets');

export type WriteSecretResult =
  | { ok: true; path: string }
  | { ok: false; code: string; message: string };

export type SecretFileFs = Pick<
  typeof import('node:fs'),
  'lstatSync' | 'mkdirSync' | 'chmodSync' | 'openSync' | 'fstatSync' | 'fchmodSync' | 'writeSync' | 'closeSync' | 'unlinkSync'
>;

export type SecretSweepFs = Pick<
  typeof import('node:fs'),
  'lstatSync' | 'readdirSync' | 'unlinkSync'
>;

export interface WriteSecretOptions {
  dir?: string;
  io?: SecretFileFs;
  env?: { platform?: NodeJS.Platform; getuid?: () => number };
}

export interface SweepSecretOptions {
  dir?: string;
  now?: number;
  ttlMs?: number;
  io?: SecretSweepFs;
  env?: { platform?: NodeJS.Platform; getuid?: () => number };
}

const DEFAULT_WRITE_FS: SecretFileFs = {
  lstatSync,
  mkdirSync,
  chmodSync,
  openSync,
  fstatSync,
  fchmodSync,
  writeSync,
  closeSync,
  unlinkSync,
};

const DEFAULT_SWEEP_FS: SecretSweepFs = {
  lstatSync,
  readdirSync,
  unlinkSync,
};

const ERRNO_CODE_SHAPE = /^[A-Z0-9_]{1,32}$/;

const safeErrnoCode = (err: unknown): string => {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && ERRNO_CODE_SHAPE.test(code)) return code;
  }
  return 'EIO';
};

const checkParentDir = (
  dir: string,
  io: Pick<SecretFileFs, 'lstatSync'>,
): { ok: true } | { ok: false; code: string; message: string } => {
  // Check immediate parent before touching `dir` so a symlinked ~/.hwip is refused
  // even when its target already contains a `secrets` subdirectory.
  try {
    const parent = io.lstatSync(dirname(dir));
    if (parent.isSymbolicLink()) {
      return { ok: false, code: 'ELOOP', message: 'refused to write secret file: parent directory is a symlink' };
    }
    if (!parent.isDirectory()) {
      return { ok: false, code: 'ENOTDIR', message: 'refused to write secret file: parent path is not a directory' };
    }
  } catch (parentErr) {
    if (safeErrnoCode(parentErr) !== 'ENOENT') {
      const pCode = safeErrnoCode(parentErr);
      return { ok: false, code: pCode, message: `could not inspect secrets parent directory (${pCode})` };
    }
  }
  return { ok: true };
};

const ensurePrivateDir = (
  dir: string,
  io: SecretFileFs,
  isPosix: boolean,
  myUid: number | undefined,
): { ok: true } | { ok: false; code: string; message: string } => {
  const parentCheck = checkParentDir(dir, io);
  if (!parentCheck.ok) return parentCheck;

  let existed = false;
  try {
    const st = io.lstatSync(dir);
    existed = true;
    if (st.isSymbolicLink()) {
      return { ok: false, code: 'ELOOP', message: 'refused to write secret file: secrets directory is a symlink' };
    }
    if (!st.isDirectory()) {
      return { ok: false, code: 'ENOTDIR', message: 'refused to write secret file: secrets path is not a directory' };
    }
    if (isPosix && myUid !== undefined && st.uid !== myUid && myUid !== 0) {
      return { ok: false, code: 'EACCES', message: 'refused to write secret file: secrets directory is owned by another user' };
    }
    if (isPosix && (st.mode & 0o077) !== 0) {
      io.chmodSync(dir, 0o700);
      const after = io.lstatSync(dir);
      if (after.isSymbolicLink() || !after.isDirectory() || (after.mode & 0o077) !== 0) {
        return { ok: false, code: 'EACCES', message: 'refused to write secret file: secrets directory permissions are not private' };
      }
    }
  } catch (err) {
    if (existed) {
      const code = safeErrnoCode(err);
      return { ok: false, code, message: `could not secure secrets directory (${code})` };
    }
    const code = safeErrnoCode(err);
    if (code !== 'ENOENT') {
      return { ok: false, code, message: `could not inspect secrets directory (${code})` };
    }
    try {
      io.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (isPosix) io.chmodSync(dir, 0o700);
      const created = io.lstatSync(dir);
      if (created.isSymbolicLink() || !created.isDirectory()) {
        return { ok: false, code: 'ELOOP', message: 'refused to write secret file: secrets directory is not a private directory' };
      }
      if (isPosix && myUid !== undefined && created.uid !== myUid && myUid !== 0) {
        return { ok: false, code: 'EACCES', message: 'refused to write secret file: secrets directory is owned by another user' };
      }
      if (isPosix && (created.mode & 0o077) !== 0) {
        return { ok: false, code: 'EACCES', message: 'refused to write secret file: secrets directory permissions are not private' };
      }
    } catch (mkErr) {
      const mkCode = safeErrnoCode(mkErr);
      return { ok: false, code: mkCode, message: `could not create secrets directory (${mkCode})` };
    }
  }
  return { ok: true };
};

/**
 * Write a secret value to `<dir>/<eventId>` (default `~/.hwip/secrets/<eventId>`).
 * Never appends a newline, never overwrites an existing file, never follows symlinks,
 * and never includes the value or raw exception details in any failure result.
 */
export const writeSecretFile = (
  eventId: string,
  value: string,
  options: WriteSecretOptions = {},
): WriteSecretResult => {
  if (typeof eventId !== 'string' || !EVENT_ID_SHAPE.test(eventId)) {
    return { ok: false, code: 'INVALID_EVENT_ID', message: 'refused to write secret file: invalid event id' };
  }
  if (typeof value !== 'string' || value.length === 0) {
    return { ok: false, code: 'INVALID_SECRET', message: 'refused to write secret file: empty secret value' };
  }

  const io = options.io ?? DEFAULT_WRITE_FS;
  const dir = options.dir ?? secretsDir();
  const platform = options.env?.platform ?? process.platform;
  const getuid = options.env?.getuid ?? process.getuid;
  const isPosix = platform !== 'win32' && typeof getuid === 'function';
  const myUid = isPosix ? getuid() : undefined;

  const dirCheck = ensurePrivateDir(dir, io, isPosix, myUid);
  if (!dirCheck.ok) return dirCheck;

  const targetPath = join(dir, eventId);
  const openFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  let created = false;
  try {
    fd = io.openSync(targetPath, openFlags, 0o600);
    created = true;
    if (isPosix) {
      const st = io.fstatSync(fd);
      if (!st.isFile()) {
        throw Object.assign(new Error('not-file'), { code: 'EINVAL' });
      }
      if ((st.mode & 0o077) !== 0) {
        io.fchmodSync(fd, 0o600);
        const after = io.fstatSync(fd);
        if ((after.mode & 0o077) !== 0) {
          throw Object.assign(new Error('bad-mode'), { code: 'EACCES' });
        }
      }
    }
    const bytes = Buffer.from(value, 'utf8');
    let offset = 0;
    while (offset < bytes.length) {
      const written = io.writeSync(fd, bytes, offset, bytes.length - offset);
      if (written <= 0) throw Object.assign(new Error('short-write'), { code: 'EIO' });
      offset += written;
    }
    return { ok: true, path: targetPath };
  } catch (err) {
    const code = safeErrnoCode(err);
    if (fd !== undefined) {
      try { io.closeSync(fd); } catch { /* ignore */ }
      fd = undefined;
    }
    if (created) {
      try { io.unlinkSync(targetPath); } catch { /* best-effort cleanup */ }
    }
    return { ok: false, code, message: `could not write secret file (${code})` };
  } finally {
    if (fd !== undefined) {
      try { io.closeSync(fd); } catch { /* ignore */ }
    }
  }
};

/**
 * Best-effort removal of expired secret files (`mtimeMs` older than `ttlMs`,
 * default 24 hours). Never follows symlinks, never deletes subdirectories or
 * non-eventId entries, and never throws.
 */
export const sweepExpiredSecrets = (options: SweepSecretOptions = {}): number => {
  const io = options.io ?? DEFAULT_SWEEP_FS;
  const dir = options.dir ?? secretsDir();
  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? SECRET_FILE_TTL_MS;
  const platform = options.env?.platform ?? process.platform;
  const getuid = options.env?.getuid ?? process.getuid;
  const isPosix = platform !== 'win32' && typeof getuid === 'function';

  let removed = 0;
  try {
    if (!checkParentDir(dir, io).ok) return 0;
    const dirStat = io.lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return 0;
    if (isPosix) {
      const myUid = getuid();
      if (dirStat.uid !== myUid && myUid !== 0) return 0;
    }
    const entries = io.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!EVENT_ID_SHAPE.test(entry.name)) continue;
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      const entryPath = join(dir, entry.name);
      try {
        const st = io.lstatSync(entryPath);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        if (now - st.mtimeMs >= ttlMs) {
          io.unlinkSync(entryPath);
          removed += 1;
        }
      } catch {
        // Best-effort: skip files removed concurrently or unreadable.
      }
    }
  } catch {
    // Missing directory or unreadable: best-effort no-op.
  }
  return removed;
};
