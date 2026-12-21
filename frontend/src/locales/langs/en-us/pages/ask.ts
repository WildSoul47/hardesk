// Ask an Agent page messages (en) — typed against the zh-cn module.
import zhAsk from '../../zh-cn/pages/ask';

const ask: typeof zhAsk = {
  title: 'Ask an Agent',
  fileBtn: 'File task',
  askWho: 'Ask',
  pickAgent: 'Pick an Agent',
  emptyHint: "(Empty) Pick an Agent and ask away — it answers with its own definition (model/persona/harness).",
  you: 'You',
  agent: 'Agent',
  inputPh: 'Ask something? (Enter to send)',
  send: 'Ask',
  fileModalTitle: 'File directly (acceptance criteria must be hard: verifiable, with commands, with boundaries)',
  fileTitleLabel: 'Task title (one sentence, starts with a verb)',
  fileTitlePh: 'e.g. Add YY feature to page XX',
  fileAcceptLabel: 'Acceptance criteria (one per line; verifiable, with commands, with boundaries)',
  fileAcceptPh: '1. …\n2. pnpm test all green\n3. Do not touch XX (boundary)',
  workflowLabel: 'Workflow (required — a filing must name the flow it runs)',
  workflowNeedPick: 'Pick a workflow first',
  cancel: 'Cancel',
  fileConfirm: 'File task',
  filedToast: 'Filed {id}: {title}',
  filedWorkflow: 'via workflow {name}',
  agentReply: '—— {name} answered ——'
};

export default ask;
