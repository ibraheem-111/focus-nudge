// The popup and the dashboard both offer the nudging pauses. Short ones exist
// because a quick look at YouTube or Reddit for real work should not cost an hour
// of unguarded browsing. Reads the HTML as text: no browser is needed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const offered = page => {
  const html = fs.readFileSync(new URL(`../extension/${page}`, import.meta.url), 'utf8')
  return [...html.matchAll(/data-minutes="(\d*)"/g)].map(m => m[1])
}

for (const page of ['popup.html', 'dashboard.html']) {
  test(`${page} offers 5, 15 and 30 minute pauses before the hour-long ones`, () => {
    assert.deepEqual(offered(page), ['5', '15', '30', '60', '120', '240', ''])
  })
}

// "Clear done" removes only ticked tasks, which are already Done in Linear, so
// it can never make this list disagree with Linear. Every task list offers it.
const read = file => fs.readFileSync(new URL(`../extension/${file}`, import.meta.url), 'utf8')

for (const page of ['popup', 'dashboard', 'interstitial']) {
  test(`${page} has a Clear done button wired to clearDone`, () => {
    assert.match(read(`${page}.html`), /<button[^>]*id="clear-done"[^>]*hidden[^>]*>Clear done<\/button>/)
    const js = read(`${page}.js`)
    assert.match(js, /getElementById\('clear-done'\)|el\('clear-done'\)/)
    assert.match(js, /task\('clearDone'\)/)
  })
}

// The status picker is offered wherever tasks are listed.
for (const page of ['popup', 'dashboard', 'interstitial']) {
  test(`${page} wires the task status picker to the daemon`, () => {
    assert.match(read(`${page}.js`), /onStatus:\s*async \(id, status\)[\s\S]{0,80}task\('status', \{ id, status \}\)/)
  })
}
