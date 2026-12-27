// The bare address is what people open from the submission's live link.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startApp } from './helpers.js'

test('GET / redirects to the API docs, and /docs serves them', async () => {
  const app = await startApp()
  try {
    const root = await fetch(app.base + '/', { redirect: 'manual' })
    assert.equal(root.status, 302)
    assert.equal(root.headers.get('location'), '/docs')
    const docs = await fetch(app.base + '/docs', { redirect: 'follow' })
    assert.equal(docs.status, 200)
    assert.match(docs.headers.get('content-type'), /text\/html/)
  } finally {
    await app.close()
  }
})
