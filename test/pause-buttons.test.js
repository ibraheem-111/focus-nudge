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
