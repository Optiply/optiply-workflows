import {
  type AppQuery,
  codeFolderNameSchema,
  type JsonValue,
  type Transformer,
  type Variable,
} from '@ow/app-definition'
import { parseTemplate } from '@ow/expressions'
import type { RetoolApp, RetoolPlugin } from '../model'
import type { ReportBuilder } from '../report'
import { cutText } from '../text'
import { convertQuery, isResourceEditor, type ResourceMapping } from '../workflow/queries'

/**
 * Retool's queries (datasources), State and Functions as our app queries, variables and transformers. Events are
 * converted separately (events.ts).
 */

export interface AppLogic {
  queries: AppQuery[]
  variables: Variable[]
  transformers: Transformer[]
}

const MAX_APP_QUERY_TIMEOUT = 600_000

/** Retool workflow id → our workflow's slug, as the person mapped them (M36). */
export type WorkflowMapping = Record<string, string>

export function convertLogic(
  app: RetoolApp,
  report: ReportBuilder,
  resources: ResourceMapping,
  workflows: WorkflowMapping = {},
): AppLogic {
  const queries: AppQuery[] = []
  const variables: Variable[] = []
  const transformers: Transformer[] = []
  const ctx = { report, resources, workflows }
  for (const p of app.plugins) {
    if (p.type === 'datasource') {
      const { query, status, notes } = convertAppQuery(p, ctx)
      queries.push(query)
      report.add({ retool: p.id, kind: p.subtype, became: `${query.kind} query`, status, notes })
    } else if (p.type === 'state') {
      variables.push({ name: p.id, ...initialValue(p.template.value), ...description(p), ...folder(p) })
      report.add({ retool: p.id, kind: p.subtype, became: 'variable', status: 'converted' })
    } else if (p.type === 'function') {
      const code = typeof p.template.funcBody === 'string' ? inlineBraces(p.template.funcBody) : 'return null'
      transformers.push({
        name: p.id,
        code,
        ...description(p),
        ...(p.screen && { page: p.screen }),
        ...folder(p),
      })
      report.add({ retool: p.id, kind: p.subtype, became: 'transformer', status: 'converted' })
    } else if (p.type === 'setting') {
      report.add({
        retool: p.id,
        kind: p.subtype,
        became: 'nothing',
        status: 'approximated',
        notes:
          p.subtype === 'DocumentTitle'
            ? ["The browser tab shows the app's name here"]
            : ['App settings like this one have no counterpart'],
      })
    }
  }
  return { queries, variables, transformers }
}

function description(p: RetoolPlugin): { description?: string } {
  return p.comment?.trim() ? { description: cutText(p.comment.trim(), 2000) } : {}
}

/**
 * Retool's folder of its code list, as ours (one level, like Retool's): a `/` becomes `-`, spaces at either end go,
 * and it's cut to 80 characters (never inside one).
 */
function folder(p: RetoolPlugin): { folder?: string } {
  const name = cutText((p.folder ?? '').replaceAll('/', '-').trim(), 80).trim()
  return name && codeFolderNameSchema.safeParse(name).success ? { folder: name } : {}
}

/** Retool's State value is text: JSON when it reads as JSON (`[]`, `{"a":1}`, `3`), else a template. */
function initialValue(raw: unknown): { initialValue?: JsonValue } {
  if (typeof raw !== 'string')
    return raw === undefined || raw === null ? {} : { initialValue: raw as JsonValue }
  const text = raw.trim()
  if (!text) return {}
  if (!text.includes('{{')) {
    try {
      return { initialValue: JSON.parse(text) as JsonValue }
    } catch {}
  }
  return { initialValue: raw }
}

function convertAppQuery(
  p: RetoolPlugin,
  ctx: { report: ReportBuilder; resources: ResourceMapping; workflows: WorkflowMapping },
): { query: AppQuery; status: 'converted' | 'approximated' | 'unsupported'; notes: string[] } {
  const t = p.template
  const notes: string[] = []
  const common: Record<string, unknown> = {
    name: p.id,
    ...description(p),
    ...(p.screen && { page: p.screen }),
    ...folder(p),
  }
  if (t.requireConfirmation === true) {
    common.confirm =
      typeof t.confirmationMessage === 'string' && t.confirmationMessage.trim()
        ? t.confirmationMessage
        : 'Are you sure?'
  }
  const disabled = t.queryDisabled
  if (typeof disabled === 'string' ? disabled.trim() && disabled.trim() !== 'false' : disabled === true) {
    common.disabled = typeof disabled === 'string' ? disabled : 'true'
  }
  if (t.runWhenPageLoads === true) common.runOnLoad = true
  if (t.enableTransformer === true && typeof t.transformer === 'string' && t.transformer.trim()) {
    common.transform = inlineBraces(t.transformer)
  }
  const timeout = Number(t.queryTimeout)
  if (Number.isFinite(timeout) && timeout >= 100 && timeout !== 10_000) {
    common.timeoutMs = Math.min(MAX_APP_QUERY_TIMEOUT, Math.round(timeout))
    if (timeout > MAX_APP_QUERY_TIMEOUT)
      notes.push(`Its ${Math.round(timeout / 1000)} s timeout is 600 s here, the most an app query has`)
  }
  if (t.showSuccessToaster === true) {
    const message =
      typeof t.successMessage === 'string' && t.successMessage.trim() ? t.successMessage : `${p.id} ran`
    common.events = [{ id: 'toast', event: 'success', action: { type: 'notify', message, tone: 'success' } }]
  }
  const run = t.runWhenModelUpdates === true ? 'auto' : 'manual'

  if (p.subtype === 'JavascriptQuery') {
    const code = typeof t.query === 'string' ? inlineBraces(t.query) : ''
    return {
      query: { ...common, kind: 'js', code } as AppQuery,
      status: notes.length ? 'approximated' : 'converted',
      notes,
    }
  }
  if (isResourceEditor(p.subtype)) {
    const q = convertQuery(ctx, p.subtype, p.resourceName, p, p.id)
    if (q.ok) {
      notes.push(...q.notes)
      return {
        query: { ...common, kind: 'resource', resource: q.resource, query: q.query, run } as AppQuery,
        status: notes.length ? 'approximated' : 'converted',
        notes,
      }
    }
    notes.push(q.reason)
  } else if (p.subtype === 'WorkflowRun') {
    const id = typeof t.workflowId === 'string' ? t.workflowId : ''
    const mapped = ctx.workflows[id]
    const slug =
      mapped ??
      `retool-${
        id
          .replace(/[^a-z0-9]/gi, '')
          .toLowerCase()
          .slice(0, 12) || 'workflow'
      }`
    ctx.report.workflow({ key: id, slug, mapped: !!mapped }, p.id)
    if (!mapped) notes.push(`It runs a Retool workflow (${id || 'unknown'}): pick which workflow here it is`)
    const input =
      typeof t.workflowParams === 'string' && t.workflowParams.trim() ? t.workflowParams : undefined
    return {
      query: {
        ...common,
        kind: 'workflow',
        workflow: slug,
        ...(input && { input }),
        mode: t.workflowRunExecutionType === 'async' ? 'async' : 'sync',
        run,
      } as AppQuery,
      status: notes.length ? 'approximated' : 'converted',
      notes,
    }
  } else {
    notes.push(`Retool ${p.subtype} queries aren't supported`)
  }
  // A stand-in: a JavaScript query that does nothing but say what it was, and doesn't run.
  return {
    query: {
      ...common,
      kind: 'js',
      code: `// Not imported from Retool: a ${p.subtype} query. ${notes.at(-1)}\nthrow new Error(${JSON.stringify(`${p.id} wasn't imported from Retool (${p.subtype})`)})`,
      disabled: 'true',
    } as AppQuery,
    status: 'unsupported',
    notes,
  }
}

/**
 * Retool lets JavaScript (Functions, transformers) hold `{{ x }}`, which it fills in before running: here the
 * expression itself, in brackets.
 */
export function inlineBraces(code: string): string {
  if (!code.includes('{{')) return code
  try {
    return parseTemplate(code)
      .map((part) => (part.type === 'text' ? part.value : `(${part.code.trim()})`))
      .join('')
  } catch {
    return code
  }
}
