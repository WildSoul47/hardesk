// MCP OAuth 回调路由（2026-12-21 丙档）：授权服务器把浏览器带回 GET /api/mcp-oauth/callback?state&code——
// 这里只做两件事：finishOAuth 收尾落库 + 回一个可关闭的小 HTML 页。不读会话（授权服务器回调不带 Hardesk 会话），
// 不回显 code/token（页面只有「完成/失败」一句话）。挂载：serve.ts 里 app.route('/api/mcp-oauth', mcpOauthRoutes())。
import { Hono } from 'hono';
import { finishOAuth, OAuthError } from './mcp-oauth.js';

function page(title: string, detail: string, ok: boolean): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>${esc(title)}</title><style>body{font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0;color:#1f2328}` +
    `main{max-width:420px;padding:24px;text-align:center}h1{font-size:18px}p{font-size:14px;color:#59636e}</style></head>` +
    `<body><main><h1>${esc(title)}</h1><p>${esc(detail)}</p>` +
    (ok ? '<p>可以关闭这个窗口，回到 Hardesk 查看连接状态。</p>' : '<p>回到 Hardesk 的 MCP 设置分区重新点击「授权」。</p>') +
    '</main></body></html>';
}

export function mcpOauthRoutes(): Hono {
  const app = new Hono();
  app.get('/callback', async (c) => {
    const state = c.req.query('state') ?? '';
    const code = c.req.query('code') ?? '';
    const oauthError = c.req.query('error');
    try {
      if (oauthError) {
        // 用户在授权页拒绝了：授权服务器按规范带回 error（error_description 可能跟着）
        const desc = c.req.query('error_description');
        throw new OAuthError(desc ? `授权未完成：${desc}` : '授权未完成：授权页返回了错误');
      }
      if (!state || !code) throw new OAuthError('回调缺 state 或 code——请回到设置的 MCP 分区重新点击「授权」');
      await finishOAuth(state, code);
      return c.html(page('Hardesk MCP 授权完成', '授权已保存到本机保险箱。', true));
    } catch (err) {
      const message = err instanceof OAuthError ? err.message : '回调处理失败——请回到设置的 MCP 分区重新点击「授权」';
      return c.html(page('Hardesk MCP 授权未完成', message, false), 200);
    }
  });
  return app;
}
