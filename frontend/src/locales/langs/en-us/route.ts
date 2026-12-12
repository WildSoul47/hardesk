// 菜单标题词条（en）。
// 术语表（全站统一）：军团=Legion 工位=Station 战报=Report 坞位=Dock 合线图=Merge Graph 便签=Sticky Note
// 拆解=Decompose 提案=Proposal 签字合并=Sign-off 闸门=Gate 台账=Ledger
const local: Record<App.I18n.I18nRouteKey, string> = {
  login: 'Login',
  403: 'No Permission',
  404: 'Page Not Found',
  500: 'Server Error',
  'iframe-page': 'Iframe',
  home: 'Board',
  graph: 'Merge Graph',
  daily: 'Daily Report',
  insights: 'Cost Insights',
  legion: 'Agent Settings',
  members: 'Members',
  settings: 'Platform Settings',
  ask: 'Chat',
  auto: 'Autonomous Loop',
  knowledge: 'Knowledge',
  ports: 'Ports',
  flow: 'Flow Canvas'
};

export default local;
