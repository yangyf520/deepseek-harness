// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { IdentityPanel, zh } from '../src/client/Identity.tsx'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

function stubViewport(): void {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false, media: query, addEventListener() {}, removeEventListener() {},
  }))
}

it('places sign out on the right of the signed-in profile row', () => {
  stubViewport()
  render(<IdentityPanel t={key => zh[key]} failed={false} onClose={() => {}}
    user={{ provider: 'feishu', userId: 'ou_1', displayName: 'Alex' }} />)
  const name = screen.getByText('Alex', { selector: 'strong' })
  const signOut = screen.getByRole('button', { name: zh.signOut })
  expect(name.compareDocumentPosition(signOut) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(screen.getByRole('heading', { name: zh.infoTab }).parentElement?.parentElement?.contains(signOut)).toBe(false)
})

it('shows staff number and department instead of the provider account id', () => {
  stubViewport()
  render(<IdentityPanel t={key => zh[key]} failed={false} onClose={() => {}}
    user={{ provider: 'feishu', userId: 'ou_1', displayName: 'Alex', employeeNo: 'E10001',
      departmentName: '示例部门', departmentId: 'D100' }} />)
  expect(screen.getByText(zh.employeeNo)).toBeDefined()
  expect(screen.getByText('E10001')).toBeDefined()
  expect(screen.getByText(zh.departmentName)).toBeDefined()
  expect(screen.getByText('示例部门')).toBeDefined()
  expect(screen.getByText(zh.departmentId)).toBeDefined()
  expect(screen.getByText('D100')).toBeDefined()
  expect(screen.queryByText('ou_1')).toBeNull()
})

it('keeps sign out available when the identity read fails', () => {
  stubViewport()
  render(<IdentityPanel t={key => zh[key]} user={undefined} failed onClose={() => {}} />)
  expect(screen.getByText(zh.unavailable)).toBeDefined()
  expect(screen.getByRole('button', { name: zh.signOut })).toBeDefined()
})
