#!/usr/bin/env node
'use strict';

/**
 * Measure the session-resident agent context emitted by this MCP server and
 * compare it against the committed baseline in scripts/context-budget.json.
 *
 * What is measured (UTF-8 bytes + approx tokens at ~4 bytes/token):
 *   - Server instructions returned during MCP initialize (default and autoName)
 *   - Every registered tool's model-facing definition from tools/list:
 *     name, title (if present), description, and inputSchema (including all
 *     nested property descriptions)
 *
 * Exits 1 when any tracked entry grows above the baseline or a new untracked
 * entry appears. When growth is intentional, rebuild and refresh the baseline
 * with `npm run build && node scripts/context-budget.js --update` and commit
 * scripts/context-budget.json in the same PR so reviewers can inspect the delta.
 *
 * Usage:
 *   node scripts/context-budget.js [--update] [--json] [--root <dir>] [--budget <file>]
 */

const fs = require('fs');
const path = require('path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');

const DEFAULT_ROOT = path.resolve(__dirname, '..');
const DEFAULT_BUDGET = path.join(__dirname, 'context-budget.json');
const TOKEN_DIVISOR = 4;

const BASE_CONFIG = {
    apiKey: 'context-budget-dummy-key',
    baseUrl: 'https://api.invalid',
    projectName: 'context-budget',
};

const utf8Bytes = (text) => Buffer.byteLength(text, 'utf8');
const approxTokens = (bytes) => Math.ceil(bytes / TOKEN_DIVISOR);

/** Recursively sort object keys so JSON serialization is deterministic. */
const canonicalize = (value) => {
    if (Array.isArray(value)) {
        return value.map(canonicalize);
    }
    if (value && typeof value === 'object') {
        const sorted = {};
        for (const key of Object.keys(value).sort()) {
            if (value[key] !== undefined) {
                sorted[key] = canonicalize(value[key]);
            }
        }
        return sorted;
    }
    return value;
};

/**
 * Project a tool returned by tools/list to the model-facing fields that land
 * in the agent's context window (protocol metadata like annotations and
 * execution is excluded).
 */
const serializeToolForContext = (tool) => {
    const payload = {
        name: tool.name,
        description: tool.description ?? '',
        inputSchema: tool.inputSchema ?? {},
    };
    if (tool.title !== undefined) {
        payload.title = tool.title;
    }
    return JSON.stringify(canonicalize(payload));
};

const recordEntry = (text) => {
    const bytes = utf8Bytes(text);
    return { bytes, approxTokens: approxTokens(bytes) };
};

/**
 * Connect an in-memory MCP client to a real server instance and capture the
 * exact initialize instructions and tools/list definitions it advertises.
 */
const snapshotServer = async (createServerFn, config) => {
    const server = createServerFn(config);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'context-budget', version: '0' });
    try {
        await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
        const instructions = client.getInstructions() ?? '';
        const { tools } = await client.listTools();
        return { instructions, tools };
    } finally {
        await Promise.allSettled([client.close(), server.close()]);
    }
};

const indexToolPayloads = (tools, label) => {
    const map = new Map();
    for (const tool of tools) {
        if (!tool || typeof tool.name !== 'string' || tool.name.length === 0) {
            throw new Error(`Invalid tool entry in ${label} snapshot: missing tool name`);
        }
        if (map.has(tool.name)) {
            throw new Error(`Duplicate tool "${tool.name}" in ${label} snapshot`);
        }
        map.set(tool.name, serializeToolForContext(tool));
    }
    return map;
};

/**
 * Measure every session-resident context entry emitted by `createServerFn`.
 * Returns `{ tokenDivisor, entries }` with lexicographically sorted keys.
 */
const measureServer = async (createServerFn) => {
    if (typeof createServerFn !== 'function') {
        throw new Error('Expected createServer to be a function');
    }

    const defaultSnap = await snapshotServer(createServerFn, { ...BASE_CONFIG, autoName: false });
    const autoNameSnap = await snapshotServer(createServerFn, { ...BASE_CONFIG, autoName: true });

    const raw = {};
    raw['instructions:default'] = recordEntry(defaultSnap.instructions);
    raw['instructions:autoName'] = recordEntry(autoNameSnap.instructions);

    const defaultTools = indexToolPayloads(defaultSnap.tools, 'default');
    const autoNameTools = indexToolPayloads(autoNameSnap.tools, 'autoName');
    const allToolNames = new Set([...defaultTools.keys(), ...autoNameTools.keys()]);

    for (const name of [...allToolNames].sort()) {
        const inDefault = defaultTools.has(name);
        const inAutoName = autoNameTools.has(name);
        if (inDefault && inAutoName) {
            const defPayload = defaultTools.get(name);
            const autoPayload = autoNameTools.get(name);
            if (defPayload === autoPayload) {
                raw[`tool:${name}`] = recordEntry(defPayload);
            } else {
                raw[`tool:${name}:default`] = recordEntry(defPayload);
                raw[`tool:${name}:autoName`] = recordEntry(autoPayload);
            }
        } else if (inDefault) {
            raw[`tool:${name}`] = recordEntry(defaultTools.get(name));
        } else {
            raw[`tool:${name}`] = recordEntry(autoNameTools.get(name));
        }
    }

    const entries = {};
    for (const key of Object.keys(raw).sort()) {
        entries[key] = raw[key];
    }
    return { tokenDivisor: TOKEN_DIVISOR, entries };
};

/**
 * Load the compiled server from `<rootDir>/dist/server.js` and measure its
 * registered instructions and tools.
 */
const measureContext = async (rootDir = DEFAULT_ROOT) => {
    const root = path.resolve(rootDir);
    const serverPath = path.join(root, 'dist', 'server.js');
    if (!fs.existsSync(serverPath)) {
        throw new Error(`Built server not found at ${serverPath}. Run "npm run build" first.`);
    }
    const resolved = require.resolve(serverPath);
    delete require.cache[resolved];
    const mod = require(resolved);
    if (!mod || typeof mod.createServer !== 'function') {
        throw new Error(`${serverPath} does not export a createServer function.`);
    }
    return measureServer(mod.createServer);
};

/**
 * Compare measured entries against baseline entries.
 * Returns lists of grown, shrunk, removed, and unchanged entries.
 */
const compareBudgets = (measuredEntries, baselineEntries) => {
    const grown = [];
    const shrunk = [];
    const removed = [];
    const unchanged = [];

    for (const key of Object.keys(measuredEntries).sort()) {
        const cur = measuredEntries[key];
        const base = baselineEntries[key];
        if (!Object.prototype.hasOwnProperty.call(baselineEntries, key)) {
            grown.push({
                key,
                baselineBytes: 0,
                measuredBytes: cur.bytes,
                deltaBytes: cur.bytes,
                baselineTokens: 0,
                measuredTokens: cur.approxTokens,
                deltaTokens: cur.approxTokens,
                isNew: true,
            });
            continue;
        }
        if (!base || typeof base.bytes !== 'number' || !Number.isInteger(base.bytes) || base.bytes < 0) {
            throw new Error(`Invalid baseline entry for "${key}": expected non-negative integer "bytes"`);
        }
        const deltaBytes = cur.bytes - base.bytes;
        const baseTokens = approxTokens(base.bytes);
        const deltaTokens = cur.approxTokens - baseTokens;
        if (deltaBytes > 0) {
            grown.push({
                key,
                baselineBytes: base.bytes,
                measuredBytes: cur.bytes,
                deltaBytes,
                baselineTokens: baseTokens,
                measuredTokens: cur.approxTokens,
                deltaTokens,
                isNew: false,
            });
        } else if (deltaBytes < 0) {
            shrunk.push({
                key,
                baselineBytes: base.bytes,
                measuredBytes: cur.bytes,
                deltaBytes,
                baselineTokens: baseTokens,
                measuredTokens: cur.approxTokens,
                deltaTokens,
            });
        } else {
            unchanged.push({ key, bytes: cur.bytes, approxTokens: cur.approxTokens });
        }
    }

    for (const key of Object.keys(baselineEntries).sort()) {
        if (!Object.prototype.hasOwnProperty.call(measuredEntries, key)) {
            const base = baselineEntries[key];
            if (!base || typeof base.bytes !== 'number' || !Number.isInteger(base.bytes) || base.bytes < 0) {
                throw new Error(`Invalid baseline entry for "${key}": expected non-negative integer "bytes"`);
            }
            const baseTokens = approxTokens(base.bytes);
            removed.push({ key, baselineBytes: base.bytes, baselineTokens: baseTokens });
        }
    }

    return { grown, shrunk, removed, unchanged };
};

const parseArgs = (argv) => {
    const opts = { update: false, json: false, root: DEFAULT_ROOT, budget: DEFAULT_BUDGET };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--update') {
            opts.update = true;
        } else if (arg === '--json') {
            opts.json = true;
        } else if (arg === '--root') {
            const val = argv[++i];
            if (!val) throw new Error('--root requires a directory path');
            opts.root = path.resolve(val);
        } else if (arg === '--budget') {
            const val = argv[++i];
            if (!val) throw new Error('--budget requires a file path');
            opts.budget = path.resolve(val);
        } else if (arg === '--help' || arg === '-h') {
            opts.help = true;
        } else {
            throw new Error(`Unknown option: ${arg}`);
        }
    }
    return opts;
};

const main = async () => {
    let opts;
    try {
        opts = parseArgs(process.argv.slice(2));
    } catch (err) {
        console.error(`Error: ${err.message}`);
        console.error('Usage: node scripts/context-budget.js [--update] [--json] [--root <dir>] [--budget <file>]');
        process.exit(2);
    }

    if (opts.help) {
        console.log('Usage: node scripts/context-budget.js [--update] [--json] [--root <dir>] [--budget <file>]');
        process.exit(0);
    }

    let measured;
    try {
        measured = await measureContext(opts.root);
    } catch (err) {
        console.error(`❌ Failed to measure agent context: ${err.message}`);
        process.exit(1);
    }

    if (opts.json) {
        process.stdout.write(JSON.stringify(measured, null, 2) + '\n');
        process.exit(0);
    }

    if (opts.update) {
        fs.writeFileSync(opts.budget, JSON.stringify(measured, null, 2) + '\n', 'utf8');
        const count = Object.keys(measured.entries).length;
        console.log(`✓ Updated ${path.relative(process.cwd(), opts.budget) || opts.budget} (${count} entries)`);
        for (const [key, val] of Object.entries(measured.entries)) {
            console.log(`  ${key}: ${val.bytes} bytes (~${val.approxTokens} tok)`);
        }
        process.exit(0);
    }

    let baseline;
    try {
        baseline = JSON.parse(fs.readFileSync(opts.budget, 'utf8'));
    } catch (err) {
        console.error(`❌ Cannot read budget baseline ${opts.budget}: ${err.message}`);
        console.error('Run "npm run build && node scripts/context-budget.js --update" to generate it.');
        process.exit(1);
    }
    if (!baseline || typeof baseline.entries !== 'object' || baseline.entries === null || Array.isArray(baseline.entries)) {
        console.error(`❌ Invalid budget baseline format in ${opts.budget}: missing "entries" object.`);
        process.exit(1);
    }

    let diff;
    try {
        diff = compareBudgets(measured.entries, baseline.entries);
    } catch (err) {
        console.error(`❌ Invalid budget baseline ${opts.budget}: ${err.message}`);
        process.exit(1);
    }
    const { grown, shrunk, removed, unchanged } = diff;

    if (grown.length > 0) {
        console.error(`❌ Agent context budget exceeded (${grown.length} ${grown.length === 1 ? 'entry' : 'entries'} grew):`);
        for (const item of grown) {
            const tag = item.isNew ? ' [new]' : '';
            console.error(
                `  + ${item.key}${tag}: ${item.baselineBytes} -> ${item.measuredBytes} bytes (+${item.deltaBytes} B, ~${item.baselineTokens} -> ~${item.measuredTokens} tok, +${item.deltaTokens} tok)`
            );
        }
        console.error('');
        console.error('Trim the added text, or if the increase is intentional, run:');
        console.error('  npm run build && node scripts/context-budget.js --update');
        console.error('and commit scripts/context-budget.json in the same PR so reviewers can see the delta.');
        process.exit(1);
    }

    if (shrunk.length > 0 || removed.length > 0) {
        for (const item of shrunk) {
            console.log(
                `↓ ${item.key}: ${item.baselineBytes} -> ${item.measuredBytes} bytes (${item.deltaBytes} B, ~${item.baselineTokens} -> ~${item.measuredTokens} tok)`
            );
        }
        for (const item of removed) {
            console.log(`↓ ${item.key}: ${item.baselineBytes} -> 0 bytes (removed)`);
        }
        console.log('ℹ️  Context shrank — run "npm run build && node scripts/context-budget.js --update" to tighten the baseline.');
    }

    const totalEntries = unchanged.length + shrunk.length;
    console.log(`✓ Agent context budget OK (${totalEntries} entries checked, 0 grew)`);
    process.exit(0);
};

if (require.main === module) {
    main().catch((err) => {
        console.error(`❌ Unexpected error: ${err && err.message ? err.message : err}`);
        process.exit(1);
    });
}

module.exports = {
    TOKEN_DIVISOR,
    utf8Bytes,
    approxTokens,
    canonicalize,
    serializeToolForContext,
    measureServer,
    measureContext,
    compareBudgets,
    parseArgs,
};
