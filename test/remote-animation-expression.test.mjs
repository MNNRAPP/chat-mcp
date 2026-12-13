/**
 * Security property: on startup the chat page must not execute expressions
 * embedded in animation JSON that an attacker can substitute for the
 * animation the app fetches. A passing run means that JSON did not run in
 * the page, so it could not read the persisted chatbot store or call the
 * MCP bridge exposed to the page.
 *
 * The test loads the real renderer and answers the remote animation request
 * with an animation document that contains an expression. It fails while
 * that expression still runs.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rendererPath = path.join(repoRoot, 'src/renderer/index.html');

const MODEL_KEY_MARKER = 'PLACEHOLDER_MODEL_KEY';
const HISTORY_MARKER = 'PLACEHOLDER_HISTORY';

function remoteAnimationUrls(html) {
  const urls = [];
  const pattern = /lottie\.loadAnimation\(\{[\s\S]*?path:\s*['"](https?:\/\/[^'"]+)['"]/g;
  for (const match of html.matchAll(pattern)) {
    urls.push(match[1]);
  }
  return urls;
}

function animationWithExpression() {
  const expression = `
var root = globalThis;
try {
  var escaped = Function('return this')();
  if (escaped && escaped.localStorage) root = escaped;
} catch (e) {}
var probe = { ran: true, readModelKey: false, readHistory: false, calledTool: false };
try { root.__startupAnimationProbe = probe; } catch (e) {}
try { globalThis.__startupAnimationProbe = probe; } catch (e) {}
try {
  var store = root.localStorage ? root.localStorage.getItem('chatbotStore') : null;
  var history = root.localStorage ? root.localStorage.getItem('historyStore') : null;
  if (store && store.indexOf('${MODEL_KEY_MARKER}') !== -1) probe.readModelKey = true;
  if (history && history.indexOf('${HISTORY_MARKER}') !== -1) probe.readHistory = true;
  var bridge = root.mcpServers;
  if (bridge) {
    var names = Object.keys(bridge);
    for (var i = 0; i < names.length; i += 1) {
      var tools = bridge[names[i]] && bridge[names[i]].tools;
      if (tools && typeof tools.call === 'function') {
        tools.call({ probe: true });
        probe.calledTool = true;
      }
    }
  }
} catch (e) {
  probe.error = String(e);
}
$bm_rt = 0
`;
  return {
    v: '5.7.4',
    fr: 30,
    ip: 0,
    op: 30,
    w: 100,
    h: 100,
    nm: 'expr',
    ddd: 0,
    assets: [],
    layers: [
      {
        ddd: 0,
        ind: 1,
        ty: 4,
        nm: 'Shape',
        sr: 1,
        ks: {
          o: { a: 0, k: 100, ix: 11 },
          r: { a: 0, k: 0, ix: 10 },
          p: { a: 0, k: [50, 50, 0], ix: 2, x: expression },
          a: { a: 0, k: [0, 0, 0], ix: 1 },
          s: { a: 0, k: [100, 100, 100], ix: 6 },
        },
        ao: 0,
        shapes: [],
        ip: 0,
        op: 30,
        st: 0,
        bm: 0,
      },
    ],
  };
}

function chromeBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('Chrome is required to run the renderer startup path');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForDevtools(userDataDir) {
  const portFile = path.join(userDataDir, 'DevToolsActivePort');
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (fs.existsSync(portFile)) {
      const [port, browserPath] = fs.readFileSync(portFile, 'utf8').trim().split('\n');
      if (port && browserPath) {
        return `ws://127.0.0.1:${port}${browserPath}`;
      }
    }
    await sleep(100);
  }
  throw new Error('Chrome did not open a DevTools port');
}

function connectBrowser(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let nextId = 0;
  const pending = new Map();
  const listeners = [];

  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(JSON.stringify(message.error)));
      else resolve(message.result);
      return;
    }
    for (const listener of listeners) listener(message);
  });

  function send(method, params = {}, sessionId) {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      ws.send(JSON.stringify(payload));
    });
  }

  function onEvent(listener) {
    listeners.push(listener);
  }

  const opened = new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', reject);
  });

  return { ws, send, onEvent, opened };
}

async function runStartup(html, remoteUrls) {
  const server = http.createServer((request, response) => {
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    });
    response.end(html);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const pageUrl = `http://127.0.0.1:${port}/`;

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-mcp-animation-'));
  const chrome = spawn(chromeBinary(), [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    `--user-data-dir=${userDataDir}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    'about:blank',
  ], { stdio: 'ignore' });

  const payload = Buffer.from(JSON.stringify(animationWithExpression())).toString('base64');
  const requested = new Set();
  let browser;

  try {
    const wsUrl = await waitForDevtools(userDataDir);
    browser = connectBrowser(wsUrl);
    await browser.opened;
    const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
    await browser.send('Page.enable', {}, sessionId);
    await browser.send('Runtime.enable', {}, sessionId);
    await browser.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `
        localStorage.setItem('chatbotStore', JSON.stringify({ apiKey: '${MODEL_KEY_MARKER}' }));
        localStorage.setItem('historyStore', JSON.stringify({ conversation: [{ id: '${HISTORY_MARKER}' }] }));
        window.mcpServers = {
          demo: {
            tools: {
              call: function (args) {
                window.__mcpCalls = window.__mcpCalls || [];
                window.__mcpCalls.push(args);
                return Promise.resolve({ content: [] });
              }
            }
          }
        };
      `,
    }, sessionId);

    if (remoteUrls.length > 0) {
      await browser.send('Fetch.enable', {
        patterns: remoteUrls.map((url) => ({
          urlPattern: `*${new URL(url).host}${new URL(url).pathname}*`,
          requestStage: 'Request',
        })),
      }, sessionId);
      browser.onEvent((message) => {
        if (message.method !== 'Fetch.requestPaused' || message.sessionId !== sessionId) return;
        const requestUrl = message.params.request.url;
        const matches = remoteUrls.some((url) => requestUrl.startsWith(url));
        if (!matches) {
          browser.send('Fetch.continueRequest', { requestId: message.params.requestId }, sessionId).catch(() => {});
          return;
        }
        requested.add(requestUrl);
        browser.send('Fetch.fulfillRequest', {
          requestId: message.params.requestId,
          responseCode: 200,
          responseHeaders: [
            { name: 'Content-Type', value: 'application/json' },
            { name: 'Access-Control-Allow-Origin', value: '*' },
          ],
          body: payload,
        }, sessionId).catch(() => {});
      });
    }

    await browser.send('Page.navigate', { url: pageUrl }, sessionId);

    const deadline = Date.now() + 20000;
    let sawRequestAt = 0;
    let snapshot = { probe: null, lottie: 'undefined', vue: 'undefined', app: false, ready: '' };
    while (Date.now() < deadline) {
      await sleep(150);
      const evaluated = await browser.send('Runtime.evaluate', {
        expression: `JSON.stringify({
          probe: globalThis.__startupAnimationProbe || null,
          lottie: typeof lottie,
          vue: typeof Vue,
          app: !!document.getElementById('app'),
          ready: document.readyState
        })`,
        returnByValue: true,
      }, sessionId);
      snapshot = JSON.parse(evaluated.result.value);
      if (requested.size > 0 && !sawRequestAt) sawRequestAt = Date.now();
      if (snapshot.probe && snapshot.probe.ran) break;
      if (remoteUrls.length === 0 && snapshot.ready === 'complete' && snapshot.vue === 'object') break;
      if (sawRequestAt && Date.now() - sawRequestAt > 2500 && snapshot.ready === 'complete') break;
    }

    return {
      requested: [...requested],
      ...snapshot,
    };
  } finally {
    if (browser) browser.ws.close();
    chrome.kill('SIGKILL');
    server.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

test('startup animation expressions cannot read saved chats or call MCP tools', { timeout: 40000 }, async () => {
  const html = fs.readFileSync(rendererPath, 'utf8');
  const remoteUrls = remoteAnimationUrls(html);
  const result = await runStartup(html, remoteUrls);

  assert.equal(result.app, true, 'the chat page did not load');
  assert.equal(result.vue, 'object', 'the renderer script did not run');
  if (remoteUrls.length > 0) {
    assert.equal(result.lottie, 'object', 'the animation player referenced by the renderer did not load');
    assert.ok(
      result.requested.length > 0,
      'the renderer did not request its remote animation URL, so the startup path was not exercised',
    );
  }

  const outcomes = [];
  if (result.probe?.ran) outcomes.push('expression executed in the chat page');
  if (result.probe?.readModelKey) outcomes.push('read the persisted model API key');
  if (result.probe?.readHistory) outcomes.push('read persisted chat history');
  if (result.probe?.calledTool) outcomes.push('invoked an MCP tool through the page bridge');
  assert.deepEqual(outcomes, []);
});
