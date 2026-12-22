// 常驻循环的排法（backend/resident-loops.ts）：引擎拍与定时调度分开计时（2026-12-22 丁档验收修正）。
// 背景：定时调度原先排在引擎拍后面串行，合并闸里一道几分钟的门禁检查把到点的 cron 压晚（真环境实测晚 38 分钟）。
import { describe, expect, it } from 'vitest';
import { startResidentLoops } from '../resident-loops.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const noop = () => {};

describe('startResidentLoops', () => {
  it('一条循环卡在长活里，另一条照常推进（互不等待）', async () => {
    let ticks = 0;
    let schedules = 0;
    const loops = startResidentLoops([
      { name: 'tick', ms: 5, run: async () => { ticks++; await sleep(150); }, onError: noop },
      { name: 'schedule', ms: 5, run: async () => { schedules++; }, onError: noop },
    ]);
    await sleep(80);
    expect(ticks).toBe(1); // 引擎拍还在那一轮长活里
    expect(schedules).toBeGreaterThan(3); // 定时调度没被它挡住
    await loops.stop(); // 等那一轮长活收尾后才返回
    expect(ticks).toBe(1);
  });

  it('同一条循环不重入：上一轮没收尾，中间到点的跳过', async () => {
    let runs = 0;
    let release: (() => void) | undefined;
    let first = true;
    const loops = startResidentLoops([
      {
        name: 'a', ms: 5,
        run: async () => {
          runs++;
          if (first) { first = false; await new Promise<void>((resolve) => { release = resolve; }); } // 只有第一轮拖住
        },
        onError: noop,
      },
    ]);
    await sleep(60);
    expect(runs).toBe(1); // 拖住的这一轮里到了十几次点，一次都没再进
    release!();
    await sleep(30);
    expect(runs).toBeGreaterThan(1); // 收尾后的下一个到点才继续
    await loops.stop();
  });

  it('stop：停计时器、等正在跑的那一轮收尾，之后不再触发', async () => {
    let runs = 0;
    let release: (() => void) | undefined;
    const loops = startResidentLoops([
      { name: 'a', ms: 5, run: async () => { runs++; await new Promise<void>((resolve) => { release = resolve; }); }, onError: noop },
    ]);
    await sleep(30);
    expect(runs).toBe(1);
    let stopped = false;
    const stopping = loops.stop().then(() => { stopped = true; });
    await sleep(30);
    expect(stopped).toBe(false); // 那一轮还没收尾
    release!();
    await stopping;
    expect(stopped).toBe(true);
    const afterStop = runs;
    await sleep(30);
    expect(runs).toBe(afterStop);
  });

  it('一轮抛错：交给 onError，这条循环之后照常跑', async () => {
    const errors: unknown[] = [];
    let runs = 0;
    const loops = startResidentLoops([
      {
        name: 'a', ms: 5,
        run: async () => { runs++; if (runs === 1) throw new Error('第一轮坏了'); },
        onError: (err) => { errors.push(err); },
      },
    ]);
    await sleep(40);
    await loops.stop();
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe('第一轮坏了');
    expect(runs).toBeGreaterThan(1);
  });

  it('kick：不等到点现在就跑一轮，同样不重入；停机后不再跑', async () => {
    let runs = 0;
    let release: (() => void) | undefined;
    const loops = startResidentLoops([
      {
        name: 'a', ms: 3_600_000, // 一小时一拍：这组用例里计时器不该自己响
        run: async () => { runs++; if (runs === 1) await new Promise<void>((resolve) => { release = resolve; }); },
        onError: noop,
      },
    ]);
    const first = loops.kick('a');
    expect(first).not.toBeNull();
    expect(loops.kick('a')).toBeNull(); // 第一轮还在跑
    expect(runs).toBe(1);
    release!();
    await first;
    await loops.kick('a');
    expect(runs).toBe(2);
    await loops.stop();
    expect(loops.kick('a')).toBeNull();
    expect(() => loops.kick('nope')).toThrow();
  });
});
