// Daily page (report inbox + digest) messages (en) — typed against the zh-cn module.
import zhDaily from '../../zh-cn/pages/daily';

const daily: typeof zhDaily = {
  inboxTitle: 'Report Inbox',
  urgentOpen: '{n} urgent unresolved — auto-proposals paused',
  noUrgent: 'No urgent items',
  inboxEmpty: 'Inbox is empty — the legion writes here when something matters',
  tDecision: 'Decision',
  tResult: 'Result',
  tInsight: 'Insight',
  tError: 'Error',
  urgent: 'Urgent',
  suggest: 'Suggested: {list}',
  ack: 'Ack',
  done: 'Done',
  ackToast: 'Acknowledged',
  doneToast: 'Resolved',
  digestTitle: 'Daily Report',
  line24h: 'Merged last 24h: {total} (auto {auto} + signed {signed}) ｜ rollbacks {reverted} ｜ review rejects (cumulative) {rejects} ｜ executions {ops} (tokens {tokens})',
  autoTag: 'auto',
  awaitSignTag: 'awaiting sign',
  noAlert: '{header}: no anomalies'
};

export default daily;
