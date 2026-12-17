// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ReplySettings, replyZh } from '../src/client/ReplySettings.tsx'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('offers document access without enabling replies and clears controls when the session changes', async () => {
  const status = { enabled: false, account: '', documents: false, scope: 'selected', results: [], contacts: [], excluded: [] }
  const request = vi.fn().mockResolvedValueOnce(Response.json(status))
    .mockResolvedValueOnce(Response.json({ ...status, documents: true }))
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
  vi.stubGlobal('fetch', request)
  render(<ReplySettings t={key => key === 'loading' ? key : replyZh[key]} />)
  fireEvent.click(await screen.findByRole('button', { name: replyZh.docsGrant }))
  expect(await screen.findByText(replyZh.docsReady)).toBeDefined()
  expect(request.mock.calls.map(([, options]) => JSON.parse(options.body))).toEqual([{ action: 'status' }, { action: 'documents' }])
  fireEvent.click(screen.getByRole('button', { name: replyZh.replyGrant }))
  expect((await screen.findByRole('link', { name: replyZh.signInAgain })).getAttribute('href')).toBe('/auth/logout')
  expect(screen.queryByText(replyZh.docsReady)).toBeNull()
})
