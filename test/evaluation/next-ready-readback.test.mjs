import test from 'node:test'
import assert from 'node:assert/strict'
import { isReadyTask, isTask } from '../../src/cli/responses.ts'

const ready = {
  task_id: 'task_local', project_id: 'project_local', version: 1,
  title: 'Review local edition', next_action: 'Read evidence', state: 'ready',
  subject_id: null, policy_revision: 'policy_local', missing: [],
  next_actor_id: null, next_check_at: null, active_fence: null,
  lease_expires_at: null, updated_at: '2026-12-30T11:54:37Z'
}

test('next-ready accepts an empty queue or a ready task without editing authority', () => {
  assert.equal(isReadyTask({ task: null }), true)
  assert.equal(isReadyTask({ task: ready }), true)
  assert.equal(isReadyTask({ task: { ...ready, version: 0 } }), false)
})

test('ordinary task states are not queue recommendations', () => {
  for (const state of ['blocked', 'active', 'in_review', 'verified', 'superseded', 'cancelled']) {
    const task = { ...ready, state }
    assert.equal(isTask(task), true)
    assert.equal(isReadyTask({ task }), false, state)
  }
})

test('next-ready never advertises a current fence or a lease', () => {
  const expiry = '2026-12-30T12:00:00Z'
  for (const patch of [{ active_fence: 1 }, { lease_expires_at: expiry },
    { active_fence: 1, lease_expires_at: expiry }]) {
    assert.equal(isReadyTask({ task: { ...ready, ...patch } }), false)
  }
})
