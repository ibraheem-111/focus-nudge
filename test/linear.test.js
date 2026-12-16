import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createLinear, loadLinearKey } from '../daemon/linear.js'

// Never the real API: every test hands createLinear a fake fetch that records
// the request and answers from a script. The key below is a dummy.
const KEY = 'dummy-key-for-tests'
const TEAM = 'team-1'

function fakeFetch(answer) {
  const calls = []
  const fn = async (url, init) => {
    const body = JSON.parse(init.body)
    calls.push({ url, headers: init.headers, body })
    const out = await answer(body, calls.length)
    return {
      ok: out.status === undefined || out.status < 400,
      status: out.status ?? 200,
      json: async () => out.json ?? out,
    }
  }
  fn.calls = calls
  return fn
}

// createIssue looks up the team's states first (to file new issues in Todo), so
// a fake that creates issues answers that lookup too.
const withStates = answer => (body, n) => (body.query.includes('states {') ? STATES : answer(body, n))

test('requests go to the GraphQL endpoint with the raw key, no Bearer prefix', async () => {
  const fetch = fakeFetch(() => ({ data: { team: { projects: { nodes: [] } } } }))
  await createLinear({ apiKey: KEY, teamId: TEAM, fetch }).projects()
  assert.equal(fetch.calls[0].url, 'https://api.linear.app/graphql')
  assert.equal(fetch.calls[0].headers.Authorization, KEY)
  assert.equal(fetch.calls[0].headers['content-type'], 'application/json')
})

test('createIssue sends the title, team and project and returns the link', async () => {
  const fetch = fakeFetch(withStates(() => ({
    data: { issueCreate: { success: true, issue: { id: 'iss-1', identifier: 'IBR-40', url: 'https://linear.app/x/IBR-40' } } },
  })))
  const out = await createLinear({ apiKey: KEY, teamId: TEAM, fetch })
    .createIssue({ title: 'read the PX4 paper', projectId: 'proj-9' })
  assert.deepEqual(out, { id: 'iss-1', identifier: 'IBR-40', url: 'https://linear.app/x/IBR-40' })
  const create = fetch.calls.find(c => c.body.query.includes('issueCreate'))
  assert.deepEqual(create.body.variables.input, { teamId: TEAM, title: 'read the PX4 paper', projectId: 'proj-9', stateId: 's-todo' })
})

// Asked for by the user: a task added in focus-nudge is work they mean to do now,
// so its issue goes to Todo — not the team's default, which is Backlog.
test('createIssue files the new issue in Todo, not the team default', async () => {
  const fetch = fakeFetch(withStates(() => ({ data: { issueCreate: { success: true, issue: { id: 'i', identifier: 'IBR-1', url: 'u' } } } })))
  await createLinear({ apiKey: KEY, teamId: TEAM, fetch }).createIssue({ title: 't' })
  const create = fetch.calls.find(c => c.body.query.includes('issueCreate'))
  assert.equal(create.body.variables.input.stateId, 's-todo')
})

test('createIssue still creates the issue when the states cannot be looked up', async () => {
  const fetch = fakeFetch(body => (body.query.includes('states {')
    ? { data: { team: { states: { nodes: [] } } } }
    : { data: { issueCreate: { success: true, issue: { id: 'i', identifier: 'IBR-1', url: 'u' } } } }))
  const out = await createLinear({ apiKey: KEY, teamId: TEAM, fetch }).createIssue({ title: 't' })
  assert.equal(out.identifier, 'IBR-1', 'a task is never lost over its state')
})

test('createIssue without a project sends no projectId', async () => {
  const fetch = fakeFetch(withStates(() => ({
    data: { issueCreate: { success: true, issue: { id: 'i', identifier: 'IBR-1', url: 'u' } } },
  })))
  await createLinear({ apiKey: KEY, teamId: TEAM, fetch }).createIssue({ title: 't', projectId: null })
  const create = fetch.calls.find(c => c.body.query.includes('issueCreate'))
  assert.equal('projectId' in create.body.variables.input, false)
})

test('GraphQL errors throw, and the message never contains the key', async () => {
  const fetch = fakeFetch(() => ({ errors: [{ message: `bad thing for ${KEY}` }] }))
  await assert.rejects(
    createLinear({ apiKey: KEY, teamId: TEAM, fetch }).projects(),
    err => {
      assert.equal(err.message.includes(KEY), false, 'the key is redacted')
      assert.match(err.message, /bad thing/)
      return true
    },
  )
})

test('an HTTP failure throws', async () => {
  const fetch = fakeFetch(() => ({ status: 401, json: { errors: [{ message: 'auth' }] } }))
  await assert.rejects(createLinear({ apiKey: KEY, teamId: TEAM, fetch }).projects(), /401/)
})

test('a failed issueCreate throws rather than returning nothing', async () => {
  const fetch = fakeFetch(withStates(() => ({ data: { issueCreate: { success: false, issue: null } } })))
  await assert.rejects(createLinear({ apiKey: KEY, teamId: TEAM, fetch }).createIssue({ title: 't' }))
})

const STATES = { data: { team: { states: { nodes: [
  { id: 's-backlog', name: 'Backlog', type: 'backlog' },
  { id: 's-todo', name: 'Todo', type: 'unstarted' },
  { id: 's-prog', name: 'In Progress', type: 'started' },
  { id: 's-done', name: 'Done', type: 'completed' },
  { id: 's-cancel', name: 'Canceled', type: 'canceled' },
] } } } }

test('setDone moves the issue to the completed state, and back to Todo', async () => {
  const fetch = fakeFetch(body =>
    body.query.includes('states') ? STATES : { data: { issueUpdate: { success: true } } })
  const linear = createLinear({ apiKey: KEY, teamId: TEAM, fetch })
  await linear.setDone('iss-1', true)
  await linear.setDone('iss-1', false)
  const updates = fetch.calls.filter(c => c.body.query.includes('issueUpdate'))
  assert.deepEqual(updates.map(c => [c.body.variables.id, c.body.variables.stateId]),
    [['iss-1', 's-done'], ['iss-1', 's-todo']])
  assert.equal(fetch.calls.filter(c => c.body.query.includes('states')).length, 1, 'state ids are cached')
})

test('setStatus moves the issue to In Progress, Done or Todo', async () => {
  const fetch = fakeFetch(body =>
    body.query.includes('states') ? STATES : { data: { issueUpdate: { success: true } } })
  const linear = createLinear({ apiKey: KEY, teamId: TEAM, fetch })
  for (const status of ['in_progress', 'done', 'todo']) await linear.setStatus('iss-1', status)
  const updates = fetch.calls.filter(c => c.body.query.includes('issueUpdate'))
  assert.deepEqual(updates.map(c => c.body.variables.stateId), ['s-prog', 's-done', 's-todo'])
})

test('setStatus refuses a status it does not know rather than guessing a state', async () => {
  const fetch = fakeFetch(body =>
    body.query.includes('states') ? STATES : { data: { issueUpdate: { success: true } } })
  await assert.rejects(createLinear({ apiKey: KEY, teamId: TEAM, fetch }).setStatus('iss-1', 'backlog'))
  assert.equal(fetch.calls.filter(c => c.body.query.includes('issueUpdate')).length, 0)
})

test('activeIssues returns active and linked issues, deduplicated', async () => {
  const issue = (id, type) => ({ id, identifier: `IBR-${id}`, url: `u/${id}`, title: `t${id}`, state: { type, name: type } })
  const fetch = fakeFetch(() => ({ data: {
    active: { nodes: [issue('1', 'started'), issue('2', 'unstarted')] },
    linked: { nodes: [issue('2', 'unstarted'), issue('3', 'completed')] },
  } }))
  const out = await createLinear({ apiKey: KEY, teamId: TEAM, fetch }).activeIssues(['2', '3'])
  assert.deepEqual(out.map(i => [i.id, i.stateType]), [['1', 'started'], ['2', 'unstarted'], ['3', 'completed']])
  assert.deepEqual(out[0], { id: '1', identifier: 'IBR-1', url: 'u/1', title: 't1', stateType: 'started' })
  const vars = fetch.calls[0].body.variables
  assert.equal(vars.team, TEAM)
  assert.deepEqual(vars.ids, ['2', '3'])
  assert.deepEqual(vars.states, ['Todo', 'In Progress', 'In Review'])
})

test('projects lists only projects that are still open', async () => {
  const fetch = fakeFetch(() => ({ data: { team: { projects: { nodes: [
    { id: 'p1', name: 'EEE 598', state: 'backlog' },
    { id: 'p2', name: 'Old', state: 'completed' },
    { id: 'p3', name: 'Dead', state: 'canceled' },
    { id: 'p4', name: 'PCB Startup', state: 'started' },
  ] } } } }))
  assert.deepEqual(await createLinear({ apiKey: KEY, teamId: TEAM, fetch }).projects(),
    [{ id: 'p1', name: 'EEE 598' }, { id: 'p4', name: 'PCB Startup' }])
})

test('loadLinearKey prefers the environment', () => {
  assert.equal(loadLinearKey({ env: { LINEAR_API_KEY: 'from-env' }, envFile: '/nonexistent' }), 'from-env')
})

test('loadLinearKey parses a .env file, ignoring comments and quotes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'focus-nudge-env-'))
  try {
    const file = path.join(dir, '.env')
    fs.writeFileSync(file, '# a comment\nOTHER=1\nLINEAR_API_KEY="quoted-key"\n')
    assert.equal(loadLinearKey({ env: {}, envFile: file }), 'quoted-key')
    fs.writeFileSync(file, "LINEAR_API_KEY='single'\n")
    assert.equal(loadLinearKey({ env: {}, envFile: file }), 'single')
    fs.writeFileSync(file, 'LINEAR_API_KEY=\n')
    assert.equal(loadLinearKey({ env: {}, envFile: file }), null, 'an empty value is no key')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('loadLinearKey returns null when there is no key anywhere', () => {
  assert.equal(loadLinearKey({ env: {}, envFile: '/nonexistent/.env' }), null)
})

test('cancel moves the issue to the canceled state', async () => {
  const fetch = fakeFetch(body =>
    body.query.includes('states {') ? STATES : { data: { issueUpdate: { success: true } } })
  await createLinear({ apiKey: KEY, teamId: TEAM, fetch }).cancel('iss-1')
  const update = fetch.calls.find(c => c.body.query.includes('issueUpdate'))
  assert.deepEqual([update.body.variables.id, update.body.variables.stateId], ['iss-1', 's-cancel'])
})

test('createIssue sends the client-chosen id when given one', async () => {
  const fetch = fakeFetch(withStates(() => ({ data: { issueCreate: { success: true, issue: { id: 'u-1', identifier: 'IBR-1', url: 'u' } } } })))
  await createLinear({ apiKey: KEY, teamId: TEAM, fetch }).createIssue({ title: 't', id: 'u-1' })
  const create = fetch.calls.find(c => c.body.query.includes('issueCreate'))
  assert.equal(create.body.variables.input.id, 'u-1')
})

test('getIssue returns the link for an existing issue and null for a missing one', async () => {
  const fetch = fakeFetch(body => body.variables.id === 'u-1'
    ? { data: { issue: { id: 'u-1', identifier: 'IBR-7', url: 'https://l/IBR-7' } } }
    : { errors: [{ message: 'Entity not found: Issue' }] })
  const linear = createLinear({ apiKey: KEY, teamId: TEAM, fetch })
  assert.deepEqual(await linear.getIssue('u-1'), { id: 'u-1', identifier: 'IBR-7', url: 'https://l/IBR-7' })
  assert.equal(await linear.getIssue('nope'), null)
})

test('activeIssues with no linked ids never asks for "issues whose id is in []"', async () => {
  // Unverified whether Linear reads an empty `in` as "nothing" or "no filter";
  // the second would import arbitrary issues from the whole workspace.
  const fetch = fakeFetch(() => ({ data: { active: { nodes: [] } } }))
  await createLinear({ apiKey: KEY, teamId: TEAM, fetch }).activeIssues([])
  assert.equal(fetch.calls[0].body.query.includes('linked'), false)
  assert.equal('ids' in fetch.calls[0].body.variables, false)
})
