import type { PortalStory } from './data.js'

// One CSV row per story: who, when, how long each stage took, cost, tokens, rework and size.

const COLUMNS = [
  'project', 'story', 'title', 'status', 'created_by', 'assigned_to', 'created_at', 'started_at', 'shipped_at',
  'lead_time_h', 'queue_wait_min', 'human_wait_h', 'architect_min', 'build_min', 'qa_min', 'ship_min', 'deploy_min',
  'cost_usd', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'models',
  'runs', 'retries', 'blocks', 'needs_info', 'questions', 'qa_failures', 'fix_rounds',
  'files_changed', 'lines_added', 'lines_removed', 'test_files', 'pr_url', 'merge_sha', 'deploy',
] as const

const cell = (v: unknown): string => {
  const s = v === null || v === undefined ? '' : String(v)
  // Quote when needed; a leading = + - @ would run as a formula in a spreadsheet.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
}
const min = (ms: number | null | undefined) => (ms === null || ms === undefined ? '' : (ms / 60_000).toFixed(1))
const hrs = (ms: number | null | undefined) => (ms === null || ms === undefined ? '' : (ms / 3_600_000).toFixed(2))

export function reportCsv(stories: PortalStory[]): string {
  const rows = stories
    .filter((s) => s.kind === 'story')
    .map((s) => {
      const m = s.metrics
      const v: Record<(typeof COLUMNS)[number], unknown> = {
        project: s.project,
        story: s.workItemId,
        title: s.title,
        status: s.status,
        created_by: s.createdBy,
        assigned_to: s.assignedTo,
        created_at: s.createdAt,
        started_at: s.startedAt,
        shipped_at: m?.shippedAt,
        lead_time_h: hrs(m?.leadTimeMs),
        queue_wait_min: min(m?.queueWaitMs),
        human_wait_h: hrs(m?.humanWaitMs),
        architect_min: min(m?.stageMs.architect),
        build_min: min(m?.stageMs.build),
        qa_min: min(m?.stageMs.qa),
        ship_min: min(m?.stageMs.ship),
        deploy_min: min(m?.stageMs.deploy),
        cost_usd: s.costUsd === null ? '' : s.costUsd.toFixed(2),
        input_tokens: m?.tokens.input,
        output_tokens: m?.tokens.output,
        cache_read_tokens: m?.tokens.cacheRead,
        cache_write_tokens: m?.tokens.cacheWrite,
        models: m ? Object.keys(m.models).join(' ') : '',
        runs: m?.runs,
        retries: m?.retries,
        blocks: m?.blocks.length,
        needs_info: m?.needsInfo,
        questions: m?.questions,
        qa_failures: m?.qaFailures,
        fix_rounds: s.fixRounds,
        files_changed: m?.code?.files,
        lines_added: m?.code?.added,
        lines_removed: m?.code?.removed,
        test_files: m?.code?.testFiles,
        pr_url: s.prUrl,
        merge_sha: s.mergeSha,
        deploy: s.deploy?.conclusion,
      }
      return COLUMNS.map((c) => cell(v[c])).join(',')
    })
  return [COLUMNS.join(','), ...rows].join('\n') + '\n'
}
