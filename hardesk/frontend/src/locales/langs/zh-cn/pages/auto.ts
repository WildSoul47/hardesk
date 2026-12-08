// 自主循环页词条。
const auto = {
  title: '自主循环',
  paused: '已暂停——{reason}',
  pausedManual: '手动',
  running: '运行中',
  pauseBtn: '暂停自主提案',
  resumeBtn: '恢复自主提案',
  resumeHint: '恢复后连毙/连败从零重计；再触熔断条件会再次自动暂停。确认？',
  heartbeat: '循环心跳：{label}',
  hbUnknown: '未知',
  hbStopped: '未在跑（无心跳）',
  hbNow: '刚刚',
  hbAgo: '{min} 分钟前',
  stopBtn: '停止循环',
  stopHint: '整树停？（杀穿 start 进程树含在途施工的子进程，任务状态原样保留、重启循环后续跑）',
  fuseBanner: '[熔断] 自主提案已暂停：{reason}——提案枯竭（连毙轮）或执行空转（连败单）达帽自动拉闸',
  statDry: '连毙轮数（帽 3）',
  statFailed: '自主任务连败（帽 3）',
  statToday: '今日提案（帽 6）',
  logTitle: '提案记录',
  colRound: '轮次',
  colVerdict: '裁决',
  colProposal: '提案',
  colReason: '理由',
  colTask: '任务',
  verdictPass: '过闸',
  verdictKill: '毙',
  pausedToast: '已暂停自主提案（人工单不受影响）',
  resumedToast: '已恢复（连毙/连败从零重计）'
};

export default auto;
