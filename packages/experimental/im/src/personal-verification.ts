/** Per-agent publication policy for operator-selected personal task tools. */
import type { Context } from '@deepseek-ai/cordis'
import { ToolContextUnavailableError, type ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import { defineDomain, domainTable, type KvTable } from '@deepseek-ai/dsh-storage-domain'
import { z as schema } from 'zod'
import z from '@deepseek-ai/schemastery'
import { ImError } from './error.ts'

/** Only the outstanding obligation survives a restart. Partial verdicts are rechecked on resume. */
export const verificationDomain = defineDomain({
  name: 'im_personal_verification', version: 1,
  tables: { pending: domainTable<string, true>(schema.literal(true)) },
})

/** Dedicated check tools attest to the current task independently of the model. */
export interface VerificationConfig {
  mutations: string[]
  acceptance: string
  review: string
  maxAttempts: number
}

/** Operator choices for the mutation, acceptance and review sequence. */
export const Verification = z.object({
  mutations: z.array(z.string().min(1)).min(1).required(),
  acceptance: z.string().min(1).required(),
  review: z.string().min(1).required(),
  maxAttempts: z.natural().min(1).default(3),
})

/**
 * @param config - tools pinned to the personal route.
 * @param allow - tools visible to the agent.
 */
export function validateVerification(config: VerificationConfig, allow: readonly string[]): void {
  const checks = [config.acceptance, config.review]
  const names = [...config.mutations, ...checks]
  if (!config.mutations.length || new Set(names).size !== names.length
    || names.some(name => !name.trim() || name.startsWith('im_') || !allow.includes(name))
    || checks.some(name => /^(?:personal_|stagehand_|browser_|mcp__(?:playwright-mcp|chrome-devtools-mcp)__)/u.test(name) || ['bash', 'shell', 'pwsh', 'run_code', 'write',
      'edit', 'apply_patch', 'browser', 'computer'].includes(name))
    || !Number.isSafeInteger(config.maxAttempts) || config.maxAttempts < 1) {
    throw new ImError('configuration', 'Personal verification requires distinct allowed mutation and dedicated check tools and a positive attempt limit.')
  }
}

/** The sole publication permitted before both checks succeed. */
export const VERIFICATION_FAILURE = '未通过验证，任务未完成。'

/**
 * @param ctx - personal agent scope.
 * @param config - validated check policy for this route.
 * @param table - shared write-ahead markers for the IM host.
 * @param key - private route identity across agent generations.
 */
export function mountVerification(
  ctx: Context, config: VerificationConfig, table: KvTable<string, true>, key: string,
): void {
  let pending: 'acceptance' | 'review' | undefined
  let active: ToolExecutionToken | undefined
  let failures = 0
  let recovering = table.get(key) === true
  if (recovering) pending = 'acceptance'
  const recoveryReason = () => pending
    ? `先前变更结果待核实，请先执行 ${config[pending]}，禁止重新提交。`
    : '先前变更已核实，请先用 im_reply 报告结果，不要重复执行。'

  ctx.on('tools/pre-execute', async (exec, next) => {
    if (recovering && config.mutations.includes(exec.name)) return { kind: 'deny', reason: recoveryReason() }
    return next()
  }, { prepend: true })

  ctx.on('tools/execute', async (exec, next) => {
    if (active !== exec.token) return next()
    if (config.mutations.includes(exec.name)) {
      try {
        await table.put(key, true)
      } catch (error) {
        throw new ToolContextUnavailableError('无法保存验收状态，已暂停操作。请检查存储后重新核实。', { cause: error })
      }
      exec.signal.throwIfAborted()
    }
    if (pending || exec.name !== 'im_reply' || !table.get(key)) return next()

    recovering = true
    const result = await next()
    const receipt = result.value
    if (!result.isError && receipt && typeof receipt === 'object' && !Array.isArray(receipt) && receipt.status === 'confirmed') {
      try {
        await table.delete(key)
        recovering = false
      } catch (error) {
        throw new ToolContextUnavailableError('回复已发送，但验收记录未清除。请勿重发或重复操作，请检查存储。', { cause: error })
      }
    }
    return result
  })

  ctx.tools.guard((exec) => {
    const mutation = config.mutations.includes(exec.name)
    const check = exec.name === config.acceptance || exec.name === config.review
    const publish = ['im_reply', 'im_send', 'im_send_file'].includes(exec.name)
    if (!mutation && !check && !publish) return
    if (active) return '变更、验收、复核与回复必须逐项执行，请等待当前工具返回。'
    if (publish) {
      const args = exec.arguments
      if (pending && !(exec.name === 'im_reply' && args && typeof args === 'object'
        && 'text' in args && args.text === VERIFICATION_FAILURE)) {
        return `请先执行 ${config[pending]}。无法完成时仅可用 im_reply 回复「${VERIFICATION_FAILURE}」`
      }
    } else if (failures >= config.maxAttempts) {
      return `本轮验证次数已用尽，仅可用 im_reply 回复「${VERIFICATION_FAILURE}」`
    } else if (mutation) {
      if (recovering) return recoveryReason()
      pending = 'acceptance'
    } else if (!pending || exec.name !== config[pending]) {
      return pending ? `请先执行 ${config[pending]}。` : '当前没有待验收的变更。'
    }
    active = exec.token
    return
  })

  ctx.on('tools/result', (exec, result) => {
    if (active !== exec.token) return
    active = undefined
    if (!pending) return
    if (result.isError && config.mutations.includes(exec.name)) recovering = true
    if (exec.name !== config[pending]) return
    const value = result.isError ? undefined : result.value
    const field = pending === 'acceptance' ? 'passed' : 'approved'
    if (value && typeof value === 'object' && !Array.isArray(value) && value[field] === true) {
      pending = pending === 'acceptance' ? 'review' : undefined
    } else {
      failures++
      pending = 'acceptance'
    }
    return
  })

  ctx.on('agent/turn-stopping', () => {
    if (pending) recovering = true
    failures = 0
  })
}
