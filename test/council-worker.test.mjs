// Council worker integration and shared readers: temporary files only, no Orca host required.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import activate from '../worker.mjs'
import { readText, readJson, pidAlive } from '../lib/readers.mjs'
import { engineModels } from '../runner/engines.mjs'

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'council-worker-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const write = (relative, text) => {
    const file = path.join(dir, relative)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
    return file
  }
  return { dir, write }
}

test('shared readers accept BOM text and reject oversized, missing, directory or malformed inputs', (t) => {
  const { dir, write } = fixture(t)
  const valid = write('valid.json', '\uFEFF{"state":"done"}')
  assert.equal(readText(valid), '{"state":"done"}')
  assert.deepEqual(readJson(valid), { state: 'done' })
  assert.equal(readText(valid, 2), null)
  assert.equal(readText(dir), null)
  assert.equal(readText(path.join(dir, 'missing')), null)
  assert.equal(readJson(write('invalid.json', '{"state":')), null)
  assert.equal(readJson(path.join(dir, 'missing')), null)
  assert.equal(pidAlive(process.pid), true)
  for (const invalid of [null, 0, -1, 1.5, '123']) assert.equal(pidAlive(invalid), false)
})

test('the tab view and full-answer requests never touch the host API or storage', async (t) => {
  const { dir, write } = fixture(t)
  write('brief.md', '# Council brief: worker\n\n## Question\n\nKeep the Council?\n')
  write('raw/status.json', JSON.stringify({
    kind: 'council', slug: 'worker', state: 'running', phase: 'members', pid: process.pid,
    members: [{ engine: 'claude', state: 'done', tldr: 'Keep it.' }], chair: { state: 'queued' }
  }))
  write('raw/claude.answer.md', '## TL;DR\nKeep it.\n\nThe Council adds a blind review.')

  const handlers = new Map()
  const hostAccess = []
  const orca = { panels: { handle: (name, fn) => handlers.set(name, fn) } }
  for (const domain of ['host', 'storage']) {
    Object.defineProperty(orca, domain, { get() {
      hostAccess.push(domain)
      throw new Error(`Council must not access ${domain}`)
    } })
  }
  activate(orca)
  assert.deepEqual([...handlers.keys()].sort(), ['council.answer', 'council.ask', 'council.history', 'council.models', 'council.models.save', 'council.open', 'council.view', 'council.workspaces'])

  const doc = JSON.stringify({ schema: 1, kind: 'blind-panel', dir })
  const view = await handlers.get('council.view')({ doc })
  assert.equal(view.ok, true)
  assert.equal(view.question, 'Keep the Council?')
  assert.equal(view.members[0].tldr, 'Keep it.')
  const answer = await handlers.get('council.answer')({ doc, who: 'claude' })
  assert.equal(answer.ok, true)
  assert.match(answer.markdown, /The Council adds a blind review/)
  assert.equal((await handlers.get('council.answer')({ doc, who: '../secret' })).ok, false)
  assert.equal((await handlers.get('council.view')({ doc: 'invalid' })).ok, false)
  assert.equal((await handlers.get('council.answer')({ doc: 'invalid', who: 'claude' })).ok, false)
  assert.deepEqual(hostAccess, [])
})

test('panel saves model preferences for the runner and can restore the chair fallback', async (t) => {
  const { dir } = fixture(t)
  const env = { APPDATA: dir, HOME: dir, PATH: dir, COUNCIL_CODEX_MODEL: 'codex-env' }
  const handlers = new Map()
  activate({ panels: { handle: (name, fn) => handlers.set(name, fn) } }, { env })
  const load = handlers.get('council.models')
  const save = handlers.get('council.models.save')

  const initial = await load()
  assert.deepEqual(initial.config, {})
  assert.deepEqual(initial.overridden, ['codex'])
  for (const engine of ['claude', 'codex', 'agy']) {
    assert.deepEqual(initial.catalog[engine].models, [])
    assert.match(initial.catalog[engine].error, /unavailable/)
  }
  const config = {
    claude: 'member-model', chair: 'chair-model', codex: 'codex-file',
    effort: { chair: 'xhigh' }
  }
  const saved = await save({ config })
  const { catalog, ...settings } = await load()
  assert.deepEqual(catalog, initial.catalog)
  assert.deepEqual(settings, saved)
  assert.equal(saved.effective.codex, 'codex-env')
  assert.equal(engineModels(env).chair, 'chair-model')
  assert.equal(engineModels(env).effort.chair, 'xhigh')
  assert.ok(saved.effortLevels.codex.includes('ultra'))
  await assert.rejects(save({ config: { effort: { chair: 'ultra' } } }), /Invalid reasoning effort for chair/)
  await assert.rejects(save({ config: { chair: false } }), /non-empty model IDs/)
  await assert.rejects(save({ config: { path: 'outside.json' } }), /non-empty model IDs/)
  assert.deepEqual((await load()).config, config)

  await save({ config: { claude: 'member-model' } })
  assert.equal(engineModels(env).chair, 'member-model')
  assert.equal(engineModels(env).effort.chair, 'high')
})
