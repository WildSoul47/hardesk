// Workbench home (task board) messages (en) — typed against the zh-cn module.
import zhHome from '../../zh-cn/pages/home';

const home: typeof zhHome = {
  statMerged: 'Merged (auto/signed)',
  statMergedVal: '{total} ({auto}/{signed})',
  statAwaiting: 'Awaiting you / open escalations',
  statAuto: 'Auto merge',
  urgentVal: '{n} urgent reports unresolved',
  fuseVal: 'Auto mode tripped',
  autoOffVal: 'Auto mode off (manual merge)',
  autoOnVal: 'Auto mode on',
  emptyLocal: '(Empty) No local tasks — use "File task" on the Ask page or hardesk add',
  loadError: 'Fetch failed: {msg} (is serve up? retrying next tick)',
  gateHead: 'Gates[self {s} re2 {r}',
  actionBtn: 'Actions',
  mergingBadge: 'Merging {n}s',
  mergingLong: 'Merge running >150s — long merge still in flight or holder lost; if the board stays frozen, check the engine process and dock'
};

export default home;
