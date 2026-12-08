// Autonomous loop page messages (en) — typed against the zh-cn module.
import zhAuto from '../../zh-cn/pages/auto';

const auto: typeof zhAuto = {
  title: 'Autonomous Loop',
  paused: 'Paused — {reason}',
  pausedManual: 'manual',
  running: 'Running',
  pauseBtn: 'Pause auto-proposals',
  resumeBtn: 'Resume auto-proposals',
  resumeHint: 'On resume, consecutive-kill/consecutive-failure counters restart from zero; hitting a fuse condition again pauses automatically. Confirm?',
  heartbeat: 'Loop heartbeat: {label}',
  hbUnknown: 'unknown',
  hbStopped: 'not running (no heartbeat)',
  hbNow: 'just now',
  hbAgo: '{min} min ago',
  stopBtn: 'Stop loop',
  stopHint: 'Stop the whole tree? (Kills the entire start process tree including in-flight builds; task states are preserved and resume when the loop restarts)',
  fuseBanner: '[FUSE] Auto-proposals paused: {reason} — trips automatically when proposals run dry (kill streak rounds) or executions idle (failure streak)',
  statDry: 'Kill-streak rounds (cap 3)',
  statFailed: 'Auto-task failures (cap 3)',
  statToday: 'Proposals today (cap 6)',
  logTitle: 'Proposal Log',
  colRound: 'Round',
  colVerdict: 'Verdict',
  colProposal: 'Proposal',
  colReason: 'Reason',
  colTask: 'Task',
  verdictPass: 'Pass',
  verdictKill: 'Kill',
  pausedToast: 'Auto-proposals paused (human-filed tasks unaffected)',
  resumedToast: 'Resumed (kill/failure streaks reset to zero)'
};

export default auto;
