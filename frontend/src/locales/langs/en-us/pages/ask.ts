// Chat-with-an-Agent page messages (en) — typed against the zh-cn module.
import zhAsk from '../../zh-cn/pages/ask';

const ask: typeof zhAsk = {
  title: 'Chat with an Agent',
  newChat: 'New conversation',
  conversations: 'Conversations',
  untitled: '(Untitled)',
  fileBtn: 'File task',
  askWho: 'Chat with',
  pickAgent: 'Pick an Agent',
  reconnecting: 'Live stream not connected — history backfills automatically once it is',
  emptyHint: 'No messages yet. Say something to start chatting — its definition (model/persona/harness) was frozen when the session was created.',
  you: 'You',
  agent: 'Agent',
  thinkingLabel: 'Thinking',
  working: 'Thinking and working…',
  toolLine: 'Used {name}',
  toolFailed: 'Tool failed',
  stopRetries: 'Retries exhausted',
  stopRefusal: 'Model refused',
  stopAction: 'Needs your action',
  inputPh: 'Say something — Enter to send, Shift+Enter for a new line',
  steerHint: 'Running — what you send now is a mid-turn instruction (steer), delivered before the next model call',
  addInstructionsPh: 'Add instructions (steer) — Enter to send, Shift+Enter for a new line',
  interrupt: 'Interrupt',
  send: 'Send',
  sendFailed: 'Send failed: {message}',
  errorRetryHint: 'Resend the last message to retry (the server writes each batch atomically — nothing half-written).',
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
  filedWorkflow: 'via workflow {name}'
};

export default ask;
