import { expect, it } from 'vitest';
import { codexPaneForId, remoteScope, sessionForCall } from './session-route.js';

it('matches a root thread to exactly one contemporaneous Codex pane in its directory', () => {
    const id = '018bcfe5-6800-7000-8000-000000000001';
    const lookup = (panes: string) => codexPaneForId(id, '/repo', () => panes);
    const live = '%5\troom\t1700000000\tcodex\t/repo';
    const later = live.replace('1700000000', '1700080000');
    expect(lookup(later + '\t"codex resume ' + id + '"')).toEqual({ name: 'room', pane: '%5' });
    expect(lookup(later + '\t"codex resume other"')).toBeUndefined();
    expect(lookup(later)).toBeUndefined();
    expect(lookup(live)).toEqual({ name: 'room', pane: '%5' });
    expect(lookup(live.replace('1700000000', '1699999996'))).toBeUndefined();
    expect(lookup(live.replace('/repo', '/other'))).toBeUndefined();
    expect(lookup(live.replace('codex', 'claude'))).toBeUndefined();
    expect(lookup(live + '\n' + live.replace('%5', '%6'))).toBeUndefined();
    expect(sessionForCall({ agentSessionName: 'ancestor' }, { _meta: { sessionId: id } })).toBe('ancestor');
});

it('scopes the same name independently across tmux restarts', () => {
    expect(remoteScope('/repo', 'room', () => 'room:123')).toBe('tmux:room:123');
    expect(remoteScope('/repo', 'room', () => 'room:456')).toBe('tmux:room:456');
    expect(remoteScope('/repo')).toBe('/repo');
});
