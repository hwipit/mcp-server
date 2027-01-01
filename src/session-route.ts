import { execFileSync } from 'node:child_process';
import type { McpServerConfig } from './config.js';

type Pane = { name: string; pane: string };

const tmux = (args: string[]): string => {
    try {
        return execFileSync('tmux', args, {
            encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'],
        });
    } catch {
        return '';
    }
};

/** Codex root ids are UUIDv7. Their first 48 bits timestamp the rollout.
 * Never trust a shared daemon's TMUX_PANE or the newest file in a directory. */
export function codexPaneForId(id: string, cwd = process.cwd(), snapshot = livePanes): Pane | undefined {
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(id)) return;
    const start = Math.floor(parseInt(id.slice(0, 13).replace('-', ''), 16) / 1000);
    const matches: Pane[] = [];
    const resumed: Pane[] = [];
    for (const line of snapshot().split('\n')) {
        const [pane, name, created, command, path, launch] = line.split('\t');
        if (!pane || !name || !created || path !== cwd || !/^codex/i.test(command ?? '')) continue;
        // A resumed thread predates this tmux run. Only an explicit launch
        // argument is evidence here, never a name or the latest transcript.
        const words = launch?.replace(/["']/g, '').trim().split(/\s+/) ?? [];
        const resume = words.indexOf('resume');
        if (resume > 0 && words[resume + 1] === id) {
            resumed.push({ name, pane });
            continue;
        }
        if (resume > 0) continue;
        const delay = start - Number(created);
        if (delay >= 0 && delay <= 3) matches.push({ name, pane });
    }
    const possible = [...resumed, ...matches];
    return possible.length === 1 ? possible[0] : undefined;
}

const livePanes = () => tmux(['list-panes', '-a', '-F',
    '#{pane_id}\t#S\t#{session_created}\t#{pane_current_command}\t#{pane_current_path}\t#{pane_start_command}']);

/** Shared by listener, prompt hook and MCP. Scope the state to one run,
 * even when the next tmux session reuses its predecessor's name. */
export function remoteScope(cwd: string, session?: string, lookup = tmux): string {
    if (!session) return cwd;
    const row = lookup(['display-message', '-p', '-t', '=' + session + ':', '#S:#{session_created}']).trim();
    return 'tmux:' + (row.startsWith(session + ':') ? row : session);
}

/** Keep routing local to one call. Concurrent daemon requests can have
 * different root sessions. A subagent thread id is not a root id. */
export function sessionForCall(config: Pick<McpServerConfig, 'agentSessionName' | 'daemon'>, extra?: { _meta?: Record<string, unknown> }): string | undefined {
    const id = extra?._meta?.sessionId;
    if (config.daemon && typeof id === 'string' && id) return codexPaneForId(id)?.name;
    return config.agentSessionName;
}
