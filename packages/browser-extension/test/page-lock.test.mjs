import assert from 'node:assert/strict'
import test from 'node:test'
import { PageLock, pageRegisterStatus } from '../dist/content/page-lock.js'

test('PageLock: 3-state machine with monotonic generation tokens', () => {
  const lock = new PageLock()
  assert.equal(lock.state(), 'idle')
  assert.equal(lock.owner(), null)
  assert.equal(lock.isLocked(), false)
  assert.equal(lock.generation(), null)

  const g1 = lock.acquire('tool-batch')
  assert.equal(g1, 1)
  assert.equal(lock.state(), 'tool-batch')
  assert.equal(lock.owner(), 'tool-batch')
  assert.equal(lock.isLocked(), true)

  // Occupied: second acquire fails without disturbing the holder.
  assert.equal(lock.acquire('web-turn'), null)
  assert.equal(lock.owner(), 'tool-batch')

  // Stale/foreign tokens never release.
  assert.equal(lock.release(999), false)
  assert.equal(lock.isLocked(), true)
  assert.equal(lock.release(null), false)

  assert.equal(lock.release(g1), true)
  assert.equal(lock.state(), 'idle')
  assert.equal(lock.release(g1), false, 'double release is a no-op')

  const g2 = lock.acquire('web-turn')
  assert.equal(g2, 2, 'generation monotonically increases')
  assert.equal(lock.release(g1), false, 'old generation cannot release the new lock')
  assert.equal(lock.owner(), 'web-turn')
  assert.equal(lock.release(g2), true)
})

test('pageRegisterStatus reports real lock state for reconnect registration', () => {
  assert.equal(pageRegisterStatus(true, true), 'busy')
  assert.equal(pageRegisterStatus(true, false), 'busy')
  assert.equal(pageRegisterStatus(false, true), 'idle')
  assert.equal(pageRegisterStatus(false, false), 'logged_out')
})
