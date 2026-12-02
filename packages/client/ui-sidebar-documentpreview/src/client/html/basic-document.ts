/** Static HTML preview with no scripts, network resources, forms or nested frames. */
import { decodeText } from './bytes.ts'
import { applyThemeBridge, readThemeBridge } from './theme-bridge.ts'
import DOMPurify from 'dompurify'

/**
 * Prepare static content before the browser can load any document resources.
 * @param data - complete UTF-8 HTML bytes.
 * @param bridge - theme declarations to bake in; the Host's live surface by default, so
 *   a document that reads them follows the application theme from its first paint.
 * @returns document with the restrictive CSP first in its head, then the theme.
 */
export function createBasicHtmlDocument(data: Uint8Array<ArrayBuffer>, bridge: string = readThemeBridge()): string {
  const clean = DOMPurify.sanitize(decodeText(data), {
    WHOLE_DOCUMENT: true,
    FORBID_TAGS: ['noscript', 'base', 'link', 'meta', 'iframe', 'frame', 'object', 'embed', 'set', 'animate', 'animateMotion', 'animateTransform'],
    FORBID_ATTR: ['href', 'xlink:href'],
  })
  const parsed = new DOMParser().parseFromString(clean, 'text/html')
  const policy = parsed.createElement('meta')
  policy.setAttribute('http-equiv', 'Content-Security-Policy')
  policy.setAttribute('content', "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'")
  parsed.head.prepend(policy)
  return applyThemeBridge(`<!doctype html>${parsed.documentElement.outerHTML}`, bridge)
}
