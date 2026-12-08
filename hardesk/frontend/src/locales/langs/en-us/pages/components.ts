// Shared component messages (en): task action modal + decompose drawer + layout bits — typed against the zh-cn module.
import zhComponents from '../../zh-cn/pages/components';

const components: typeof zhComponents = {
  taskAction: {
    title: 'Task Console',
    task: 'Task',
    titleLabel: 'Title',
    status: 'Status',
    mergeBtn: 'Sign & merge',
    mergeHint: 'Sign and merge? (git --no-ff merge + re-verification + delete branch and clear dock)',
    mergingBtn: 'Merging…',
    retryMergeBtn: 'Retry merge',
    retryMergeHint: 'Retry merge? (re-run the merge loop after fixing a transient environment failure — git merge + re-verification + dock cleanup; no rework send-back)',
    retryMergeEscalatedHint: 'Retry merge? (for merge-failure escalations only: re-run the merge loop after the environment is fixed. For other escalations use send-back/abandon)',    resumeHead: 'Send back for rework (targeted note required — the implementer reworks with it next tick):',
    resumePh: 'e.g. Only fix X, do not touch Y',
    resumeBtn: 'Send back',
    abandonBtn: 'Abandon',
    abandonHint: 'Abandon? (The legion never touches this task again; an optional reason goes into the note box. Send back = rework, abandon = veto — do not confuse them)',
    escalatedHead: 'Escalation handling: send back for rework (targeted note required — the implementer reworks with it next tick):',
    escalatedResumePh: 'e.g. Fix Z first, then continue; add W to acceptance',
    escalatedAbandonHint: 'Abandon? (Closes the escalation; the legion stops here. Escalation records and reports close automatically)',
    revertBtn: 'Revert this merge',
    revertHint: 'Revert? (git revert of the merge commit + rollback-rate fuse check; over the threshold it auto-pushes T0)',
    runningHead: 'The legion is processing this state on its own (board refreshes every 5s). To end this task manually:',
    abandonReasonPh: 'Reason (optional, goes to archive)',
    runningAbandonHint: 'Abandon? (The legion never touches this task again; in-flight work stops next tick)',
    terminalHint: 'Terminal task: the legion no longer touches it; branch and dock are cleaned. Archive = remove from the active board for the record (nothing deleted; query back with ?archived=1).',
    archiveBtn: 'Archive',
    archiveHint: 'Archive? (Irreversible — it disappears from the active board; the record stays and is queryable via ?archived=1)',
    archivedToast: 'Archived {id} (removed from the active board; query back with ?archived=1)',
    noteRequired: 'Sending back requires a targeted note (it is what makes the feedback line work)',
    mergedToast: 'Signed & merged {id} → {sha} (git closed loop + dock cleared)',
    retryMergedToast: 'Retry-merged {id} (budget reset and re-run, git closed loop + dock cleared)',
    resumedToast: 'Sent back for rework (note entered the feedback line)',
    revertedToast: 'Reverted (git revert + rollback-rate fuse check)',
    abandonedToast: 'Abandoned {id} (the legion stops; branch and dock cleaned up)'
  },
  engine: {
    title: 'Engine',
    running: 'Engine running',
    idle: 'Engine idle',
    unknown: 'Engine state unknown',
    unreachable: 'Engine state unknown (serve unreachable)',
    heartbeatAgo: 'heartbeat {n}s ago',
    heartbeatLast: 'last heartbeat {t}',
    heartbeatNever: 'no heartbeat recorded',
    idleHint: 'The loop is not ticking — tasks will not move until it is started (hardesk start).',
    activeCount: '{n} active task(s)'
  },
  taskStatus: {
    intake: 'Intake',
    planning: 'Planning',
    awaiting_decompose: 'Awaiting decompose',
    implementing: 'Implementing',
    reviewing: 'Reviewing',
    awaiting_merge: 'Awaiting sign-off',
    merged: 'Merged',
    blocked: 'Blocked',
    escalated: 'Escalated',
    abandoned: 'Abandoned',
    awaiting_human: 'Waiting',
    completed: 'Completed'
  },
  taskEvents: {
    title: 'Events',
    issue: 'Latest issue',
    note: 'Latest note',
    mergeCommit: 'Merge commit',
    mcpCalls: 'MCP calls',
    mcpOutcome: { success: 'Succeeded', denied: 'Blocked', failed: 'Failed' },
    mcpReason: { disabled: 'Connection disabled', not_selected: 'Connection not selected by agent', not_approved: 'Tool no longer approved',
      not_granted: 'Tool not granted', invalid_arguments: 'Arguments do not match the approved schema', tool_changed: 'Server tool definition changed',
      mcp_request_failed: 'Tool request failed' },
    loadFailed: 'Could not load: {msg}',
    tickTimeoutDetail: 'timed out in phase {phase} after {elapsed}s (limit {limit}s)',
    waiting: 'Waiting for',
    holdKind: {
      signoff: 'Awaiting sign-off',
      deliver: 'Incomplete delivery',
      ask: 'Agent question',
      loop_cap: 'Repeated returns',
      flow_broken: 'Broken flow',
      unmerged: 'Unmerged changes',
      run_failed: 'Run failed',
      input_missing: 'Missing input',
      command_missing: 'Unregistered command'
    },
    signoffApprove: 'Approve',
    signoffReject: 'Reject',
    signoffNoteLabel: 'Reject note (required)',
    signoffConfirm: 'Confirm reject',
    signoffApprovedToast: 'Sign-off approved; the task continues',
    signoffRejectedToast: 'Rejected (note entered the feedback line)',
    resumeBtn: 'Continue',
    resumeNoteLabel: 'Note (optional, handed to the node it stopped on)',
    resumeConfirm: 'Confirm continue',
    resumedToast: 'Resumed (note handed to the node it stopped on)',
    kind: {
      escalation: 'Escalation {severity}',
      gateFail: 'Gate {gate} failed',
      reviewFailed: '{gate} review gave no verdict',
      mergeFailed: 'Merge failed ({stage})',
      mergeConflict: 'Merge conflict',
      tickTimeout: 'Tick timeout',
      toState: 'Moved to {status}'
    }
  },
  taskArtifacts: {
    title: 'Artifacts',
    version: 'v {n}',
    from: 'from 「{producer}」',
    noContent: '(no content)',
    kind: {
      doc: 'Document',
      file: 'File',
      log: 'Command output',
      diff: 'Code changes'
    }
  },
  decompose: {
    title: 'Decompose Draft Review',
    waiting: 'Awaiting decompose',
    pmOpinion: 'PM note: {reason}',
    noDraft: 'No pending draft (may already be resolved)',
    subPh: 'Subtask title',
    remove: 'Remove',
    acceptPh: 'Acceptance criteria (must be hard: verifiable, with commands, with boundaries)',
    rejectBtn: 'Reject (back to re-split)',
    approveBtn: 'Approve (create subtasks from this draft)',
    noValid: 'No valid subtasks (both title and acceptance required) — add one or reject',
    dropConfirm: '{n} empty-shell subtasks will be dropped. Continue?',
    rejectConfirm: 'Reject this decompose draft? The parent goes back (P1 escalation waits for PM re-split or human takeover)'
  },
  layout: {
    projectLabel: 'Project: {name}',
    projectBadge: '📦 Project: {name}',
    footer: 'hardesk · Legion Execution Core (Business OS harness)'
  }
};

export default components;
