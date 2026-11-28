import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { WIN, chairSpec, engineModels, memberSpec } from '../runner/engines.mjs'
import { listEngineModels } from '../runner/model-catalog.mjs'

test('model file supports distinct members and chair, with environment overrides and legacy fallback', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'council-models-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const env = { HOME: dir, APPDATA: dir, PATH: dir }
  const configDir = path.join(dir, WIN ? 'orca-council' : '.council')
  const config = path.join(configDir, 'models.json')
  fs.mkdirSync(configDir)
  fs.writeFileSync(path.join(dir, WIN ? 'claude.exe' : 'claude'), '')

  const defaults = engineModels(env)
  assert.equal(defaults.chair, 'opus')
  assert.deepEqual(defaults.effort, { claude: 'high', codex: 'high', chair: 'high' })
  fs.writeFileSync(path.join(dir, WIN ? 'agy.exe' : 'agy'), '')
  fs.writeFileSync(path.join(dir, WIN ? 'codex.exe' : 'codex'), '')
  if (WIN) fs.writeFileSync(path.join(dir, 'codex.cmd'), '"%dp0%\\codex.exe"')
  assert.ok(!memberSpec({ env, models: defaults, logDir: dir, prompt: 'test', engine: 'agy' }).args.includes('--effort'))
  assert.equal(engineModels({ ...env, COUNCIL_CLAUDE_MODEL: 'legacy' }).chair, 'legacy')
  fs.writeFileSync(config, JSON.stringify({
    claude: 'participant', chair: 'judge', codex: 'codex-file',
    effort: { claude: 'low', chair: 'max', codex: 'ultra', agy: 'medium' }
  }))
  assert.equal(engineModels(env).codex, 'codex-file')
  const models = engineModels({ ...env, COUNCIL_CODEX_MODEL: 'codex-env' })
  assert.equal(models.codex, 'codex-env')
  assert.equal(engineModels({ ...env, COUNCIL_CHAIR_MODEL: 'override' }).chair, 'override')

  const options = { env, models, logDir: dir, prompt: 'test' }
  const member = memberSpec({ ...options, engine: 'claude' }).args
  const chair = chairSpec(options).args
  assert.equal(member[member.indexOf('--model') + 1], 'participant')
  assert.equal(chair[chair.indexOf('--model') + 1], 'judge')
  assert.equal(member[member.indexOf('--effort') + 1], 'low')
  assert.equal(chair[chair.indexOf('--effort') + 1], 'max')
  assert.ok(memberSpec({ ...options, engine: 'codex' }).args.includes('model_reasoning_effort=ultra'))
  const agy = memberSpec({ ...options, engine: 'agy' }).args
  assert.equal(agy[agy.indexOf('--effort') + 1], 'medium')

  fs.writeFileSync(config, '{"chair":false}')
  assert.throws(() => engineModels(env), /Invalid model configuration.*models\.json/)
})

test('model discovery reads the CLI picker protocols and skips unavailable models', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'council-catalog-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  for (const engine of ['claude', 'codex', 'agy']) fs.writeFileSync(path.join(dir, WIN ? engine + '.exe' : engine), '')
  if (WIN) fs.writeFileSync(path.join(dir, 'codex.cmd'), '"%dp0%\\codex.exe"')
  const env = { ...process.env, PATH: dir, CLAUDECODE: '1' }

  const stub = `
    const { createInterface } = require('node:readline')
    const engine = process.argv[1]
    if (engine === 'agy') {
      console.log('Fetching available models...')
      console.log('gemini-example-high   Gemini Example (High)')
      console.log('gemini-example-high   Duplicate')
    } else {
      const send = message => console.log(JSON.stringify(message))
      let initialized = false
      createInterface({ input: process.stdin }).on('line', line => {
        const message = JSON.parse(line)
        if (engine === 'claude' && !process.env.CLAUDECODE && message.request?.subtype === 'initialize') {
          send({type: 'control_response', response: {request_id: message.request_id, response: {
            models: [{value: 'sonnet', displayName: 'Sonnet'}]
          }}})
        } else if (message.method === 'initialize') {
          send({id: message.id, result: {}})
        } else if (message.method === 'initialized') {
          initialized = true
        } else if (initialized && message.method === 'model/list' && message.params.includeHidden === false) {
          const next = message.params.cursor === 'page2'
          send({id: message.id, result: {
            data: next ? [{model: 'gpt-b', displayName: 'GPT B'}] :
              [{model: 'gpt-a', displayName: 'GPT A'}, {model: 'hidden', hidden: true}],
            nextCursor: next ? null : 'page2'
          }})
        }
      })
    }
  `
  const expected = {
    claude: [{ id: 'sonnet', label: 'Sonnet' }],
    codex: [{ id: 'gpt-a', label: 'GPT A' }, { id: 'gpt-b', label: 'GPT B' }],
    agy: [{ id: 'gemini-example-high', label: 'Gemini Example (High)' }]
  }
  await Promise.all(Object.entries(expected).map(async ([engine, models]) => {
    const result = await listEngineModels(engine, env, (_, args, options) => {
      assert.equal(args[0], { claude: '-p', codex: 'app-server', agy: 'models' }[engine])
      return spawn(process.execPath, ['-e', stub, engine], options)
    })
    assert.deepEqual(result, { models })
  }))
})
