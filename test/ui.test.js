import { test } from 'node:test'
import assert from 'node:assert/strict'
import { countdown, formatDuration, clockLine, renderTasks, fillProjects, chosenProject } from '../extension/ui.js'

// renderTasks touches `document`, which does not exist under `node --test`. This
// is a minimal stand-in: just enough of createElement/append/addEventListener
// for renderTasks's DOM calls to work, with no rendering behind it.
function stubDocument() {
  global.document = {
    createElement(tag) {
      const listeners = {}
      return {
        tagName: tag,
        className: '',
        textContent: '',
        title: undefined,
        type: undefined,
        checked: undefined,
        children: [],
        addEventListener(type, fn) {
          (listeners[type] ??= []).push(fn)
        },
        hasListener(type) {
          return Boolean(listeners[type]?.length)
        },
        dispatch(type, ev) {
          for (const fn of listeners[type] ?? []) fn(ev)
        },
        append(...nodes) { this.children.push(...nodes) },
      }
    },
  }
}
stubDocument()

// A fake `tasks` container: tracks how many times replaceChildren actually
// ran, which is the thing the signature guard is supposed to suppress.
function makeTasksEl() {
  return {
    dataset: {},
    children: [],
    replaceChildrenCalls: 0,
    replaceChildren(...nodes) {
      this.replaceChildrenCalls++
      this.children = nodes
    },
    append(...nodes) { this.children.push(...nodes) },
  }
}

// Runs every scheduled step immediately, so a 10-second countdown resolves
// synchronously instead of taking 10 seconds.
const immediate = fn => fn()

test('the countdown always reaches onDone — the escape hatch cannot stay locked', () => {
  for (const seconds of [0, 1, 10, 3600, -5, undefined, null, NaN, 'abc', Infinity]) {
    let done = false
    countdown({ seconds, onDone: () => { done = true }, schedule: immediate })
    assert.equal(done, true, `onDone did not fire for seconds=${String(seconds)}`)
  }
})

test('the countdown ticks down once per second and then unlocks', () => {
  const ticks = []
  let done = false
  countdown({ seconds: 3, onTick: n => ticks.push(n), onDone: () => { done = true }, schedule: immediate })
  assert.deepEqual(ticks, [3, 2, 1])
  assert.equal(done, true)
})

test('a zero countdown unlocks immediately with no tick', () => {
  const ticks = []
  let done = false
  countdown({ seconds: 0, onTick: n => ticks.push(n), onDone: () => { done = true }, schedule: immediate })
  assert.deepEqual(ticks, [])
  assert.equal(done, true)
})

test('setSeconds adjusts a running countdown instead of restarting it', () => {
  const ticks = []
  const steps = []
  // Defer the steps so the countdown is still mid-flight when we adjust it.
  const c = countdown({ seconds: 10, onTick: n => ticks.push(n), schedule: fn => steps.push(fn) })
  assert.deepEqual(ticks, [10], 'the first tick happens at once, not after a round trip')
  c.setSeconds(2)
  while (steps.length) steps.shift()()
  assert.deepEqual(ticks, [10, 2, 1], 'it continued from the new value')
  assert.equal(c.finished, true)
})

test('setSeconds is ignored once the countdown has finished', () => {
  const c = countdown({ seconds: 0, schedule: immediate })
  assert.equal(c.finished, true)
  c.setSeconds(30)
  assert.equal(c.finished, true, 'a late value cannot re-lock the escape hatch')
})

test('clockLine copes with a missing view and an unknown phase', () => {
  assert.equal(clockLine(null), 'no block running')
  assert.equal(clockLine(undefined), 'no block running')
  assert.equal(clockLine({ remainingMs: null }), 'no block running')
  assert.ok(clockLine({ phase: 'GARBAGE', remainingMs: 60_000 }).includes(formatDuration(60_000)))
})

// Every page polls once a second. Without a signature guard, an unchanged poll
// result rebuilds the list and snaps a just-clicked checkbox back to the
// daemon's stale value — this is the bug the operator hit.
test('renderTasks does not rebuild on an unchanged task list', () => {
  const el = makeTasksEl()
  const tasks = [{ id: 1, text: 'a', done: false }, { id: 2, text: 'b', done: true }]
  renderTasks(el, tasks)
  assert.equal(el.replaceChildrenCalls, 1)

  // A fresh array of fresh objects with identical values — exactly what a
  // second poll of unchanged daemon state looks like.
  renderTasks(el, tasks.map(t => ({ ...t })))
  assert.equal(el.replaceChildrenCalls, 1, 'unchanged data must not trigger a rebuild')
})

test('renderTasks rebuilds when a done flag flips', () => {
  const el = makeTasksEl()
  renderTasks(el, [{ id: 1, text: 'a', done: false }])
  assert.equal(el.replaceChildrenCalls, 1)
  renderTasks(el, [{ id: 1, text: 'a', done: true }])
  assert.equal(el.replaceChildrenCalls, 2, 'a flipped done flag must trigger a rebuild')
})

test('renderTasks rebuilds when task text is edited', () => {
  const el = makeTasksEl()
  renderTasks(el, [{ id: 1, text: 'a', done: false }])
  assert.equal(el.replaceChildrenCalls, 1)
  renderTasks(el, [{ id: 1, text: 'a (edited)', done: false }])
  assert.equal(el.replaceChildrenCalls, 2, 'edited text must trigger a rebuild')
})

test('renderTasks rebuilds when a task is added or removed', () => {
  const el = makeTasksEl()
  renderTasks(el, [{ id: 1, text: 'a', done: false }])
  assert.equal(el.replaceChildrenCalls, 1)
  renderTasks(el, [{ id: 1, text: 'a', done: false }, { id: 2, text: 'b', done: false }])
  assert.equal(el.replaceChildrenCalls, 2, 'an added task must trigger a rebuild')
  renderTasks(el, [{ id: 1, text: 'a', done: false }])
  assert.equal(el.replaceChildrenCalls, 3, 'a removed task must trigger a rebuild')
})

test('renderTasks renders the empty state, and switching to it rebuilds', () => {
  const el = makeTasksEl()
  renderTasks(el, [{ id: 1, text: 'a', done: false }])
  assert.equal(el.replaceChildrenCalls, 1)

  renderTasks(el, [])
  assert.equal(el.replaceChildrenCalls, 2, 'going from non-empty to empty must trigger a rebuild')
  assert.equal(el.children.length, 1)
  const [empty] = el.children
  assert.equal(empty.tagName, 'p')
  assert.equal(empty.className, 'empty')
  assert.equal(empty.textContent, 'no micro-tasks yet')

  // And the empty state itself is stable across repeated identical polls.
  renderTasks(el, [])
  assert.equal(el.replaceChildrenCalls, 2, 'an unchanged empty list must not rebuild')
})

test('renderTasks wires onToggle to fire with the clicked task id', () => {
  const el = makeTasksEl()
  const calls = []
  renderTasks(el, [{ id: 7, text: 'x', done: false }], { onToggle: id => calls.push(id) })
  const [row] = el.children
  const [box] = row.children
  assert.equal(box.tagName, 'input')
  box.dispatch('change')
  assert.deepEqual(calls, [7])
})

test('renderTasks attaches no change listener when onToggle is omitted', () => {
  const el = makeTasksEl()
  renderTasks(el, [{ id: 7, text: 'x', done: false }])
  const [row] = el.children
  const [box] = row.children
  assert.equal(box.hasListener('change'), false, 'no onToggle means no change listener')
})

test('nudgingLine describes the nudging switch', async () => {
  const { nudgingLine } = await import('../extension/ui.js')
  assert.equal(nudgingLine({ nudging: true }), 'nudging on')
  assert.equal(nudgingLine({ nudging: false, nudgeOffIndefinite: true, nudgeOffUntil: null }),
    'nudging off until you turn it back on')
  assert.equal(nudgingLine({ nudging: false, nudgeOffIndefinite: false, nudgeOffUntil: 1_000 + 42 * 60_000 + 10_000, serverTime: 1_000 }),
    'nudging off — 42:10 left')
  assert.equal(nudgingLine({ nudging: false, nudgeOffIndefinite: false, nudgeOffUntil: 1_000 + 90 * 60_000, serverTime: 1_000 }),
    'nudging off — 1:30:00 left')
  assert.equal(nudgingLine(null), 'nudging unknown — no daemon')
})

const walk = node => [node, ...(node.children ?? []).flatMap(walk)]

test('a linked task shows its Linear identifier as a link opening in a new tab', () => {
  const el = makeTasksEl()
  renderTasks(el, [{ id: 1, text: 'a', done: false, linear: { id: 'i', identifier: 'IBR-40', url: 'https://linear.app/x/IBR-40' } }])
  const a = walk(el).find(n => n.tagName === 'a')
  assert.ok(a, 'an anchor is rendered')
  assert.equal(a.textContent, 'IBR-40')
  assert.equal(a.href, 'https://linear.app/x/IBR-40')
  assert.equal(a.target, '_blank')
  assert.equal(a.rel, 'noopener')
})

test('an unlinked task has no link, and a pending one says it is waiting for Linear', () => {
  const el = makeTasksEl()
  renderTasks(el, [{ id: 1, text: 'a', done: false, linear: null, linearPending: true }, { id: 2, text: 'b', done: false }])
  assert.equal(walk(el).some(n => n.tagName === 'a'), false)
  const pending = walk(el).filter(n => n.className === 'task-linear pending')
  assert.equal(pending.length, 1)
})

test('a link that is not http(s) is shown as text, never as a clickable href', () => {
  const el = makeTasksEl()
  renderTasks(el, [{ id: 1, text: 'a', done: false, linear: { id: 'i', identifier: 'IBR-1', url: 'javascript:alert(1)' } }])
  assert.equal(walk(el).some(n => n.tagName === 'a'), false)
  assert.ok(walk(el).some(n => n.textContent === 'IBR-1'))
})

test('renderTasks rebuilds when a task becomes linked', () => {
  const el = makeTasksEl()
  renderTasks(el, [{ id: 1, text: 'a', done: false, linear: null, linearPending: true }])
  renderTasks(el, [{ id: 1, text: 'a', done: false, linear: { id: 'i', identifier: 'IBR-2', url: 'https://l/x' }, linearPending: false }])
  assert.equal(el.replaceChildrenCalls, 2)
})

function makeSelect() {
  return { hidden: false, value: '', children: [], replaceChildren(...n) { this.children = n } }
}

test('the project picker is hidden when Linear is off or the daemon is down', () => {
  for (const linear of [{ enabled: false, projects: [] }, { down: true }, undefined]) {
    const sel = makeSelect()
    fillProjects(sel, linear)
    assert.equal(sel.hidden, true)
  }
})

test('the project picker lists the projects after a "no project" default', () => {
  const sel = makeSelect()
  fillProjects(sel, { enabled: true, projects: [{ id: 'p1', name: 'PCB Startup' }, { id: 'p2', name: 'Everything' }] })
  assert.equal(sel.hidden, false)
  assert.deepEqual(sel.children.map(o => [o.value, o.textContent]), [['', 'no project'], ['p1', 'PCB Startup'], ['p2', 'Everything']])
})

test('refilling the picker keeps the current choice', () => {
  const sel = makeSelect()
  const linear = { enabled: true, projects: [{ id: 'p1', name: 'PCB Startup' }] }
  fillProjects(sel, linear)
  sel.value = 'p1'
  fillProjects(sel, linear)
  assert.equal(sel.value, 'p1')
})

test('chosenProject maps the selection back to {id, name}', () => {
  const projects = [{ id: 'p1', name: 'PCB Startup' }]
  assert.deepEqual(chosenProject({ hidden: false, value: 'p1' }, projects), { id: 'p1', name: 'PCB Startup' })
  assert.equal(chosenProject({ hidden: false, value: '' }, projects), undefined)
  assert.equal(chosenProject({ hidden: true, value: 'p1' }, projects), undefined)
  assert.equal(chosenProject({ hidden: false, value: 'gone' }, projects), undefined)
})

// The status picker: Todo / In progress / Done on each task.
test('renderTasks shows a status picker set to each task\'s status, and reports a change', () => {
  const el = makeTasksEl()
  const calls = []
  renderTasks(el, [
    { id: 1, text: 'a', done: false },
    { id: 2, text: 'b', done: false, inProgress: true },
    { id: 3, text: 'c', done: true },
  ], { onStatus: (id, status) => calls.push([id, status]) })
  const pickers = walk(el).filter(n => n.tagName === 'select')
  assert.equal(pickers.length, 3)
  const options = pickers[0].children
  assert.deepEqual(options.map(o => [o.value, o.textContent]), [['todo', 'Todo'], ['in_progress', 'In progress'], ['done', 'Done']])
  const selected = p => p.children.find(o => o.selected)?.value
  assert.deepEqual(pickers.map(selected), ['todo', 'in_progress', 'done'])
  pickers[0].value = 'in_progress'
  pickers[0].dispatch('change', { preventDefault() {} })
  assert.deepEqual(calls, [[1, 'in_progress']])
})

test('renderTasks shows no status picker when onStatus is omitted', () => {
  const el = makeTasksEl()
  renderTasks(el, [{ id: 1, text: 'a', done: false }])
  assert.equal(walk(el).some(n => n.tagName === 'select'), false)
})

test('an in-progress task is marked, and flipping it rebuilds the list', () => {
  const el = makeTasksEl()
  renderTasks(el, [{ id: 1, text: 'a', done: false, inProgress: false }])
  renderTasks(el, [{ id: 1, text: 'a', done: false, inProgress: true }])
  assert.equal(el.replaceChildrenCalls, 2)
  assert.match(el.children[0].className, /\bin-progress\b/)
})
