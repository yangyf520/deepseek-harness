/** Shared workspace admission keeps file permissions independent of conversation creation. */
import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { access, canStartWorkspaceSession, type SpaceSubject } from '../src/index.ts'

it('allows conversations at an approved read-only root without widening file access', () => {
  const subject: SpaceSubject = {
    userRoot: resolve('users/alice'), sharedRoot: resolve('shared'), tenantId: 'alice', admin: false,
    shares: [{ name: '法务审计', owner: 'owner', mode: 'read-only', admin: false }],
  }
  const root = resolve(subject.sharedRoot, '法务审计')
  expect(canStartWorkspaceSession(root, subject)).toBe(true)
  expect(access(root, subject)).toBe('read')
  expect(access(resolve(root, 'report.md'), subject)).toBe('read')
  expect(canStartWorkspaceSession(resolve(root, 'work/alice'), subject)).toBe(true)
  expect(canStartWorkspaceSession(subject.userRoot, subject)).toBe(true)
  for (const path of ['.wiki', 'work', 'work/bob', '..', '../other', '../../users/bob']) {
    expect(canStartWorkspaceSession(resolve(root, path), subject)).toBe(false)
  }
  expect(canStartWorkspaceSession(root, { ...subject, shares: [] })).toBe(false)
})
