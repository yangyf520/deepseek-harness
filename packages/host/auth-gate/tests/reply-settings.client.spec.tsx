// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ReplySettings, replyZh } from '../src/client/ReplySettings.tsx'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('uses only the switch to request replies and clears controls when the session expires', async () => {
  const status = { enabled: false, account: '', documents: false, scope: 'selected', results: [], contacts: [], excluded: [] }
  const request = vi.fn().mockResolvedValueOnce(Response.json(status))
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
  vi.stubGlobal('fetch', request)
  render(<ReplySettings t={key => key === 'loading' ? key : replyZh[key]} />)
  expect((await screen.findByRole('combobox')).closest('details')).toBeNull()
  expect(screen.getByRole('searchbox')).toBeDefined()
  expect(screen.queryAllByRole('button').map(button => button.textContent)).toEqual([replyZh.replyFind])
  fireEvent.click(screen.getByRole('switch'))
  expect((await screen.findByRole('link', { name: replyZh.signInAgain })).getAttribute('href')).toBe('/auth/logout')
  expect(request.mock.calls.map(([, options]) => JSON.parse(options.body).action)).toEqual(['status', 'enable'])
  expect(screen.queryByRole('switch')).toBeNull()
})

it.each([403, 404])('keeps the switch unavailable without asking for sign-in on %i', async (status) => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status })))
  render(<ReplySettings t={key => key === 'loading' ? key : replyZh[key]} />)
  await screen.findByText(replyZh.replyMissing)
  expect(screen.queryByRole('link')).toBeNull()
  expect(screen.getByRole('switch').hasAttribute('disabled')).toBe(true)
})

it('enables replies with the existing grant and no extra sign-in', async () => {
  const status = { enabled: false, account: 'Alex', scope: 'selected', results: [], contacts: [], excluded: [] }
  const request = vi.fn().mockResolvedValueOnce(Response.json(status))
    .mockResolvedValueOnce(Response.json({ ...status, enabled: true, running: true, bound: true }))
  vi.stubGlobal('fetch', request)
  render(<ReplySettings t={key => key === 'loading' ? key : replyZh[key]} />)
  fireEvent.click(await screen.findByRole('switch'))
  await screen.findByText(replyZh.replyOn)
  expect(request.mock.calls.map(([, options]) => JSON.parse(options.body).action)).toEqual(['status', 'enable'])
  expect(screen.queryByRole('link')).toBeNull()
})

it('opens Feishu on demand and cancels pending authorization by switching replies off', async () => {
  const replace = vi.fn()
  vi.stubGlobal('open', vi.fn(() => ({ location: { replace } })))
  const status = { enabled: false, account: '', scope: 'selected', results: [], contacts: [], excluded: [] }
  const request = vi.fn().mockResolvedValueOnce(Response.json(status))
    .mockResolvedValueOnce(Response.json({ ...status, enabled: true, pending: true, link: 'https://example.org/authorize' }))
    .mockResolvedValueOnce(Response.json(status))
  vi.stubGlobal('fetch', request)
  render(<ReplySettings t={key => key === 'loading' ? key : replyZh[key]} />)
  fireEvent.click(await screen.findByRole('switch'))
  await screen.findByText(replyZh.replyAuth)
  expect(replace).toHaveBeenCalledExactlyOnceWith('https://example.org/authorize')
  expect(screen.queryByRole('link')).toBeNull()
  expect(screen.queryAllByRole('button').map(button => button.textContent)).toEqual([replyZh.replyFind])
  fireEvent.click(screen.getByRole('switch'))
  await screen.findByText(replyZh.replyHint)
  expect(request.mock.calls.map(([, options]) => JSON.parse(options.body).action)).toEqual(['status', 'enable', 'disable'])
})

it('does not reopen Feishu when restoring a pending request', async () => {
  const open = vi.fn()
  vi.stubGlobal('open', open)
  const status = { enabled: true, pending: true, link: 'https://example.org/authorize', scope: 'all', results: [], contacts: [], excluded: [] }
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(status)))
  render(<ReplySettings t={key => key === 'loading' ? key : replyZh[key]} />)
  await screen.findByText(replyZh.replyAuth)
  expect((screen.getByRole('combobox') as HTMLSelectElement).disabled).toBe(true)
  expect(open).not.toHaveBeenCalled()
  expect(screen.queryByRole('link')).toBeNull()
})

it('offers a manual fallback only if the browser blocks the popup', async () => {
  const status = { enabled: false, account: '', scope: 'selected', results: [], contacts: [], excluded: [] }
  vi.stubGlobal('open', vi.fn(() => null))
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(status))
    .mockResolvedValueOnce(Response.json({ ...status, enabled: true, pending: true, link: 'https://example.org/authorize' })))
  render(<ReplySettings t={key => key === 'loading' ? key : replyZh[key]} />)
  fireEvent.click(await screen.findByRole('switch'))
  expect((await screen.findByRole('link', { name: replyZh.replyLink })).getAttribute('href')).toBe('https://example.org/authorize')
})
