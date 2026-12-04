/**
 * Split-panel view: findings on left, document preview on right.
 * Default view for compliance audits and scenarios with replacement suggestions.
 * @module
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { renderAsync } from 'docx-preview'
import { FindingCard } from './FindingCard.tsx'
import type { FindingFilter, ViewProps } from './contract.ts'
import { findingSeverity, isBinaryPath, isCodePath, orderFindings } from './presentation.ts'
import { alignToCard, applyAccepted, clearOutlines, highlightQuote, outlineApplied, unwrapHighlights } from './documentHighlight.ts'
import css from './SplitPanelView.module.css'

/** The findings list takes this share of the panel until the user drags the seam. */
const SPLIT_DEFAULT = 0.3

/** Width below which either pane's content stops reading; the seam stays clear of it. */
const SPLIT_MIN_PANE = 240

/** One keyboard step of the seam. */
const SPLIT_KEY_STEP = 20

/**
 * Keep a requested findings share between the widths the seam may actually take.
 * @param ratio - Requested share of the panel width.
 * @param total - Panel width the share applies to.
 * @returns The share clamped so neither pane falls under its minimum width.
 */
function clampSplit(ratio: number, total: number): number {
  // A panel too narrow for two minimum widths keeps the seam inside the middle share instead.
  const margin = total > 0 ? Math.min(SPLIT_MIN_PANE / total, SPLIT_DEFAULT) : SPLIT_DEFAULT
  return Math.min(Math.max(ratio, margin), 1 - margin)
}

/** Basic document styles for HTML preview. */
const DOCUMENT_STYLES = `
<style>
  [data-audit-document] {
    --_audit-text: var(--dsw-alias-label-primary);
    --_audit-bg: var(--dsw-alias-bg-base);
    --_audit-muted: var(--dsw-alias-label-tertiary);
    --_audit-border: var(--dsw-alias-border-l4);
    --_audit-th-bg: var(--dsw-alias-bg-document-preview);
  }
  [data-audit-document] { box-sizing: border-box; color: var(--_audit-text); font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 14px; line-height: 1.65; }
  [data-audit-document][data-document-kind='html'] { max-width: 900px; min-height: calc(100% - 24px); margin: 12px auto; padding: 36px 48px; border: 0.5px solid var(--_audit-border); border-radius: var(--dsw-radius-xs); background: var(--_audit-bg); box-shadow: 0 2px 12px color-mix(in srgb, var(--_audit-text) 8%, transparent); }
  /* Word's inline text colors assume a paper-white sheet, so on the dark themed sheet they go unreadable; re-ink them. */
  body[data-ds-dark-theme] [data-audit-document][data-document-kind='html'] [style*='color:']:not([style*='background-color:']) { color: var(--_audit-text) !important; }
  /* An accepted deletion leaves an empty mark behind; its tints would display what the text no longer has. */
  [data-audit-document] mark[data-audit-replaced]:empty { background: transparent !important; box-shadow: none !important; outline: none !important; padding: 0 !important; }
  [data-audit-document][data-document-kind='docx'] { width: 100%; min-height: 0; margin: 0; padding: 0; border: 0; border-radius: 0; background: transparent; box-shadow: none; }
  [data-audit-document][data-document-kind='docx'] .docx-wrapper { min-height: 100%; padding: 0 0 12px; overflow: auto; background: transparent; }
  [data-audit-document][data-document-kind='docx'] .docx { width: auto; max-width: none; margin: 0 auto 12px; border: 0.5px solid var(--_audit-border); box-shadow: 0 2px 12px color-mix(in srgb, var(--_audit-text) 8%, transparent); }
  /* Keep the page's own column widths: a 100% table compresses them into stacked text. */
  [data-audit-document][data-document-kind='docx'] table { width: auto; }
  [data-audit-document][data-document-kind='docx'] p[class*='docx-num-']:before { font-family: inherit; }
  /* Word's single line spacing is wider than one em, so its cell text clears the row border;
     the renderer's one-em line box runs the glyphs into it instead. */
  [data-audit-document][data-document-kind='docx'] td p,
  [data-audit-document][data-document-kind='docx'] th p { line-height: 1.32; }
  [data-audit-document][data-document-kind='docx'] .docx > article { padding-right: 24px; padding-left: 24px; }
  [data-audit-document] * { box-sizing: border-box; }
  [data-audit-document] h1 { font-size: 1.8em; font-weight: 700; margin: 0.8em 0 0.4em; }
  [data-audit-document] h2 { font-size: 1.4em; font-weight: 600; margin: 0.6em 0 0.3em; }
  [data-audit-document] h3 { font-size: 1.2em; font-weight: 600; margin: 0.5em 0 0.2em; }
  [data-audit-document] p { margin: 0.4em 0; }
  [data-audit-document] table { border-collapse: collapse; width: 100%; margin: 0.6em 0; }
  [data-audit-document] th, [data-audit-document] td { border: 1px solid var(--_audit-border); padding: 6px 10px; text-align: left; font-size: 0.9em; }
  [data-audit-document] th { background: var(--_audit-th-bg); font-weight: 600; }
  [data-audit-document] ul, [data-audit-document] ol { margin: 0.4em 0; padding-left: 1.5em; }
  [data-audit-document] li { margin: 0.2em 0; }
  [data-audit-document] mark { padding: 1px 2px; border-radius: 2px; }
  [data-audit-document] .audit-code-path { margin: -12px 0 18px; padding-bottom: 10px; border-bottom: 1px solid var(--_audit-border); color: var(--_audit-muted); font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 12px; }
  [data-audit-document] pre[data-audit-code] { margin: 0; overflow: visible; white-space: pre; tab-size: 2; color: var(--_audit-text); background: transparent; font: 13px/1.7 ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }
</style>
`

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * Word writes list markers in the private-use range its legacy Symbol and Wingdings fonts map,
 * so the same code point outside those fonts has no glyph. These are the markers Word emits.
 */
const WORD_MARKER_GLYPHS: Readonly<Record<string, string>> = {
  '\uF0B7': '\u2022',
  '\uF0A7': '\u25AA',
  '\uF06E': '\u25A0',
  '\uF075': '\u25C6',
  '\uF076': '\u2756',
  '\uF0D8': '\u27A2',
  '\uF0FC': '\u2713',
}

/**
 * Give rendered Word markup the Unicode characters behind its private-use markers.
 * @param html - Markup produced by the docx renderer.
 * @returns The same markup with the markers a browser can draw.
 */
function mapWordMarkerGlyphs(html: string): string {
  return html.replace(/[\uF0A0-\uF0FF]/g, char => WORD_MARKER_GLYPHS[char] ?? char)
}

/**
 * Word list styles suppress the space between consecutive items of one list; the renderer keeps the
 * paragraph's after-spacing on every item, which spreads a list that Word draws tight.
 * @param root - Rendered document holding numbered paragraphs.
 */
function tightenListSpacing(root: HTMLElement): void {
  for (const item of Array.from(root.querySelectorAll<HTMLElement>('p[class*="-num-"]'))) {
    const next = item.nextElementSibling
    if (!(next instanceof HTMLElement) || next.tagName !== 'P') continue
    if (Array.from(item.classList).some(name => name.includes('-num-') && next.classList.contains(name))) {
      item.style.marginBottom = '0'
    }
  }
}

/** Preview markup for plain text and code; its only visible text is the escaped document content. */
function textPreview(path: string, text: string) {
  if (isCodePath(path)) {
    return `${DOCUMENT_STYLES}<div class="audit-code-path">${escapeHtml(path)}</div><pre data-audit-code><code>${escapeHtml(text)}</code></pre>`
  }
  return `${DOCUMENT_STYLES}<pre style="margin:0;white-space:pre-wrap;font:inherit">${escapeHtml(text)}</pre>`
}

/**
 * Keep converted document markup inside the preview instead of letting its head content alter the application.
 * @param source - HTML read from the reviewed document's generated preview.
 * @returns inert body markup preceded by preview-scoped styles.
 */
function prepareDocumentHtml(source: string): string {
  const document = new DOMParser().parseFromString(source, 'text/html')
  for (const element of document.querySelectorAll('style, link, script, iframe, object, embed, base, meta, title')) element.remove()
  for (const element of document.body.querySelectorAll<HTMLElement>('*')) {
    for (const attribute of Array.from(element.attributes)) {
      if (attribute.name.toLowerCase().startsWith('on')) element.removeAttribute(attribute.name)
    }
  }
  return DOCUMENT_STYLES + document.body.innerHTML
}

/**
 * Split-panel view component.
 */
export function SplitPanelView({ state, sessionId, readFileBytes, t, onDecide, onApply, onEditReplacement, filter, onFilterChange }: Pick<ViewProps, 'state' | 'sessionId' | 'readFileBytes' | 't' | 'onDecide' | 'onApply' | 'onEditReplacement'> & { filter: FindingFilter; onFilterChange: (filter: FindingFilter) => void }) {
  const [docHtml, setDocHtml] = useState<string>('')
  const [docError, setDocError] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const docTextRef = useRef<HTMLDivElement | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const cardRef = useRef<HTMLDivElement | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const findingsRef = useRef<HTMLDivElement | null>(null)
  // The gesture tracks the seam on the root's own style, so a drag never re-renders the cards.
  const splitDrag = useRef<{ x: number; width: number; total: number } | null>(null)
  const [split, setSplit] = useState<number | null>(null)
  const [resizing, setResizing] = useState(false)
  const replacements = useMemo(() => state.replacements ?? {}, [state.replacements])

  const selectedFinding = selectedId !== null ? state.findings.find(f => f.id === selectedId) ?? null : null
  const anchorPath = selectedFinding?.anchor.path ?? state.findings[0]?.anchor.path ?? state.documentPath
  const previewPath = /\.docx$/i.test(state.documentPath) ? state.documentPath : anchorPath
  const htmlPath = anchorPath.replace(/\.[^.]+$/, '.html')

  // Load document HTML
  useEffect(() => {
    if (!previewPath) return
    setDocHtml('')
    setDocError(null)

    const failLoad = (error: unknown): void => {
      setDocError(error instanceof Error ? error.message : String(error))
    }

    if (/\.docx$/i.test(previewPath)) {
      readFileBytes(sessionId, previewPath)
        .then(async (bytes) => {
          const staging = document.createElement('div')
          await renderAsync(bytes, staging, staging, {
            breakPages: true,
            ignoreHeight: false,
            ignoreWidth: false,
            inWrapper: true,
            renderHeaders: true,
            renderFooters: true,
          })
          tightenListSpacing(staging)
          setDocHtml(DOCUMENT_STYLES + mapWordMarkerGlyphs(staging.innerHTML))
        })
        .catch(failLoad)
      return
    }

    if (htmlPath === anchorPath) {
      if (isBinaryPath(anchorPath)) {
        setDocError(t('preview.binary'))
        return
      }
      readFileBytes(sessionId, anchorPath)
        .then((bytes) => {
          const text = new TextDecoder().decode(bytes)
          setDocHtml(/\.html?$/i.test(anchorPath) ? prepareDocumentHtml(text) : textPreview(anchorPath, text))
        })
        .catch(failLoad)
      return
    }

    readFileBytes(sessionId, htmlPath)
      .then((bytes) => { setDocHtml(prepareDocumentHtml(new TextDecoder().decode(bytes))) })
      .catch(() => {
        if (isBinaryPath(anchorPath)) {
          setDocError(t('preview.noHtml'))
          return
        }
        readFileBytes(sessionId, anchorPath)
          .then((bytes) => {
            const text = new TextDecoder().decode(bytes)
            setDocHtml(textPreview(anchorPath, text))
          })
          .catch(failLoad)
      })
  }, [sessionId, anchorPath, previewPath, htmlPath, readFileBytes])

  // Show accepted replacements and the selected quote in the document, then align the
  // located text with the card that asked for it.
  useEffect(() => {
    const scroller = scrollRef.current
    const container = docTextRef.current
    if (container === null || docHtml === '' || scroller === null) return

    unwrapHighlights(container)
    clearOutlines(container)
    const previewFindings = state.findings.map((finding) => {
      const replacement = replacements[finding.id]
      return replacement === undefined ? finding : { ...finding, replacement }
    })
    applyAccepted(container, previewFindings, state.decisions)

    if (selectedFinding === null) return

    const severity = findingSeverity(selectedFinding)
    const target = state.decisions[selectedFinding.id] === 'accept'
      ? outlineApplied(container, selectedFinding.id, severity)
      : highlightQuote(container, selectedFinding.anchor.quote, severity)

    if (target !== null) {
      alignToCard(scroller, target, cardRef.current)
    }
  }, [selectedId, state.findings, state.decisions, replacements, docHtml])

  // Word lays the page out at a fixed size; scale it down so a narrow pane still shows the whole page.
  useEffect(() => {
    const scroller = scrollRef.current
    const page = docTextRef.current?.querySelector<HTMLElement>('.docx-wrapper > section.docx') ?? null
    if (scroller === null || page === null) return
    const fit = (): void => {
      page.style.setProperty('zoom', '1')
      const available = scroller.clientWidth
      const intrinsic = page.offsetWidth
      if (available <= 0 || intrinsic <= 0) return
      page.style.setProperty('zoom', String(Math.min(1, available / intrinsic)))
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(scroller)
    return () => { observer.disconnect() }
  }, [docHtml])

  const findings = orderFindings(state.findings)
  const codeReview = isCodePath(anchorPath)
  const accepted = Object.entries(state.decisions).filter(([, d]) => d === 'accept').length
  const rejected = Object.entries(state.decisions).filter(([, d]) => d === 'reject').length
  const decided = accepted + rejected
  const visibleFindings = findings.filter((finding) => {
    const decision = state.decisions[finding.id]
    if (filter === 'pending') return decision === undefined
    if (filter === 'accepted') return decision === 'accept'
    if (filter === 'rejected') return decision === 'reject'
    return true
  })
  const findingIndices = new Map(findings.map((finding, index) => [finding.id, index]))
  const filters = [
    ['all', t('label.all'), findings.length],
    ['pending', t('status.pending'), Math.max(findings.length - accepted - rejected, 0)],
    ['accepted', t('status.accepted'), accepted],
    ['rejected', t('status.rejected'), rejected],
  ] as const

  return (
    <div
      ref={rootRef}
      className={css.root}
      style={split === null ? undefined : { '--audit-split-left': `${(split * 100).toFixed(2)}%` } as CSSProperties}
      data-resizing={resizing || undefined}
    >
      {/* Left: Findings list */}
      <div ref={findingsRef} className={css.findings}>
        <div className={css.findingsHeader}>
          <div className={css.headerOverview} onDoubleClick={() => listRef.current?.scrollTo({ top: 0, behavior: 'smooth' })}>
            <div className={css.titleGroup}>
              <div className={css.findingsTitle}>{codeReview ? t('overview.codeTitle') : (state.cardTitle ?? t('overview.title'))}</div>
              <span className={css.findingsSummary}>{decided}/{findings.length}</span>
            </div>
            <div className={css.headerActions}>
              <div className={css.filters}>
                {filters.map(([value, label, count]) => <button key={value} type="button" className={filter === value ? css.filterActive : css.filterButton} aria-pressed={filter === value} onClick={(event) => { event.stopPropagation(); onFilterChange(value) }}>{label}<span>{count}</span></button>)}
              </div>
            </div>
          </div>
        </div>
        <div ref={listRef} className={css.findingsList}>
          {visibleFindings.map(finding => (
            <div
              key={`${state.round}:${finding.id}`}
              data-finding-id={finding.id}
              ref={selectedId === finding.id ? cardRef : undefined}
              onClick={() => { setSelectedId(finding.id) }}
              className={`${css.findingItem} ${selectedId === finding.id ? css.findingSelected : ''} ${state.decisions[finding.id] !== undefined ? css.findingDecided : ''}`}
            >
              <FindingCard
                finding={finding}
                index={findingIndices.get(finding.id) ?? 0}
                round={state.round}
                sessionId={sessionId}
                readFileBytes={readFileBytes}
                t={t}
                onDecide={onDecide}
                onApply={onApply}
                onEditReplacement={onEditReplacement}
                decided={state.decisions[finding.id]}
                severityLabels={state.severityLabels}
                editedReplacement={replacements[finding.id]}
              />
            </div>
          ))}
        </div>
      </div>

      {/* The seam resizes the findings list; it straddles the track boundary instead of taking one. */}
      <div
        className={css.splitter}
        role="separator"
        aria-orientation="vertical"
        aria-label={t('splitter.resize')}
        aria-valuenow={Math.round((split ?? SPLIT_DEFAULT) * 100)}
        tabIndex={0}
        onDoubleClick={() => { setSplit(null) }}
        onKeyDown={(event) => {
          const total = rootRef.current?.clientWidth ?? 0
          if (total <= 0) return
          const width = findingsRef.current?.getBoundingClientRect().width ?? total * SPLIT_DEFAULT
          const next = event.key === 'ArrowLeft' ? width - SPLIT_KEY_STEP
            : event.key === 'ArrowRight' ? width + SPLIT_KEY_STEP
              : event.key === 'Home' ? 0
                : event.key === 'End' ? total
                  : undefined
          if (next === undefined) return
          event.preventDefault()
          setSplit(clampSplit(next / total, total))
        }}
        onPointerDown={(event) => {
          // Only the primary button drags; a secondary press keeps the browser's own menu.
          if (event.button !== 0) return
          const total = rootRef.current?.clientWidth ?? 0
          const width = findingsRef.current?.getBoundingClientRect().width ?? 0
          if (total <= 0) return
          event.preventDefault()
          event.currentTarget.setPointerCapture(event.pointerId)
          splitDrag.current = { x: event.clientX, width, total }
          setResizing(true)
        }}
        onPointerMove={(event) => {
          const drag = splitDrag.current
          if (drag === null) return
          const ratio = clampSplit((drag.width + event.clientX - drag.x) / drag.total, drag.total)
          rootRef.current?.style.setProperty('--audit-split-left', `${(ratio * 100).toFixed(2)}%`)
        }}
        onPointerUp={(event) => {
          const drag = splitDrag.current
          event.currentTarget.releasePointerCapture(event.pointerId)
          if (drag !== null) setSplit(clampSplit((drag.width + event.clientX - drag.x) / drag.total, drag.total))
        }}
        onPointerCancel={() => { splitDrag.current = null; setResizing(false) }}
        onLostPointerCapture={() => { splitDrag.current = null; setResizing(false) }}
      />

      {/* Right: Document preview */}
      <div ref={scrollRef} className={css.document}>
        {docHtml ? (
          <div
            ref={docTextRef}
            data-audit-document
            data-document-kind={/\.docx$/i.test(previewPath) ? 'docx' : 'html'}
            dangerouslySetInnerHTML={{ __html: docHtml }}
          />
        ) : docError !== null ? (
          <div style={{ color: 'var(--dsw-alias-state-error-primary)', padding: '20px' }}>{docError}</div>
        ) : (
          <div style={{ color: 'var(--dsw-alias-label-secondary)', padding: '20px' }}>{t('preview.loading')}</div>
        )}
      </div>
    </div>
  )
}
