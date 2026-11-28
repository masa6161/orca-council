import { spawn } from 'node:child_process'
import os from 'node:os'
import { createInterface } from 'node:readline'
import { CLAUDE_HOST_ENV, WIN, killTree, resolveEngine } from './engines.mjs'

const commands = {
  claude: ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--restricted',
    '--strict-mcp-config', '--no-session-persistence', '--tools', ''],
  // Council runs codex exec with --ignore-user-config, using the built-in OpenAI provider.
  codex: ['app-server', '-c', 'model_provider="openai"'],
  agy: ['models']
}

async function readCatalog(engine, child, lines) {
  const send = message => child.stdin.write(JSON.stringify(message) + '\n')
  const listCodex = cursor => send({ id: 2, method: 'model/list', params: { modelProvider: 'openai', includeHidden: false, cursor } })
  if (engine === 'claude') {
    send({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } })
  } else if (engine === 'codex') {
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'orca_council', version: '0.5.0' } } })
  } else {
    child.stdin.end()
  }

  const models = []
  for await (const line of lines) {
    if (engine === 'agy') {
      // `agy models` prints a padded slug column followed by the display name.
      const row = line.trim().match(/^(\S+)(?: {2,}|\t+)\s*(\S.*)$/)
      if (row) models.push({ id: row[1], label: row[2] })
      continue
    }

    let message
    try { message = JSON.parse(line) } catch { continue }
    if (engine === 'claude' && message.type === 'control_response' && message.response?.request_id === 'models') {
      const entries = message.response.response?.models
      if (Array.isArray(entries)) return entries.map(m => ({ id: m.value, label: m.displayName }))
      return []
    }
    if (engine === 'codex' && message.id === 1) {
      if (message.error) return []
      send({ method: 'initialized' })
      listCodex(null)
    } else if (engine === 'codex' && message.id === 2) {
      if (!Array.isArray(message.result?.data)) return []
      models.push(...message.result.data.filter(m => !m.hidden).map(m => ({ id: m.model, label: m.displayName })))
      if (!message.result.nextCursor) return models
      listCodex(message.result.nextCursor)
    }
  }
  return engine === 'agy' ? models : []
}

async function discover(engine, env, launch) {
  const { exe, prefix } = resolveEngine(engine, env)
  if (engine === 'claude') {
    env = { ...env }
    for (const key of CLAUDE_HOST_ENV) delete env[key]
  }
  const child = launch(exe, [...prefix, ...commands[engine]], {
    cwd: os.tmpdir(), env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, detached: !WIN
  })
  child.stdin.on('error', () => {}) // A CLI can quit before reading its request.
  const exit = new Promise(resolve => {
    child.once('error', () => resolve(-1))
    child.once('close', resolve)
  })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  let timer
  try {
    return await Promise.race([
      (async () => {
        const models = await readCatalog(engine, child, lines)
        child.stdin.end()
        return await exit === 0 ? models : []
      })(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Model list request timed out')), 10000)
      })
    ])
  } finally {
    clearTimeout(timer)
    lines.close()
    if (child.exitCode === null && child.signalCode === null) killTree(child.pid)
  }
}

export async function listEngineModels(engine, env = process.env, launch = spawn) {
  try {
    const entries = await discover(engine, env, launch)
    const models = new Map()
    for (const { id, label } of entries) {
      if (typeof id === 'string' && /^[a-z0-9][\w.:/@-]*$/i.test(id) && !models.has(id)) {
        models.set(id, { id, label: typeof label === 'string' && label.trim() || id })
      }
    }
    if (models.size) return { models: [...models.values()] }
  } catch { /* An unavailable CLI must not block settings for the other members. */ }
  return { models: [], error: 'Model list unavailable. Check the CLI installation and sign-in.' }
}
