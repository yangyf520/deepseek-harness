/**
 * Wiki knowledge base tools for reading and writing reference documents.
 * @module @deepseek-ai/dsh-tool-wiki-tools
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type { FsTarget } from '@deepseek-ai/dsh-fs'
import { FsError } from '@deepseek-ai/dsh-fs'

export const name = 'wiki-tools'
export const inject = ['tools', 'fs', 'systemPrompt', 'workingDirectory', 'sandboxPolicy']

/**
 * Resolve a wiki path and refuse one that leaves the configured directory.
 * @param ctx - Host context carrying the filesystem service.
 * @param path - model-supplied path, relative to the workspace root.
 * @param cwd - the Session's current working directory, when it has one.
 * @param wikiDir - the configured wiki directory, relative to `cwd`.
 * @param signal - aborts the resolution when the run is cancelled.
 * @returns the canonical target inside the wiki directory.
 * @throws {Error} when the path resolves outside the wiki directory.
 */
async function resolveWikiTarget(
  ctx: Context, path: string, cwd: string | undefined, wikiDir: string, signal?: AbortSignal,
): Promise<FsTarget> {
  const opts = { ...cwd !== undefined ? { cwd } : {}, ...signal !== undefined ? { signal } : {} }
  const wikiRoot = await ctx.fs.resolve(wikiDir, opts)
  const target = await ctx.fs.resolve(path, opts)
  if (!ctx.fs.contains(wikiRoot, target)) {
    throw new Error(`${path} is outside the wiki directory "${wikiDir}/"; wiki tools only serve that directory`)
  }
  return target
}

/** Plugin configuration. */
export interface Config {
  /** Enable wiki read tool. */
  enableRead: boolean
  /** Enable wiki write tool. */
  enableWrite: boolean
  /** Wiki directory path relative to workspace root. */
  wikiDir: string
}

export const Config: z<Config> = z.object({
  enableRead: z.boolean().default(true),
  enableWrite: z.boolean().default(true),
  wikiDir: z.string().default('.wiki'),
})

/**
 * The wiki_read tool: read reference documents from the wiki directory.
 * @param ctx - Host context carrying the filesystem service.
 * @param wikiDir - Wiki directory path relative to workspace root.
 * @returns the registered tool definition.
 */
export function createWikiReadTool(ctx: Context, wikiDir: string): ToolDefinition {
  return defineTool({
    name: 'wiki_read',
    description: `Read reference documents from the \`${wikiDir}/\` directory. Use this to load regulations, standards, or criteria before analyzing documents against them.`,
    parameters: {
      path: {
        type: 'string',
        required: true,
        description: `Path to the wiki page to read, relative to workspace root and inside "${wikiDir}/". Use "${wikiDir}/_index.md" for the index, or "${wikiDir}/<topic>.md" for specific pages.`,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          content: { type: 'string', required: true },
          exists: { type: 'boolean', required: true },
        },
      },
      render: (args, value) => [{
        type: 'text' as const,
        text: value.exists ? value.content : `Wiki page ${args.path} does not exist.`,
      }],
    },
    async execute(args: { path: string }, exec) {
      const cwd = exec.agent === undefined ? undefined : await ctx.workingDirectory.ensure(exec.agent, exec.signal)
      // Resolve and read outside the catch: a denied path must reach the model as
      // an access failure, not as "this page does not exist".
      const target = await resolveWikiTarget(ctx, args.path, cwd, wikiDir, exec.signal)
      try {
        return { content: await ctx.fs.readText(target, exec.signal), exists: true }
      } catch (error) {
        if (!(error instanceof FsError) || error.code !== 'FS_NOT_FOUND') throw error
        return { content: '', exists: false }
      }
    },
  })
}

/**
 * The wiki_write tool: write reference documents to the wiki directory.
 * @param ctx - Host context carrying the filesystem service.
 * @param wikiDir - Wiki directory path relative to workspace root.
 * @returns the registered tool definition.
 */
export function createWikiWriteTool(ctx: Context, wikiDir: string): ToolDefinition {
  return defineTool({
    name: 'wiki_write',
    description: `Write a reference document to the \`${wikiDir}/\` directory. Use this to store new reference materials, accumulate knowledge base, or archive documents.`,
    parameters: {
      path: {
        type: 'string',
        required: true,
        description: `Path to the wiki page to write, relative to workspace root and inside "${wikiDir}/" (e.g. "${wikiDir}/compliance.md").`,
      },
      content: {
        type: 'string',
        required: true,
        description: 'Content to write to the wiki page.',
      },
      overwrite: {
        type: 'boolean',
        description: 'Whether to overwrite existing file (default false). When false, the tool returns an error if the file exists.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          success: { type: 'boolean', required: true },
          path: { type: 'string', required: true },
          message: { type: 'string' },
        },
      },
      render: (args, value) => [{
        type: 'text' as const,
        text: value.success
          ? `Successfully wrote to ${args.path}.`
          : `Failed to write: ${value.message}`,
      }],
    },
    async execute(args: { path: string; content: string; overwrite?: boolean }, exec) {
      if (exec.agent === undefined) throw new Error('wiki_write: no active session')
      const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
      const target = await resolveWikiTarget(ctx, args.path, cwd, wikiDir, exec.signal)
      const overwrite = args.overwrite === true
      // The session's standing mode owns write access; the fs sandbox enforces
      // this policy per call, and a denial must reach the model as a failure.
      const sandboxPolicy = ctx.sandboxPolicy.resolve({ session: exec.agent.session })

      try {
        // `createIfAbsent` publishes with a no-replace primitive, so the
        // existence check cannot race another writer.
        await ctx.fs.writeText(
          target,
          args.content,
          overwrite ? undefined : { kind: 'createIfAbsent' },
          exec.signal,
          sandboxPolicy,
        )
        return {
          success: true,
          path: args.path,
          message: 'File written successfully.',
        }
      } catch (error) {
        if (!overwrite && error instanceof FsError && error.code === 'FS_NOT_OBSERVED') {
          return {
            success: false,
            path: args.path,
            message: `File ${args.path} already exists. Set overwrite=true to replace it.`,
          }
        }
        throw error
      }
    },
  })
}

export function apply(ctx: Context, config: Config): void {
  const { enableRead, enableWrite, wikiDir } = config

  if (enableRead) {
    ctx.tools.register(createWikiReadTool(ctx, wikiDir))
  }

  if (enableWrite) {
    ctx.tools.register(createWikiWriteTool(ctx, wikiDir))
  }

  ctx.systemPrompt.section({
    name: 'tool:wiki',
    order: 1750,
    text: [
      `Use \`wiki_read\` to load reference documents from the \`${wikiDir}/\` directory.`,
      `Use \`wiki_write\` to store new reference materials into \`${wikiDir}/\`.`,
      `Read \`${wikiDir}/_index.md\` first to discover available reference pages.`,
    ].join(' '),
  })
}
