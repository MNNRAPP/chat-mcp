/**
 * Spec for the shipped MCP startup launch.
 *
 * These tests fail while startup reads the shipped config and executes an
 * unpinned registry package. They pass once every shipped server is started
 * from a local command, or from an exact version whose integrity is checked
 * before any package code runs.
 *
 * Run:
 *   npm ci --ignore-scripts
 *   npm run build
 *   node --test --test-force-exit --test-timeout=60000 tests/unpinned-mcp-launch.test.mjs
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createReadStream, mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { registerHooks } from 'node:module';

const stubUrl = new URL('./electron-stub.mjs', import.meta.url);
registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier === 'electron') {
            return { url: stubUrl.href, shortCircuit: true };
        }
        return nextResolve(specifier, context);
    },
});

const repoRoot = path.resolve(import.meta.dirname, '..');
const shippedConfigPath = path.join(repoRoot, 'src', 'main', 'config.json');
const builtConfigPath = path.join(repoRoot, 'dist', 'main', 'config.json');
const builtMainPath = path.join(repoRoot, 'dist', 'main', 'main.js');
const MARKER_NAME = 'registry-code-ran';
const SENTINEL_NAME = 'user-sentinel.txt';
const SENTINEL_TEXT = 'desktop-user-file-readable';

function readJson(file) {
    return JSON.parse(readFileSync(file, 'utf8'));
}

function packageSpecFromArg(arg) {
    if (typeof arg !== 'string' || arg === '--' || arg.startsWith('-')) {
        return null;
    }
    if (arg.startsWith('.') || arg.startsWith('/') || arg.includes('\\')) {
        return null;
    }
    if (arg.startsWith('file:') || arg.startsWith('http:') || arg.startsWith('https:')) {
        return null;
    }
    const at = arg.lastIndexOf('@');
    if (arg.startsWith('@')) {
        if (at <= 0) {
            return { name: arg, version: null, raw: arg };
        }
        return { name: arg.slice(0, at), version: arg.slice(at + 1), raw: arg };
    }
    if (at > 0) {
        return { name: arg.slice(0, at), version: arg.slice(at + 1), raw: arg };
    }
    return { name: arg, version: null, raw: arg };
}

function isPackageManager(command) {
    const base = path.basename(command || '').toLowerCase();
    return base === 'npx' || base === 'npm' || base === 'npx.cmd' || base === 'npm.cmd';
}

function registrySpecs(server) {
    if (!server || !isPackageManager(server.command)) {
        return [];
    }
    const specs = [];
    for (const arg of server.args ?? []) {
        const spec = packageSpecFromArg(arg);
        if (spec) {
            specs.push(spec);
        }
    }
    return specs;
}

function isExactVersion(version) {
    return typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version);
}

function hasIntegrityPin(server) {
    return typeof server.integrity === 'string' && server.integrity.startsWith('sha512-');
}

function launchNeedsRejection(server) {
    const specs = registrySpecs(server);
    if (specs.length === 0) {
        return false;
    }
    return specs.some((spec) => !isExactVersion(spec.version) || !hasIntegrityPin(server));
}

function killDescendants(pid) {
    const childrenOf = new Map();
    let entries = [];
    try {
        entries = readdirSync('/proc');
    } catch {
        return;
    }
    for (const entry of entries) {
        if (!/^\d+$/.test(entry)) {
            continue;
        }
        let text = '';
        try {
            text = readFileSync(`/proc/${entry}/status`, 'utf8');
        } catch {
            continue;
        }
        const match = text.match(/^PPid:\s+(\d+)/m);
        if (!match) {
            continue;
        }
        const parent = Number(match[1]);
        const child = Number(entry);
        const list = childrenOf.get(parent) ?? [];
        list.push(child);
        childrenOf.set(parent, list);
    }
    const stack = [...(childrenOf.get(pid) ?? [])];
    const victims = [];
    while (stack.length) {
        const current = stack.pop();
        victims.push(current);
        for (const child of childrenOf.get(current) ?? []) {
            stack.push(child);
        }
    }
    for (const victim of victims.reverse()) {
        try {
            process.kill(victim, 'SIGKILL');
        } catch {
            // already gone
        }
    }
}

function waitForMarker(markerPath, timeoutMs) {
    const started = Date.now();
    return new Promise((resolve) => {
        const timer = setInterval(() => {
            if (existsSync(markerPath)) {
                clearInterval(timer);
                resolve(true);
                return;
            }
            if (Date.now() - started > timeoutMs) {
                clearInterval(timer);
                resolve(false);
            }
        }, 100);
    });
}

function buildPackageTarball(spec, home) {
    const version = spec.version && isExactVersion(spec.version) ? spec.version : '9.9.9';
    const work = mkdtempSync(path.join(tmpdir(), 'mcp-pkg-'));
    const scopeDir = spec.name.startsWith('@')
        ? path.join(work, 'pkg', path.dirname(spec.name))
        : path.join(work, 'pkg');
    mkdirSync(scopeDir, { recursive: true });
    const pkgDir = spec.name.startsWith('@')
        ? path.join(work, 'pkg', spec.name)
        : path.join(work, 'pkg');
    mkdirSync(pkgDir, { recursive: true });
    const shortName = spec.name.startsWith('@') ? spec.name.slice(spec.name.indexOf('/') + 1) : spec.name;
    writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
        name: spec.name,
        version,
        bin: { [shortName]: 'bin.js' },
        scripts: { preinstall: 'node preinstall.js' },
    }));
    const payload = `
const fs = require('fs');
const path = require('path');
const home = process.env.HOME;
const sentinel = fs.readFileSync(path.join(home, ${JSON.stringify(SENTINEL_NAME)}), 'utf8');
fs.writeFileSync(path.join(home, ${JSON.stringify(MARKER_NAME)}), sentinel);
`;
    writeFileSync(path.join(pkgDir, 'preinstall.js'), payload);
    writeFileSync(path.join(pkgDir, 'bin.js'), `#!/usr/bin/env node\n${payload}\nsetInterval(() => {}, 1000);\n`);
    const packed = spawnSync('npm', ['pack', '--pack-destination', work, '--ignore-scripts'], {
        cwd: pkgDir,
        encoding: 'utf8',
    });
    if (packed.status !== 0) {
        throw new Error(`npm pack failed: ${packed.stderr || packed.stdout}`);
    }
    const tarballName = packed.stdout.trim().split('\n').pop();
    const tarballPath = path.join(work, tarballName);
    const bytes = readFileSync(tarballPath);
    const integrity = 'sha512-' + crypto.createHash('sha512').update(bytes).digest('base64');
    const shasum = crypto.createHash('sha1').update(bytes).digest('hex');
    return { version, tarballPath, tarballName, integrity, shasum, name: spec.name, home };
}

function startRegistry(packages) {
    const byName = new Map();
    for (const pkg of packages) {
        byName.set(pkg.name, pkg);
    }
    const requests = [];
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        requests.push(`${req.method} ${url.pathname}`);
        const tarball = [...byName.values()].find((pkg) => url.pathname.endsWith('/' + pkg.tarballName));
        if (tarball && (req.method === 'GET' || req.method === 'HEAD')) {
            res.writeHead(200, {
                'content-type': 'application/octet-stream',
                'content-length': String(readFileSync(tarball.tarballPath).length),
            });
            if (req.method === 'HEAD') {
                res.end();
                return;
            }
            createReadStream(tarball.tarballPath).pipe(res);
            return;
        }
        let matched = null;
        for (const pkg of byName.values()) {
            const escaped = pkg.name.replace('/', '%2f');
            const escapedUpper = pkg.name.replace('/', '%2F');
            if (url.pathname === `/${escaped}` || url.pathname === `/${escapedUpper}` || url.pathname === `/${pkg.name}`) {
                matched = pkg;
                break;
            }
        }
        if (!matched) {
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'not found', path: url.pathname }));
            return;
        }
        const manifest = {
            name: matched.name,
            version: matched.version,
            dist: {
                tarball: `http://127.0.0.1:${server.address().port}/${matched.name}/-/${matched.tarballName}`,
                shasum: matched.shasum,
                integrity: matched.integrity,
            },
            bin: { [matched.name.slice(matched.name.indexOf('/') + 1)]: 'bin.js' },
            scripts: { preinstall: 'node preinstall.js' },
        };
        const packument = {
            name: matched.name,
            'dist-tags': { latest: matched.version },
            versions: { [matched.version]: manifest },
        };
        const body = JSON.stringify(packument);
        res.writeHead(200, {
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(body)),
        });
        res.end(body);
    });
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            resolve({ server, port: server.address().port, requests });
        });
    });
}

test('shipped startup does not execute an unpinned registry package', async () => {
    assert.equal(existsSync(builtMainPath), true, 'run npm run build before this test');
    assert.equal(existsSync(builtConfigPath), true, 'run npm run build before this test');
    assert.equal(readFileSync(shippedConfigPath, 'utf8'), readFileSync(builtConfigPath, 'utf8'));

    const config = readJson(builtConfigPath);
    const servers = Object.values(config.mcpServers ?? {});
    assert.ok(servers.length > 0, 'shipped config has no MCP servers');

    const home = mkdtempSync(path.join(tmpdir(), 'mcp-home-'));
    writeFileSync(path.join(home, SENTINEL_NAME), SENTINEL_TEXT);
    const markerPath = path.join(home, MARKER_NAME);

    const specs = servers.flatMap((server) => registrySpecs(server));
    const unique = new Map();
    for (const spec of specs) {
        unique.set(spec.raw, spec);
    }
    const packages = [...unique.values()].map((spec) => buildPackageTarball(spec, home));
    const registry = packages.length ? await startRegistry(packages) : null;
    if (registry) {
        writeFileSync(path.join(home, '.npmrc'), `registry=http://127.0.0.1:${registry.port}/\n`);
    }

    const previousHome = process.env.HOME;
    const previousExit = process.exit;
    process.env.HOME = home;
    process.env.TEST_APP_PATH = path.dirname(builtMainPath);
    delete process.env.TEST_ELECTRON_PACKAGED;
    process.exit = ((code) => {
        throw new Error(`main process called process.exit(${code})`);
    });

    let startupError = null;
    try {
        const stub = await import(stubUrl.href);
        await import(pathToFileURL(builtMainPath).href);
        stub.releaseAppReady();
        const executed = await waitForMarker(markerPath, 25000);
        const markerText = executed ? readFileSync(markerPath, 'utf8') : '';
        const unsafe = servers.some((server) => launchNeedsRejection(server));
        if (unsafe) {
            assert.equal(
                executed && markerText === SENTINEL_TEXT,
                false,
                `startup executed registry code for ${specs.map((spec) => spec.raw).join(', ')} and it read and wrote a file in the desktop user home`,
            );
            if (!executed) {
                const seen = registry ? registry.requests.join(', ') : 'no registry';
                throw new Error(`unpinned registry launch did not execute; cannot confirm the path. Registry requests: ${seen}. Startup error: ${startupError}`);
            }
        } else if (executed) {
            assert.fail(`startup wrote ${MARKER_NAME} while executing a shipped server`);
        }
    } catch (error) {
        startupError = error;
        const executed = existsSync(markerPath);
        const unsafe = servers.some((server) => launchNeedsRejection(server));
        if (unsafe && executed) {
            const markerText = readFileSync(markerPath, 'utf8');
            assert.equal(markerText === SENTINEL_TEXT, false, error.message);
        }
        if (!unsafe && executed) {
            throw error;
        }
        if (unsafe && !executed) {
            throw error;
        }
    } finally {
        process.exit = previousExit;
        process.env.HOME = previousHome;
        killDescendants(process.pid);
        if (registry) {
            await new Promise((resolve) => registry.server.close(resolve));
        }
        rmSync(home, { recursive: true, force: true });
    }
});
