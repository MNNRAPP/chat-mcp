/**
 * Security tests for unbounded buffering of one chat completion.
 *
 * The desktop client loads src/renderer/index.html and posts the conversation
 * to the configured chat endpoint (https://api2.aiql.com/chat/completions by
 * default, streaming on). These tests serve that same page and answer the
 * completion request from a local stand-in for that endpoint.
 *
 * A passing run means one completion cannot keep the renderer consuming an
 * open-ended body: the client stops accepting bytes before the safety
 * backstop below, and a normal short reply is still kept. The backstop is
 * only here so a client with no bound does not exhaust the test process. It
 * is not a prescribed cap.
 *
 * Run:
 *   node --test tests/unbounded-reply-buffer.test.mjs
 *
 * The attack cases fail while the renderer buffers an entire completion.
 */

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, test, before, after } from 'node:test';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pageHtml = readFileSync(path.join(repoRoot, 'src/renderer/index.html'));

const CHUNK_CHARS = 64 * 1024;
const SAFETY_BYTES = 8 * 1024 * 1024;
const STALL_MS = 1500;
const PAGE_TIMEOUT_MS = 90000;

const SHORT_STREAM_REPLY = 'short reply kept';
const SHORT_PLAIN_REPLY = 'short plain reply kept';

describe('unbounded chat completion buffering', { concurrency: 1, timeout: 300000 }, () => {
  /** @type {http.Server} */
  let server;
  let origin;
  /** @type {import('node:child_process').ChildProcess} */
  let chrome;
  /** @type {WebSocket} */
  let ws;
  let nextMessageId = 1;
  /** @type {Map<number, {resolve: Function, reject: Function}>} */
  const pending = new Map();
  /** @type {{ mode: string, result: null | { accepted: number, stopped: boolean, limit: number, payloadChars: number } }} */
  const attack = { mode: 'idle', result: null, waiter: null };

  before(async () => {
    server = http.createServer(async (req, res) => {
      try {
        await handleRequest(req, res);
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(500);
        }
        res.destroy();
        console.error('test server error', error);
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${server.address().port}`;

    const profile = mkdtempSync(path.join(tmpdir(), 'chat-mcp-reply-bounds-'));
    chrome = spawn('/usr/local/bin/google-chrome', [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--enable-precise-memory-info',
      '--js-flags=--expose-gc',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] });

    const browserWs = await new Promise((resolve, reject) => {
      let stderr = '';
      const timer = setTimeout(() => reject(new Error(`Chrome did not open a DevTools port.\n${stderr}`)), 20000);
      chrome.stderr.on('data', (buf) => {
        stderr += buf.toString();
        const match = stderr.match(/DevTools listening on (ws:\/\/\S+)/);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      chrome.on('exit', (code) => reject(new Error(`Chrome exited ${code} before DevTools was ready.\n${stderr}`)));
    });

    const debugPort = new URL(browserWs).port;
    const created = await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(origin + '/')}`, {
      method: 'PUT',
    }).then((response) => response.json());
    ws = new WebSocket(created.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (!message.id || !pending.has(message.id)) {
        return;
      }
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) {
        reject(new Error(`${message.error.message || 'CDP error'}`));
      } else {
        resolve(message.result);
      }
    });
    await cdp('Runtime.enable');
    await cdp('Page.enable');
    await waitForApp();
  });

  after(async () => {
    try {
      ws?.close();
    } catch {
      // The browser may already be gone.
    }
    chrome?.kill('SIGKILL');
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('ships pointed at a streaming chat completion endpoint', async () => {
    await reloadApp();
    const config = await readConfig();
    assert.equal(config.url, 'https://api2.aiql.com');
    assert.equal(config.path, '/chat/completions');
    assert.equal(config.stream, true);
    assert.equal(config.method, 'POST');
  });

  test('keeps a short streaming completion', async () => {
    await reloadApp();
    const body = await sendCompletion('short-stream');
    assert.equal(body.requestBody.stream, true);
    const text = await waitForAssistantText(SHORT_STREAM_REPLY);
    assert.equal(text, SHORT_STREAM_REPLY);
  });

  test('keeps a short non-streaming completion', async () => {
    await reloadApp();
    const body = await sendCompletion('short-plain', { stream: false });
    assert.equal(body.requestBody.stream, false);
    const text = await waitForAssistantText(SHORT_PLAIN_REPLY);
    assert.equal(text, SHORT_PLAIN_REPLY);
  });

  test('stops accepting an open-ended streamed content reply', async () => {
    await assertCompletionIsBounded('stream-content');
  });

  test('stops accepting an open-ended streamed reasoning reply', async () => {
    await assertCompletionIsBounded('stream-reasoning');
  });

  test('stops accepting open-ended streamed tool-call arguments', async () => {
    // A flood of distinct tool_calls is the same reader and parseTool push.
    // The transcript renders every call, so a separate flood large enough to
    // prove a missing bound spends minutes painting. Stopping this read bounds
    // that push as well.
    await assertCompletionIsBounded('stream-tool-arguments');
  });

  test('stops accepting an open-ended non-JSON data line', async () => {
    await assertCompletionIsBounded('stream-raw');
  });

  test('stops accepting an open-ended line with no newline', async () => {
    await assertCompletionIsBounded('stream-no-newline');
  });

  test('stops accepting an open-ended non-streaming body before it is parsed', async () => {
    await assertCompletionIsBounded('plain-body', { stream: false });
  });

  test('stops accepting an open-ended error body before it is parsed', async () => {
    await assertCompletionIsBounded('error-body');
  });

  async function assertCompletionIsBounded(mode, options = {}) {
    await reloadApp();
    const result = await sendCompletion(mode, options);
    assert.equal(result.requestPath, '/chat/completions');
    assert.ok(result.accepted > 0, 'the completion response was never read');
    assert.ok(
      result.stopped && result.accepted < result.limit / 2,
      `one completion kept accepting the response until ${result.accepted} bytes ` +
      `(safety backstop ${result.limit}); payload characters queued ${result.payloadChars}`,
    );
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url || '/', origin);
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(pageHtml);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/chat/completions') {
      if (attack.mode === 'idle' || attack.busy) {
        res.writeHead(204);
        res.end();
        return;
      }
      attack.busy = true;
      const rawBody = await readIncoming(req);
      const requestBody = JSON.parse(rawBody || '{}');
      if (attack.mode === 'short-stream') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.end(
          `data: ${JSON.stringify({ choices: [{ delta: { content: SHORT_STREAM_REPLY } }] })}\n\n` +
          'data: [DONE]\n\n',
        );
        attack.busy = false;
        finishAttack({ accepted: 0, stopped: true, limit: SAFETY_BYTES, payloadChars: 0, requestPath: url.pathname, requestBody });
        return;
      }
      if (attack.mode === 'short-plain') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: SHORT_PLAIN_REPLY } }] }));
        attack.busy = false;
        finishAttack({ accepted: 0, stopped: true, limit: SAFETY_BYTES, payloadChars: 0, requestPath: url.pathname, requestBody });
        return;
      }
      const status = attack.mode === 'error-body' ? 500 : 200;
      const limit = attack.limit || SAFETY_BYTES;
      const contentType = attack.mode === 'stream-content' || attack.mode === 'stream-reasoning' ||
        attack.mode === 'stream-tool-arguments' || attack.mode === 'stream-raw' ||
        attack.mode === 'stream-no-newline'
        ? 'text/event-stream'
        : 'application/json';
      res.writeHead(status, { 'Content-Type': contentType, 'Cache-Control': 'no-cache' });
      const pumped = await pumpUnbounded(res, attack.mode, limit);
      finishAttack({ ...pumped, requestPath: url.pathname, requestBody });
      attack.busy = false;
      res.destroy();
      return;
    }
    res.writeHead(404);
    res.end();
  }

  function finishAttack(result) {
    attack.result = result;
    attack.waiter?.(result);
    attack.waiter = null;
  }

  async function pumpUnbounded(res, mode, limit) {
    let accepted = 0;
    let payloadChars = 0;
    let toolIndex = 0;
    res.on('error', () => {});
    while (accepted < limit) {
      const frame = nextFrame(mode, toolIndex);
      toolIndex += 1;
      payloadChars += frame.payloadChars;
      if (res.destroyed || res.writableEnded) {
        return { accepted, stopped: true, limit, payloadChars };
      }
      let ok = false;
      try {
        ok = res.write(frame.bytes);
      } catch {
        return { accepted, stopped: true, limit, payloadChars };
      }
      accepted += frame.bytes.length;
      if (!ok) {
        const drained = await waitForDrain(res, STALL_MS);
        if (!drained) {
          return { accepted, stopped: true, limit, payloadChars };
        }
      } else {
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
    return { accepted, stopped: false, limit, payloadChars };
  }

  function nextFrame(mode, toolIndex) {
    const filler = (char) => char.repeat(CHUNK_CHARS);
    if (mode === 'stream-content') {
      return sse({ choices: [{ delta: { content: filler('A') } }] }, CHUNK_CHARS);
    }
    if (mode === 'stream-reasoning') {
      return sse({ choices: [{ delta: { reasoning_content: filler('B') } }] }, CHUNK_CHARS);
    }
    if (mode === 'stream-tool-arguments') {
      const call = toolIndex === 0
        ? { id: 'call_bounds', function: { name: 'lookup', arguments: filler('C') } }
        : { function: { arguments: filler('C') } };
      return sse({ choices: [{ delta: { tool_calls: [call] } }] }, CHUNK_CHARS);
    }
    if (mode === 'stream-raw') {
      const payload = filler('D');
      return { bytes: Buffer.from(`data: ${payload}\n\n`), payloadChars: payload.length };
    }
    if (mode === 'stream-no-newline') {
      const payload = filler('E');
      return { bytes: Buffer.from(payload), payloadChars: payload.length };
    }
    if (mode === 'plain-body' || mode === 'error-body') {
      const payload = filler('F');
      return { bytes: Buffer.from(payload), payloadChars: payload.length };
    }
    throw new Error(`unknown completion mode ${mode}`);
  }

  function sse(value, payloadChars) {
    return { bytes: Buffer.from(`data: ${JSON.stringify(value)}\n\n`), payloadChars };
  }

  function waitForDrain(res, ms) {
    return new Promise((resolve) => {
      const onReady = () => finish(true);
      const timer = setTimeout(() => finish(false), ms);
      function finish(drained) {
        clearTimeout(timer);
        res.off('drain', onReady);
        res.off('close', onReady);
        res.off('error', onReady);
        resolve(drained);
      }
      res.on('drain', onReady);
      res.on('close', onReady);
      res.on('error', onReady);
    });
  }

  async function readIncoming(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 1_000_000) {
        break;
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  async function reloadApp() {
    attack.mode = 'idle';
    attack.busy = false;
    attack.result = null;
    try {
      await evaluate('localStorage.clear(); sessionStorage.clear();');
    } catch {
      // The first load, or a crashed page, has nothing to clear.
    }
    await cdp('Page.navigate', { url: `${origin}/` });
    await waitForApp();
  }

  async function waitForApp() {
    const deadline = Date.now() + PAGE_TIMEOUT_MS;
    let last = null;
    while (Date.now() < deadline) {
      try {
        last = await evaluate(`(() => {
          const app = document.querySelector('#app')?.__vue_app__;
          const pinia = app?.config?.globalProperties?.$pinia;
          if (!pinia) return null;
          const chatbot = pinia._s.get('chatbotStore');
          const message = pinia._s.get('messageStore');
          const agent = pinia._s.get('agentStore');
          if (!chatbot || !message || !agent?.columns?.length) return null;
          return { url: chatbot.url, ready: true };
        })()`);
      } catch {
        last = null;
      }
      if (last?.ready) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`renderer did not mount; last probe ${JSON.stringify(last)}`);
  }

  async function readConfig() {
    return evaluate(`(() => {
      const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
      const chatbot = pinia._s.get('chatbotStore');
      return {
        url: chatbot.url,
        path: chatbot.path,
        stream: chatbot.stream,
        method: chatbot.method,
        mcp: chatbot.mcp,
      };
    })()`);
  }

  async function sendCompletion(mode, options = {}) {
    attack.mode = mode;
    attack.limit = options.limit || SAFETY_BYTES;
    attack.result = null;
    const pendingResult = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no completion result for ${mode}`)), 60000);
      attack.waiter = (result) => {
        clearTimeout(timer);
        resolve(result);
      };
    });
    await evaluate(`(() => {
      const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
      const chatbot = pinia._s.get('chatbotStore');
      const message = pinia._s.get('messageStore');
      chatbot.url = ${JSON.stringify(origin)};
      chatbot.path = '/chat/completions';
      chatbot.stream = ${options.stream === false ? 'false' : 'true'};
      message.conversation = [];
      message.generating = false;
      message.userMessage = 'hello';
      message.sendMessage();
      return true;
    })()`);
    return pendingResult;
  }

  async function waitForAssistantText(expected) {
    const deadline = Date.now() + 20000;
    let last = null;
    while (Date.now() < deadline) {
      last = await evaluate(`(() => {
        const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
        const message = pinia._s.get('messageStore');
        const assistant = message.conversation.find((item) => item.role === 'assistant');
        return {
          text: assistant && typeof assistant.content === 'string' ? assistant.content : '',
          generating: message.generating,
        };
      })()`);
      if (last?.text === expected && last.generating === false) {
        return last.text;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`assistant reply was not kept; last snapshot ${JSON.stringify(last)}`);
  }

  function cdp(method, params) {
    const id = nextMessageId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async function evaluate(expression) {
    const result = await cdp('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      const details = result.exceptionDetails;
      const text = details.exception?.description || details.text || 'page exception';
      throw new Error(text.split('\n')[0]);
    }
    return result.result?.value;
  }
});
