// Ask page messages (en) — typed against the zh-cn module.
import zhAsk from '../../zh-cn/pages/ask';

const ask: typeof zhAsk = {
  title: 'Chat',
  fileBtn: 'File task',
  askWho: 'Ask',
  pickCard: 'Pick an agent card',
  emptyHint: '(Empty) Pick a card and ask away — it answers from its own ledger, and says "I don\'t know" when the material isn\'t there.',
  you: 'You',
  card: 'Card',
  inputPh: 'Ask something? (Enter to send)',
  send: 'Ask',
  fileModalTitle: 'File directly (acceptance criteria must be hard: verifiable, with commands, with boundaries)',
  fileTitleLabel: 'Task title (one sentence, starts with a verb)',
  fileTitlePh: 'e.g. Add YY feature to page XX',
  fileAcceptLabel: 'Acceptance criteria (one per line; verifiable, with commands, with boundaries)',
  fileAcceptPh: '1. …\n2. pnpm test all green\n3. Do not touch XX (boundary)',
  workflowLabel: 'Workflow',
  workflowDefault: 'Default dev line',
  cancel: 'Cancel',
  fileConfirm: 'File task',
  filedToast: 'Filed {id}: {title} (standard chain: PM→plan→implement→review→T0/human sign-off)',
  filedWorkflow: 'via workflow {name}',
  agentReply: '—— {name} ({role}) answered ——',
  optSkills: '·skills:{list}',
  optModePlan: '/plan only',
  optModeAsk: '/ask only',
  optModeImplement: '/implementation focus'
};

export default ask;
