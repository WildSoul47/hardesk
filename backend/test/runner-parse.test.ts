// runner.ts parsePiJson 防假成功回归（生产运行器解析器，非旧 pi.ts）：
// pi --mode json 恒 exit 0（print-mode.js 仅 text 模式才把 error/aborted 转 exit 1），provider 失败
// 只体现在终态 assistant 消息的 stopReason=error/aborted。旧逻辑拿不到 assistant 文本就把整坨
// stdout 事件流当模型回复（exitCode:0 假成功）→ 评审层 JSON.parse 几 MB NDJSON 必炸，单卡死循环。
// 全部用合成 JSONL 夹具，不 spawn 真 pi、不碰 credentials/env。
import { describe, expect, it } from 'vitest';
import { parsePiJson } from '../harness/runner.js';

describe('runner.parsePiJson 防假成功', () => {
  // 合成夹具：error stopReason 终态（provider 挂掉，无 assistant 文本）——实测形状见
  // pi bundle turn 结束路径：stopReason==="error"|"aborted" 时 emit turn_end + agent_end 后静默 exit 0。
  const errorStopStream = [
    '{"type":"session","version":3}',
    '{"type":"agent_start"}',
    '{"type":"turn_end","message":{"role":"assistant","content":[],"usage":{"input":10,"output":0},"stopReason":"error","errorMessage":"GLM 上游 502：provider 网关故障"},"toolResults":[]}',
    '{"type":"agent_end","messages":[]}',
    '{"type":"agent_settled","aborted":false}',
  ].join('\n');

  it('stopReason=error 的结构化事件流不得当成功返回整坨 stdout', () => {
    let err: any;
    try {
      parsePiJson(errorStopStream, 4321, 4242);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('stopReason=error');
    expect(err.message).toContain('GLM 上游 502'); // provider errorMessage 要带出来（可诊断）
    // 禁打印全量事件流：错误信息里不许出现其他事件行
    expect(err.message).not.toContain('agent_settled');
    expect(err.message).not.toContain('"version":3');
    expect(err.code).toBe('PI_STOP_REASON');
    // 留尸元数据保留（pi exit 0 属实——假成功的根源就是它）
    expect(err.spawn).toEqual({ pid: 4242, exitCode: 0, durationMs: 4321 });
  });

  it('stopReason=aborted 同样判失败；前轮文本不得掩盖终态 abort', () => {
    const stream = [
      '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"第一轮有效文本"}],"usage":{"input":10,"output":5},"stopReason":"tool_use"}}',
      '{"type":"turn_end","message":{"role":"assistant","content":[{"type":"text","text":"被截断的半截"}],"stopReason":"aborted"},"toolResults":[]}',
      '{"type":"agent_settled","aborted":true}',
    ].join('\n');
    expect(() => parsePiJson(stream)).toThrowError(/stopReason=aborted/);
  });

  it('结构化事件流但零 assistant 文本（空转）→ 判失败，不回灌原始 stdout', () => {
    const stream = [
      '{"type":"session","version":3}',
      '{"type":"agent_start"}',
      '{"type":"agent_settled","aborted":false}',
    ].join('\n');
    let err: any;
    try {
      parsePiJson(stream);
    } catch (e) {
      err = e;
    }
    expect(err.code).toBe('PI_NO_ASSISTANT_TEXT');
    expect(err.message).toContain('无 assistant 文本');
    expect(err.message).toContain('agent_settled'); // 只带末事件类型（计数取证），不带全量事件
    expect(err.message).not.toContain('"version":3');
  });

  it('provider errorMessage 截 300 字，不整段透传', () => {
    const long = 'X'.repeat(2000);
    const stream = `{"type":"turn_end","message":{"role":"assistant","content":[],"stopReason":"error","errorMessage":"${long}"},"toolResults":[]}`;
    let err: any;
    try {
      parsePiJson(stream);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect(err.message.length).toBeLessThan(400); // 全 2000 字 X 未透传
    expect(err.message).not.toContain('X'.repeat(400));
  });

  it('成功路径不变：终态事件取文本与 usage；多轮取最终 assistant；usage 按 turn_end 累计', () => {
    const stream = [
      '{"type":"session","version":3}',
      '{"type":"agent_start"}',
      '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"第一轮"}],"usage":{"input":10,"output":2}}}',
      '{"type":"turn_end","message":{"role":"assistant","content":[{"type":"text","text":"第一轮"}],"usage":{"input":10,"output":2}}}',
      '{"type":"message_end","message":{"role":"assistant","content":[{"type":"thinking","text":"内心戏"},{"type":"text","text":"最终回答"}],"usage":{"input":20,"output":8}}}',
      '{"type":"turn_end","message":{"role":"assistant","content":[{"type":"text","text":"最终回答"}],"usage":{"input":20,"output":8}}}',
      '{"type":"agent_settled","aborted":false}',
    ].join('\n');
    const r = parsePiJson(stream, 1234, 111);
    expect(r.text).toBe('最终回答'); // 最终 assistant 选取（thinking 块不混入）
    expect(r.usage).toEqual({ input: 30, output: 10 }); // turn_end 累计，不翻倍
    expect(r.spawn).toEqual({ pid: 111, exitCode: 0, durationMs: 1234 });
  });

  it('纯文本兜底保留：非 JSON 输出按纯文本返回（留尸可见）', () => {
    const r = parsePiJson('构建完成，无异常', 100, 222);
    expect(r.text).toBe('构建完成，无异常');
    expect(r.usage).toEqual({ input: 0, output: 0 });
    expect(r.spawn?.exitCode).toBe(0);
  });

  it('模型自己输出的 JSON（无 type 字段）不算结构化事件流，走纯文本兜底', () => {
    const r = parsePiJson('{"passed":true,"comments":"评审通过"}');
    expect(r.text).toBe('{"passed":true,"comments":"评审通过"}');
  });
});
