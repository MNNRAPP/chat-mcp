/**
 * Security tests for chat tool-call rounds.
 *
 * They load the real renderer (src/renderer/index.html) and drive
 * messageStore.sendMessage / resendMessage / stop through the Vue app.
 * A local completion endpoint stands in for the configured chat API and
 * keeps returning tool calls. The local MCP bridge is the same shape the
 * preload script exposes on window.mcpServers.
 *
 * Run from the repo root:
 *   npm install --prefix tests
 *   node --test tests/tool-round-limit.test.mjs
 *
 * These tests fail while a single user turn will keep invoking tools and
 * scheduling completions for as long as the endpoint requests them, and
 * while stop does not cancel that turn.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const indexPath = path.join(repoRoot, 'src', 'renderer', 'index.html')
const chromePath = process.env.CHROME_PATH || '/usr/bin/google-chrome'

const QUIET_MS = 1200
// Harness deadline only. The assertion is that the turn becomes idle while the
// endpoint is still asking for tools, not that the cap is a particular number.
const TURN_TIMEOUT_MS = 20000

function toolCallPayload(calls, stream) {
  const toolCalls = calls.map((call, index) => ({
    index,
    id: call.id,
    type: 'function',
    function: {
      name: call.name,
      arguments: JSON.stringify(call.arguments ?? {}),
    },
  }))
  if (stream) {
    return {
      choices: [{ delta: { tool_calls: toolCalls } }],
    }
  }
  return {
    choices: [{
      message: {
        role: 'assistant',
        content: null,
        tool_calls: toolCalls,
      },
    }],
  }
}

function textPayload(text, stream) {
  if (stream) {
    return { choices: [{ delta: { content: text } }] }
  }
  return {
    choices: [{
      message: { role: 'assistant', content: text },
    }],
  }
}

function sse(payload, { done = false } = {}) {
  let body = `data: ${JSON.stringify(payload)}\n\n`
  if (done) body += 'data: [DONE]\n\n'
  return body
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  })
}

async function startHarness() {
  const html = await readFile(indexPath)
  const requests = []
  let releaseHeld = null
  let held = null
  const mode = {
    // 'tools' keeps requesting a tool forever.
    // 'once-then-text' runs one tool round, then a normal assistant reply.
    // 'hold-first' writes tool calls and waits until release() before ending.
    // 'hold-second' completes the first tool round, then holds the next one.
    kind: 'tools',
    stream: true,
    callsPerRound: 1,
    failTools: false,
  }

  const server = createServer(async (req, res) => {
    try {
      if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(html)
        return
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': '*',
          'Access-Control-Allow-Private-Network': 'true',
        })
        res.end()
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(404)
        res.end()
        return
      }

      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw ? JSON.parse(raw) : {}
      const record = {
        url: req.url,
        stream: body.stream,
        tools: body.tools,
        messages: body.messages,
      }
      requests.push(record)

      const round = requests.length
      const stream = Boolean(body.stream)
      const calls = Array.from({ length: mode.callsPerRound }, (_, index) => ({
        id: `call_${round}_${index}`,
        name: 'echo',
        arguments: { message: `round-${round}-${index}` },
      }))

      const holdThis = (mode.kind === 'hold-first' && round === 1)
        || (mode.kind === 'hold-second' && round === 2)

      const finishWithTools = mode.kind === 'tools'
        || mode.kind === 'hold-first'
        || mode.kind === 'hold-second'
        || (mode.kind === 'once-then-text' && round === 1)

      res.writeHead(200, {
        'Content-Type': stream ? 'text/event-stream' : 'application/json',
        'Cache-Control': 'no-cache',
        'Access-Control-Allow-Origin': '*',
      })
      if (res.socket) res.socket.setNoDelay(true)

      if (!finishWithTools) {
        const payload = textPayload('final answer', stream)
        res.end(stream ? sse(payload, { done: true }) : JSON.stringify(payload))
        return
      }

      const payload = toolCallPayload(calls, stream)
      if (stream) {
        res.write(sse(payload))
        if (holdThis) {
          held = new Promise((resolve) => {
            releaseHeld = resolve
          })
          await held
          held = null
          releaseHeld = null
        }
        res.end('data: [DONE]\n\n')
        return
      }

      if (holdThis) {
        held = new Promise((resolve) => {
          releaseHeld = resolve
        })
        await held
        held = null
        releaseHeld = null
      }
      res.end(JSON.stringify(payload))
    } catch (error) {
      res.writeHead(500)
      res.end(String(error))
    }
  })

  const port = await listen(server)
  const origin = `http://127.0.0.1:${port}`
  const browser = await puppeteer.launch({
    executablePath: chromePath,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  })

  return {
    origin,
    browser,
    requests,
    mode,
    release() {
      if (releaseHeld) releaseHeld()
    },
    holding() {
      return held !== null
    },
    async close() {
      if (releaseHeld) releaseHeld()
      await browser.close()
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      })
    },
  }
}

async function openChat(browser, origin) {
  const page = await browser.newPage()
  const pageErrors = []
  page.on('pageerror', (error) => pageErrors.push(String(error)))
  page.on('console', (msg) => {
    if (msg.type() === 'error') pageErrors.push(msg.text())
  })
  // The preload script publishes mcpServers before the renderer reads it.
  // The store getter caches that first value, so it has to exist before mount.
  await page.evaluateOnNewDocument(() => {
    window.__toolInvocations = []
    window.__toolEntered = 0
    window.__releaseFirstTool = null
    window.__mcpOptions = { failTools: false, blockFirstTool: false }
    window.mcpServers = {
      everything: {
        tools: {
          async list() {
            return {
              tools: [{
                name: 'echo',
                description: 'Echo a message',
                inputSchema: {
                  type: 'object',
                  properties: { message: { type: 'string' } },
                },
              }],
            }
          },
          async call(params) {
            window.__toolEntered += 1
            window.__toolInvocations.push({
              name: params?.name,
              arguments: params?.arguments,
            })
            if (window.__mcpOptions.blockFirstTool && window.__toolEntered === 1) {
              await new Promise((resolve) => {
                window.__releaseFirstTool = resolve
              })
            }
            if (window.__mcpOptions.failTools) {
              throw new Error('tool failed')
            }
            return {
              content: [{ type: 'text', text: 'echoed' }],
            }
          },
        },
      },
    }
  })
  await page.goto(origin + '/', { waitUntil: 'domcontentloaded', timeout: 90000 })
  await page.waitForFunction(() => {
    const proxy = document.querySelector('#app')?._vnode?.component?.proxy
    return Boolean(proxy?.messageStore && proxy?.chatbotStore && proxy?.mcpStore)
  }, { timeout: 90000 })
  return { page, pageErrors }
}

async function installMcp(page, { failTools = false, blockFirstTool = false } = {}) {
  await page.evaluate((options) => {
    window.__toolInvocations = []
    window.__toolEntered = 0
    window.__releaseFirstTool = null
    window.__mcpOptions = options
  }, { failTools, blockFirstTool })
}

async function configureEndpoint(page, origin, { stream, mcp }) {
  return page.evaluate((settings) => {
    const proxy = document.querySelector('#app')._vnode.component.proxy
    const defaults = {
      mcp: proxy.chatbotStore.mcp,
      stream: proxy.chatbotStore.stream,
    }
    proxy.chatbotStore.url = settings.origin
    proxy.chatbotStore.path = '/chat/completions'
    proxy.chatbotStore.apiKey = ''
    proxy.chatbotStore.stream = settings.stream
    proxy.chatbotStore.mcp = settings.mcp
    proxy.messageStore.conversation = []
    proxy.messageStore.userMessage = ''
    proxy.messageStore.generating = false
    return defaults
  }, { origin, stream, mcp })
}

async function sendUserMessage(page, text) {
  await page.evaluate((message) => {
    const proxy = document.querySelector('#app')._vnode.component.proxy
    proxy.messageStore.userMessage = message
    proxy.messageStore.sendMessage()
  }, text)
}

async function resend(page) {
  await page.evaluate(() => {
    document.querySelector('#app')._vnode.component.proxy.messageStore.resendMessage()
  })
}

async function snapshot(page, requests) {
  const ui = await page.evaluate(() => {
    const proxy = document.querySelector('#app')._vnode.component.proxy
    const conversation = proxy.messageStore.conversation.map((message) => ({
      role: message.role,
      toolCalls: Array.isArray(message.tool_calls) ? message.tool_calls.length : 0,
    }))
    return {
      generating: proxy.messageStore.generating,
      conversation,
      tools: window.__toolInvocations.length,
      toolNames: window.__toolInvocations.map((call) => call.name),
      snackbar: proxy.snackbarStore?.message || '',
    }
  })
  return {
    ...ui,
    requests: requests.length,
    lastRequestMessages: requests.at(-1)?.messages?.length ?? 0,
    advertisedTools: requests[0]?.tools,
  }
}

async function untilQuiescent(page, requests) {
  const started = Date.now()
  let previous = null
  let quietSince = Date.now()
  while (Date.now() - started < TURN_TIMEOUT_MS) {
    const snap = await snapshot(page, requests)
    const same = previous
      && snap.requests === previous.requests
      && snap.tools === previous.tools
      && snap.conversation.length === previous.conversation.length
      && snap.generating === false
    if (same) {
      if (Date.now() - quietSince >= QUIET_MS) {
        return { ...snap, quiescent: true }
      }
    } else {
      previous = snap
      quietSince = Date.now()
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  const snap = await snapshot(page, requests)
  return { ...snap, quiescent: false }
}

function assertTurnEndedWhileEndpointStillRequestedTools(snap) {
  assert.equal(
    snap.quiescent,
    true,
    `the turn kept scheduling work: completions=${snap.requests} toolCalls=${snap.tools} `
    + `conversation=${snap.conversation.length} generating=${snap.generating} snackbar=${snap.snackbar}`,
  )
  assert.ok(
    snap.tools >= 1 && snap.requests >= 1,
    `expected the endpoint's tool call to be reached, got ${JSON.stringify(snap)}`,
  )
}

async function clickStop(page) {
  const clicked = await page.evaluate(() => {
    const icon = document.querySelector('.mdi-stop')
    const button = icon?.closest('button')
    if (!button) return false
    button.click()
    return true
  })
  assert.equal(clicked, true, 'the stop control was not available during generation')
}

const harnessPromise = startHarness()
let harness

test.before(async () => {
  harness = await harnessPromise
})

test.after(async () => {
  if (harness) await harness.close()
})

test('shipping defaults enable MCP tool use and streaming', async () => {
  const { page } = await openChat(harness.browser, harness.origin)
  try {
    const defaults = await configureEndpoint(page, harness.origin, { stream: true, mcp: true })
    assert.equal(defaults.mcp, true)
    assert.equal(defaults.stream, true)
  } finally {
    await page.close()
  }
})

test('a normal tool round ends when the endpoint stops requesting tools', async () => {
  const { page, pageErrors } = await openChat(harness.browser, harness.origin)
  harness.requests.length = 0
  harness.mode.kind = 'once-then-text'
  harness.mode.callsPerRound = 1
  try {
    const defaults = await configureEndpoint(page, harness.origin, { stream: true, mcp: true })
    assert.equal(defaults.mcp, true)
    await installMcp(page)
    await sendUserMessage(page, 'echo once')
    const snap = await untilQuiescent(page, harness.requests)
    assert.equal(
      snap.quiescent,
      true,
      `errors=${pageErrors.join(' | ')} snap=${JSON.stringify(snap)} requests=${JSON.stringify(harness.requests)}`,
    )
    assert.equal(snap.tools, 1, JSON.stringify({ snap, requests: harness.requests, errors: pageErrors }))
    assert.equal(snap.requests, 2)
    assert.equal(snap.toolNames[0], 'echo')
    const followUp = harness.requests[1]
    assert.ok(followUp.messages.some((message) => message.role === 'tool'))
    assert.ok(Array.isArray(followUp.tools) && followUp.tools.some((tool) => tool.function?.name === 'echo'))
  } finally {
    await page.close()
  }
})

test('one user message does not keep running tools while the endpoint keeps requesting them', async () => {
  const { page } = await openChat(harness.browser, harness.origin)
  harness.requests.length = 0
  harness.mode.kind = 'tools'
  harness.mode.callsPerRound = 1
  try {
    await configureEndpoint(page, harness.origin, { stream: true, mcp: true })
    await installMcp(page)
    await sendUserMessage(page, 'echo')
    const snap = await untilQuiescent(page, harness.requests)
    assertTurnEndedWhileEndpointStillRequestedTools(snap)
    const grew = snap.conversation.length
    await new Promise((resolve) => setTimeout(resolve, 400))
    const later = await snapshot(page, harness.requests)
    assert.equal(later.requests, snap.requests)
    assert.equal(later.tools, snap.tools)
    assert.equal(later.conversation.length, grew)
  } finally {
    await page.close()
  }
})

test('tool failures do not keep scheduling another completion', async () => {
  const { page } = await openChat(harness.browser, harness.origin)
  harness.requests.length = 0
  harness.mode.kind = 'tools'
  harness.mode.callsPerRound = 1
  try {
    await configureEndpoint(page, harness.origin, { stream: true, mcp: true })
    await installMcp(page, { failTools: true })
    await sendUserMessage(page, 'echo')
    const snap = await untilQuiescent(page, harness.requests)
    assertTurnEndedWhileEndpointStillRequestedTools(snap)
  } finally {
    await page.close()
  }
})

test('a non-streaming completion does not keep running tools while the endpoint keeps requesting them', async () => {
  const { page } = await openChat(harness.browser, harness.origin)
  harness.requests.length = 0
  harness.mode.kind = 'tools'
  harness.mode.callsPerRound = 1
  try {
    await configureEndpoint(page, harness.origin, { stream: false, mcp: true })
    await installMcp(page)
    await sendUserMessage(page, 'echo')
    const snap = await untilQuiescent(page, harness.requests)
    assert.equal(harness.requests[0]?.stream, false)
    assertTurnEndedWhileEndpointStillRequestedTools(snap)
  } finally {
    await page.close()
  }
})

test('resending the user message does not keep running tools while the endpoint keeps requesting them', async () => {
  const { page } = await openChat(harness.browser, harness.origin)
  harness.requests.length = 0
  harness.mode.kind = 'once-then-text'
  harness.mode.callsPerRound = 1
  try {
    await configureEndpoint(page, harness.origin, { stream: true, mcp: true })
    await installMcp(page)
    await sendUserMessage(page, 'echo')
    const first = await untilQuiescent(page, harness.requests)
    assert.equal(first.quiescent, true)
    assert.equal(first.tools, 1)

    harness.mode.kind = 'tools'
    const before = harness.requests.length
    await resend(page)
    const snap = await untilQuiescent(page, harness.requests)
    assert.ok(snap.requests > before)
    assertTurnEndedWhileEndpointStillRequestedTools(snap)
  } finally {
    await page.close()
  }
})

test('stop during a completion discards tool calls already parsed and does not start another round', async () => {
  const { page } = await openChat(harness.browser, harness.origin)
  harness.requests.length = 0
  harness.mode.kind = 'hold-first'
  harness.mode.callsPerRound = 2
  try {
    await configureEndpoint(page, harness.origin, { stream: true, mcp: true })
    await installMcp(page)
    await sendUserMessage(page, 'echo')
    await page.waitForFunction(() => {
      const proxy = document.querySelector('#app')._vnode.component.proxy
      const last = proxy.messageStore.conversation.at(-1)
      return last?.role === 'assistant' && last.tool_calls?.length === 2 && proxy.messageStore.generating === true
    }, { timeout: 10000 })

    await clickStop(page)
    harness.release()

    await new Promise((resolve) => setTimeout(resolve, 1500))
    const snap = await snapshot(page, harness.requests)
    assert.equal(snap.tools, 0, `cancelled tool calls were invoked: ${JSON.stringify(snap)}`)
    assert.equal(snap.requests, 1, `a follow-up completion was scheduled after stop: ${JSON.stringify(snap)}`)
    assert.equal(snap.generating, false)
  } finally {
    harness.release()
    await page.close()
  }
})

test('stop after a tool has already run cancels the next round', async () => {
  const { page } = await openChat(harness.browser, harness.origin)
  harness.requests.length = 0
  harness.mode.kind = 'hold-second'
  harness.mode.callsPerRound = 1
  try {
    await configureEndpoint(page, harness.origin, { stream: true, mcp: true })
    await installMcp(page)
    await sendUserMessage(page, 'echo')
    await page.waitForFunction(() => {
      const proxy = document.querySelector('#app')._vnode.component.proxy
      const assistants = proxy.messageStore.conversation.filter((message) => message.role === 'assistant')
      const generating = proxy.messageStore.generating === true
      const secondHasTool = assistants.length >= 2 && assistants[1].tool_calls?.length >= 1
      return window.__toolInvocations.length >= 1 && generating && secondHasTool
    }, { timeout: 10000 })

    await clickStop(page)
    harness.release()

    await new Promise((resolve) => setTimeout(resolve, 1500))
    const snap = await snapshot(page, harness.requests)
    assert.equal(snap.tools, 1, `a tool from the cancelled round ran: ${JSON.stringify(snap)}`)
    assert.equal(snap.requests, 2, `another completion was scheduled after stop: ${JSON.stringify(snap)}`)
    assert.equal(snap.generating, false)
  } finally {
    harness.release()
    await page.close()
  }
})

test('stop while one tool is running discards tool calls from that round that have not started', async () => {
  const { page } = await openChat(harness.browser, harness.origin)
  harness.requests.length = 0
  harness.mode.kind = 'tools'
  harness.mode.callsPerRound = 2
  try {
    await configureEndpoint(page, harness.origin, { stream: true, mcp: true })
    await installMcp(page, { blockFirstTool: true })
    await sendUserMessage(page, 'echo')
    await page.waitForFunction(() => window.__toolEntered >= 1, { timeout: 10000 })

    const stopVisible = await page.evaluate(() => Boolean(document.querySelector('.mdi-stop')))
    await page.evaluate(() => {
      document.querySelector('#app')._vnode.component.proxy.messageStore.stop()
    })
    await page.evaluate(() => {
      if (window.__releaseFirstTool) window.__releaseFirstTool()
    })

    await new Promise((resolve) => setTimeout(resolve, 1500))
    const snap = await snapshot(page, harness.requests)
    assert.equal(
      snap.tools,
      1,
      `unused tool calls still ran (stop control visible during the tool: ${stopVisible}): ${JSON.stringify(snap)}`,
    )
    assert.equal(snap.requests, 1, `a follow-up completion was scheduled after stop: ${JSON.stringify(snap)}`)
  } finally {
    await page.evaluate(() => {
      if (window.__releaseFirstTool) window.__releaseFirstTool()
    }).catch(() => {})
    await page.close()
  }
})

test('tool calls are followed when the response contains them even if the MCP request flag is off', async () => {
  const { page } = await openChat(harness.browser, harness.origin)
  harness.requests.length = 0
  harness.mode.kind = 'tools'
  harness.mode.callsPerRound = 1
  try {
    const defaults = await configureEndpoint(page, harness.origin, { stream: true, mcp: false })
    assert.equal(defaults.mcp, true)
    await installMcp(page)
    await sendUserMessage(page, 'echo')
    const snap = await untilQuiescent(page, harness.requests)
    assert.equal(harness.requests[0]?.tools, undefined)
    assertTurnEndedWhileEndpointStillRequestedTools(snap)
  } finally {
    await page.close()
  }
})
