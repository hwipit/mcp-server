import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpServerConfig } from '../src/config.js';
import { createServer } from '../src/server.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const BUDGET_SCRIPT = join(REPO_ROOT, 'scripts', 'context-budget.js');
const BUDGET_JSON = join(REPO_ROOT, 'scripts', 'context-budget.json');

interface BudgetEntry {
    bytes: number;
    approxTokens: number;
}

interface BudgetDocument {
    tokenDivisor: number;
    entries: Record<string, BudgetEntry>;
}

interface BudgetModule {
    TOKEN_DIVISOR: number;
    approxTokens: (bytes: number) => number;
    canonicalize: (value: unknown) => unknown;
    serializeToolForContext: (tool: {
        name: string;
        title?: string;
        description?: string;
        inputSchema?: unknown;
    }) => string;
    measureServer: (createServerFn: (config: McpServerConfig) => McpServer) => Promise<BudgetDocument>;
    compareBudgets: (
        measured: Record<string, BudgetEntry>,
        baseline: Record<string, BudgetEntry>,
    ) => {
        grown: Array<{
            key: string;
            baselineBytes: number;
            measuredBytes: number;
            deltaBytes: number;
            baselineTokens: number;
            measuredTokens: number;
            deltaTokens: number;
            isNew: boolean;
        }>;
        shrunk: Array<{
            key: string;
            baselineBytes: number;
            measuredBytes: number;
            deltaBytes: number;
        }>;
        removed: Array<{ key: string; baselineBytes: number }>;
        unchanged: Array<{ key: string; bytes: number }>;
    };
}

const require = createRequire(import.meta.url);
const budget = require(BUDGET_SCRIPT) as BudgetModule;

const tempDirs: string[] = [];
afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
};

interface FixtureSpec {
    defaultInstructions?: string;
    autoNameExtra?: string;
    toolDescription?: string;
    nestedFieldDescription?: string;
    extraTool?: { name: string; description: string };
    omitSecondTool?: boolean;
}

/**
 * Create an isolated fake repo root with a compiled dist/server.js backed by
 * the real McpServer + registerTool + zod, so CLI tests never touch the repo.
 */
const makeFixtureRepo = (spec: FixtureSpec = {}): string => {
    const root = makeTempDir('hwip-mcp-budget-fixture-');
    mkdirSync(join(root, 'dist'), { recursive: true });

    const mcpServerPath = require.resolve('@modelcontextprotocol/sdk/server/mcp.js');
    const zodPath = require.resolve('zod');

    const defaultInstructions = spec.defaultInstructions ?? 'Base server instructions.';
    const autoNameExtra = spec.autoNameExtra ?? 'Title this session.';
    const toolDescription = spec.toolDescription ?? 'Send a fixture message.';
    const nestedFieldDescription = spec.nestedFieldDescription ?? 'Action label.';

    const serverSource = `'use strict';
const { McpServer } = require(${JSON.stringify(mcpServerPath)});
const { z } = require(${JSON.stringify(zodPath)});

exports.createServer = (config) => {
    const instructions = config && config.autoName
        ? ${JSON.stringify(defaultInstructions + '\n' + autoNameExtra)}
        : ${JSON.stringify(defaultInstructions)};
    const server = new McpServer({ name: 'fixture', version: '0.0.0' }, { instructions });

    server.registerTool(
        'fixture_ping',
        {
            description: ${JSON.stringify(toolDescription)},
            inputSchema: {
                text: z.string().describe('Message text'),
                actions: z.array(z.object({
                    label: z.string().describe(${JSON.stringify(nestedFieldDescription)}),
                })).optional().describe('Quick actions'),
            },
        },
        async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    );
${spec.omitSecondTool ? '' : `
    if (config && config.autoName) {
        server.registerTool(
            'fixture_title',
            {
                description: 'Set fixture title.',
                inputSchema: { title: z.string().describe('Title text') },
            },
            async () => ({ content: [{ type: 'text', text: 'ok' }] }),
        );
    }
`}
${spec.extraTool ? `
    server.registerTool(
        ${JSON.stringify(spec.extraTool.name)},
        {
            description: ${JSON.stringify(spec.extraTool.description)},
            inputSchema: {},
        },
        async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    );
` : ''}
    return server;
};
`;

    writeFileSync(join(root, 'dist', 'server.js'), serverSource, 'utf8');
    return root;
};

const runBudgetCli = (args: string[]): { status: number; output: string } => {
    try {
        const stdout = execFileSync(process.execPath, [BUDGET_SCRIPT, ...args], {
            cwd: REPO_ROOT,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        return { status: 0, output: stdout };
    } catch (err) {
        const execErr = err as { status?: number | null; stdout?: string; stderr?: string };
        return {
            status: execErr.status ?? 1,
            output: `${execErr.stdout ?? ''}${execErr.stderr ?? ''}`,
        };
    }
};

describe('agent context budget', () => {
    it('matches the live TypeScript server against scripts/context-budget.json', async () => {
        const baseline = JSON.parse(readFileSync(BUDGET_JSON, 'utf8')) as BudgetDocument;
        const measured = await budget.measureServer(createServer);

        expect(measured.tokenDivisor).toBe(baseline.tokenDivisor);
        const diff = budget.compareBudgets(measured.entries, baseline.entries);
        expect(diff.grown).toEqual([]);
        expect(diff.shrunk).toEqual([]);
        expect(diff.removed).toEqual([]);
        expect(Object.keys(measured.entries)).toContain('instructions:default');
        expect(Object.keys(measured.entries)).toContain('instructions:autoName');
        expect(Object.keys(measured.entries)).toContain('tool:hwip_ask');
        expect(Object.keys(measured.entries)).toContain('tool:hwip_session_title');
    });

    it('exits 0 when a fixture server matches its baseline', () => {
        const fixture = makeFixtureRepo();
        const baselineFile = join(makeTempDir('hwip-mcp-budget-json-'), 'budget.json');

        const update = runBudgetCli(['--root', fixture, '--budget', baselineFile, '--update']);
        expect(update.status).toBe(0);
        expect(update.output).toContain('Updated');

        const check = runBudgetCli(['--root', fixture, '--budget', baselineFile]);
        expect(check.status).toBe(0);
        expect(check.output).toContain('Agent context budget OK (4 entries checked, 0 grew)');
    });

    it('fails (exit 1) with exact delta when a tool description grows', () => {
        const base = makeFixtureRepo();
        const baselineFile = join(makeTempDir('hwip-mcp-budget-json-'), 'budget.json');
        expect(runBudgetCli(['--root', base, '--budget', baselineFile, '--update']).status).toBe(0);

        const extra = ' Extra text exceeding budget.';
        const grown = makeFixtureRepo({ toolDescription: 'Send a fixture message.' + extra });
        const check = runBudgetCli(['--root', grown, '--budget', baselineFile]);

        expect(check.status).toBe(1);
        expect(check.output).toContain('tool:fixture_ping:');
        expect(check.output).toContain(`+${Buffer.byteLength(extra, 'utf8')} B`);
        expect(check.output).toContain('node scripts/context-budget.js --update');
    });

    it('fails (exit 1) when a nested inputSchema property description grows', () => {
        const base = makeFixtureRepo();
        const baselineFile = join(makeTempDir('hwip-mcp-budget-json-'), 'budget.json');
        expect(runBudgetCli(['--root', base, '--budget', baselineFile, '--update']).status).toBe(0);

        const extra = ' Detailed nested prompt rule.';
        const grown = makeFixtureRepo({ nestedFieldDescription: 'Action label.' + extra });
        const check = runBudgetCli(['--root', grown, '--budget', baselineFile]);

        expect(check.status).toBe(1);
        expect(check.output).toContain('tool:fixture_ping:');
        expect(check.output).toContain(`+${Buffer.byteLength(extra, 'utf8')} B`);
    });

    it('fails (exit 1) when server instructions grow', () => {
        const base = makeFixtureRepo();
        const baselineFile = join(makeTempDir('hwip-mcp-budget-json-'), 'budget.json');
        expect(runBudgetCli(['--root', base, '--budget', baselineFile, '--update']).status).toBe(0);

        const extra = ' Additional permanent session rule.';
        const grown = makeFixtureRepo({ defaultInstructions: 'Base server instructions.' + extra });
        const check = runBudgetCli(['--root', grown, '--budget', baselineFile]);

        expect(check.status).toBe(1);
        expect(check.output).toContain('instructions:default:');
        expect(check.output).toContain('instructions:autoName:');
        expect(check.output).toContain(`+${Buffer.byteLength(extra, 'utf8')} B`);
    });

    it('fails (exit 1) and flags [new] when an untracked tool is registered', () => {
        const base = makeFixtureRepo();
        const baselineFile = join(makeTempDir('hwip-mcp-budget-json-'), 'budget.json');
        expect(runBudgetCli(['--root', base, '--budget', baselineFile, '--update']).status).toBe(0);

        const withNew = makeFixtureRepo({
            extraTool: { name: 'fixture_extra', description: 'Brand new tool.' },
        });
        const check = runBudgetCli(['--root', withNew, '--budget', baselineFile]);

        expect(check.status).toBe(1);
        expect(check.output).toContain('tool:fixture_extra [new]: 0 ->');
    });

    it('passes (exit 0) with a tighten hint when context shrinks or a tool is removed', () => {
        const base = makeFixtureRepo();
        const baselineFile = join(makeTempDir('hwip-mcp-budget-json-'), 'budget.json');
        expect(runBudgetCli(['--root', base, '--budget', baselineFile, '--update']).status).toBe(0);

        const shrunk = makeFixtureRepo({
            toolDescription: 'Short.',
            omitSecondTool: true,
        });
        const check = runBudgetCli(['--root', shrunk, '--budget', baselineFile]);

        expect(check.status).toBe(0);
        expect(check.output).toContain('↓ tool:fixture_ping:');
        expect(check.output).toContain('↓ tool:fixture_title:');
        expect(check.output).toContain('(removed)');
        expect(check.output).toContain('--update');
    });

    it('supports --json output and --update flow', () => {
        const fixture = makeFixtureRepo();
        const jsonRes = runBudgetCli(['--root', fixture, '--json']);
        expect(jsonRes.status).toBe(0);
        const parsed = JSON.parse(jsonRes.output) as BudgetDocument;
        expect(parsed.tokenDivisor).toBe(4);
        expect(Object.keys(parsed.entries).sort()).toEqual([
            'instructions:autoName',
            'instructions:default',
            'tool:fixture_ping',
            'tool:fixture_title',
        ]);

        const baselineFile = join(makeTempDir('hwip-mcp-budget-json-'), 'budget.json');
        writeFileSync(baselineFile, JSON.stringify(parsed, null, 2) + '\n', 'utf8');

        const grown = makeFixtureRepo({ toolDescription: 'Send a fixture message with intentional note.' });
        expect(runBudgetCli(['--root', grown, '--budget', baselineFile]).status).toBe(1);
        expect(runBudgetCli(['--root', grown, '--budget', baselineFile, '--update']).status).toBe(0);
        expect(runBudgetCli(['--root', grown, '--budget', baselineFile]).status).toBe(0);
    });

    it('fails cleanly on missing build, invalid baseline, and unknown CLI flags', () => {
        const emptyRoot = makeTempDir('hwip-mcp-budget-empty-');
        const missingBuild = runBudgetCli(['--root', emptyRoot]);
        expect(missingBuild.status).toBe(1);
        expect(missingBuild.output).toContain('npm run build');

        const fixture = makeFixtureRepo();
        const badBaseline = join(makeTempDir('hwip-mcp-budget-bad-'), 'bad.json');
        writeFileSync(badBaseline, JSON.stringify({ entries: { 'instructions:default': { bytes: -1 } } }), 'utf8');
        const badRes = runBudgetCli(['--root', fixture, '--budget', badBaseline]);
        expect(badRes.status).toBe(1);
        expect(badRes.output).toContain('Invalid baseline entry');

        const badFlag = runBudgetCli(['--not-a-flag']);
        expect(badFlag.status).toBe(2);
    });

    it('hardens compareBudgets against prototype keys, hand-edited tokens, and variant divergence', async () => {
        const diff = budget.compareBudgets(
            { toString: { bytes: 12, approxTokens: 3 } },
            {},
        );
        expect(diff.grown).toHaveLength(1);
        expect(diff.grown[0].key).toBe('toString');
        expect(diff.grown[0].isNew).toBe(true);

        // Baseline approxTokens is derived from baseline bytes, not trusted if hand-edited.
        const tokenDiff = budget.compareBudgets(
            { 'tool:a': { bytes: 20, approxTokens: 5 } },
            { 'tool:a': { bytes: 16, approxTokens: 999 } },
        );
        expect(tokenDiff.grown[0].baselineTokens).toBe(4);
        expect(tokenDiff.grown[0].deltaTokens).toBe(1);

        // Canonicalization makes key insertion order irrelevant.
        const a = budget.serializeToolForContext({
            name: 't',
            description: 'd',
            inputSchema: { type: 'object', properties: { b: { type: 'string' }, a: { type: 'number' } } },
        });
        const b = budget.serializeToolForContext({
            name: 't',
            description: 'd',
            inputSchema: { properties: { a: { type: 'number' }, b: { type: 'string' } }, type: 'object' },
        });
        expect(a).toBe(b);

        // When a tool's definition differs between default and autoName, both variants are tracked.
        const variantMeasured = await budget.measureServer((config) => {
            const server = new McpServer({ name: 'v', version: '0.0.0' }, { instructions: 'i' });
            server.registerTool(
                'divergent',
                {
                    description: config.autoName ? 'long autoName description' : 'short',
                    inputSchema: {},
                },
                async () => ({ content: [{ type: 'text', text: 'ok' }] }),
            );
            return server;
        });
        expect(Object.keys(variantMeasured.entries)).toContain('tool:divergent:default');
        expect(Object.keys(variantMeasured.entries)).toContain('tool:divergent:autoName');
    });
});
