/**
 * v2.3.2（C6 · 文档方案 6）：会话存档解压 + 逐行 JSON.parse 挪到 worker 线程。
 *
 * 为什么值得单开一个线程：168 MB 的会话存档，`maxSessions: 8` 实测 705 ms、
 * `maxSessions: 40` 实测 3,269 ms，全程同步——也就是说插件刚启动的那几秒，
 * 整个 Node 事件循环（HTTP、工具调用、Worker 消息）全都停着。
 *
 * 这里只做「读 + 解压 + 提取候选」，**不写任何文件**：入箱（appendRequest）
 * 留在主线程，因为写台账要保证顺序与去重，跨线程写只会引入竞态。
 */
import { parentPort, workerData } from 'node:worker_threads';

import { scanSessions } from './sessions.js';

try {
  const mining = scanSessions(workerData ?? {});
  parentPort?.postMessage({ ok: true, mining });
} catch (error) {
  parentPort?.postMessage({ ok: false, error: String(error?.message || error) });
}
