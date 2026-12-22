// en-us 语言包装配：各模块以 zh-cn 同名模块类型为形（缺键=类型报错），整体再以 App.I18n.Schema 兜底校验。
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
// Tier D (2026-12-22): one module each for outcome, evals, schedules, webhooks, channels (disjoint, built in parallel)
import outcome from './pages/outcome';
import evals from './pages/evals';
import schedules from './pages/schedules';
import webhooks from './pages/webhooks';
import channels from './pages/channels';

const local: App.I18n.Schema = {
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
