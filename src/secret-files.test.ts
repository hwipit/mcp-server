import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SECRET_FILE_TTL_MS, secretsDir, sweepExpiredSecrets, writeSecretFile } from './secret-files.js';

const CANARY = 'example-canary-file-value-never-log';

let TMP: string;
let dir: string;

beforeEach(() => {
  TMP = mkdtempSync(join(tmpdir(), 'hwip-secret-files-'));
  dir = join(TMP, '.hwip', 'secrets');
});

afterEach(() => {
  rmSync(TMP, { recursive: true, force: true });
});

describe('secretsDir', () => {
  it('resolves ~/.hwip/secrets under the given home', () => {
    expect(secretsDir(TMP)).toBe(join(TMP, '.hwip', 'secrets'));
  });
});

describe('writeSecretFile', () => {
  it('creates 0700 directory and 0600 file with raw UTF-8 bytes and no trailing newline', () => {
    const raw = '  ' + CANARY + '\nline 2\r\n비밀값 🔑  ';
    const res = writeSecretFile('hevt_01JTESTSECRET0001', raw, { dir });
    expect(res).toEqual({ ok: true, path: join(dir, 'hevt_01JTESTSECRET0001') });
    if (!res.ok) return;

    expect(readFileSync(res.path, 'utf8')).toBe(raw);
    expect(readFileSync(res.path).equals(Buffer.from(raw, 'utf8'))).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(res.path).mode & 0o777).toBe(0o600);
    }
  });

  it('tightens an overly permissive existing secrets directory to 0700', () => {
    if (process.platform === 'win32') return;
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    chmodSync(dir, 0o755);
    const res = writeSecretFile('hevt_01JTESTSECRET0002', CANARY, { dir });
    expect(res.ok).toBe(true);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it.each([
    ['empty', ''],
    ['parent traversal', '../escape'],
    ['nested path', 'a/b'],
    ['dot', '.'],
    ['dotdot', '..'],
    ['whitespace', 'hevt 123'],
    ['backslash', 'a\\b'],
    ['over 128 chars', 'a'.repeat(129)],
  ])('refuses invalid eventId (%s) without touching disk or leaking the secret', (_name, badId) => {
    const res = writeSecretFile(badId, CANARY, { dir });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('INVALID_EVENT_ID');
    expect(JSON.stringify(res)).not.toContain(CANARY);
    expect(existsSync(dir)).toBe(false);
  });

  it('refuses an empty secret value without creating a file', () => {
    const res = writeSecretFile('hevt_01JTESTSECRET0003', '', { dir });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('INVALID_SECRET');
    expect(existsSync(join(dir, 'hevt_01JTESTSECRET0003'))).toBe(false);
  });

  it('refuses to overwrite an existing secret file (wx / EEXIST) and never leaks the new value', () => {
    const first = writeSecretFile('hevt_01JTESTSECRET0004', 'original-secret', { dir });
    expect(first.ok).toBe(true);

    const second = writeSecretFile('hevt_01JTESTSECRET0004', CANARY, { dir });
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.code).toBe('EEXIST');
    expect(JSON.stringify(second)).not.toContain(CANARY);
    expect(readFileSync(join(dir, 'hevt_01JTESTSECRET0004'), 'utf8')).toBe('original-secret');
  });

  it('refuses symlinked secrets directory, symlinked parent, and symlinked target file', () => {
    // Symlinked secrets directory
    const realTarget = join(TMP, 'real-target');
    mkdirSync(realTarget, { recursive: true });
    mkdirSync(join(TMP, '.hwip'), { recursive: true });
    symlinkSync(realTarget, dir);

    const symDir = writeSecretFile('hevt_01JTESTSECRET0005', CANARY, { dir });
    expect(symDir.ok).toBe(false);
    if (!symDir.ok) {
      expect(symDir.code).toBe('ELOOP');
      expect(JSON.stringify(symDir)).not.toContain(CANARY);
    }
    expect(existsSync(join(realTarget, 'hevt_01JTESTSECRET0005'))).toBe(false);

    // Symlinked parent (~/.hwip), both when secrets subdir does not exist and when it already exists
    const symParentHome = join(TMP, 'sym-parent');
    mkdirSync(symParentHome, { recursive: true });
    symlinkSync(realTarget, join(symParentHome, '.hwip'));
    const symParentRes = writeSecretFile('hevt_01JTESTSECRET0006', CANARY, { dir: join(symParentHome, '.hwip', 'secrets') });
    expect(symParentRes.ok).toBe(false);
    if (!symParentRes.ok) {
      expect(symParentRes.code).toBe('ELOOP');
      expect(JSON.stringify(symParentRes)).not.toContain(CANARY);
    }

    mkdirSync(join(realTarget, 'secrets'), { recursive: true, mode: 0o700 });
    const symParentExistingRes = writeSecretFile('hevt_01JTESTSECRET0006B', CANARY, { dir: join(symParentHome, '.hwip', 'secrets') });
    expect(symParentExistingRes.ok).toBe(false);
    if (!symParentExistingRes.ok) {
      expect(symParentExistingRes.code).toBe('ELOOP');
      expect(JSON.stringify(symParentExistingRes)).not.toContain(CANARY);
    }
    expect(existsSync(join(realTarget, 'secrets', 'hevt_01JTESTSECRET0006B'))).toBe(false);

    // Dangling and live symlinks at target file path
    const realDir = join(TMP, 'real-secrets');
    mkdirSync(realDir, { recursive: true, mode: 0o700 });
    const outsideFile = join(TMP, 'outside.txt');
    writeFileSync(outsideFile, 'keep-me');
    symlinkSync(outsideFile, join(realDir, 'hevt_live_symlink'));
    symlinkSync(join(TMP, 'nonexistent-outside.txt'), join(realDir, 'hevt_dangling_symlink'));

    const liveRes = writeSecretFile('hevt_live_symlink', CANARY, { dir: realDir });
    expect(liveRes.ok).toBe(false);
    expect(readFileSync(outsideFile, 'utf8')).toBe('keep-me');

    const danglingRes = writeSecretFile('hevt_dangling_symlink', CANARY, { dir: realDir });
    expect(danglingRes.ok).toBe(false);
    expect(existsSync(join(TMP, 'nonexistent-outside.txt'))).toBe(false);
  });

  it('cleans up partial file and redacts value, error message, and cause on write failure', () => {
    const stderrSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const stdoutSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const unlinked: string[] = [];
    const res = writeSecretFile('hevt_01JTESTSECRET0007', CANARY, {
      dir,
      io: {
        lstatSync,
        mkdirSync,
        chmodSync,
        openSync: () => 99,
        fstatSync: () => ({ isFile: () => true, mode: 0o100600 }) as ReturnType<typeof lstatSync>,
        fchmodSync: () => undefined,
        writeSync: () => {
          const err = new Error(`disk full writing ${CANARY}`, { cause: new Error(`cause ${CANARY}`) });
          throw Object.assign(err, { code: 'ENOSPC' });
        },
        closeSync: () => undefined,
        unlinkSync: (p) => { unlinked.push(String(p)); },
      },
    });
    expect(res).toEqual({
      ok: false,
      code: 'ENOSPC',
      message: 'could not write secret file (ENOSPC)',
    });
    expect(unlinked).toEqual([join(dir, 'hevt_01JTESTSECRET0007')]);
    expect(JSON.stringify(res)).not.toContain(CANARY);
    expect(stderrSpy).not.toHaveBeenCalled();
    expect(stdoutSpy).not.toHaveBeenCalled();
    stderrSpy.mockRestore();
    stdoutSpy.mockRestore();
  });
});

describe('sweepExpiredSecrets', () => {
  const setAge = (filePath: string, nowMs: number, ageMs: number): void => {
    const t = new Date(nowMs - ageMs);
    utimesSync(filePath, t, t);
  };

  it('deletes only regular eventId files at or past 24h and preserves younger files, subdirs, symlinks, and non-id files', () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const now = Date.now();

    const fresh = join(dir, 'hevt_fresh');
    const boundary = join(dir, 'hevt_exact_24h');
    const expired = join(dir, 'hevt_old_25h');
    const nonId = join(dir, '.keep');
    const subdir = join(dir, 'hevt_subdir');
    const outsideTarget = join(TMP, 'outside-old.txt');
    const sym = join(dir, 'hevt_symlink');

    writeFileSync(fresh, 'fresh', { mode: 0o600 });
    writeFileSync(boundary, 'boundary', { mode: 0o600 });
    writeFileSync(expired, 'expired', { mode: 0o600 });
    writeFileSync(nonId, 'keep', { mode: 0o600 });
    mkdirSync(subdir, { mode: 0o700 });
    writeFileSync(outsideTarget, 'outside', { mode: 0o600 });
    symlinkSync(outsideTarget, sym);

    setAge(fresh, now, SECRET_FILE_TTL_MS - 1_000);
    setAge(boundary, now, SECRET_FILE_TTL_MS);
    setAge(expired, now, SECRET_FILE_TTL_MS + 60 * 60 * 1000);
    setAge(nonId, now, SECRET_FILE_TTL_MS + 60 * 60 * 1000);
    setAge(subdir, now, SECRET_FILE_TTL_MS + 60 * 60 * 1000);
    setAge(outsideTarget, now, SECRET_FILE_TTL_MS + 60 * 60 * 1000);

    const removed = sweepExpiredSecrets({ dir, now });
    expect(removed).toBe(2);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(boundary)).toBe(false);
    expect(existsSync(expired)).toBe(false);
    expect(existsSync(nonId)).toBe(true);
    expect(existsSync(subdir)).toBe(true);
    expect(lstatSync(sym).isSymbolicLink()).toBe(true);
    expect(existsSync(outsideTarget)).toBe(true);
  });

  it('does not follow a symlinked secrets directory and is a no-op when missing', () => {
    expect(sweepExpiredSecrets({ dir })).toBe(0);

    const realTarget = join(TMP, 'real-old');
    mkdirSync(realTarget, { recursive: true });
    const oldFile = join(realTarget, 'hevt_should_stay');
    writeFileSync(oldFile, 'stay');
    const now = Date.now();
    const oldTime = new Date(now - SECRET_FILE_TTL_MS * 2);
    utimesSync(oldFile, oldTime, oldTime);

    mkdirSync(join(TMP, '.hwip'), { recursive: true });
    symlinkSync(realTarget, dir);

    expect(sweepExpiredSecrets({ dir, now })).toBe(0);
    expect(existsSync(oldFile)).toBe(true);

    // Symlinked parent (~/.hwip) whose target already has a secrets subdir with an expired file
    const symParentHome = join(TMP, 'sweep-sym-parent');
    const targetSub = join(realTarget, 'secrets');
    mkdirSync(targetSub, { recursive: true, mode: 0o700 });
    const oldInSub = join(targetSub, 'hevt_should_stay_parent');
    writeFileSync(oldInSub, 'stay');
    utimesSync(oldInSub, oldTime, oldTime);
    mkdirSync(symParentHome, { recursive: true });
    symlinkSync(realTarget, join(symParentHome, '.hwip'));

    expect(sweepExpiredSecrets({ dir: join(symParentHome, '.hwip', 'secrets'), now })).toBe(0);
    expect(existsSync(oldInSub)).toBe(true);
  });
});
