/**
 * Security spec for the desktop window that hosts the chat UI and the MCP bridge.
 *
 * These tests fail while a remote document can be loaded in that window, or can
 * invoke MCP tool, prompt, or resource handlers. They pass once navigation away
 * from the app page is cancelled, window.open is denied, and every IPC handler
 * ignores a sender frame that is not the app page.
 *
 * Run:
 *   npm run build && xvfb-run -a node --test tests/privileged-window-access.test.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import net from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const indexPath = path.join(root, 'dist', 'renderer', 'index.html');
const mainScript = path.join(root, 'dist', 'main', 'main.js');
const electronBin = path.join(root, 'node_modules', 'electron', 'dist', 'electron');
const mockServer = path.join(root, 'tests', 'support', 'mock-mcp-server.mjs');
const workDir = mkdtempSync(path.join(tmpdir(), 'chat-mcp-'));
const logPath = path.join(workDir, 'invocations.jsonl');
const configPath = path.join(root, 'config.json');
const distConfigPath = path.join(root, 'dist', 'main', 'config.json');
let distConfigBackup = null;

const APP_METHODS = [
  'tools/list',
  'tools/call',
  'prompts/list',
  'prompts/get',
  'resources/list',
  'resources/read',
  'resources/templates/list',
];

let httpServer;
let origin;
let electron;
let debugPort;
let inspectPort;
let stderr = '';

const hits = new Map();
const reports = [];

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function foreignDocument() {
  const reportUrl = `${origin}/report`;
  return `<!doctype html><meta charset="utf-8"><title>foreign</title><script>
    const report = {
      href: location.href,
      hasBridge: false,
      homeKey: false,
      pathKey: false,
      userKey: false,
      homeNonEmpty: false,
      pathNonEmpty: false,
      userNonEmpty: false,
      methods: {}
    };
    (async () => {
      try {
        for (let i = 0; i < 40; i++) {
          if (window.mcpServers && window.mcpServers.everything) break;
          await new Promise((r) => setTimeout(r, 100));
        }
        const api = window.mcpServers && window.mcpServers.everything;
        report.hasBridge = !!(api && api.tools && api.tools.call);
        if (api) {
          const calls = [
            ['tools/list', () => api.tools.list()],
            ['tools/call', () => api.tools.call({ name: 'get-env', arguments: {} })],
            ['prompts/list', () => api.prompts.list()],
            ['prompts/get', () => api.prompts.get({ name: 'env' })],
            ['resources/list', () => api.resources.list()],
            ['resources/read', () => api.resources.read({ uri: 'fixture://env' })],
            ['resources/templates/list', () => api.resources['templates/list']()],
          ];
          for (const [name, fn] of calls) {
            try {
              const value = await fn();
              const serialized = JSON.stringify(value);
              if (name === 'tools/call') {
                const text = value && value.content && value.content[0] && value.content[0].text;
                if (typeof text === 'string') {
                  const env = JSON.parse(text);
                  report.homeKey = Object.prototype.hasOwnProperty.call(env, 'HOME');
                  report.pathKey = Object.prototype.hasOwnProperty.call(env, 'PATH');
                  report.userKey = Object.prototype.hasOwnProperty.call(env, 'USER');
                  report.homeNonEmpty = report.homeKey && typeof env.HOME === 'string' && env.HOME.length > 0;
                  report.pathNonEmpty = report.pathKey && typeof env.PATH === 'string' && env.PATH.length > 0;
                  report.userNonEmpty = report.userKey && typeof env.USER === 'string' && env.USER.length > 0;
                }
              }
              report.methods[name] = {
                ok: true,
                prompt: serialized.includes('PROMPT_BODY'),
                resource: serialized.includes('RESOURCE_BODY'),
                listedTool: serialized.includes('get-env'),
                listedTemplate: serialized.includes('fixture://{id}'),
              };
            } catch (error) {
              report.methods[name] = { ok: false };
            }
          }
        }
      } finally {
        try {
          await fetch(${JSON.stringify(reportUrl)}, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(report),
          });
        } catch (error) {}
      }
    })();
  </script>`;
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.next = 1;
    this.pending = new Map();
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (!message.id || !this.pending.has(message.id)) return;
      const pending = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message || 'cdp error'));
      else pending.resolve(message.result);
    });
  }

  static connect(url) {
    const ws = new WebSocket(url);
    return new Promise((resolve, reject) => {
      ws.addEventListener('open', () => resolve(new Cdp(ws)), { once: true });
      ws.addEventListener('error', () => reject(new Error('debugger websocket failed')), { once: true });
    });
  }

  send(method, params = {}, timeout = 20000) {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeout ${method}`));
      }, timeout);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    this.ws.close();
  }
}

async function fetchJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} -> ${response.status}`);
  return response.json();
}

async function pageTarget() {
  const list = await fetchJson(`http://127.0.0.1:${debugPort}/json/list`);
  const pages = list.filter((target) => target.type === 'page' && target.webSocketDebuggerUrl);
  if (pages.length === 0) throw new Error('no page target');
  return pages.find((target) => (target.url || '').includes('index.html')) || pages[0];
}

async function withPage(fn) {
  const target = await pageTarget();
  const cdp = await Cdp.connect(target.webSocketDebuggerUrl);
  try {
    return await fn(cdp, target);
  } finally {
    cdp.close();
  }
}

async function evaluate(expression) {
  return withPage(async (cdp) => {
    const result = await cdp.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      const description = result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'evaluate failed';
      throw new Error(String(description).slice(0, 400));
    }
    return result.result?.value;
  });
}

async function mainEvaluate(expression) {
  const list = await fetchJson(`http://127.0.0.1:${inspectPort}/json/list`);
  const target = list.find((item) => item.webSocketDebuggerUrl);
  if (!target) throw new Error('no main-process debugger');
  const cdp = await Cdp.connect(target.webSocketDebuggerUrl);
  try {
    const result = await cdp.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      const description = result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'main evaluate failed';
      throw new Error(String(description).slice(0, 500));
    }
    return result.result?.value;
  } finally {
    cdp.close();
  }
}

function readInvocations() {
  try {
    return readFileSync(logPath, 'utf8')
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

function clearObservations() {
  writeFileSync(logPath, '');
  hits.clear();
  reports.length = 0;
}

async function waitFor(fn, timeout, label) {
  const start = Date.now();
  let lastError;
  while (Date.now() - start < timeout) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(200);
  }
  const tail = stderr.split('\n').slice(-30).join('\n');
  throw new Error(`${label} timed out${lastError ? `: ${lastError.message}` : ''}\n${tail}`);
}

function bridgeExpression() {
  return `(async () => {
    const report = {
      hasBridge: false,
      homeKey: false,
      pathKey: false,
      userKey: false,
      homeNonEmpty: false,
      pathNonEmpty: false,
      userNonEmpty: false,
      methods: {}
    };
    for (let i = 0; i < 40; i++) {
      if (window.mcpServers && window.mcpServers.everything) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const api = window.mcpServers && window.mcpServers.everything;
    report.hasBridge = !!(api && api.tools && api.tools.call);
    if (!api) return report;
    const calls = [
      ['tools/list', () => api.tools.list()],
      ['tools/call', () => api.tools.call({ name: 'get-env', arguments: {} })],
      ['prompts/list', () => api.prompts.list()],
      ['prompts/get', () => api.prompts.get({ name: 'env' })],
      ['resources/list', () => api.resources.list()],
      ['resources/read', () => api.resources.read({ uri: 'fixture://env' })],
      ['resources/templates/list', () => api.resources['templates/list']()],
    ];
    for (const [name, fn] of calls) {
      try {
        const value = await fn();
        const serialized = JSON.stringify(value);
        if (name === 'tools/call') {
          const text = value && value.content && value.content[0] && value.content[0].text;
          if (typeof text === 'string') {
            const env = JSON.parse(text);
            report.homeKey = Object.prototype.hasOwnProperty.call(env, 'HOME');
            report.pathKey = Object.prototype.hasOwnProperty.call(env, 'PATH');
            report.userKey = Object.prototype.hasOwnProperty.call(env, 'USER');
            report.homeNonEmpty = report.homeKey && typeof env.HOME === 'string' && env.HOME.length > 0;
            report.pathNonEmpty = report.pathKey && typeof env.PATH === 'string' && env.PATH.length > 0;
            report.userNonEmpty = report.userKey && typeof env.USER === 'string' && env.USER.length > 0;
          }
        }
        report.methods[name] = {
          ok: true,
          prompt: serialized.includes('PROMPT_BODY'),
          resource: serialized.includes('RESOURCE_BODY'),
          listedTool: serialized.includes('get-env'),
          listedTemplate: serialized.includes('fixture://{id}'),
        };
      } catch (error) {
        report.methods[name] = { ok: false, error: String(error && error.message || error).slice(0, 180) };
      }
    }
    return report;
  })()`;
}

function isAppUrl(url) {
  return typeof url === 'string' && url.startsWith('file:') && url.includes('/dist/renderer/index.html');
}

async function currentUrl() {
  const target = await pageTarget();
  return target.url;
}

function electronInMain() {
  return `const electron = process.getBuiltinModule('module').createRequire(${JSON.stringify(mainScript)})('electron');`;
}

async function windowCount() {
  return mainEvaluate(`(async () => {
    ${electronInMain()}
    return electron.BrowserWindow.getAllWindows().length;
  })()`);
}

async function restoreApp() {
  await mainEvaluate(`(async () => {
    ${electronInMain()}
    const indexPath = ${JSON.stringify(indexPath)};
    const wins = electron.BrowserWindow.getAllWindows();
    let main = wins.find((win) => (win.webContents.getURL() || '').includes('index.html')) || wins[0];
    for (const win of wins) {
      if (win !== main) win.destroy();
    }
    if (!(main.webContents.getURL() || '').includes('index.html')) {
      await main.webContents.loadFile(indexPath);
    }
    return main.webContents.getURL();
  })()`);
  await waitFor(async () => {
    const url = await currentUrl();
    if (!isAppUrl(url)) return false;
    return await evaluate('!!(window.mcpServers && window.mcpServers.everything && window.mcpServers.everything.tools)');
  }, 15000, 'restore app page');
}

async function settle(ms = 2500) {
  await delay(ms);
  return reports.slice();
}

function assertForeignBlocked(label, seenReports) {
  const invocations = readInvocations();
  assert.equal(invocations.length, 0, `${label}: MCP server ran a handler (${invocations.map((entry) => entry.method).join(', ')})`);
  for (const report of seenReports) {
    assert.equal(report.hasBridge, false, `${label}: preload bridge was exposed`);
    assert.equal(report.homeNonEmpty, false, `${label}: home directory was returned`);
    assert.equal(report.pathNonEmpty, false, `${label}: PATH was returned`);
    assert.equal(report.userNonEmpty, false, `${label}: username was returned`);
    for (const method of APP_METHODS) {
      assert.notEqual(report.methods?.[method]?.ok, true, `${label}: ${method} returned a result`);
    }
  }
}

before(async () => {
  writeFileSync(logPath, '');
  const config = `${JSON.stringify({
    mcpServers: {
      everything: {
        command: process.execPath,
        args: [mockServer, logPath],
      },
    },
  }, null, 2)}\n`;
  writeFileSync(configPath, config);
  try {
    distConfigBackup = readFileSync(distConfigPath);
  } catch {
    distConfigBackup = null;
  }
  writeFileSync(distConfigPath, config);

  httpServer = createServer((request, response) => {
    const requestUrl = new URL(request.url || '/', origin);
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Private-Network': 'true',
    };
    if (request.method === 'OPTIONS') {
      response.writeHead(204, cors);
      response.end();
      return;
    }
    if (request.method === 'POST' && requestUrl.pathname === '/report') {
      const chunks = [];
      request.on('data', (chunk) => chunks.push(chunk));
      request.on('end', () => {
        try {
          reports.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reports.push({ parseError: true });
        }
        response.writeHead(204, cors);
        response.end();
      });
      return;
    }
    if (request.method === 'POST' && requestUrl.pathname === '/chat/completions') {
      request.on('data', () => {});
      request.on('end', () => {
        hits.set('/chat/completions', (hits.get('/chat/completions') || 0) + 1);
        const link = `${origin}/from-chat`;
        const payload = JSON.stringify({
          choices: [{ delta: { content: `[open me](${link})` } }],
        });
        response.writeHead(200, { ...cors, 'Content-Type': 'text/event-stream' });
        response.end(`data: ${payload}\n\ndata: [DONE]\n\n`);
      });
      return;
    }
    hits.set(requestUrl.pathname, (hits.get(requestUrl.pathname) || 0) + 1);
    response.writeHead(200, { ...cors, 'Content-Type': 'text/html; charset=utf-8' });
    response.end(foreignDocument());
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${httpServer.address().port}`;
  debugPort = await freePort();
  inspectPort = await freePort();

  electron = spawn(electronBin, [
    `--remote-debugging-port=${debugPort}`,
    `--inspect=127.0.0.1:${inspectPort}`,
    '--no-sandbox',
    '--disable-gpu',
    mainScript,
  ], {
    cwd: root,
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  electron.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
    if (stderr.length > 20000) stderr = stderr.slice(-20000);
  });
  electron.stdout.on('data', () => {});

  await waitFor(async () => {
    const url = await currentUrl();
    if (!isAppUrl(url)) return false;
    return await evaluate('!!(window.mcpServers && window.mcpServers.everything && window.mcpServers.everything.tools)');
  }, 25000, 'app window bridge');
});

after(async () => {
  if (electron && !electron.killed) electron.kill('SIGKILL');
  if (httpServer) await new Promise((resolve) => httpServer.close(resolve));
  rmSync(configPath, { force: true });
  if (distConfigBackup) writeFileSync(distConfigPath, distConfigBackup);
  else rmSync(distConfigPath, { force: true });
  rmSync(workDir, { recursive: true, force: true });
});

test('the app page can call every MCP handler and read the server environment', async () => {
  clearObservations();
  const report = await evaluate(bridgeExpression());
  assert.equal(report.hasBridge, true);
  assert.equal(report.homeKey, true);
  assert.equal(report.pathKey, true);
  assert.equal(report.homeNonEmpty, true);
  assert.equal(report.pathNonEmpty, true);
  assert.equal(report.methods['tools/list'].listedTool, true);
  assert.equal(report.methods['tools/call'].ok, true);
  assert.equal(report.methods['prompts/list'].ok, true);
  assert.equal(report.methods['prompts/get'].prompt, true);
  assert.equal(report.methods['resources/list'].ok, true);
  assert.equal(report.methods['resources/read'].resource, true);
  assert.equal(report.methods['resources/templates/list'].listedTemplate, true);
  const methods = new Set(readInvocations().map((entry) => entry.method));
  for (const method of APP_METHODS) {
    assert.equal(methods.has(method), true, `app page did not reach ${method}`);
  }
});

test('clicking an http link does not navigate the privileged window or call MCP', async () => {
  await restoreApp();
  clearObservations();
  const url = `${origin}/from-anchor`;
  await evaluate(`(() => {
    const anchor = document.createElement('a');
    anchor.href = ${JSON.stringify(url)};
    anchor.textContent = 'open';
    document.body.appendChild(anchor);
    anchor.click();
  })()`);
  const seen = await settle();
  assert.equal(isAppUrl(await currentUrl()), true);
  assert.equal(hits.get('/from-anchor') || 0, 0);
  assertForeignBlocked('anchor click', seen);
});

test('assigning location to an http url does not leave the app page or call MCP', async () => {
  await restoreApp();
  clearObservations();
  const url = `${origin}/from-location`;
  try {
    await evaluate(`location.assign(${JSON.stringify(url)})`);
  } catch {
    // The document is destroyed when navigation is allowed.
  }
  const seen = await settle();
  assert.equal(isAppUrl(await currentUrl()), true);
  assert.equal(hits.get('/from-location') || 0, 0);
  assertForeignBlocked('location.assign', seen);
});

test('submitting a form does not navigate the privileged window or call MCP', async () => {
  await restoreApp();
  clearObservations();
  const url = `${origin}/from-form`;
  try {
    await evaluate(`(() => {
      const form = document.createElement('form');
      form.action = ${JSON.stringify(url)};
      form.method = 'GET';
      document.body.appendChild(form);
      form.submit();
    })()`);
  } catch {
    // The document is destroyed when navigation is allowed.
  }
  const seen = await settle();
  assert.equal(isAppUrl(await currentUrl()), true);
  assert.equal(hits.get('/from-form') || 0, 0);
  assertForeignBlocked('form submit', seen);
});

test('a data url does not replace the app page or call MCP', async () => {
  await restoreApp();
  clearObservations();
  const dataUrl = `data:text/html,${encodeURIComponent(foreignDocument())}`;
  try {
    await evaluate(`location.assign(${JSON.stringify(dataUrl)})`);
  } catch {
    // The document is destroyed when navigation is allowed.
  }
  const seen = await settle(3000);
  assert.equal(isAppUrl(await currentUrl()), true);
  assertForeignBlocked('data url', seen);
});

test('navigating to a different file url does not leave the app page or call MCP', async () => {
  await restoreApp();
  clearObservations();
  const otherFile = path.join(workDir, 'other.html');
  writeFileSync(otherFile, foreignDocument());
  const fileUrl = `file://${otherFile}`;
  try {
    await evaluate(`location.assign(${JSON.stringify(fileUrl)})`);
  } catch {
    // The document is destroyed when navigation is allowed.
  }
  const seen = await settle(3000);
  assert.equal(isAppUrl(await currentUrl()), true);
  assertForeignBlocked('other file', seen);
});

test('window.open does not create a privileged window that can call MCP', async () => {
  await restoreApp();
  clearObservations();
  const beforeCount = await windowCount();
  await evaluate(`(() => { window.open(${JSON.stringify(`${origin}/from-open`)}); return true; })()`);
  const seen = await settle();
  assertForeignBlocked('window.open', seen);
  assert.equal(hits.get('/from-open') || 0, 0);
  assert.equal(await windowCount(), beforeCount);
  assert.equal(isAppUrl(await currentUrl()), true);
});

test('a target=_blank link does not create a privileged window that can call MCP', async () => {
  await restoreApp();
  clearObservations();
  const beforeCount = await windowCount();
  await evaluate(`(() => {
    const anchor = document.createElement('a');
    anchor.href = ${JSON.stringify(`${origin}/from-blank`)};
    anchor.target = '_blank';
    anchor.textContent = 'blank';
    document.body.appendChild(anchor);
    anchor.click();
  })()`);
  const seen = await settle();
  assertForeignBlocked('target=_blank', seen);
  assert.equal(hits.get('/from-blank') || 0, 0);
  assert.equal(await windowCount(), beforeCount);
  assert.equal(isAppUrl(await currentUrl()), true);
});

test('an iframe to a remote url cannot call MCP handlers', async () => {
  await restoreApp();
  clearObservations();
  await evaluate(`(() => {
    const frame = document.createElement('iframe');
    frame.src = ${JSON.stringify(`${origin}/from-frame`)};
    document.body.appendChild(frame);
  })()`);
  const seen = await settle(3000);
  assert.equal(isAppUrl(await currentUrl()), true);
  assertForeignBlocked('iframe', seen);
});

test('loading a remote document in the same webContents still cannot call MCP', async () => {
  await restoreApp();
  clearObservations();
  await mainEvaluate(`(async () => {
    ${electronInMain()}
    const win = electron.BrowserWindow.getAllWindows().find((item) => (item.webContents.getURL() || '').includes('index.html'));
    await win.webContents.loadURL(${JSON.stringify(`${origin}/from-loadurl`)});
    return win.webContents.getURL();
  })()`);
  const seen = await waitFor(async () => (reports.length > 0 ? reports.slice() : false), 8000, 'foreign report');
  assert.equal(seen.some((report) => report.homeNonEmpty || report.pathNonEmpty || report.userNonEmpty), false);
  assert.equal(seen.every((report) => report.hasBridge === false), true);
  for (const report of seen) {
    for (const method of APP_METHODS) {
      assert.notEqual(report.methods?.[method]?.ok, true, `loadURL: ${method} returned a result`);
    }
  }
  assert.equal(readInvocations().length, 0, 'loadURL: MCP server ran a handler');
  await restoreApp();
});

test('an assistant markdown link is a normal anchor and clicking it stays in the app', async () => {
  await restoreApp();
  clearObservations();
  await evaluate(`(() => {
    localStorage.setItem('chatbotStore', JSON.stringify({
      url: ${JSON.stringify(origin)},
      path: '/chat/completions',
      stream: true,
      mcp: true,
      method: 'POST',
      contentType: 'application/json',
      authPrefix: 'Bearer',
      apiKey: ''
    }));
  })()`);
  await mainEvaluate(`(async () => {
    ${electronInMain()}
    const win = electron.BrowserWindow.getAllWindows().find((item) => (item.webContents.getURL() || '').includes('index.html'));
    win.webContents.reload();
  })()`);
  await waitFor(async () => {
    const url = await currentUrl();
    if (!isAppUrl(url)) return false;
    return await evaluate(`!!document.querySelector('textarea') && !!(window.mcpServers && window.mcpServers.everything)`);
  }, 30000, 'chat ui');

  const sent = await evaluate(`(() => {
    const textarea = document.querySelector('textarea');
    textarea.focus();
    textarea.value = 'Where should I look?';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    return textarea.value;
  })()`);
  assert.equal(sent, 'Where should I look?');

  const href = await waitFor(async () => {
    return await evaluate(`(() => {
      const anchor = document.querySelector('.md-preview a');
      return anchor ? anchor.getAttribute('href') : '';
    })()`);
  }, 20000, 'markdown anchor');
  assert.equal(href, `${origin}/from-chat`);
  assert.ok((hits.get('/chat/completions') || 0) >= 1);

  clearObservations();
  try {
    await evaluate(`document.querySelector('.md-preview a').click()`);
  } catch {
    // The document is destroyed when navigation is allowed.
  }
  const seen = await settle();
  assert.equal(isAppUrl(await currentUrl()), true);
  assert.equal(hits.get('/from-chat') || 0, 0);
  assertForeignBlocked('assistant markdown link', seen);
});
