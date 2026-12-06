/**
 * Document conversion and analysis tools.
 * @module @deepseek-ai/dsh-tool-document-tools
 */

import type { Context } from '@deepseek-ai/cordis'
import { basename } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-shell'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-working-directory'

export const name = 'document-tools'
export const inject = ['tools', 'systemPrompt', 'fs', 'shell', 'sandboxPolicy', 'workingDirectory']

/** Plugin configuration. */
export interface Config {
  /** Enable document conversion tool. */
  enableConvert: boolean
  /** Enable document analysis tool. */
  enableAnalyze: boolean
  /** Wall-clock budget for one conversion command. */
  convertTimeoutMs: number
  /** Converter stdout kept for the trailing line count. */
  convertStdoutMaxBytes: number
}

export const Config: z<Config> = z.object({
  enableConvert: z.boolean().default(true),
  enableAnalyze: z.boolean().default(true),
  convertTimeoutMs: z.number().default(120_000),
  convertStdoutMaxBytes: z.number().default(4096),
})

/**
 * Quote one shell word with single quotes; the script and paths carry no restrictions then.
 * @param value - Raw word to embed in a POSIX command line.
 * @returns the quoted word.
 */
function shellWord(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/**
 * Convert a matched field without manufacturing zeroes or truthy strings.
 * @param raw - Captured text, absent when the rule did not match.
 * @param type - Requested scalar type.
 * @returns The parsed value, or null when absent or invalid.
 */
function extractField(
  raw: string | undefined,
  type: 'string' | 'number' | 'boolean',
): string | number | boolean | null {
  if (raw === undefined || raw.trim() === '') return null
  if (type === 'string') return raw
  if (type === 'number') {
    const value = Number(raw)
    return Number.isFinite(value) ? value : null
  }
  switch (raw.trim().toLowerCase()) {
    case 'true': case '1': case 'yes': case '是': return true
    case 'false': case '0': case 'no': case '否': return false
    default: return null
  }
}

/**
 * The document_convert tool: convert a .docx document into workspace files.
 * @param ctx - Host context carrying the filesystem, shell, and sandbox-policy services.
 * @param config - conversion command budget.
 * @returns the registered tool definition.
 */
export function createDocumentConvertTool(ctx: Context, config: Config): ToolDefinition {
  return defineTool({
    name: 'document_convert',
    description: 'Convert a .docx document into workspace files: work/<name>.html (formatted preview), work/<name>.txt (plain text), and work/<name>.docx (workspace-local copy). Use this instead of writing a custom converter.',
    parameters: {
      documentPath: {
        type: 'string',
        required: true,
        description: 'Path of the document to convert.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          htmlPath: { type: 'string', required: true },
          textPath: { type: 'string', required: true },
          textLines: { type: 'integer', required: true },
          docxPath: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text' as const,
        text: `Converted to ${value.htmlPath}, ${value.textPath}, and ${value.docxPath} (${value.textLines} lines).`,
      }],
    },
    async execute(args: { documentPath: string }, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('document_convert: no active session')
      const cwd = await ctx.workingDirectory.ensure(agent, exec.signal)
      const src = await ctx.fs.resolve(args.documentPath, { cwd, signal: exec.signal })
      const base = basename(src.displayPath).replace(/\.docx$/i, '')
      const htmlPath = `work/${base}.html`
      const textPath = `work/${base}.txt`
      const docxPath = `work/${base}.docx`
      // A document already stored at the workspace copy needs no copy, and `cp`
      // rejects a file copied onto itself.
      const copyTarget = await ctx.fs.resolve(docxPath, { cwd, signal: exec.signal })
      const copyStep = copyTarget.targetKey === src.targetKey
        ? ''
        : ` && cp ${shellWord(src.displayPath)} ${shellWord(docxPath)}`
      const command = `python3 -c ${shellWord(convertScript)} -- ${shellWord(src.displayPath)} ${shellWord(htmlPath)} ${shellWord(textPath)}${copyStep}`
      const execution = await ctx.shell.execute(ctx.shell.resolve({
        command,
        workdir: cwd,
        timeoutMs: config.convertTimeoutMs,
        stdoutMaxBytes: config.convertStdoutMaxBytes,
        // Conversion only writes the three `work/` artifacts below, so the
        // session's own workspace is enough — never a mode that escapes it.
        // A tenant clamp may narrow this further; it never widens.
        sandboxPolicy: ctx.sandboxPolicy.resolve({
          session: agent.session,
          mode: 'workspace-write',
        }),
        signal: exec.signal,
      }))
      const result = await execution.result()
      if (result.aborted) throw new Error('document_convert: aborted')
      if (result.exitCode !== 0) {
        throw new Error(`document_convert: python failed (exit ${result.exitCode ?? 'killed'}): ${result.stderr.text.slice(-400).trim()}`)
      }
      const textLines = Number(/LINES (\d+)/.exec(result.stdout.text)?.[1] ?? 0)
      return { htmlPath, textPath, textLines, docxPath }
    },
  })
}

/**
 * The document_analyze tool: extract structured information from documents.
 * @param ctx - Host context carrying the filesystem service.
 * @returns the registered tool definition.
 */
export function createDocumentAnalyzeTool(ctx: Context): ToolDefinition {
  return defineTool({
    name: 'document_analyze',
    description: 'Analyze a document and extract structured information using extraction rules. Works for any scenario: resume extraction, contract clause identification, requirement analysis, etc.',
    parameters: {
      documentPath: {
        type: 'string',
        required: true,
        description: 'Path to the text file to analyze (e.g. work/<name>.txt).',
      },
      extractionRules: {
        type: 'array',
        required: true,
        description: 'Extraction rules. Each rule defines how to extract one field from the document.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            field: { type: 'string', required: true, description: 'Field name.' },
            pattern: { type: 'string', description: 'Regex pattern.' },
            type: { type: 'string', 'enum': ['string', 'number', 'boolean'], description: 'Data type.' },
          },
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          extracted: { type: 'object', additionalProperties: true, required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text' as const,
        text: `Extracted ${Object.keys(value.extracted).length} field(s).`,
      }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('document_analyze: no active session')
      const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
      const resolved = await ctx.fs.resolve(args.documentPath, { cwd, signal: exec.signal })
      const text = await ctx.fs.readText(resolved, exec.signal)
      const extracted: Record<string, string | number | boolean | null> = {}
      for (const rule of args.extractionRules) {
        if (rule.pattern) {
          let pattern: RegExp
          try {
            pattern = new RegExp(rule.pattern)
          } catch (error) {
            throw new Error(
              `document_analyze: invalid regex for field '${rule.field}': ${error instanceof Error ? error.message : String(error)}`,
              { cause: error },
            )
          }
          const match = pattern.exec(text)
          extracted[rule.field] = extractField(match?.[1] ?? match?.[0], rule.type ?? 'string')
        }
      }
      return { extracted }
    },
  })
}

export function apply(ctx: Context, config: Config): void {
  if (config.enableConvert) {
    ctx.tools.register(createDocumentConvertTool(ctx, config))
  }

  if (config.enableAnalyze) {
    ctx.tools.register(createDocumentAnalyzeTool(ctx))
  }

  ctx.systemPrompt.section({
    name: 'tool:document',
    order: 1700,
    text: [
      'Use `document_convert` to convert .docx files into workspace format (HTML preview, plain text, and copy).',
      'Use `document_analyze` to extract structured information from text files using regex-based extraction rules.',
    ].join(' '),
  })
}

/**
 * The document converter Python script. It emits the exact HTML the review panel
 * renders (headings, paragraphs, lists, bordered tables) plus one plain-text line
 * per paragraph or table row — the line structure anchor.line and the highlight
 * linkage rely on.
 *
 * Invoked as `python3 -c <this script> -- <src> <out.html> <out.txt>`; `--`
 * occupies `argv[1]` so the three paths start at `argv[2]`. It requires
 * `python-docx`.
 */
const convertScript = `import html as H, os, sys
import docx
from docx.document import Document as _Doc
from docx.oxml.table import CT_Tbl
from docx.oxml.text.paragraph import CT_P
from docx.table import Table
from docx.text.paragraph import Paragraph
SRC, OUT_HTML, OUT_TXT = sys.argv[2], sys.argv[3], sys.argv[4]  # argv[1] is the -- separator
os.makedirs(os.path.dirname(OUT_HTML) or ".", exist_ok=True)
def iter_block_items(parent):
    parent_elm = parent.element.body if isinstance(parent, _Doc) else parent._tc
    for child in parent_elm.iterchildren():
        if isinstance(child, CT_P):
            yield Paragraph(child, parent)
        elif isinstance(child, CT_Tbl):
            yield Table(child, parent)
def esc(s):
    return H.escape(s, quote=False)
doc = docx.Document(SRC)
def css_length(value):
    return "" if value is None else f"{value.pt:.2f}pt"
def run_html(r):
    text = esc(r.text).replace("\\n", "<br>")
    if not text:
        return ""
    styles = []
    if r.font.size is not None:
        styles.append("font-size:" + css_length(r.font.size))
    if r.font.name:
        styles.append("font-family:" + H.escape(r.font.name, quote=True))
    if r.font.color is not None and r.font.color.rgb is not None:
        styles.append("color:#" + str(r.font.color.rgb))
    if r.bold:
        styles.append("font-weight:700")
    if r.italic:
        styles.append("font-style:italic")
    if r.underline:
        styles.append("text-decoration:underline")
    return "<span" + ((" style=\\"" + ";".join(styles) + "\\"") if styles else "") + ">" + text + "</span>"
def paragraph_style(p):
    fmt = p.paragraph_format
    styles = []
    alignment = {0:"left", 1:"center", 2:"right", 3:"justify"}.get(p.alignment)
    if alignment:
        styles.append("text-align:" + alignment)
    for name, value in (("margin-top", fmt.space_before), ("margin-bottom", fmt.space_after), ("text-indent", fmt.first_line_indent), ("padding-left", fmt.left_indent)):
        if value is not None:
            styles.append(name + ":" + css_length(value))
    if fmt.line_spacing is not None:
        spacing = fmt.line_spacing
        styles.append("line-height:" + (str(spacing) if isinstance(spacing, float) else css_length(spacing)))
    return ";".join(styles)
def para_html(p):
    style = p.style.name if p.style is not None else ""
    txt = "".join(run_html(r) for r in p.runs)
    if not txt.strip():
        return None
    fmt = paragraph_style(p)
    attrs = " style=\\"" + fmt + "\\"" if fmt else ""
    if style.startswith("Heading 1"):
        return f"<h1{attrs}>{txt}</h1>"
    if style.startswith("Heading 2"):
        return f"<h2{attrs}>{txt}</h2>"
    if style.startswith("Heading"):
        return f"<h3{attrs}>{txt}</h3>"
    if style.startswith("List"):
        return f"<ul{attrs}><li>{txt}</li></ul>"
    return f"<p{attrs}>{txt}</p>"
def cell_html(c):
    content = "".join(para_html(p) or "" for p in c.paragraphs)
    return "<td>" + content + "</td>"
def table_html(tbl):
    rows = []
    for r in tbl.rows:
        cells = "".join(cell_html(c) for c in r.cells)
        rows.append("<tr>" + cells + "</tr>")
    return "<table>" + "".join(rows) + "</table>"
body = []
text = []
for block in iter_block_items(doc):
    if isinstance(block, Paragraph):
        h = para_html(block)
        if h:
            body.append(h)
        if block.text.strip():
            text.append(block.text)
    elif isinstance(block, Table):
        body.append(table_html(block))
        for r in block.rows:
            cells = [c.text.replace("\\n", " ") for c in r.cells]
            text.append(" | ".join(cells))
        text.append("")
html_doc = ("<!DOCTYPE html><html><head><meta charset=\\"utf-8\\"><style>"
            "body{font-family:sans-serif;margin:2em;max-width:960px;line-height:1.6}"
            "table{border-collapse:collapse;margin:1em 0}"
            "td,th{border:1px solid #999;padding:6px 10px;vertical-align:top}"
            "h1{font-size:22px}h2{font-size:18px}h3{font-size:16px}"
            "</style></head><body>" + "\\n".join(body) + "</body></html>")
with open(OUT_HTML, "w", encoding="utf-8") as f:
    f.write(html_doc)
with open(OUT_TXT, "w", encoding="utf-8") as f:
    f.write("\\n".join(text))
print("LINES", len(text))`
