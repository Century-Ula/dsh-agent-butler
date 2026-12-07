import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 测试用临时目录（P2-6）。
 *
 * v2.1.0 的夹具各自 `fs.mkdtempSync(...)` 却从不删除，跑一轮测试就在系统 Temp
 * 里留下一堆 `ab-*` / `butler-*`（生产机上曾积到 2000+ 个）。这里统一登记，
 * 进程退出时一次清干净；`rmSync` 的报错不影响测试结论。
 */
const roots = new Set();

process.on('exit', () => {
  for (const dir of roots) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理失败不该让测试变红 */
    }
  }
});

export function tmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.add(dir);
  return dir;
}

export default tmpDir;
