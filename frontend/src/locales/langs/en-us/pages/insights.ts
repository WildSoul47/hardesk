// Cost insights page messages (en) — typed against the zh-cn module.
// The ledger stage is the executor (Agent library id / seat), not the seven legacy stations.

import zhInsights from '../../zh-cn/pages/insights';

const insights: typeof zhInsights = {
  statCredits24h: '24h credits spent',
  statOps24h: '24h executions',
  statCreditsTotal: 'Total credits spent',
  title: 'Agent × Model Cost',
  workflowTag: '{wf} line · {n} tasks',
  colStage: 'Agent',
  colModel: 'Model/track',
  colN: 'runs',
  colIn: 'Input tokens',
  colOut: 'Output tokens',
  colCredits: 'credits',
  colMs: 'avg time',
  colOk: 'pass rate',
  colScore: 'avg score',
  note: 'Credits: 1 token = 1 credit on every harness (no boosted tier). Avg score = review score 1-5 (reviewers only; builders never self-score). Make tiering decisions from this table, not gut feeling.',
  // By task / workflow (spec 05 "cost rollup": sessions → tasks → workflows, via sessionsUsage)
  byTask: {
    title: 'By task / workflow',
    colTask: 'Task',
    colWorkflow: 'Workflow',
    colSession: 'Session',
    noTask: '(no task)',
    noNode: '(no node name)',
    showSessions: 'Show per-session breakdown',
    hideSessions: 'Hide per-session breakdown',
    empty: 'No session usage yet — run a task and it will show up here.'
  }
};

export default insights;
