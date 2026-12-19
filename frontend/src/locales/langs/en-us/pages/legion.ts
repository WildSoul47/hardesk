// Agent Settings (Legion) page messages (en) — typed against the zh-cn module.
import zhLegion from '../../zh-cn/pages/legion';

const legion: typeof zhLegion = {
  title: 'Agent Settings',
  clickHint: 'Click a card to edit all dimensions',
  hrInspect: 'HR Inspection',
  empty: 'The legion is empty',
  noDesc: '(no description)',
  editTitle: 'Edit Agent: {slug}',
  tabs: { basic: 'Basics', prompt: 'Prompt', skills: 'Skills', mcp: 'MCP', advanced: 'Advanced' },
  form: { name: 'Name', role: 'Role', model: 'Model', harness: 'Harness', mode: 'Behavior mode', thinking: 'Thinking effort', desc: 'Description' },
  promptLabel: 'System Prompt (the card persona and behavior instructions)',
  promptPlaceholder: 'How this card behaves and gets work done…',
  skillsHint: 'Bind skills — pinned = full-text injected (always carried), auto = on demand (pool), disabled = binding kept but never injected',
  pickSkill: 'Pick a skill',
  remove: 'Remove',
  addSkillBtn: '＋ Bind skill',
  mcpHint: 'Select the global connections this agent needs. For now only Pi planning runs can call globally approved read-only tools.',
  mcpAdminOnly: 'Only instance admins can view the registry and add selections.',
  mcpEmpty: 'No enabled MCP servers in the global registry.',
  mcpUnregistered: 'Not registered',
  mcpUnavailable: 'Registry unavailable',
  mcpRemove: 'Remove MCP selection: {name}',
  mcpStale: 'Remove any new MCP selections that are no longer available before saving.',
  budgetLabel: 'Per-call budget cap (credits, empty = unlimited)',
  budgetHint: 'Same unit as Usage stats (Pi direct: 1 token = 1 credit). Usage accrues while the run is in progress; the run is terminated the moment the cap is crossed and the task waits for you. Each retry is budgeted on its own.',
  retryLabel: 'Max retries (empty = no automatic retry)',
  retryHint: 'Only failures where a retry helps: timeouts, failed model calls, unparsable output. Budget exhausted, configuration errors, a rejected key or an empty balance are never retried.',
  paramsLabel: 'Model params (JSON: temperature/maxTokens/topP, empty = default)',
  cancel: 'Cancel',
  saveBtn: 'Save (applies after full validation)',
  modeAuto: 'Auto',
  modePlan: 'Plan',
  modeAsk: 'Ask',
  modeImplement: 'Build',
  modeOptAuto: 'Autonomous',
  modeOptPlan: 'Plan only',
  modeOptAsk: 'Ask only',
  modeOptImplement: 'Implementation focus',
  skillPinned: 'Pinned (always)',
  skillAuto: 'Pool (auto)',
  skillDisabled: 'Disabled',
  proposals: {
    title: 'Legion Proposals (HR Architect)',
    create: 'Create',
    modify: 'Modify',
    reject: 'Reject',
    rejectHint: 'Rejected proposals take no effect',
    approve: 'Approve',
    approveHint: 'Approving updates hardesk.json automatically'
  },
  toast: {
    savedNoRestart: 'Saved {slug} — card fields applied (no restart needed)',
    savedRestart: 'Saved {slug} — startup snapshot config touched (workflow/PM slot/top-level harness); restart the engine to take full effect',
    notFound: 'Card {slug} not found',
    analyzeDone: 'Analysis done: {n} proposals',
    approved: 'Approved',
    rejected: 'Rejected'
  }
};

export default legion;
