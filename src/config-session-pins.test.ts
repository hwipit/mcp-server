import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectTmuxSessionName, type CommandRunner } from './config.js';

// Pins for how config finds the session id (the newest transcript, a 0 in the uuid, a fresh id) and
// how the tmux pane search walks up the process tree (t96 note #9).

const KEYS = ['CODEX_THREAD_ID', 'HOME', 'HWIP_API_KEY', 'HWIP_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'HWIP_DISABLE_SESSION_CACHE', 'CLAUDE_PROJECT_DIR', 'XDG_CACHE_HOME'] as const;
const saved: Record<string, string | undefined> = {};
for (const k of KEYS) saved[k] = process.env[k];

let TMP: string;
const PROJECT = '/some/test/project';

beforeEach(() => {
    TMP = mkdtempSync(join(tmpdir(), 'mcp-session-pins-'));
    for (const k of KEYS) delete process.env[k];
    process.env.HOME = TMP;
    process.env.HWIP_API_KEY = 'ak';
    process.env.CLAUDE_PROJECT_DIR = PROJECT;
    vi.resetModules();
});

afterEach(() => {
    vi.restoreAllMocks();
    rmSync(TMP, { recursive: true, force: true });
    for (const k of KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
    }
});

const sessionsDir = () => {
    const dir = join(TMP, '.claude', 'projects', PROJECT.replace(/\//g, '-'));
    mkdirSync(dir, { recursive: true });
    return dir;
};
const at = (path: string, seconds: number) => utimesSync(path, seconds, seconds);
const sessionId = async () => {
    const { loadConfig } = await import('./config.js');
    return loadConfig(() => null).sessionId;
};

describe('the session id from ~/.claude/projects', () => {
    it('takes a uuid with a 0 in every group', async () => {
        const uuid = '01234567-0123-0123-0123-012345678901';
        writeFileSync(join(sessionsDir(), `${uuid}.jsonl`), '{}');
        expect(await sessionId()).toBe(uuid);
    });

    it('takes an all-zero uuid', async () => {
        const uuid = '00000000-0000-0000-0000-000000000000';
        writeFileSync(join(sessionsDir(), `${uuid}.jsonl`), '{}');
        expect(await sessionId()).toBe(uuid);
    });

    it('passes over files that are not <uuid>.jsonl, whatever order the directory lists them in', async () => {
        const dir = sessionsDir();
        const uuid = '12345678-1234-1234-1234-1234567890ab';
        writeFileSync(join(dir, `${uuid}.jsonl`), '{}');
        for (const other of ['notes.txt', 'agent-1.jsonl', `${uuid}.json`, `x${uuid}.jsonl`, `${uuid.toUpperCase()}.jsonl`]) {
            writeFileSync(join(dir, other), '{}');
            at(join(dir, other), 2_000_000_000);
        }
        expect(await sessionId()).toBe(uuid);
    });

    it('ignores a directory named like a transcript even when it is newer', async () => {
        const dir = sessionsDir();
        const file = '11111111-1111-1111-1111-111111111111';
        const folder = '22222222-2222-2222-2222-222222222222';
        writeFileSync(join(dir, `${file}.jsonl`), '{}');
        mkdirSync(join(dir, `${folder}.jsonl`));
        at(join(dir, `${file}.jsonl`), 1_000_000_000);
        at(join(dir, `${folder}.jsonl`), 2_000_000_000);
        expect(await sessionId()).toBe(file);
    });

    it('takes the newest transcript, in either directory order', async () => {
        const dir = sessionsDir();
        const old = '11111111-1111-1111-1111-111111111111';
        const fresh = '22222222-2222-2222-2222-222222222222';
        writeFileSync(join(dir, `${old}.jsonl`), '{}');
        writeFileSync(join(dir, `${fresh}.jsonl`), '{}');
        at(join(dir, `${old}.jsonl`), 1_000_000_000);
        at(join(dir, `${fresh}.jsonl`), 1_000_000_500);
        expect(await sessionId()).toBe(fresh);
        at(join(dir, `${old}.jsonl`), 1_000_001_000);
        vi.resetModules();
        expect(await sessionId()).toBe(old);
    });

    it('keeps the first one listed when two transcripts have the same mtime', async () => {
        const dir = sessionsDir();
        const a = '11111111-1111-1111-1111-111111111111';
        const b = '22222222-2222-2222-2222-222222222222';
        writeFileSync(join(dir, `${a}.jsonl`), '{}');
        writeFileSync(join(dir, `${b}.jsonl`), '{}');
        at(join(dir, `${a}.jsonl`), 1_000_000_000);
        at(join(dir, `${b}.jsonl`), 1_000_000_000);
        const first = readdirSync(dir)[0]!.replace('.jsonl', '');
        expect(await sessionId()).toBe(first);
    });

    it('invents a sess_ id of 16 url-safe characters when there is no transcript', async () => {
        expect(await sessionId()).toMatch(/^sess_[A-Za-z0-9_-]{16}$/);
    });
});

/** The pids of one chain: [self, parent, grandparent, …]; `panes` maps a pid to its tmux session. */
const runner = (panes: Record<number, string>, parentOf: Record<number, number | string>): CommandRunner => (cmd, args) => {
    if (cmd === 'tmux' && args[0] === 'list-panes') return Object.entries(panes).map(([pid, name]) => `${pid} ${name}`).join('\n');
    if (cmd === 'ps') return `${parentOf[Number(args[args.length - 1])] ?? ''}\n`;
    return null;
};

describe('the pane search up the process tree', () => {
    afterEach(() => vi.unstubAllEnvs());
    const chain = (length: number): Record<number, number> => {
        const parents: Record<number, number> = {};
        let pid = process.pid;
        for (let i = 1; i <= length; i++) {
            parents[pid] = 700_000 + i;
            pid = 700_000 + i;
        }
        return parents;
    };

    it('finds a pane 7 hops above this process', () => {
        vi.stubEnv('TMUX', '');
        expect(detectTmuxSessionName(runner({ 700_007: 'hwip-seven' }, chain(8)))).toBe('hwip-seven');
    });

    it('gives up on a pane 8 hops above: that is some unrelated ancestor', () => {
        vi.stubEnv('TMUX', '');
        expect(detectTmuxSessionName(runner({ 700_008: 'hwip-eight' }, chain(9)))).toBeUndefined();
    });

    it('matches the pane of this process itself', () => {
        vi.stubEnv('TMUX', '');
        expect(detectTmuxSessionName(runner({ [process.pid]: 'hwip-self' }, {}))).toBe('hwip-self');
    });

    it('does not walk into pid 1, even when a pane claims it', () => {
        vi.stubEnv('TMUX', '');
        expect(detectTmuxSessionName(runner({ 1: 'hwip-init' }, { [process.pid]: 1 }))).toBeUndefined();
    });

    it('walks into pid 2 (the first pid it accepts)', () => {
        vi.stubEnv('TMUX', '');
        expect(detectTmuxSessionName(runner({ 2: 'hwip-two' }, { [process.pid]: 2 }))).toBe('hwip-two');
    });

    it('stops at a parent that is not a pid', () => {
        vi.stubEnv('TMUX', '');
        expect(detectTmuxSessionName(runner({ 5: 'hwip-x' }, { [process.pid]: 'not-a-pid', 0: 5 }))).toBeUndefined();
    });

    it('keeps a session name with spaces whole', () => {
        vi.stubEnv('TMUX', '');
        expect(detectTmuxSessionName(runner({ [process.pid]: 'my project' }, {}))).toBe('my project');
    });
});

describe('a Codex MCP server started by the app-server daemon', () => {
    beforeEach(() => vi.stubEnv('TMUX', ''));
    afterEach(() => vi.unstubAllEnvs());
    const appServer = 800_001;
    const cwd = process.cwd();
    /** This process's parent is `parentCommand`; no pane is an ancestor. */
    const daemonRunner = (paneRows: string[], parentCommand = '/x/releases/0.179.0/bin/codex app-server --listen unix://'): CommandRunner =>
        (cmd, args) => {
            if (cmd === 'tmux' && args.includes('#{pane_pid} #S')) return '7776 hwip-elsewhere\n';
            if (cmd === 'tmux') return paneRows.join('\n');
            if (cmd === 'ps' && args.includes('pid=,lstart=')) {
                return `81 Sun Dec 20 14:56:56 2026\n82 Sun Dec 20 14:56:55 2026\n${process.pid} Sun Dec 20 14:56:57 2026`;
            }
            if (cmd === 'ps') {
                const pid = Number(args[args.length - 1]);
                if (pid === process.pid) return `${appServer} node /bin/hwip mcp\n`;
                if (pid === appServer) return `    1 ${parentCommand}\n`;
            }
            return null;
        };
    const row = (command: string, path: string, name: string) => [command, path, name].join('\t');

    const sameDir = [row('claude', cwd, 'hwip-claude') + '\t10', row('codex', cwd, 'hwip-a') + '\t11',
        row('codex', cwd, 'hwip-b') + '\t12', row('codex', cwd, 'hwip-c') + '\t13'];
    const withStarts = (second: string): CommandRunner => (cmd, args) =>
        cmd === 'ps' && args.includes('pid=,lstart=')
            ? `11 Sun Dec 20 14:56:56 2026\n12 Sun Dec 20 ${second} 2026\n13 Sun Dec 20 11:00:00 2026\n${process.pid} Sun Dec 20 14:56:57 2026`
            : daemonRunner(sameDir)(cmd, args);

    it('matches only the Codex pane launched alongside this MCP server', () => {
        const older = daemonRunner([row('codex', cwd, 'other') + '\t11']);
        expect(detectTmuxSessionName((cmd, args) => args.includes('pid=,lstart=')
            ? `11 Sun Dec 20 13:00:00 2026\n${process.pid} Sun Dec 20 14:56:57 2026`
            : older(cmd, args))).toBeUndefined();
        expect(detectTmuxSessionName(withStarts('14:57:55'))).toBe('hwip-a');
        expect(detectTmuxSessionName(withStarts('14:56:55'))).toBeUndefined();
        expect(detectTmuxSessionName(withStarts('invalid'))).toBeUndefined();
    });

    it('never routes an ambiguous Codex push via a sibling Claude transcript or overwrites its cache', async () => {
        const uuid = '01234567-0123-0123-0123-012345678901';
        writeFileSync(join(sessionsDir(), `${uuid}.jsonl`), '{}');
        const { loadConfig } = await import('./config.js');
        const config = loadConfig(daemonRunner(sameDir));
        expect(config.agentSessionName).toBeUndefined();
        expect(config.sessionId).toMatch(/^sess_/);
        expect(readdirSync(TMP)).not.toContain('.cache');
        process.env.CLAUDE_CODE_SESSION_ID = uuid;
        expect(loadConfig(daemonRunner([])).sessionId).toMatch(/^sess_/);
        process.env.HWIP_SESSION_ID = 'explicit';
        expect(loadConfig(daemonRunner([])).sessionId).toBe('explicit');
    });

    it('recovers a Codex pane that was missing at startup and pins the first match', async () => {
        const panes: string[] = [];
        const { loadConfig } = await import('./config.js');
        const config = loadConfig((cmd, args) => args.includes('pid=,lstart=')
            ? `11 Sun Dec 20 14:56:56 2026\n${process.pid} Sun Dec 20 14:56:57 2026`
            : daemonRunner(panes)(cmd, args));
        expect(config.agentSessionName).toBeUndefined();
        panes.push(row('codex', cwd, 'hwip-fitting') + '\t11');
        expect(config.agentSessionName).toBe('hwip-fitting');
        panes.push(row('codex', cwd, 'hwip-other'));
        expect(config.agentSessionName).toBe('hwip-fitting');
    });

    it('rejects a lone sibling that started after the MCP process', async () => {
        const panes: string[] = [];
        const { loadConfig } = await import('./config.js');
        const config = loadConfig((cmd, args) => args.includes('pid=,lstart=')
            ? `11 Sun Dec 20 14:57:30 2026\n${process.pid} Sun Dec 20 14:56:57 2026`
            : daemonRunner(panes)(cmd, args));
        panes.push(row('codex', cwd, 'other') + '\t11');
        expect(config.agentSessionName).toBeUndefined();
    });

    it('preserves explicit server routing when a pane appears later', async () => {
        process.env.HWIP_SESSION_ID = 'explicit';
        const panes: string[] = [];
        const { loadConfig } = await import('./config.js');
        const config = loadConfig(daemonRunner(panes));
        panes.push(row('codex', cwd, 'other'));
        expect(config.agentSessionName).toBeUndefined();
        expect(config.requiresAgentSession).toBe(false);
    });

    it('does not adopt the last sibling when an ambiguous pane disappears', async () => {
        const panes = [row('codex', cwd, 'a'), row('codex', cwd, 'b')];
        const { loadConfig } = await import('./config.js');
        const config = loadConfig(daemonRunner(panes));
        expect(config.requiresAgentSession).toBe(true);
        panes.pop();
        expect(config.agentSessionName).toBeUndefined();
    });

    it('takes the Codex pane in its working directory', () => {
        const panes = [row('claude', cwd, 'hwip-claude'), row('codex', cwd, 'hwip-codex') + '\t81', row('codex', '/elsewhere', 'hwip-other')];
        expect(detectTmuxSessionName(daemonRunner(panes))).toBe('hwip-codex');
    });

    it('counts two panes of one session once', () => {
        expect(detectTmuxSessionName(daemonRunner([row('codex', cwd, 'hwip-codex') + '\t81', row('codex', cwd, 'hwip-codex') + '\t82']))).toBe('hwip-codex');
    });

    it('does not guess between two Codex sessions in one directory', () => {
        expect(detectTmuxSessionName(daemonRunner([row('codex', cwd, 'hwip-a'), row('codex', cwd, 'hwip-b')]))).toBeUndefined();
    });

    it('finds nothing when no Codex pane is in its directory', () => {
        expect(detectTmuxSessionName(daemonRunner([row('claude', cwd, 'hwip-claude'), row('codex', '/elsewhere', 'hwip-other')]))).toBeUndefined();
    });

    it('does not match by directory outside the Codex app-server', () => {
        expect(detectTmuxSessionName(daemonRunner([row('codex', cwd, 'hwip-codex')], '/bin/zsh -l'))).toBeUndefined();
    });

    it('does not take the app-server-daemon directory for the app-server', () => {
        const other = '/Users/x/.codex/packages/app-server-daemon/releases/0.179.0/bin/helper --listen';
        expect(detectTmuxSessionName(daemonRunner([row('codex', cwd, 'hwip-codex')], other))).toBeUndefined();
    });
});
