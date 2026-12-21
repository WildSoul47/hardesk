// 交付解析：Agent 节点的最后一条消息怎么才算「交付」。
import { describe, expect, it } from 'vitest';
import { parseDeliver, lastJsonObjectWithKeys } from '../harness/deliver.js';
import { agentNodePrompt } from '../harness/prompts.js';

describe('Agent 节点交付块解析', () => {
  it('认围栏块：出口、摘要、产物齐全', () => {
    const text = '我做完了。\n```hardesk-deliver\n{"outlet":"通过","summary":"写好了","artifacts":[{"name":"规格","content":"# 标题\\n正文"}]}\n```\n';
    expect(parseDeliver(text)).toEqual({ kind: 'deliver', outlet: '通过', summary: '写好了', artifacts: [{ name: '规格', content: '# 标题\n正文' }] });
  });

  it('没有围栏时取最后一个带 artifacts 的 JSON 对象（前面有别的 JSON 也不扰）', () => {
    const text = '先想 {"a":1}\n再写 {"note":"x"}\n最终 {"outlet":"打回","artifacts":[{"name":"意见","content":"第 3 项缺验证"}]}';
    expect(parseDeliver(text)).toMatchObject({ kind: 'deliver', outlet: '打回', artifacts: [{ name: '意见', content: '第 3 项缺验证' }] });
    // 只认顶层键：嵌在别的对象里的 ask 不算，后面的顶层 ask 才算
    expect(lastJsonObjectWithKeys('{"a":{"artifacts":[]}} {"b":{"ask":"?"}} {"ask":"真正的问题"}', ['ask'])).toEqual({ ask: '真正的问题' });
  });

  it('ask 优先于交付：Agent 提问就停下等人', () => {
    expect(parseDeliver('```hardesk-deliver\n{"ask":"日志目录要先建吗？"}\n```')).toEqual({ kind: 'ask', question: '日志目录要先建吗？' });
  });

  it('ask_tool：申请用一个没放行的工具，认出来停下等人批准；提问仍优先于它，它优先于交付', () => {
    expect(parseDeliver('```hardesk-deliver\n{"ask_tool":"bash","reason":"要跑测试"}\n```')).toEqual({ kind: 'ask_tool', tool: 'bash', reason: '要跑测试' });
    expect(parseDeliver('{"ask_tool":"edit"}')).toEqual({ kind: 'ask_tool', tool: 'edit', reason: '' }); // 没说原因也算申请（任务台写「没说原因」）
    // 同一个对象里既有 ask 又有 ask_tool：先问人
    expect(parseDeliver('{"ask":"先确认目录？","ask_tool":"bash"}')).toEqual({ kind: 'ask', question: '先确认目录？' });
    // ask_tool 不是字符串（写坏了）＝没申请，照常按产物判
    expect(parseDeliver('{"ask_tool":["bash"],"artifacts":[]}')).toMatchObject({ kind: 'deliver', artifacts: [] });
  });

  it('custom_tool：发起一次自定义工具调用——工具名要有，input 是对象（没给当空对象）；提问与申请工具仍优先于它', () => {
    expect(parseDeliver('```hardesk-deliver\n{"custom_tool":"查库存","input":{"sku":"A-1"}}\n```')).toEqual({ kind: 'custom_tool', tool: '查库存', input: { sku: 'A-1' } });
    expect(parseDeliver('{"custom_tool":"查库存"}')).toEqual({ kind: 'custom_tool', tool: '查库存', input: {} });
    expect(parseDeliver('{"custom_tool":"查库存","input":"不是对象"}')).toEqual({ kind: 'custom_tool', tool: '查库存', input: {} });
    expect(parseDeliver('{"custom_tool":"查库存","ask":"先确认？"}')).toEqual({ kind: 'ask', question: '先确认？' });
    expect(parseDeliver('{"custom_tool":42,"artifacts":[]}')).toMatchObject({ kind: 'deliver', artifacts: [] });
  });

  it('文件类产物保留路径清单；坏产物被丢弃', () => {
    const out = parseDeliver('{"artifacts":[{"name":"改动","files":["a.c","b.c",7]},{"nope":1},null]}');
    expect(out).toMatchObject({ kind: 'deliver', outlet: null, summary: '', artifacts: [{ name: '改动', files: ['a.c', 'b.c'] }] });
  });

  it('纯文字回复不算交付', () => {
    expect(parseDeliver('我觉得这样可以了。')).toEqual({ kind: 'missing' });
    expect(parseDeliver('')).toEqual({ kind: 'missing' });
  });
});

describe('Agent 节点提示词', () => {
  const base = {
    task: { id: 't1', title: '为 PS5 适配 Ubuntu', acceptanceCriteria: '能启动' },
    nodeName: '内核', instruction: '完成驱动适配', tools: 'none' as const, outlets: ['通过', '打回'],
    delivers: [{ name: '内核接口说明', kind: 'doc' }], inputs: [{ name: '启动验收规格', kind: 'doc', producer: '产品规格', version: 2, content: '三项都要能验证' }],
  };

  it('带上任务、工作方式、产物、必须交付和出口清单', () => {
    const p = agentNodePrompt(base);
    for (const s of ['为 PS5 适配 Ubuntu', '完成驱动适配', '你没有任何工具', '《启动验收规格》', '来自「产品规格」', '第 2 版', '内核接口说明', '「通过」、「打回」', 'hardesk-deliver']) expect(p).toContain(s);
    expect(p).not.toContain('【返工材料】');
    expect(p).not.toContain('代码块之外不要再写别的内容【');
  });

  it('返工材料和上次没交齐的提醒会写进去', () => {
    const p = agentNodePrompt({ ...base, rework: { from: '内核构建', materials: [{ name: '内核构建日志', kind: 'log', producer: '内核构建', version: 1, content: 'storage.c:88 error' }] }, reminder: '缺《内核接口说明》' });
    expect(p).toContain('你被「内核构建」退回来了');
    expect(p).toContain('storage.c:88 error');
    expect(p).toContain('缺《内核接口说明》');
  });

  it('需要批准才能用的工具点名列出并教怎么申请；人批准后那一步写明已批准、只这一步有效；都没有时两段都不出现', () => {
    const plain = agentNodePrompt({ ...base, tools: 'write' });
    expect(plain).not.toContain('【需要批准才能用的工具】');
    expect(plain).not.toContain('【本次已批准的工具】');
    expect(plain).toContain('{"ask_tool": "工具名", "reason": "为什么需要"}'); // 结尾那句怎么申请是常驻的
    const withheld = agentNodePrompt({ ...base, tools: 'write', withheldTools: [{ name: 'bash' }, { name: 'edit' }] });
    expect(withheld).toContain('【需要批准才能用的工具】');
    expect(withheld).toContain('「bash」、「edit」');
    expect(withheld).toContain('{"ask_tool": "工具名", "reason": "为什么需要"}');
    expect(withheld).toContain('不要用别的方式绕过');
    // 引擎传进来的是「仍没放行的」和「刚批准的」两拨（见 engine.toolsOf）：两个都为空＝这次没有需要批准的工具
    const granted = agentNodePrompt({ ...base, tools: 'write', grantedTool: 'bash' });
    expect(granted).toContain('【本次已批准的工具】');
    expect(granted).toContain('工具「bash」这一步已获批准使用（只这一步有效');
    expect(granted).not.toContain('【需要批准才能用的工具】');
    const both = agentNodePrompt({ ...base, tools: 'write', withheldTools: [{ name: 'edit' }], grantedTool: 'bash' });
    expect(both).toContain('【本次已批准的工具】');
    expect(both).toContain('「edit」');
  });

  it('超长产物内联时截断并注明', () => {
    const p = agentNodePrompt({ ...base, inputs: [{ name: '大日志', kind: 'log', content: 'x'.repeat(40_000) }] });
    expect(p).toContain('已截断，全文在 Hardesk 任务台');
    expect(p.length).toBeLessThan(36_000);
  });
});
