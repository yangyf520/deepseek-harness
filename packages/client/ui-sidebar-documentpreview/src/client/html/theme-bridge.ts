/**
 * Theme values baked into a previewed document.
 *
 * A preview iframe is an isolated document. `sandbox` gives it an opaque origin, so it
 * resolves no Host custom property, and its `prefers-color-scheme` answers with the
 * browser's preference rather than the palette the Host projected onto this page — inside
 * a dark application the frame still reported light. The surface a document sits on
 * therefore has to travel into it as resolved values.
 */

/** Body attribute selecting the dark palette; the marker `ui-layout`'s presenter toggles. */
const DARK_ATTRIBUTE = 'data-ds-dark-theme'

/** Roles a document resolves against the palette it sits in, under the Host's own token names. */
const ALWAYS = {
  '--dsh-doc-page': '--dsw-alias-bg-document-preview',
  '--dsh-doc-card': '--dsw-alias-bg-layer-1',
  '--dsh-doc-text': '--dsw-alias-label-primary',
  '--dsh-doc-border': '--dsw-alias-border-l3',
} as const

/**
 * Which token lifts a banded row, and which one a table header sits on. Both swap with the
 * palette: a light document presses them below white, a dark one stacks them above the page,
 * and the light palette keeps its layers at `#fff`. Resolving the roles here, where the palette
 * is known, is what keeps them from being read off `prefers-color-scheme` inside the frame,
 * which answers the browser and can contradict the application.
 */
const ROW = { light: '--dsw-alias-bg-module-platform', dark: '--dsw-alias-bg-layer-2' } as const
const HEAD = { light: '--dsw-alias-bg-document-preview', dark: '--dsw-alias-bg-layer-3' } as const

/**
 * Read the surface the Host is presenting.
 * @param root - document whose body carries the palette; the live page by default.
 * @returns declarations to bake in, or nothing when none could be read, so a stylesheet
 *   that has not loaded yet leaves a document on its own colors instead of `none`.
 */
export function readThemeBridge(root: Document = document): string {
  const body = root.body
  if (body === null) return ''
  const styles = root.defaultView?.getComputedStyle(body)
  if (styles === undefined) return ''
  const dark = body.hasAttribute(DARK_ATTRIBUTE)
  const roles = { ...ALWAYS, '--dsh-doc-row': dark ? ROW.dark : ROW.light, '--dsh-doc-head': dark ? HEAD.dark : HEAD.light }
  const baked = Object.entries(roles).flatMap(([role, token]) => {
    const value = styles.getPropertyValue(token).trim()
    // A registered theme supplies token values, so a tag bracket in one is unreadable, not copied.
    return value === '' || value.includes('<') ? [] : [`${role}:${value}`]
  })
  if (baked.length === 0) return ''
  // Native chrome in the frame — scrollbars, form controls, the canvas behind an unstyled
  // document — follows `color-scheme`, which otherwise answers the browser's preference.
  return `color-scheme:${dark ? 'dark' : 'light'};${baked.join(';')}`
}

/**
 * Place the snapshot first in `<head>`, after any Content-Security-Policy the document
 * declares itself, so a policy outranks the palette and an authored rule still overrides
 * one role by name — a print stylesheet is expected to.
 * @param html - authored document source.
 * @param bridge - declarations read on the Host; empty leaves the source untouched.
 * @returns source carrying the application surface.
 */
export function applyThemeBridge(html: string, bridge: string): string {
  if (bridge === '') return html
  const style = `<style data-dsh-theme-bridge>:root{${bridge}}</style>`
  for (const open of [/<meta\b[^>]*http-equiv=["']?Content-Security-Policy["']?[^>]*>/iu, /<head\b[^>]*>/iu, /<html\b[^>]*>/iu]) {
    if (open.test(html)) return html.replace(open, tag => `${tag}${style}`)
  }
  return `${style}${html}`
}
