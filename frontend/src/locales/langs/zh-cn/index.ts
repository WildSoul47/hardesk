// zh-cn 语言包装配（单一真相源）：scaffold=脚手架词条 / route=菜单标题 / pages/=一页一模块。
// App.I18n.Schema（typings/app.d.ts）由本文件默认导出派生——加键=改 zh 模块+en 对应模块，en 缺键类型报错。
// 加新语言见 ../README.md。
import scaffold from './scaffold';
import route from './route';
import settings from './pages/settings';
import legion from './pages/legion';
import agents from './pages/agents';
import flow from './pages/flow';
import ask from './pages/ask';
import daily from './pages/daily';
import insights from './pages/insights';
import graph from './pages/graph';
import home from './pages/home';
import ports from './pages/ports';
import knowledge from './pages/knowledge';
import components from './pages/components';
import auth from './pages/auth';
import files from './pages/files';
import mcpAuth from './pages/mcpAuth';
// 丁档（2026-12-22）：验收目标、评测、定时任务、Webhook、渠道各一个模块（互不相交，分头施工）
import outcome from './pages/outcome';
import evals from './pages/evals';
import schedules from './pages/schedules';
import webhooks from './pages/webhooks';
import channels from './pages/channels';

const local = {
  ...scaffold,
  route,
  page: {
    ...scaffold.page,
    settings,
    legion,
    agents,
    flow,
    ask,
    daily,
    insights,
    graph,
    home,
    ports,
    knowledge,
    components,
    auth,
    files,
    mcpAuth,
    outcome,
    evals,
    schedules,
    webhooks,
    channels
  }
};

export default local;
