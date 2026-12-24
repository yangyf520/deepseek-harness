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
  expect(screen.getByText(replyZh.replyUnauthorized)).toBeDefined()
  expect(screen.queryAllByRole('button').map(button => button.textContent)).toEqual([replyZh.replyFind])
  fireEvent.click(screen.getByRole('switch', { name: replyZh.reply }))
  expect((await screen.findByRole('link', { name: replyZh.signInAgain })).getAttribute('href')).toBe('/auth/logout')
  expect(request.mock.calls.map(([, options]) => JSON.parse(options.body).action)).toEqual(['status', 'enable'])
  expect(screen.queryByRole('switch', { name: replyZh.reply })).toBeNull()
})

it.each([403, 404])('keeps the switch unavailable without asking for sign-in on %i', async (status) => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status })))
  render(<ReplySettings t={key => key === 'loading' ? key : replyZh[key]} />)
  await screen.findByText(replyZh.replyMissing)
  expect(screen.queryByRole('link')).toBeNull()
  expect(screen.getByRole('switch', { name: replyZh.reply }).hasAttribute('disabled')).toBe(true)
})

it('enables replies with the existing grant and shows the authorized account', async () => {
  const status = { enabled: false, account: 'Alex', scope: 'selected', results: [], contacts: [], excluded: [] }
  const request = vi.fn().mockResolvedValueOnce(Response.json(status))
    .mockResolvedValueOnce(Response.json({ ...status, enabled: true, running: true, bound: true }))
  vi.stubGlobal('fetch', request)
  render(<ReplySettings t={key => key === 'loading' ? key : replyZh[key]} />)
  fireEvent.click(await screen.findByRole('switch', { name: replyZh.reply }))
  expect((await screen.findByRole('switch', { name: replyZh.reply })).getAttribute('aria-checked')).toBe('true')
  expect(screen.getByText(`${replyZh.replyAuthorized} · Alex`)).toBeDefined()
  expect(request.mock.calls.map(([, options]) => JSON.parse(options.body).action)).toEqual(['status', 'enable'])
  expect(screen.queryByRole('img', { name: replyZh.replyQr })).toBeNull()
})

it('shows an in-page QR code and cancels pending authorization by switching replies off', async () => {
  const open = vi.fn()
  vi.stubGlobal('open', open)
  const status = { enabled: false, account: '', scope: 'selected', results: [], contacts: [], excluded: [] }
  const request = vi.fn().mockResolvedValueOnce(Response.json(status))
    .mockResolvedValueOnce(Response.json({ ...status, enabled: true, pending: true, link: 'https://accounts.feishu.cn/device' }))
    .mockResolvedValueOnce(Response.json(status))
  vi.stubGlobal('fetch', request)
  render(<ReplySettings t={key => key === 'loading' ? key : replyZh[key]} />)
  fireEvent.click(await screen.findByRole('switch', { name: replyZh.reply }))
  const qr = await screen.findByRole('img', { name: replyZh.replyQr })
  expect(qr.getAttribute('width')).toBe('128')
  expect(screen.getByText(replyZh.replyAuth)).toBeDefined()
  expect(screen.getByRole('link', { name: replyZh.replyLink }).getAttribute('href'))
    .toBe('https://accounts.feishu.cn/device')
  expect(open).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('switch', { name: replyZh.reply }))
  await screen.findByText(replyZh.replyHint)
  expect(screen.queryByRole('img', { name: replyZh.replyQr })).toBeNull()
  expect(request.mock.calls.map(([, options]) => JSON.parse(options.body).action)).toEqual(['status', 'enable', 'disable'])
})

it('keeps a restored pending request on the page without opening another window', async () => {
  const open = vi.fn()
  vi.stubGlobal('open', open)
  const status = { enabled: true, pending: true, link: 'https://example.org/authorize', scope: 'all', results: [], contacts: [], excluded: [] }
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(status)))
  render(<ReplySettings t={key => key === 'loading' ? key : replyZh[key]} />)
  expect(await screen.findByRole('img', { name: replyZh.replyQr })).toBeDefined()
  expect((screen.getByRole('combobox') as HTMLSelectElement).disabled).toBe(true)
  expect(screen.getByRole('link', { name: replyZh.replyLink }).getAttribute('href')).toBe('https://example.org/authorize')
  expect(open).not.toHaveBeenCalled()
})

it('shows missing reply permissions after Feishu login does not complete verification', async () => {
  const status = {
    enabled: false, failed: true, account: '', scope: 'selected', results: [], contacts: [], excluded: [],
    issue: { reason: 'required', missing: ['im:message.reactions:read'] },
  }
  const request = vi.fn().mockResolvedValueOnce(Response.json(status))
    .mockImplementation(async () => Response.json({ ...status, failed: false, issue: undefined, pending: true, enabled: true,
      link: 'https://accounts.feishu.cn/device' }))
  vi.stubGlobal('fetch', request)
  render(<ReplySettings t={key => key === 'loading' ? key : replyZh[key]} />)
  expect(await screen.findByText(replyZh.replyRequired)).toBeDefined()
  expect(screen.getByText('im:message.reactions:read')).toBeDefined()
  expect(screen.getByText(replyZh.replyUnauthorized)).toBeDefined()
  expect((screen.getByRole('switch', { name: replyZh.reply })).getAttribute('aria-checked')).toBe('false')
  fireEvent.click(screen.getByRole('button', { name: replyZh.replyRetry }))
  expect(await screen.findByRole('img', { name: replyZh.replyQr })).toBeDefined()
  expect(request.mock.calls.map(([, options]) => JSON.parse(options.body).action)).toEqual(['status', 'status'])
})

it('revokes the Feishu grant from the authorized account row', async () => {
  const status = { enabled: true, running: true, bound: true, account: 'Alex', scope: 'selected', results: [], contacts: [], excluded: [] }
  const request = vi.fn().mockResolvedValueOnce(Response.json(status))
    .mockResolvedValueOnce(Response.json({ ...status, enabled: false, running: false, account: '' }))
  vi.stubGlobal('fetch', request)
  render(<ReplySettings t={key => key === 'loading' ? key : replyZh[key]} />)
  expect(await screen.findByText(`${replyZh.replyAuthorized} · Alex`)).toBeDefined()
  const revoke = screen.getByRole('button', { name: replyZh.replyRevoke })
  const toggle = screen.getByRole('switch', { name: replyZh.reply })
  expect(revoke.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  fireEvent.click(revoke)
  expect(await screen.findByText(replyZh.replyUnauthorized)).toBeDefined()
  expect(request.mock.calls.map(([, options]) => JSON.parse(options.body).action)).toEqual(['status', 'logout'])
})
