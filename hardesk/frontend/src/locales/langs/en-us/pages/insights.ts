// Cost insights page messages (en) — typed against the zh-cn module.
import zhInsights from '../../zh-cn/pages/insights';

const insights: typeof zhInsights = {
  statCredits24h: '24h credits spent',
  statOps24h: '24h executions',
  statCreditsTotal: 'Total credits spent',
  title: 'Station × Model Cost',
  workflowTag: '{wf} line · {n} tasks',
  colStage: 'Station',
  colModel: 'Model/track',
  colN: 'runs',
  colIn: 'Input tokens',
  colOut: 'Output tokens',
  colCredits: 'credits',
  colMs: 'avg time',
  colOk: 'pass rate',
  colScore: 'avg score',
  note: 'Credits: zcode track ÷1.5 (GLM in-house plan boosted channel, 1 credit spends 1.5 usage), pi direct ÷1.0. Avg score = review score 1-5 (reviewers only; builders never self-score). Make tiering decisions from this table, not gut feeling.'
};

export default insights;
