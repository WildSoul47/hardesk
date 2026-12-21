// 观察窗首页（任务看板）词条。
const home = {
  statMerged: '合入（自动/签字）',
  statMergedVal: '{total}（{auto}/{signed}）',
  statAwaiting: '等你拍板 / 升级开口',
  statAuto: '自动档',
  urgentVal: '{n} 条紧急战报未决',
  fuseVal: '自动档已熔断',
  autoOffVal: '自动档关（转人工合并）',
  autoOnVal: '自动档开',
  emptyLocal: '（空）无本机单——对话页「进件」或 hardesk add 喂单',
  loadError: '拉取失败：{msg}（serve 在吗？下拍重试）',
  gateHead: '闸[自{s} 复{r}',
  actionBtn: '操作',
  mergingBadge: '合并中 {n}s',
  mergingLong: '合并进行中已超 150 秒——长合并仍在跑或持有者失联；若长期不动请查引擎进程与坞位'
};

export default home;
