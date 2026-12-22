// 引擎进程里常驻的几条循环怎么排（2026-12-22 丁档验收修正）。
// start 进程里有两条要一直跑的循环：引擎拍（推进任务）和定时调度（到点触发定时任务）。早先定时调度排在引擎拍后面、
// 同一拍里串行——合并闸里一道几分钟的门禁检查会把到点的 cron 压到那一拍结束才触发（真环境验收实测：该 13:35 触发的
// 拖到 14:13），反过来定时任务自己的一轮（真模型，几分钟）也会把引擎拍挡住、别的任务跟着等。
// 现在每条循环各在各的计时器上跑、互不等待；每条自己不重入（上一轮没收尾，中间到点的直接跳过）。
// 停机：停掉计时器，等正在跑的那一轮收尾（与原先「等当前任务拍结束」同一个语义）。

export interface ResidentLoop {
  /** 区分各条循环，只用于不重入判定 */
  name: string;
  ms: number;
  run: () => Promise<void>;
  onError: (err: unknown) => void;
}

export interface ResidentLoopsHandle {
  /** 停计时器，等正在跑的那一轮收尾后返回 */
  stop: () => Promise<void>;
  /** 不等下一个到点、现在就跑一轮（启动时的第一拍用）；这条循环正跑着或已停机时返回 null，不重入 */
  kick: (name: string) => Promise<void> | null;
  /** 是否有循环正跑着一轮（停机时给「等当前这一轮结束」的提示用） */
  isBusy: () => boolean;
}

export function startResidentLoops(loops: readonly ResidentLoop[]): ResidentLoopsHandle {
  const running = new Set<string>();
  let closing = false;
  const fire = (loop: ResidentLoop): Promise<void> | null => {
    if (closing || running.has(loop.name)) return null;
    running.add(loop.name);
    const round = (async () => {
      try {
        await loop.run();
      } catch (err) {
        loop.onError(err);
      } finally {
        running.delete(loop.name);
      }
    })();
    return round;
  };
  const timers = loops.map((loop) => setInterval(() => { void fire(loop); }, loop.ms));
  return {
    async stop() {
      closing = true;
      for (const timer of timers) clearInterval(timer);
      while (running.size) await new Promise((resolve) => setTimeout(resolve, 250));
    },
    kick(name) {
      const loop = loops.find((l) => l.name === name);
      if (!loop) throw new Error(`没有叫「${name}」的常驻循环`);
      return fire(loop);
    },
    isBusy: () => running.size > 0,
  };
}
