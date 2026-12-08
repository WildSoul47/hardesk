import { describe, expect, it } from 'vitest';
import { parsePiJson } from '../harness/pi.js';

// pi `--mode json` = NDJSON 事件流（实测形状）。assistant 文本在 message_end/turn_end 的
// content[] 文本块；usage 同事件。
describe('parsePiJson', () => {
  const stream = [
    '{"type":"session","version":3}',
    '{"type":"agent_start"}',
    '{"type":"message_update","usage":{"input":0,"output":0},"assistantMessageEvent":{"type":"text_delta","content":"收"}}',
    '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"收到"}],"usage":{"input":29,"output":3,"cost":{"total":0.0002}}}}',
    '{"type":"turn_end","message":{"role":"assistant","content":[{"type":"text","text":"收到"}],"usage":{"input":29,"output":3}}}',
    '{"type":"agent_settled","aborted":false}',
  ].join('\n');

  it('从终态事件取文本与 usage', () => {
    const r = parsePiJson(stream);
    expect(r?.text).toBe('收到');
    expect(r?.usage).toEqual({ input: 29, output: 3 });
  });

  it('多轮取最后一轮；thinking 块不混入；多文本块拼接', () => {
    const t1 = '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"第一轮"}],"usage":{"input":1,"output":1}}}';
    const t2 = '{"type":"message_end","message":{"role":"assistant","content":[{"type":"thinking","text":"内心戏"},{"type":"text","text":"甲"},{"type":"text","text":"乙"}],"usage":{"input":9,"output":9}}}';
    const r = parsePiJson(`${t1}\n${t2}`);
    expect(r?.text).toBe('甲\n乙');
    expect(r?.usage).toEqual({ input: 9, output: 9 });
  });

  it('空/纯事件/垃圾输入返回 null；旧单对象形状兜底', () => {
    expect(parsePiJson('')).toBeNull();
    expect(parsePiJson('{"type":"agent_start"}')).toBeNull();
    expect(parsePiJson('garbage')).toBeNull();
    expect(parsePiJson('{"text":"直接给"}')?.text).toBe('直接给');
  });
});
