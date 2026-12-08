// 菜单/标签页/面包屑/文档标题词条（菜单渲染链走 route.i18nKey → $t）。
// Record<I18nRouteKey> 注释锚：elegant-router 加新路由而此处漏键 = 类型报错（home 已对齐生成标题「任务看板」）。
const local: Record<App.I18n.I18nRouteKey, string> = {
  login: '登录',
  403: '无权限',
  404: '页面不存在',
  500: '服务器错误',
  'iframe-page': '外链页面',
  home: '任务看板',
  graph: '任务合线图',
  daily: '日报',
  insights: '成本对比',
  legion: 'Agent 设置',
  members: '项目成员',
  settings: '平台设置',
  ask: '对话',
  auto: '自主循环',
  knowledge: '知识库',
  ports: '端口',
  flow: '工作流画布'
};

export default local;
