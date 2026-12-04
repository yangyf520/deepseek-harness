// @vitest-environment jsdom
/** Theme roles baked into a previewed document, and where they land inside it. */
import { describe, expect, it } from 'vitest'
import { applyThemeBridge, readThemeBridge } from '../src/client/html/theme-bridge.ts'

/** Host surface without a CSS engine: only the tokens a theme actually registered are readable. */
function hostRoot(values: Record<string, string>, dark = false): Document {
  return {
    body: { hasAttribute: (name: string) => dark && name === 'data-ds-dark-theme' },
    defaultView: { getComputedStyle: () => ({ getPropertyValue: (token: string) => values[token] ?? '' }) },
  } as unknown as Document
}

// `ui-theme`'s registered values, where the light palette keeps every layer at `#fff`.
const LIGHT_SURFACE = {
  '--dsw-alias-bg-document-preview': 'rgb(235, 238, 242)',
  '--dsw-alias-bg-layer-1': 'rgb(255, 255, 255)',
  '--dsw-alias-bg-layer-2': 'rgb(255, 255, 255)',
  '--dsw-alias-bg-layer-3': 'rgb(255, 255, 255)',
  '--dsw-alias-bg-module-platform': 'rgb(245, 246, 247)',
  '--dsw-alias-label-primary': 'rgb(15, 17, 21)',
  '--dsw-alias-border-l3': 'rgba(0, 0, 0, 0.12)',
}
const DARK_SURFACE = {
  '--dsw-alias-bg-document-preview': 'rgb(21, 21, 23)',
  '--dsw-alias-bg-layer-1': 'rgb(35, 35, 36)',
  '--dsw-alias-bg-layer-2': 'rgb(44, 44, 46)',
  '--dsw-alias-bg-layer-3': 'rgb(53, 54, 56)',
  '--dsw-alias-bg-module-platform': 'rgb(53, 54, 56)',
  '--dsw-alias-label-primary': 'rgb(249, 250, 251)',
  '--dsw-alias-border-l3': 'rgba(255, 255, 255, 0.16)',
}

describe('readThemeBridge', () => {
  it('carries every surface role of the dark palette with the color scheme it belongs to', () => {
    expect(readThemeBridge(hostRoot(DARK_SURFACE, true))).toBe(
      'color-scheme:dark;--dsh-doc-page:rgb(21, 21, 23);--dsh-doc-card:rgb(35, 35, 36);--dsh-doc-text:rgb(249, 250, 251);--dsh-doc-border:rgba(255, 255, 255, 0.16);--dsh-doc-row:rgb(44, 44, 46);--dsh-doc-head:rgb(53, 54, 56)',
    )
  })

  it('lifts a banded row off white and keeps the header on the page tone in the light palette', () => {
    expect(readThemeBridge(hostRoot(LIGHT_SURFACE))).toBe(
      'color-scheme:light;--dsh-doc-page:rgb(235, 238, 242);--dsh-doc-card:rgb(255, 255, 255);--dsh-doc-text:rgb(15, 17, 21);--dsh-doc-border:rgba(0, 0, 0, 0.12);--dsh-doc-row:rgb(245, 246, 247);--dsh-doc-head:rgb(235, 238, 242)',
    )
  })

  it('leaves a document on its own colors before its stylesheet has loaded', () => {
    expect(readThemeBridge(hostRoot({}, true))).toBe('')
  })

  it('bakes nothing when the Host page has no body or no window to compute from', () => {
    expect(readThemeBridge({ body: null } as unknown as Document)).toBe('')
    expect(readThemeBridge({ body: {} } as unknown as Document)).toBe('')
  })

  it('skips a role whose token resolves to nothing rather than baking an empty declaration', () => {
    const partial = { ...DARK_SURFACE, '--dsw-alias-border-l3': ' ' }
    expect(readThemeBridge(hostRoot(partial, true))).toBe(
      'color-scheme:dark;--dsh-doc-page:rgb(21, 21, 23);--dsh-doc-card:rgb(35, 35, 36);--dsh-doc-text:rgb(249, 250, 251);--dsh-doc-row:rgb(44, 44, 46);--dsh-doc-head:rgb(53, 54, 56)',
    )
  })

  it('refuses a value that could close the style element it is placed in', () => {
    const hostile = hostRoot({ ...DARK_SURFACE, '--dsw-alias-bg-layer-1': '</style><script>alert(1)</script>' }, true)
    expect(readThemeBridge(hostile)).not.toContain('alert')
    expect(readThemeBridge(hostile)).not.toContain('--dsh-doc-card')
    expect(readThemeBridge(hostile)).toContain('--dsh-doc-text')
  })
})

describe('applyThemeBridge', () => {
  it('leaves the source untouched without a palette', () => {
    expect(applyThemeBridge('<!doctype html><html><head></head></html>', '')).toBe('<!doctype html><html><head></head></html>')
  })

  it('keeps a declared Content-Security-Policy ahead of the palette', () => {
    const html = '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'"><title>t</title></head></html>'
    const out = applyThemeBridge(html, 'color-scheme:dark')
    expect(out).toContain('<meta http-equiv="Content-Security-Policy" content="default-src \'none\'"><style data-dsh-theme-bridge>:root{color-scheme:dark}</style>')
  })

  it('places the palette before any authored rule so a print sheet can still override a role', () => {
    const out = applyThemeBridge('<!doctype html><html><head><style>body{background:#111}</style></head></html>', '--dsh-doc-card:rgb(35, 35, 36)')
    expect(out.indexOf('<style data-dsh-theme-bridge')).toBeLessThan(out.indexOf('<style>body'))
  })

  it('falls back to the document element, then to a prefix, when there is no head', () => {
    expect(applyThemeBridge('<html><body>x</body></html>', 'color-scheme:light')).toContain('<html><style data-dsh-theme-bridge>:root{color-scheme:light}</style>')
    expect(applyThemeBridge('plain text', 'color-scheme:light')).toBe('<style data-dsh-theme-bridge>:root{color-scheme:light}</style>plain text')
  })
})
