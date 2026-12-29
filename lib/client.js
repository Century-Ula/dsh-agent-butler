/**
 * dsh-agent-butler — browser client half.
 *
 * Shipped client plugins are pre-bundled into this exact
 * `window.__ModuleLoader__.load({ id, factory })` wrapper, so this file is
 * hand-written in that form: no JSX, no build step, every dependency resolved
 * through the loader's frozen platform table (`react` only).
 *
 * Surface: one sidebar seat + a central kanban panel with the four mandated
 * lanes (待处理 / 执行中 / 待自查 / 已完成), inline 打回重做, a create-card form
 * and per-worker log columns. All data comes from the plugin's own HTTP API, so
 * the panel never depends on host-side schema generation.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-agent-butler',
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');
    const h = React.createElement;

    const SLOT_ID = 'dsh-agent-butler';
    const API = '/dsh-agent-butler/api';
    const NS = 'dsh-agent-butler';
    // v2.3.2（C2）：3000 → 500。用户要求「编辑操作触发后 500ms 内出现状态并实时更新」，
    // 轮询周期必须等于这个上限，否则再快的数据也要等满 3 秒才上屏。
    // 500ms 的额外成本用「丢帧 + 后台暂停 + 未变化不 setState」兜住（见 refresh）。
    const POLL_MS = 500;

    /**
     * v2.9.0：宿主/网关出错时会返回 HTML 错误页（502、登录页等），直接
     * `response.json()` 就抛 `Unexpected token '<'`，面板只能显示这句毫无信息量的话。
     * 统一先读文本再解析，失败时把状态码和首行正文报出来。
     */
    const readJson = async (response) => {
      const text = await response.text();
      try {
        return JSON.parse(text);
      } catch {
        const head = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
        if (/^\s*</.test(text ?? '')) {
          throw new Error(`宿主返回了 HTML 而不是 JSON（HTTP ${response.status}）${head ? `：${head}` : ''}。多半是网关/会话失效，刷新或重开面板即可。`);
        }
        throw new Error(`响应不是 JSON（HTTP ${response.status}）${head ? `：${head}` : ''}`);
      }
    };

    const LANES = [
      { key: 'queue', label: '待处理', hint: '等待派发' },
      { key: 'work', label: '执行中', hint: 'Worker 持锁作业' },
      { key: 'review', label: '待自查', hint: '已提交，等待硬闸门' },
      { key: 'done', label: '已完成', hint: '闸门通过' },
    ];
    // 已完成卡仍保留在数据、结果和顶部统计里，只是不再占任务列表的列。
    const VISIBLE_LANES = LANES.filter((lane) => lane.key !== 'done');

    // Byte-identical to KIND_LABELS in lib/ingest.js — the browser bundle cannot
    // import host ESM, so a parity test in tests/log-labels.test.mjs guards drift.
    const KIND_LABELS = { code: '代码', admin: '行政', doc: '文档', research: '调研', design: '设计', ops: '运维' };
    const kindLabelOf = (kind) => KIND_LABELS[kind] ?? (kind ? String(kind) : '未分类');

    // v2.9.4：监督单「指派失败」的码翻成人话。key 必须与 lib/core.js 写入的
    // managerError 一致（CAPACITY_WAIT / NO_HOST / SPAWN_FAILED…）。
    const ASSIGN_ERROR_LABELS = {
      CAPACITY_WAIT: '宿主工位已满',
      NO_HOST: '宿主未就绪',
      NO_AGENTS_SERVICE: '宿主无子会话服务',
      SPAWN_FAILED: '管理者会话没起来',
      SPAWN_THREW: '管理者会话报错',
      ASSIGN_FAILED: '指派失败',
      HARD_FAILURE_COOLDOWN: '同角色冷却中',
    };
    /** 只用于展示的截断：不删字符，只加省略号。 */
    const clampText = (text, n) => {
      const value = String(text ?? '');
      const max = Number(n) > 0 ? Math.floor(Number(n)) : 0;
      return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;
    };

    // 组织表展示模型：组织页列出全部组织节点，而不只是可派单的两条 roles。
    // 这仍是纯展示层计算：不改变组织文件、不新开 Agent，也不把管理岗当成派单入口。
    const DUTY_LABELS = { work: '执行', review: '审查', patrol: '巡查' };
    function buildOrgRows(input) {
      const roster = input && typeof input === 'object' ? input : {};
      const positions = Array.isArray(roster.positions) ? roster.positions : [];
      const departments = Array.isArray(roster.departments) ? roster.departments : [];
      const classes = Array.isArray(roster.agentClasses) ? roster.agentClasses : [];
      const roles = Array.isArray(roster.roles) ? roster.roles : [];
      return positions
        .filter((position) => position && typeof position === 'object')
        .map((position) => {
          const id = String(position.id ?? '');
          const name = String(position.name ?? id ?? '未命名职位');
          const human = position.human === true;
          const dept = position.departmentId
            ? departments.find((department) => department && department.id === position.departmentId) ?? null
            : null;
          const group = dept && position.groupId && Array.isArray(dept.groups)
            ? dept.groups.find((item) => item && item.id === position.groupId) ?? null
            : null;
          const org = dept
            ? (group ? `${dept.name ?? dept.id} / ${group.name ?? group.id}` : String(dept.name ?? dept.id))
            : human
              ? '汇报根'
              : position.departmentId
                ? `未归属（${position.departmentId}）`
                : '未归属';
          const agentClass = classes.find((item) => item && (
            item.id === position.agentClass
            || (Array.isArray(item.positions) && item.positions.includes(id))
          ));
          const agentLabel = human
            ? '人工节点（不创建 Agent）'
            : agentClass?.name ?? '未绑定 Agent 类';
          const role = roles.find((item) => item && item.id === id) ?? null;
          const duties = Array.isArray(position.duties) ? position.duties : [];
          const dispatchable = position.dispatchable === true && duties.includes('work');
          let accepts = '—';
          if (dispatchable) {
            accepts = (Array.isArray(position.kinds) ? position.kinds : []).map(kindLabelOf).join(' / ') || '未声明接受类型';
          } else if (human) {
            accepts = '不接交付单（人工节点）';
          } else {
            const dutyText = duties
              .filter((duty) => duty !== 'work')
              .map((duty) => DUTY_LABELS[duty] ?? String(duty))
              .filter(Boolean)
              .join(' / ');
            accepts = `${dutyText ? `管理 / ${dutyText}` : '管理'}（不接交付单）`;
          }

          const capacity = Number.isFinite(Number(role?.capacity))
            ? Number(role.capacity)
            : Number.isFinite(Number(position.capacity)) ? Number(position.capacity) : 0;
          const inflight = Number.isFinite(Number(role?.inflight)) ? Number(role.inflight) : 0;
          const oversightOpen = Number.isFinite(Number(position.oversightOpen)) ? Number(position.oversightOpen) : 0;
          const oversightCapacity = Number.isFinite(Number(position.oversightCapacity)) ? Number(position.oversightCapacity) : 0;
          let loadText = '—';
          let loadKind = 'none';
          let utilization = 0;
          let overloaded = false;
          if (!human && dispatchable) {
            loadKind = 'work';
            loadText = `在制 ${inflight}/${capacity}`;
            utilization = capacity > 0 ? inflight / capacity : 0;
            overloaded = Boolean(role?.overloaded ?? inflight > capacity);
          } else if (!human) {
            loadKind = 'oversight';
            loadText = `监督单 ${oversightOpen}/${oversightCapacity}`;
            utilization = oversightCapacity > 0 ? oversightOpen / oversightCapacity : (oversightOpen > 0 ? 1 : 0);
            overloaded = Boolean(position.oversightOverloaded ?? (oversightOpen > oversightCapacity));
          }

          let status = '可用';
          let tone = 'pass';
          if (position.enabled === false) {
            status = '停用';
            tone = 'quiet';
          } else if (human) {
            status = '人工节点';
            tone = 'quiet';
          } else if (dispatchable) {
            if (position.departmentId && !dept) {
              status = '未归属';
              tone = 'fail';
            } else if (overloaded) {
              status = '超载';
              tone = 'fail';
            }
          } else if (overloaded) {
            status = '超载';
            tone = 'fail';
          } else {
            status = '管理岗';
            tone = 'neutral';
          }
          return {
            id, name, human, dispatchable, org, agentLabel, accepts,
            loadText, loadKind, utilization: Math.min(1, Math.max(0, utilization)),
            overloaded, status, tone,
          };
        });
    }

    const CSS = `
.ab-root{display:flex;flex-direction:column;height:100%;min-height:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:13px}
.ab-head{display:flex;align-items:flex-start;gap:12px;flex-wrap:wrap;padding:12px 16px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.ab-title{font-size:15px;font-weight:600;margin:0}
.ab-sub{color:var(--dsw-alias-label-secondary);font-size:11.5px;margin:3px 0 0}
.ab-check-row{display:inline-flex;align-items:center;gap:8px;min-width:44px;min-height:44px;margin-top:6px;cursor:pointer;line-height:18px;box-sizing:border-box}
.ab-icon-checkbox{flex:0 0 16px;width:16px;height:16px;margin:0;padding:0;box-sizing:border-box}
.ab-head-right{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-left:auto}
.ab-pill{display:inline-flex;align-items:center;gap:6px;padding:3px 9px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;font-size:11.5px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-1)}
.ab-pill b{color:var(--dsw-alias-label-primary);font-weight:600}
.ab-pill.warn{border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-primary)}
.ab-pill.warn b{color:var(--dsw-alias-state-warn-primary)}
      /* 时段/会话标签：quiet 只做弱化，live 表示「就是当前会话」 */
      .ab-tag.quiet{color:var(--dsw-alias-label-secondary);border-color:var(--dsw-alias-border-l1)}
      .ab-tag.bad{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}
      .ab-tag.live{color:var(--dsw-alias-state-success-primary);border-color:var(--dsw-alias-state-success-primary)}
      .ab-check{margin-top:6px;padding:8px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);font-size:12px;line-height:1.6}
      .ab-check-head{font-weight:600;margin-bottom:4px}
      .ab-check-head.ok{color:var(--dsw-alias-state-success-primary)}
      .ab-check-head.bad{color:var(--dsw-alias-state-error-primary)}
      .ab-check-line{color:var(--dsw-alias-label-secondary)}
      .ab-check-line.ok{color:var(--dsw-alias-state-success-primary)}
      .ab-check-line.bad{color:var(--dsw-alias-state-error-primary)}
      .ab-check-line.warn{color:var(--dsw-alias-state-warn-primary)}
.ab-btn{padding:5px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:7px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-size:12px;cursor:pointer;white-space:nowrap}
.ab-btn:hover{background:var(--dsw-alias-bg-layer-1)}
.ab-btn.primary{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}
.ab-btn.danger{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.ab-btn.ok{border-color:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary)}
.ab-btn[disabled]{opacity:.5;cursor:default}
.ab-btn.mini{padding:3px 8px;font-size:11.5px}
.ab-btn.solid-primary{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base)}
.ab-toolbar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:10px 16px 0}
.ab-err{margin:8px 16px 0;padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary);white-space:pre-wrap;font-size:12px}
.ab-notice{margin:8px 16px 0;padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary);font-size:12px}
.ab-form{display:flex;flex-direction:column;gap:6px;padding:10px 16px 0}
.ab-input,.ab-area{width:100%;box-sizing:border-box;padding:6px 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:7px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:12px;font-family:inherit;resize:vertical}
.ab-area{min-height:68px;line-height:1.5}
.ab-form-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.ab-lanes{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;padding:12px 16px;flex:1;min-height:0;overflow:hidden;align-items:stretch}
.ab-done-lane{margin:10px 16px 0;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);overflow:hidden;flex:0 0 auto}
.ab-done-lane.collapsed{height:46px}
.ab-done-head{display:flex;align-items:center;gap:8px;width:100%;height:44px;box-sizing:border-box;padding:0 12px;border:0;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;cursor:pointer;text-align:left}
.ab-done-head[disabled]{cursor:default;opacity:1}
.ab-done-head b{font-weight:600}
.ab-done-head .ab-done-hint{color:var(--dsw-alias-label-secondary);font-size:11.5px;margin-left:auto}
.ab-done-body{display:flex;flex-direction:column;gap:6px;padding:6px 8px 8px;max-height:38vh;overflow:auto;border-top:1px solid var(--dsw-alias-border-l1)}
.ab-done-item{flex:0 0 auto;box-sizing:border-box;min-height:46px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-2);overflow:hidden}
.ab-done-row{display:flex;align-items:center;gap:8px;width:100%;min-height:44px;max-height:48px;box-sizing:border-box;padding:0 10px;border:0;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;cursor:pointer;text-align:left}
.ab-done-row .ab-done-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ab-done-row .ab-done-meta{color:var(--dsw-alias-label-secondary);font-size:11.5px;white-space:nowrap}
.ab-done-detail{padding:0 8px 8px}
.ab-lane{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);display:flex;flex-direction:column;min-height:120px;overflow:hidden}
.ab-lane-head{display:flex;align-items:center;gap:6px;padding:9px 10px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.ab-lane-name{font-weight:600;font-size:12.5px}
.ab-lane-count{margin-left:auto;font-size:11px;color:var(--dsw-alias-label-secondary)}
.ab-lane-body{display:flex;flex-direction:column;gap:8px;padding:8px;flex:1;min-height:0;overflow:auto}
.ab-empty{color:var(--dsw-alias-label-secondary);font-size:11.5px;padding:6px 2px}
.ab-card{border:1px solid var(--dsw-alias-border-l1);border-radius:9px;background:var(--dsw-alias-bg-layer-2);padding:8px 9px;display:flex;flex-direction:column;gap:6px}
.ab-card-title{font-weight:600;font-size:12.5px;line-height:1.4;word-break:break-word}
.ab-card-meta{color:var(--dsw-alias-label-secondary);font-size:11px;display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.ab-tag{padding:1px 6px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);font-size:10.5px;color:var(--dsw-alias-label-secondary)}
.ab-tag.gate-pass{border-color:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary)}
.ab-tag.gate-fail{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.ab-tag.gate-idle{border-color:var(--dsw-alias-state-idle-primary)}
/* v2.3.2（C2）：执行体标签的两种存活态。只改颜色/不透明度，不动 padding/边框/字号，
   所以标签盒模型与换行完全不变（参考图里的几何是硬约束）。 */
.ab-tag.live{border-color:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary)}
.ab-tag.quiet{opacity:.55}
.ab-feedback{border-left:2px solid var(--dsw-alias-state-warn-primary);padding:2px 0 2px 7px;font-size:11px;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;word-break:break-word}
.ab-art{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:10.5px;color:var(--dsw-alias-label-secondary);word-break:break-all}
.ab-actions{display:flex;gap:6px;flex-wrap:wrap}
.ab-tabs{display:flex;gap:6px;padding:10px 16px 0}
.ab-tab{padding:5px 11px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font-size:12px;cursor:pointer}
.ab-tab.active{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-bg-layer-2)}
.ab-req{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);padding:9px 10px;display:flex;flex-direction:column;gap:7px}
.ab-req-head{display:flex;align-items:center;gap:7px;flex-wrap:wrap}
.ab-req-id{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11px;color:var(--dsw-alias-label-secondary)}
.ab-req-text{font-size:12px;line-height:1.55;white-space:pre-wrap;word-break:break-word;max-height:96px;overflow:auto}
.ab-req-crit{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:10.5px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);border-radius:6px;padding:5px 6px;white-space:pre-wrap;word-break:break-word}
.ab-panel{flex:1;min-height:0;overflow:auto;padding:12px 16px;display:flex;flex-direction:column;gap:8px}
.ab-org-tree{flex:0 0 auto;min-width:0;overflow:visible;display:flex;flex-direction:column;gap:8px}
.ab-org-oversight{flex:0 0 auto;min-width:0;display:flex;flex-direction:column;gap:8px}
.ab-org-order{flex:0 0 auto;min-width:0;display:flex;flex-direction:column;gap:6px}
.ab-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px;margin-top:4px}
.ab-stat{display:flex;flex-direction:column;gap:2px;padding:9px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1)}
.ab-stat-k{font-size:11px;color:var(--dsw-alias-label-secondary)}
.ab-stat-v{font-size:19px;font-weight:600;font-variant-numeric:tabular-nums}
.ab-stat-h{font-size:10.5px;color:var(--dsw-alias-label-secondary)}
.ab-chips{display:flex;flex-wrap:wrap;gap:6px}
.ab-chip{display:inline-flex;align-items:baseline;gap:4px;padding:4px 10px;font-size:12px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer}
.ab-chip.active{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}
.ab-group-h{display:flex;align-items:baseline;font-size:12px;font-weight:600;margin:12px 0 6px}
.ab-tl{display:flex;flex-direction:column;gap:1px;font-size:11.5px}
.ab-tl-item{display:flex;gap:8px;align-items:baseline;padding:3px 6px;border-radius:6px}
.ab-tl-item:nth-child(odd){background:var(--dsw-alias-bg-layer-1)}
.ab-tl-item.warn .ab-tl-l{color:var(--dsw-alias-state-warn-primary)}
.ab-tl-item.error .ab-tl-l{color:var(--dsw-alias-state-error-primary)}
.ab-tl-item.ok .ab-tl-l{color:var(--dsw-alias-state-success-primary)}
.ab-tl-t{flex:0 0 62px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.ab-tl-l{flex:0 0 auto;font-weight:600}
.ab-tl-d{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary);font-family:ui-monospace,Menlo,Consolas,monospace;font-size:10.5px}
.ab-table{width:100%;border-collapse:collapse;font-size:12px}
.ab-table th,.ab-table td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border-l1);vertical-align:middle}
.ab-table th{font-size:11px;font-weight:600;color:var(--dsw-alias-label-secondary)}
.ab-bar{height:6px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);overflow:hidden;min-width:80px}
.ab-bar i{display:block;height:100%;background:var(--dsw-alias-brand-primary)}
.ab-bar.over i{background:var(--dsw-alias-state-warn-primary)}
.ab-log-detail{color:var(--dsw-alias-label-secondary)}
.ab-log-line.warn{color:var(--dsw-alias-state-warn-primary)}
.ab-log-line.error{color:var(--dsw-alias-state-error-primary)}
.ab-log-line.ok{color:var(--dsw-alias-state-success-primary)}
.ab-log-count{font-size:10.5px;opacity:.8;margin-left:4px}
.ab-fold{padding:6px 0 0}
.ab-fold summary{cursor:pointer;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.ab-logs{border-top:1px solid var(--dsw-alias-border-l1);max-height:190px;overflow:auto;padding:10px 16px 14px;display:flex;flex-direction:column;gap:8px}
.ab-logs-head{display:flex;align-items:center;gap:8px}
.ab-logs-title{font-size:12px;font-weight:600}
.ab-log-cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:8px}
.ab-log-col{border:1px solid var(--dsw-alias-border-l1);border-radius:9px;background:var(--dsw-alias-bg-layer-1);padding:7px 9px;min-height:60px}
.ab-log-who{font-size:11.5px;font-weight:600;margin-bottom:4px;display:flex;gap:6px;align-items:center}
.ab-log-line{font-size:11px;color:var(--dsw-alias-label-secondary);line-height:1.55;word-break:break-word}
.ab-log-time{opacity:.7;margin-right:5px;font-family:ui-monospace,Menlo,Consolas,monospace}
.ab-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-success-primary);display:inline-block}
.ab-dot.idle{background:var(--dsw-alias-state-idle-primary)}
/* 架构页：双侧思维脑图。颜色全部走主题变量，节点文字不得小于 12px。 */
.ab-arch{overflow:auto}
.ab-arch-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.ab-arch-zoom{font-size:12px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;min-width:38px;text-align:center}
.ab-arch-legend{display:flex;gap:10px;align-items:center;margin-left:auto;font-size:12px;color:var(--dsw-alias-label-secondary)}
.ab-arch-legend-item{display:inline-flex;align-items:center;gap:5px}
.ab-arch-dot{width:8px;height:8px;border-radius:50%;display:inline-block;background:var(--dsw-alias-state-idle-primary)}
.ab-arch-dot.ok{background:var(--dsw-alias-state-success-primary)}
.ab-arch-dot.warn{background:var(--dsw-alias-state-warn-primary)}
.ab-arch-canvas{flex:1;min-height:0;overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);padding:0}
.ab-arch-svg{display:block;margin:0 auto}
.ab-arch-svg text{fill:var(--dsw-alias-label-primary);font-size:12px;font-family:inherit;pointer-events:none}
.ab-arch-node.has-children{cursor:pointer}
.ab-arch-node-rect{fill:var(--dsw-alias-bg-layer-2);stroke:var(--dsw-alias-border-l1);stroke-width:1.2}
.ab-arch-node:hover .ab-arch-node-rect{stroke:var(--dsw-alias-brand-primary)}
.ab-arch-node.role-root .ab-arch-node-rect{fill:var(--dsw-alias-brand-primary);fill-opacity:.16;stroke:var(--dsw-alias-brand-primary);stroke-width:1.8}
.ab-arch-node.role-module .ab-arch-node-rect{stroke:var(--dsw-alias-brand-primary);stroke-opacity:.55}
.ab-arch-node.collapsed .ab-arch-node-rect{stroke-dasharray:5 3}
.ab-arch-svg .ab-arch-node-title{font-size:14px;font-weight:700}
.ab-arch-svg .ab-arch-node-title.root{font-size:16px}
.ab-arch-svg .ab-arch-node-file{fill:var(--dsw-alias-label-secondary);font-size:12px;font-family:ui-monospace,Menlo,Consolas,monospace}
.ab-arch-edge{fill:none;stroke:var(--dsw-alias-brand-primary);stroke-width:1.5;opacity:.55}
.ab-arch-arrow{fill:var(--dsw-alias-brand-primary);opacity:.9}
.ab-arch-pill{stroke-width:1;fill-opacity:.14}
.ab-arch-pill.ok{fill:var(--dsw-alias-state-success-primary);stroke:var(--dsw-alias-state-success-primary)}
.ab-arch-pill.warn{fill:var(--dsw-alias-state-warn-primary);stroke:var(--dsw-alias-state-warn-primary)}
.ab-arch-pill.idle{fill:var(--dsw-alias-state-idle-primary);stroke:var(--dsw-alias-state-idle-primary)}
.ab-arch-svg .ab-arch-pill-text{font-size:12px}
.ab-arch-svg .ab-arch-pill-text.ok{fill:var(--dsw-alias-state-success-primary)}
.ab-arch-svg .ab-arch-pill-text.warn{fill:var(--dsw-alias-state-warn-primary)}
.ab-arch-svg .ab-arch-pill-text.idle{fill:var(--dsw-alias-label-secondary)}
.ab-arch-empty{display:flex;flex-direction:column;gap:6px;align-items:flex-start;padding:18px 4px}
.ab-arch-empty-title{font-size:13px;font-weight:600}
.ab-arch-sub{font-size:12px;color:var(--dsw-alias-label-secondary)}
/* v2.9.3 节点详情：画布下方一条只读卡片，把 note / items / deps 从悬停提示变成可读正文。 */
.ab-arch-detail{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);padding:10px 12px;margin-top:8px}
.ab-arch-detail-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.ab-arch-detail-title{font-size:13px;font-weight:700}
.ab-arch-detail-file{font-size:12px;font-family:ui-monospace,Menlo,Consolas,monospace;color:var(--dsw-alias-label-secondary)}
.ab-arch-detail-note{font-size:12px;line-height:1.65;color:var(--dsw-alias-label-secondary);margin-top:6px;word-break:break-word}
.ab-arch-detail-col{display:flex;gap:8px;font-size:12px;line-height:1.7;margin-top:6px;word-break:break-word}
.ab-arch-detail-key{flex:0 0 auto;color:var(--dsw-alias-label-secondary)}
.ab-arch-detail-list{margin:0;padding-left:16px;font-size:12px;line-height:1.7}
.ab-arch-node.selected .ab-arch-node-rect{stroke:var(--dsw-alias-brand-primary);stroke-width:2.4}
.ab-arch-node{cursor:pointer}
`;

    const Glyph = () =>
      h(
        'svg',
        { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
        h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 2.5, stroke: 'currentColor', strokeWidth: 1.6 }),
        h('path', { d: 'M3 8.5h18', stroke: 'currentColor', strokeWidth: 1.6 }),
        h('rect', { x: 6, y: 11.5, width: 3.6, height: 3.6, rx: 1, stroke: 'currentColor', strokeWidth: 1.3 }),
        h('rect', { x: 10.2, y: 11.5, width: 3.6, height: 3.6, rx: 1, stroke: 'currentColor', strokeWidth: 1.3 }),
        h('rect', { x: 14.4, y: 11.5, width: 3.6, height: 3.6, rx: 1, stroke: 'currentColor', strokeWidth: 1.3 }),
      );

    const timeOf = (iso) => {
      if (!iso) return '';
      const date = new Date(iso);
      if (Number.isNaN(date.getTime())) return String(iso);
      return date.toLocaleTimeString(undefined, { hour12: false });
    };

    const shortId = (value) => String(value ?? '').replace(/^t-/, '');

    /**
     * 连续同类事件折叠成一条 ×N。plugin_log 这类事件一秒能刷五条，
     * 折叠前后信息量相同，但不会再淹掉 task_added 这种真正要看的流水。
     */
    const collapseRuns = (entries) => {
      const out = [];
      for (const entry of entries) {
        const key = `${entry.type ?? 'event'}|${entry.taskId ?? ''}|${entry.level ?? ''}`;
        const last = out[out.length - 1];
        if (last && last.key === key) {
          last.count += 1;
          last.at = entry.at;
          continue;
        }
        out.push({ ...entry, key, count: 1 });
      }
      return out;
    };

    // ---------------------------------------------------------------- 架构脑图（双侧辐射）
    /**
     * dsh.plugin-tree/1 只有三层：中心插件 → 模块 → 功能项。这里把它摊成
     * 左右两翼：一级分支按原顺序切成两组（叶子高度尽量平衡），模块居中于
     * 自己的功能项，连线只走预留列间空白。布局不碰 DOM，Node 与浏览器共用。
     * 禁止 SVG marker / 新增 DOM id：侧栏与主面板可能同时挂载同一 bundle。
     */
    const ARCH_STATUS = { ok: '已实现', warn: '进行中', idle: '计划中' };
    const MIND = {
      W: 1528,
      MIN_H: 552,
      PAD_Y: 12,
      MARGIN_X: 12,
      CENTER_W: 232,
      CENTER_H: 66,
      MODULE_W: 160,
      MODULE_H: 40,
      FEATURE_W: 356,
      FEATURE_H: 28,
      FEATURE_TITLE_COL: 84,
      FEATURE_FILE_COL: 196,
      ROOT_GAP: 78,
      LEAF_GAP: 42,
      SIBLING_GAP: 4,
      GROUP_GAP: 10,
      PILL_W: 44,
      PILL_H: 18,
    };

    const truncate = (text, n) => {
      const value = String(text ?? '');
      const max = Number(n) > 0 ? Math.floor(Number(n)) : 0;
      if (value.length <= max) return value;
      return `${value.slice(0, Math.max(0, max - 1))}…`;
    };

    /** 以 em 权重估算自然宽度；只用于换行/列宽，不用于截断文字。 */
    const glyphWeight = (ch, mono) => {
      if (mono) return 0.6;
      const cp = ch.codePointAt(0);
      if (cp >= 0x2e80) return 1;
      if (ch === ' ') return 0.32;
      if ("ilI.,:;|'!-".includes(ch)) return 0.32;
      if (ch === 'M' || ch === 'W') return 0.82;
      if (ch >= 'A' && ch <= 'Z') return 0.68;
      return 0.58;
    };
    const textWidth = (text, size, options = {}) =>
      Array.from(String(text ?? '')).reduce((sum, ch) => sum + glyphWeight(ch, Boolean(options.mono)) * size, 0);

    /** 贪心换行：每个原始字符都进入某一行，不去空格、不省略。 */
    const wrapLines = (text, maxWidth, size, mono = false) => {
      const value = String(text ?? '');
      if (!value) return [];
      if (textWidth(value, size, { mono }) <= maxWidth) return [value];
      const lines = [];
      let line = '';
      for (const ch of Array.from(value)) {
        if (line && textWidth(line + ch, size, { mono }) > maxWidth) {
          lines.push(line);
          line = ch;
        } else {
          line += ch;
        }
      }
      if (line) lines.push(line);
      return lines;
    };

    /** 量一张卡片；当前数据全部命中 normal 单行排版，长文本则增高而不是删字。 */
    function measureMindNode(node, role) {
      const title = String(node.title ?? '');
      const file = String(node.file ?? '');
      const titleSize = role === 'root' ? 16 : 14;
      const w = role === 'root' ? MIND.CENTER_W : role === 'module' ? MIND.MODULE_W : MIND.FEATURE_W;
      const normalH = role === 'root' ? MIND.CENTER_H : role === 'module' ? MIND.MODULE_H : MIND.FEATURE_H;
      const padX = role === 'feature' ? 8 : role === 'root' ? 10 : 8;
      const titleW = textWidth(title, titleSize);
      const fileW = textWidth(file, 12, { mono: true });
      const normal =
        role === 'feature'
          ? titleW + 8 + fileW + 8 + MIND.PILL_W + 16 <= w && titleW <= w - 16 - MIND.PILL_W - 6
          : titleW <= w - padX * 2 - MIND.PILL_W - 6 && fileW <= w - padX * 2;
      const titleMax = normal
        ? role === 'feature'
          ? MIND.FEATURE_TITLE_COL
          : w - padX * 2 - MIND.PILL_W - 6
        : w - padX * 2 - MIND.PILL_W - 6;
      const fileMax = role === 'feature' && normal ? MIND.FEATURE_FILE_COL : w - padX * 2;
      const titleLines = normal ? [title] : wrapLines(title, titleMax, titleSize);
      const fileLines = normal ? (file ? [file] : []) : wrapLines(file, fileMax, 12, true);
      const h = normal ? normalH : 8 + titleLines.length * 18 + (fileLines.length ? 4 + fileLines.length * 16 : 0) + 8;
      return { role, w, h, normal, padX, titleSize, titleW, titleLines, fileLines };
    }

    const mindRole = (node, isRoot) => (isRoot ? 'root' : node.kind === 'module' ? 'module' : 'feature');

    /** 为落在 (x, y) 的卡片生成全部文字/胶囊坐标；文字是完整原文，不在此处改写。 */
    function placeMindText(entry, measured, status) {
      const { x, y, w, h, role, node } = entry;
      const { normal, padX, titleSize, titleLines, fileLines } = measured;
      const texts = [];
      const pill = {
        x: x + w - padX - MIND.PILL_W,
        y: y + (role === 'root' ? 8 : 5),
        w: MIND.PILL_W,
        h: MIND.PILL_H,
        status,
        label: status,
      };
      let titleX;
      let titleYs;
      let fileX;
      let fileYs;
      if (role === 'feature' && normal) {
        titleX = x + 8;
        fileX = x + 8 + measured.titleW + 8;
        titleYs = [y + 19];
        fileYs = fileLines.length ? [y + 19] : [];
      } else if (role === 'root' && normal) {
        titleX = x + padX;
        fileX = x + padX;
        titleYs = [y + 27];
        fileYs = fileLines.length ? [y + 51] : [];
      } else if (role === 'module' && normal) {
        titleX = x + padX;
        fileX = x + padX;
        titleYs = [y + 19];
        fileYs = fileLines.length ? [y + 34] : [];
      } else {
        titleX = x + padX;
        fileX = x + padX;
        titleYs = titleLines.map((_, i) => y + 8 + i * 18 + 14);
        const fileTop = y + 8 + titleLines.length * 18 + 4;
        fileYs = fileLines.map((_, i) => fileTop + i * 16 + 12);
      }
      titleLines.forEach((text, i) => {
        texts.push({ kind: 'title', text, x: titleX, y: titleYs[i], fontSize: titleSize, fontWeight: role === 'root' ? 700 : 700, anchor: 'start' });
      });
      fileLines.forEach((text, i) => {
        texts.push({ kind: 'file', text, x: fileX, y: fileYs[i], fontSize: 12, fontWeight: 400, anchor: 'start', mono: true });
      });
      texts.push({ kind: 'status', text: status, x: pill.x + MIND.PILL_W / 2, y: pill.y + 13, fontSize: 12, fontWeight: 600, anchor: 'middle' });
      return { texts, pill };
    }

    /** 三角箭头用 path 画；不用需要 id 的 SVG marker。 */
    const arrowHead = (x, y, dir = 'down') => {
      if (dir === 'right') return `M ${x} ${y} L ${x - 8} ${y - 4.5} L ${x - 8} ${y + 4.5} Z`;
      if (dir === 'left') return `M ${x} ${y} L ${x + 8} ${y - 4.5} L ${x + 8} ${y + 4.5} Z`;
      if (dir === 'up') return `M ${x} ${y} L ${x - 4.5} ${y + 8} L ${x + 4.5} ${y + 8} Z`;
      return `M ${x} ${y} L ${x - 4.5} ${y - 8} L ${x + 4.5} ${y - 8} Z`;
    };

    /** 旧导出名保留：新调用应使用 layoutMindmap。 */
    const edgePath = (x1, y1, x2, y2) => `M ${x1} ${y1} C ${x1} ${y1 + 40} ${x2} ${y2 - 40} ${x2} ${y2}`;

    /**
     * 双侧脑图布局。
     * 返回 nodes 按源树先序排列（包含被折叠隐藏的节点，visible=false），
     * edges 只有父子边（跨层依赖保留在 node.deps 与节点悬停说明里）。
     */
    function layoutMindmap(tree, collapsedIds) {
      const empty = { nodes: [], edges: [], width: 0, height: 0, counts: { total: 0, modules: 0, features: 0 } };
      if (!tree || typeof tree !== 'object') return empty;
      const collapsed = new Set(Array.isArray(collapsedIds) ? collapsedIds : []);
      const kidsOf = (node) => (Array.isArray(node.children) ? node.children.filter((kid) => kid && typeof kid === 'object') : []);

      const titleById = new Map();
      const measured = new Map();
      const counts = { total: 0, modules: 0, features: 0 };
      const scan = (node, isRoot) => {
        titleById.set(node.id, node.title);
        counts.total += 1;
        if (node.kind === 'module') counts.modules += 1;
        if (node.kind === 'feature') counts.features += 1;
        measured.set(node.id, measureMindNode(node, mindRole(node, isRoot)));
        for (const kid of kidsOf(node)) scan(kid, false);
      };
      scan(tree, true);

      const branchOf = (node) => {
        const kids = kidsOf(node);
        const kidsHeight = kids.reduce((sum, kid) => sum + measured.get(kid.id).h, 0) + Math.max(0, kids.length - 1) * MIND.SIBLING_GAP;
        return { node, kids, weight: kids.length ? kidsHeight : measured.get(node.id).h };
      };
      const branches = kidsOf(tree).map(branchOf);
      const wingHeight = (list) => list.reduce((sum, branch, i) => sum + branch.weight + (i ? MIND.GROUP_GAP : 0), 0);
      let cut = branches.length;
      if (branches.length > 1) {
        const total = branches.reduce((sum, branch) => sum + branch.weight, 0);
        let best = null;
        let prefix = 0;
        for (let k = 1; k < branches.length; k += 1) {
          prefix += branches[k - 1].weight;
          const diff = Math.abs(total - prefix * 2);
          if (!best || diff < best.diff) best = { k, diff };
        }
        cut = best.k;
      }
      const rightBranches = branches.slice(0, cut);
      const leftBranches = branches.slice(cut);
      const height = Math.max(MIND.MIN_H, wingHeight(leftBranches) + MIND.PAD_Y * 2, wingHeight(rightBranches) + MIND.PAD_Y * 2);
      const width = MIND.W;
      const rootX = (width - measured.get(tree.id).w) / 2;
      const rootY = height / 2 - measured.get(tree.id).h / 2;
      const entries = new Map();
      const addEntry = (node, role, x, y) => {
        const m = measured.get(node.id);
        const status = String(node.status ?? 'ok');
        const statusLabel = ARCH_STATUS[status] ?? status;
        const entry = { id: node.id, node, role, x, y, w: m.w, h: m.h, status, statusLabel, side: null, hasChildren: kidsOf(node).length > 0 };
        const placed = placeMindText(entry, m, statusLabel);
        entry.texts = placed.texts;
        entry.pill = placed.pill;
        entry.pill.status = status;
        entry.pill.label = statusLabel;
        entries.set(node.id, entry);
        return entry;
      };
      addEntry(tree, 'root', rootX, rootY);

      const placeWing = (list, side) => {
        let cursor = (height - wingHeight(list)) / 2;
        const moduleX = side === 'right' ? rootX + measured.get(tree.id).w + MIND.ROOT_GAP : rootX - MIND.ROOT_GAP - MIND.MODULE_W;
        const leafX = side === 'right' ? moduleX + MIND.MODULE_W + MIND.LEAF_GAP : moduleX - MIND.LEAF_GAP - MIND.FEATURE_W;
        for (const branch of list) {
          branch.side = side;
          const moduleNode = branch.node;
          if (branch.kids.length) {
            const centers = [];
            for (const kid of branch.kids) {
              const km = measured.get(kid.id);
              addEntry(kid, mindRole(kid, false), leafX, cursor);
              centers.push(cursor + km.h / 2);
              cursor += km.h + MIND.SIBLING_GAP;
            }
            cursor -= MIND.SIBLING_GAP;
            const center = (centers[0] + centers[centers.length - 1]) / 2;
            addEntry(moduleNode, mindRole(moduleNode, false), moduleX, center - measured.get(moduleNode.id).h / 2);
          } else {
            addEntry(moduleNode, mindRole(moduleNode, false), moduleX, cursor);
          }
          cursor += MIND.GROUP_GAP;
        }
      };
      placeWing(rightBranches, 'right');
      placeWing(leftBranches, 'left');

      // 可见性/折叠：子孙仍留在 nodes 中，带 visible=false；计数不受折叠影响。
      const collapsedSet = new Map();
      const visibleMap = new Map();
      const countDesc = (node) => kidsOf(node).reduce((sum, kid) => sum + 1 + countDesc(kid), 0);
      const mark = (node, hidden) => {
        const isCollapsed = collapsed.has(node.id) && kidsOf(node).length > 0;
        collapsedSet.set(node.id, isCollapsed);
        visibleMap.set(node.id, !hidden);
        for (const kid of kidsOf(node)) mark(kid, hidden || isCollapsed);
      };
      mark(tree, false);
      for (const entry of entries.values()) {
        entry.collapsed = collapsedSet.get(entry.id);
        entry.visible = visibleMap.get(entry.id);
        entry.more = entry.collapsed ? countDesc(entry.node) : 0;
        const sideMap = new Map();
        for (const branch of [...rightBranches, ...leftBranches]) {
          sideMap.set(branch.node.id, branch.side);
          for (const kid of branch.kids) sideMap.set(kid.id, branch.side);
        }
        entry.side = sideMap.get(entry.id) ?? null;
        const hints = [`${entry.node.title} · ${entry.node.file ?? ''} · ${entry.statusLabel}`];
        for (const dep of Array.isArray(entry.node.deps) ? entry.node.deps : []) {
          const target = titleById.get(dep?.to) ?? dep?.to ?? '';
          hints.push(`依赖：${dep?.label ?? ''}${dep?.label ? ' → ' : ''}${target}`);
        }
        entry.hint = hints.join('\n');
      }

      // 先序输出节点，保证同级节点与源树顺序逐项一致。
      const nodes = [];
      const preorder = (node) => {
        const entry = entries.get(node.id);
        if (entry) nodes.push(entry);
        for (const kid of kidsOf(node)) preorder(kid);
      };
      preorder(tree);

      const edges = [];
      const portYs = (parent, count, isRoot) => {
        if (count <= 1) return [parent.y + parent.h / 2];
        const spacing = isRoot ? Math.min(16, (parent.h - 18) / (count - 1)) : Math.min(10, (parent.h - 14) / (count - 1));
        const center = parent.y + parent.h / 2;
        return Array.from({ length: count }, (_, i) => center + (i - (count - 1) / 2) * spacing);
      };
      const addEdges = (parentNode, kids, side, isRootParent) => {
        if (!kids.length) return;
        const parent = entries.get(parentNode.id);
        const ys = portYs(parent, kids.length, isRootParent);
        const dir = side === 'right' ? 1 : -1;
        kids.forEach((kid, i) => {
          const child = entries.get(kid.id);
          if (!child) return;
          const sx = dir === 1 ? parent.x + parent.w : parent.x;
          const sy = ys[i];
          const tx = dir === 1 ? child.x - 1 : child.x + child.w + 1;
          const ty = child.y + child.h / 2;
          const c = Math.max(16, Math.abs(tx - sx) * 0.55);
          const d = `M ${sx} ${sy} C ${sx + dir * c} ${sy} ${tx - dir * c} ${ty} ${tx} ${ty}`;
          edges.push({
            from: parentNode.id,
            to: kid.id,
            kind: 'parent',
            side,
            d,
            head: arrowHead(tx, ty, dir === 1 ? 'right' : 'left'),
            start: [sx, sy],
            end: [tx, ty],
            visible: parent.visible && child.visible,
          });
        });
      };
      for (const branch of rightBranches) addEdges(branch.node, branch.kids, 'right', false);
      for (const branch of leftBranches) addEdges(branch.node, branch.kids, 'left', false);
      addEdges(tree, rightBranches.map((branch) => branch.node), 'right', true);
      addEdges(tree, leftBranches.map((branch) => branch.node), 'left', true);

      return { nodes, edges, width: Math.round(width), height: Math.round(height), counts };
    }

    /** 旧名作为兼容别名，旧调用方无需改 import。 */
    const layoutTree = layoutMindmap;

    function gateTag(task) {
      if (!task?.gate) return h('span', { className: 'ab-tag gate-idle' }, '闸门未跑');
      return task.gate.passed
        ? h('span', { className: 'ab-tag gate-pass' }, `闸门 ${task.gate.evaluated}/${task.gate.evaluated}`)
        : h('span', { className: 'ab-tag gate-fail' }, '闸门 FAIL');
    }

    // 租约倒计时：面板每 500ms 刷一次，足够看出「还剩几分钟」和「已经过期」。
    function leaseTag(task) {
      if (!task?.lease?.expiresAt) return null;
      const left = Date.parse(task.lease.expiresAt) - Date.now();
      if (!Number.isFinite(left)) return null;
      if (left <= 0) return h('span', { className: 'ab-tag gate-fail', key: 'lease' }, '租约已过期');
      const minutes = Math.max(1, Math.round(left / 60000));
      return h('span', { className: 'ab-tag', key: 'lease' }, `租约 ${minutes}m`);
    }

    /** 卡片归属：新卡直接用落盘的部门/角色快照；旧卡从当前组织表按原执行角色反查，界面不留空白。 */
    function ownershipOf(task, roster) {
      const positions = roster?.positions ?? roster?.roles ?? [];
      const ref = task?.roleId || task?.suggestedRole || task?.workerId || task?.lastWorkerId || '';
      // 旧版的 dept-* / sme-* 伪部门不在当前 positions 里；用服务端下发的
      // 精确别名映射到当前模板的部门负责人，只用于归属展示，不会变成派单角色。
      const aliasId = roster?.legacyAliases?.[ref] || null;
      const position = positions.find((item) => item.id === ref)
        ?? (aliasId ? positions.find((item) => item.id === aliasId) : null)
        ?? positions.find((item) => item.name === ref)
        ?? null;
      const departments = roster?.departments ?? [];
      const department = departments.find((item) => item.id === position?.departmentId)
        ?? departments.find((item) => item.id === task?.organizationId)
        ?? null;
      return {
        roleId: position?.id || task?.roleId || null,
        roleName: position?.name || task?.roleName || null,
        organizationId: department?.id || null,
        organizationName: department?.name || task?.organizationName || null,
      };
    }

    function Card({ task, roster, onDispatch, onApprove, onReject, onCancel, onHeartbeat, busy }) {
      const [mode, setMode] = React.useState(null);
      const [departmentId, setDepartmentId] = React.useState('');
      const ownership = ownershipOf(task, roster);
      const [roleId, setRoleId] = React.useState(ownership.roleId || '');
      const [files, setFiles] = React.useState((task.targetFiles || []).join(', '));
      const [feedback, setFeedback] = React.useState('');
      // 自查结果：点「自查」现拉，不参与 500ms 轮询（它是按需的检查，不是状态）。
      const [check, setCheck] = React.useState(null);
      const [checkBusy, setCheckBusy] = React.useState(false);
      // v2.8.0：工件摘要 / 驳回意见在轮询载荷里被压到 300 字（甚至完全没显示完），
      // 卡片上只能看到「…[截断 31 字]」，人无法据此判断要不要打回。这里按需拉全文。
      const [fullText, setFullText] = React.useState(null);
      const [fullTextBusy, setFullTextBusy] = React.useState(false);
      const [fullTextError, setFullTextError] = React.useState(null);
      const longText = (task.artifact?.summaryTruncated ? 1 : 0) + ((task.lastFeedbackChars ?? 0) > 300 ? 1 : 0) > 0;
      const toggleFullText = async () => {
        if (fullText) {
          setFullText(null);
          setFullTextError(null);
          return;
        }
        setFullTextBusy(true);
        setFullTextError(null);
        try {
          const response = await fetch(`${API}/task-text?task_id=${encodeURIComponent(task.id)}`);
          const payload = await readJson(response);
          if (!response.ok || payload?.ok === false) throw new Error(payload?.error || payload?.code || `HTTP ${response.status}`);
          setFullText(payload);
        } catch (error) {
          setFullTextError(String(error?.message || error));
        } finally {
          setFullTextBusy(false);
        }
      };
      // v2.3.2（C2）：卡内容一变（状态/租约/提交），上一次的自查结论必须丢掉，
      // 否则旧结论会挂在新的状态上。用 ref 守住，参数没变时不重复 set。
      const checkKey = `${task.id}:${task.updatedAt ?? ''}:${task.status ?? ''}`;
      const checkKeyRef = React.useRef(checkKey);
      React.useEffect(() => {
        if (checkKeyRef.current === checkKey) return;
        checkKeyRef.current = checkKey;
        setCheck(null);
      }, [checkKey]);

      const runCheck = async () => {
        setCheckBusy(true);
        try {
          const response = await fetch(`${API}/selfcheck?task_id=${encodeURIComponent(task.id)}`);
          const payload = await readJson(response);
          if (!response.ok || payload?.ok === false) {
            throw new Error(payload?.error || payload?.code || `HTTP ${response.status}`);
          }
          setCheck(payload);
        } catch (error) {
          setCheck({ error: String(error?.message || error) });
        } finally {
          setCheckBusy(false);
        }
      };

      const departmentIds = new Set((roster?.departments ?? []).map((item) => item.id));
      const assignableRoles = (roster?.roles ?? []).filter(
        (role) => role.enabled !== false && role.dispatchable !== false && departmentIds.has(role.departmentId),
      );
      const departments = (roster?.departments ?? []).filter((item) => assignableRoles.some((role) => role.departmentId === item.id));
      const requestedDept = departmentId
        || departments.find((item) => assignableRoles.some((role) => role.id === task.roleId && role.departmentId === item.id))?.id
        || '';
      const effectiveDept = departments.some((item) => item.id === requestedDept) ? requestedDept : (departments[0]?.id ?? '');
      const rolesInDept = assignableRoles.filter((role) => role.departmentId === effectiveDept);
      const effectiveRole = rolesInDept.some((role) => role.id === roleId)
        ? roleId
        : (rolesInDept.find((role) => role.id === task.roleId)?.id ?? rolesInDept[0]?.id ?? '');

      const submitDispatch = () => {
        if (!effectiveRole) return;
        onDispatch(task.id, {
          worker_id: effectiveRole,
          target_files: files
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean),
        });
        setMode(null);
      };

      const submitReject = () => {
        if (!feedback.trim()) return;
        onReject(task.id, feedback.trim());
        setMode(null);
        setFeedback('');
      };

      return h(
        'div',
        { className: 'ab-card' },
        h('div', { className: 'ab-card-title' }, task.title),
        h(
          'div',
          { className: 'ab-card-meta' },
          h('span', { className: 'ab-tag' }, task.id),
          h(
            'span',
            {
              className: `ab-tag${ownership.roleId && ownership.organizationId ? '' : ' gate-fail'}`,
              title: `角色 ${ownership.roleName || '未归属'} · ${ownership.roleId || '—'}`,
            },
            `角色 ${ownership.roleName || '未归属'}`,
          ),
          h(
            'span',
            {
              className: `ab-tag${ownership.roleId && ownership.organizationId ? '' : ' gate-fail'}`,
              title: `组织 ${ownership.organizationName || '未归属'} · ${ownership.organizationId || '—'}`,
            },
            `组织 ${ownership.organizationName || '未归属'}`,
          ),
          task.workerId ? h('span', { className: 'ab-tag' }, `@${task.workerId}`) : null,
          task.attempt ? h('span', { className: 'ab-tag' }, `attempt ${task.attempt}`) : null,
          gateTag(task),
          leaseTag(task),
          // v2.3.2（C2）：执行体标签区分「还在跑」与「已经结束」（原来一律同一个外观，
          // done/过期卡看起来仍在执行）。只改 className 与 title，不增删 DOM 节点，
          // 所以标签位置/尺寸恒不变（参考图里标签的几何）。
          task.workerSession
            ? h(
                'span',
                {
                  className: `ab-tag ${
                    task.status === 'work' || task.status === 'review' ? (task.leaseExpired ? 'quiet' : 'live') : 'quiet'
                  }`,
                  title: `会话 ${task.workerSession}${task.lease?.expiresAt ? ` · 租约至 ${task.lease.expiresAt}` : ''}`,
                },
                `执行体 ${String(task.workerSession).slice(-8)}`,
              )
            : null,
          // P0-2：连续申请失败的卡停在 queue 并标 spawn_blocked，人看一眼就知道是宿主坏了，而不是牌烂了。
          // v2.3.2（C2）：补 title，写清阻断发生的时间、宿主错误码与提示，标签本身文字不变。
          task.spawnBlocked
            ? h(
                'span',
                {
                  className: 'ab-tag bad',
                  title: [
                    task.spawnBlockedAt ? `阻断于 ${task.spawnBlockedAt}` : null,
                    task.workerSpawnError ? `错误 ${task.workerSpawnError}` : null,
                    task.workerSpawnNote ? String(task.workerSpawnNote) : null,
                  ]
                    .filter(Boolean)
                    .join(' · '),
                },
                `执行体阻断 ×${task.spawnFailCount ?? 0}`,
              )
            : null,
          task.leaseHeartbeatBy ? h('span', { className: 'ab-tag' }, `续租 ${task.leaseHeartbeatBy}`) : null,
        ),
        task.workerSpawnError
          ? h('div', { className: 'ab-feedback' }, `执行体申请失败：${task.workerSpawnError}${task.workerAssignError ? ` · 派活 ${task.workerAssignError}` : ''}`)
          : null,
        task.mandate?.scoped ? h('div', { className: 'ab-art' }, `授权范围 ${task.mandate.scope.join(', ')}`) : null,
        task.artifact ? h('div', { className: 'ab-art' }, task.artifact.ref) : null,
        task.artifact && task.artifact.summary ? h('div', { className: 'ab-feedback' }, task.artifact.summary) : null,
        task.lastFeedback ? h('div', { className: 'ab-feedback' }, `驳回意见：${task.lastFeedback}`) : null,
        // v2.8.0：长文本给一个「展开全文」，否则面板上只看得到「…[截断 31 字]」。
        longText
          ? h(
              'div',
              { className: 'ab-actions' },
              h(
                'button',
                { className: 'ab-btn mini', disabled: fullTextBusy, onClick: toggleFullText },
                fullTextBusy ? '加载中…' : fullText ? '收起全文' : '展开全文',
              ),
              fullTextError ? h('span', { className: 'ab-card-meta' }, `读取失败：${fullTextError}`) : null,
            )
          : null,
        fullText
          ? h(
              'div',
              { className: 'ab-check' },
              fullText.artifactSummary
                ? h('div', { className: 'ab-check-line' }, `工件摘要全文：${fullText.artifactSummary}`)
                : null,
              fullText.lastFeedback
                ? h('div', { className: 'ab-check-line' }, `驳回意见全文：${fullText.lastFeedback}`)
                : null,
              fullText.workerSpawnNote
                ? h('div', { className: 'ab-check-line' }, `执行体提示：${fullText.workerSpawnNote}`)
                : null,
            )
          : null,
        task.autoDispatchError
          ? h('div', { className: 'ab-feedback' }, `自动派发失败：${task.autoDispatchError}${task.autoDispatchNote ? ` · ${task.autoDispatchNote}` : ''}`)
          : null,
        task.targetFiles?.length ? h('div', { className: 'ab-art' }, `锁定 ${task.targetFiles.join(', ')}`) : null,

        mode === 'dispatch'
          ? h(
              'div',
              { className: 'ab-card' },
              h(
                'select',
                {
                  className: 'ab-input',
                  'aria-label': '选择部门',
                  value: effectiveDept,
                  onChange: (event) => {
                    const nextDept = event.target.value;
                    setDepartmentId(nextDept);
                    setRoleId(assignableRoles.find((role) => role.departmentId === nextDept)?.id ?? '');
                  },
                },
                ...departments.map((item) => h('option', { key: item.id, value: item.id }, item.name || item.id)),
              ),
              h(
                'select',
                {
                  className: 'ab-input',
                  'aria-label': '选择角色',
                  value: effectiveRole,
                  onChange: (event) => setRoleId(event.target.value),
                },
                ...rolesInDept.map((role) => h('option', { key: role.id, value: role.id }, `${role.name || role.id}（${role.id}）`)),
              ),
              h('input', {
                className: 'ab-input',
                placeholder: 'target_files，逗号分隔，如 src/hero.jsx',
                value: files,
                onChange: (event) => setFiles(event.target.value),
              }),
              h(
                'div',
                { className: 'ab-actions' },
                h('button', { className: 'ab-btn solid-primary mini', disabled: busy || !effectiveRole, onClick: submitDispatch }, '派发'),
                h('button', { className: 'ab-btn mini', onClick: () => setMode(null) }, '取消'),
              ),
            )
          : null,

        mode === 'reject'
          ? h(
              'div',
              { className: 'ab-card' },
              h('textarea', {
                className: 'ab-area',
                placeholder: '打回原因 / 具体修改意见（必填，Worker 会据此重做）',
                value: feedback,
                onChange: (event) => setFeedback(event.target.value),
              }),
              h(
                'div',
                { className: 'ab-actions' },
                h('button', { className: 'ab-btn danger mini', disabled: busy || !feedback.trim(), onClick: submitReject }, '确认打回'),
                h('button', { className: 'ab-btn mini', onClick: () => setMode(null) }, '取消'),
              ),
            )
          : null,

        h(
          'div',
          { className: 'ab-actions' },
          // v1.8.0：派发默认自动（识别类型 → 派给对应部门），所以 queue 里正常不该久留。
          // 还停在这里只有两种可能：自动派发被关掉，或者自动派发失败了 ——
          // 后者要把原因写在卡上，并给一个「重新派发」，否则用户只会看到卡不动。
          task.status === 'queue'
            ? h(
                'span',
                { className: 'ab-card-meta' },
                task.spawnBlocked
                  ? `执行体连续失败 ${task.spawnFailCount ?? 0} 次，已停止自动重派${task.workerSpawnNote ? ` · ${task.workerSpawnNote}` : ''}`
                  : task.retryNotBefore
                    ? `退避中（${timeOf(task.retryNotBefore)} 后再试）`
                    : task.autoDispatchError ? '自动派发失败' : '自动派发中…',
              )
            : null,
          task.status === 'queue'
            ? h(
                'button',
                { className: 'ab-btn mini', onClick: () => setMode('dispatch') },
                task.autoDispatchError || task.spawnBlocked ? '重新派发' : '手动派发',
              )
            : null,
          // P0-2(d)：阻断卡的人工解除入口——宿主修好后不必去命令行，点一下强制重派。
          task.status === 'queue' && task.spawnBlocked
            ? h(
                'button',
                { className: 'ab-btn ok mini', disabled: busy, onClick: () => onDispatch(task.id, { force: true }) },
                '强制重派',
              )
            : null,
          task.status === 'work' || task.status === 'review'
            ? h(
                'button',
                {
                  className: 'ab-btn mini',
                  // v2.8.0：没有执行体的卡续的是谁的租约？2.7.x 照样能点，结果是把一张
                  // 没人干的卡的租约无限延长，巡查也就不再报它。
                  disabled: busy || !onHeartbeat || !task.workerSession,
                  title: task.workerSession ? '告诉看板这张卡还在干' : '这张卡没有执行体，续租没有意义；先让 sweep 收回去重派',
                  onClick: () => onHeartbeat(task.id),
                },
                '续租',
              )
            : null,
          // v2.8.0：不再无条件写「Worker 作业中…」——2.7.x 对「执行体没开出来」的卡也这么写，
          // 人看板上 21 张「执行中」其实大半没有会话在干。现在按证据分三种说法。
          task.status === 'work'
            ? h(
                'span',
                { className: 'ab-card-meta' },
                task.workerSession
                  ? task.leaseExpired
                    ? '租约已过期，等待上游处置'
                    : 'Worker 作业中…'
                  : task.workerSpawnError
                    ? `无执行体（${task.workerSpawnError}），等待 sweep 收回重派`
                    : '无执行体，等待派发',
              )
            : null,
          task.status === 'review'
            ? h('button', { className: 'ab-btn ok mini', disabled: busy, onClick: () => onApprove(task.id) }, '通过')
            : null,
          task.status === 'review' ? h('button', { className: 'ab-btn danger mini', onClick: () => setMode('reject') }, '打回重做') : null,
          task.status === 'work' || task.status === 'review'
            ? h('button', { className: 'ab-btn mini', disabled: checkBusy, onClick: runCheck }, checkBusy ? '自查中…' : '自查')
            : null,
          task.status !== 'done' && task.status !== 'cancelled'
            ? h('button', { className: 'ab-btn mini', disabled: busy, onClick: () => onCancel(task.id) }, '取消')
            : null,
        ),

        check
          ? h(
              'div',
              { className: 'ab-check' },
              check.error
                ? h('div', { className: 'ab-check-line bad' }, `自查失败：${check.error}`)
                : h(
                    'div',
                    null,
                    h(
                      'div',
                      { className: `ab-check-head ${check.passed ? 'ok' : 'bad'}` },
                      `${check.verdict}（${check.okCount}/${check.total}）`,
                    ),
                    ...(check.items || []).map((item) =>
                      h(
                        'div',
                        { className: `ab-check-line ${item.ok ? 'ok' : item.required ? 'bad' : 'warn'}`, key: item.key },
                        `${item.ok ? '✔' : item.required ? '✖' : '!'} ${item.label}${item.detail ? `：${item.detail}` : ''}`,
                      ),
                    ),
                  ),
            )
          : null,
      );
    }

    /** 已完成泳道里的矮条：默认 44–48px，一行摘要；点开才显示完整卡。 */
    function DoneTask({ task, roster, busy, onDispatch, onApprove, onReject, onCancel, onHeartbeat }) {
      const [open, setOpen] = React.useState(false);
      // v2.9.0：终态卡在轮询载荷里是瘦身行（只有列表字段），展开时按需取整张卡。
      const [detail, setDetail] = React.useState(null);
      const [detailError, setDetailError] = React.useState(null);
      const ownership = ownershipOf(task, roster);
      const toggle = () => {
        const next = !open;
        setOpen(next);
        if (!next || !task.slim || detail) return;
        fetch(`${API}/task?task_id=${encodeURIComponent(task.id)}`)
          .then((response) => readJson(response))
          .then((payload) => {
            if (payload?.ok === false) throw new Error(payload?.error || payload?.code || '读取失败');
            setDetail(payload?.task ?? null);
          })
          .catch((error) => setDetailError(String(error?.message || error)));
      };
      return h(
        'div',
        { className: 'ab-done-item' },
        h(
          'button',
          {
            type: 'button',
            className: 'ab-done-row',
            'aria-expanded': open,
            onClick: toggle,
          },
          h('span', null, open ? '▾' : '▸'),
          h('span', { className: 'ab-done-title' }, `${task.id} · ${task.title}`),
          h('span', { className: 'ab-done-meta' }, `${ownership.roleName || task.roleName || task.workerName || task.workerId || '未归属'}${ownership.organizationName ? ` · ${ownership.organizationName}` : ''}`),
        ),
        open
          ? h('div', { className: 'ab-done-detail' },
              detailError ? h('div', { className: 'ab-err' }, detailError) : null,
              detail
                ? h(Card, { task: detail, roster, busy, onDispatch, onApprove, onReject, onCancel, onHeartbeat })
                : h('div', { className: 'ab-sub' }, '读取卡片详情…'))
          : null,
      );
    }

    function Panel() {
      const [board, setBoard] = React.useState(null);
      const [logs, setLogs] = React.useState([]);
      const [error, setError] = React.useState(null);
      const [notice, setNotice] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const [project, setProject] = React.useState('');
      const [view, setView] = React.useState('arch');
      const [requests, setRequests] = React.useState([]);
      const [roster, setRoster] = React.useState(null);
      const [showRequests, setShowRequests] = React.useState(true);
      const [pasteOpen, setPasteOpen] = React.useState(false);
      const [draftText, setDraftText] = React.useState('');
      const [activeRole, setActiveRole] = React.useState('');
      const [roleData, setRoleData] = React.useState(null);
      // v2.0.0 巡查：只在「巡查」页拉，且不在 500ms 轮询里重复扫
      const [watch, setWatch] = React.useState(null);
      // P0-1 的可见面：执行层到底能不能开执行体，由服务端如实汇报
      // （inject 缺失 / 服务未加载 / spawnWorkers 关闭），不再让看板假装派发成功。
      const [executor, setExecutor] = React.useState(null);
      const [rulesDraft, setRulesDraft] = React.useState('');
      const [staleDraft, setStaleDraft] = React.useState('');
      // v2.3.0 架构页（序号 18-21 只能追加，不能插到前面：假 React 按调用序号存 state）。
      // 架构是只读快照，切到该页时拉一次，不进 500ms 轮询。
      const [arch, setArch] = React.useState(null);
      const [archError, setArchError] = React.useState('');
      const [collapsed, setCollapsed] = React.useState([]);
      const [zoom, setZoom] = React.useState(1);
      // v2.3.2（C2）：轮询失败时保留上一份好数据，并在标题里如实标注「数据已过期」。
      // 注意必须追加在状态块末尾——假 React 按调用序号存 state，插在中间会整体错位。
      const [stale, setStale] = React.useState(null);
      // 待自查 / 巡查的上游管理者监督单（切到组织、巡查页时拉取）。
      // 必须追加在状态块末尾：测试假 React 按调用序号存 state，插在中间会整体错位。
      const [oversight, setOversight] = React.useState(null);
      const [doneOpen, setDoneOpen] = React.useState(false);
      const [deptDraft, setDeptDraft] = React.useState('');
      // v2.9.3 架构页选中节点（详情卡用）。同样只能追加在末尾。
      const [archPick, setArchPick] = React.useState('');
      // view / activeRole 放进 ref，refresh 才能读到最新值又不重建成新的 useCallback
      // （每次重建都会重置轮询计时器，切换标签时会出现一次空档）。
      // v2.3.0 起默认页是「架构」，ref 的初值必须跟着改，否则首轮 refresh 仍以为在看板页。
      const viewRef = React.useRef('arch');
      const activeRoleRef = React.useRef('');
      // v2.3.2（C2）：上一轮成功的时刻、是否有请求在飞、上一份快照（用于「没变就不 setState」）。
      const lastOkRef = React.useRef(0);
      const inflightRef = React.useRef(false);
      const snapRef = React.useRef({ board: null, logs: [], requests: [], roster: null, executor: null });
      const sameJson = React.useCallback((left, right) => {
        try {
          return JSON.stringify(left) === JSON.stringify(right);
        } catch {
          return false;
        }
      }, []);

      const call = React.useCallback(async (path, options) => {
        const response = await fetch(path, options);
        const payload = await readJson(response).catch(() => null);
        if (!response.ok || payload?.ok === false) {
          const message = [payload?.code, payload?.error].filter(Boolean).join(' · ') || `HTTP ${response.status}`;
          throw new Error(message);
        }
        return payload;
      }, []);

      /**
       * v2.3.2（C4 · 文档方案 4）：一轮只打一个 `/api/poll`。
       *
       * 原来每 500ms 并发 5 个接口（board/logs/requests/roster/executor），服务端
       * 为此要整读 board 9 次、roster 7 次、requests 8 次。聚合后公共的那份板子只读一次，
       * 往返也只剩一个。304 由服务端的轻量指纹判定，命中就直接返回 null（什么都没变）。
       */
      const fetchPoll = React.useCallback(async (suffix) => {
        const url = `${API}/poll${suffix}`;
        const known = etags.current.get(url);
        const response = await fetch(url, known ? { headers: { 'if-none-match': known } } : undefined);
        if (response.status === 304) return null;
        const tag = response.headers.get('etag');
        if (tag) etags.current.set(url, tag);
        else etags.current.delete(url);
        const payload = await readJson(response).catch(() => null);
        if (!response.ok || payload?.ok === false) {
          const error = new Error([payload?.code, payload?.error].filter(Boolean).join(' · ') || `HTTP ${response.status}`);
          error.status = response.status;
          throw error;
        }
        return payload;
      }, []);

      /** 老宿主上还没有 /api/poll 时退回 5 请求；只降级一次，之后不再试。 */
      const pollUnsupportedRef = React.useRef(false);

      // P1-4：board 是最大的响应，服务端已经会发弱 ETag。这里按 URL 记住 etag，
      // 命中 304 就跳过 setBoard——500ms 一轮的轮询不该把 345KB 的板子重画一遍。
      const etags = React.useRef(new Map());
      const fetchBoard = React.useCallback(async (suffix) => {
        const url = `${API}/board${suffix}`;
        const known = etags.current.get(url);
        const response = await fetch(url, known ? { headers: { 'if-none-match': known } } : undefined);
        if (response.status === 304) return null;
        const tag = response.headers.get('etag');
        if (tag) etags.current.set(url, tag);
        else etags.current.delete(url);
        const payload = await readJson(response).catch(() => null);
        if (!response.ok || payload?.ok === false) {
          const message = [payload?.code, payload?.error].filter(Boolean).join(' · ') || `HTTP ${response.status}`;
          throw new Error(message);
        }
        return payload;
      }, []);

      const post = React.useCallback(
        (path, body) => call(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
        [call],
      );

      React.useEffect(() => {
        viewRef.current = view;
      }, [view]);

      React.useEffect(() => {
        activeRoleRef.current = activeRole;
        // 换角色先清空面板：不清就会在下一份数据回来之前继续显示上一个角色的工作状态。
        setRoleData(null);
      }, [activeRole]);

      /** 拉某个角色的工作面板（只读接口，不会改卡）。 */
      const loadRole = React.useCallback(
        async (roleId) => {
          if (!roleId) {
            setRoleData(null);
            return;
          }
          try {
            const payload = await call(`${API}/role?role=${encodeURIComponent(roleId)}&limit=80`);
            setRoleData(payload);
          } catch (cause) {
            setRoleData(null);
            setError(String(cause?.message || cause));
          }
        },
        [call],
      );

      /** 拉巡查报告 + 当前规则（只读；写规则走 saveRules）。 */
      const loadWatch = React.useCallback(async () => {
        try {
          const [payload, oversightPayload] = await Promise.all([
            call(`${API}/watchdog`),
            call(`${API}/oversight`).catch(() => null),
          ]);
          setWatch(payload);
          if (oversightPayload) setOversight(oversightPayload);
          setRulesDraft((prev) => (prev === '' ? String(payload?.rules?.routerPromptExtra ?? '') : prev));
          setStaleDraft((prev) => (prev === '' ? String(payload?.rules?.staleMinutes ?? '') : prev));
        } catch (cause) {
          setWatch(null);
          setError(String(cause?.message || cause));
        }
      }, [call]);

      /** 拉监督单列表 + 管理者宿主状态（只读）。 */
      const loadOversight = React.useCallback(async () => {
        try {
          const payload = await call(`${API}/oversight`);
          setOversight(payload);
        } catch (cause) {
          setOversight(null);
          setError(String(cause?.message || cause));
        }
      }, [call]);

      /** 拉架构树（只读；切到「架构」页才拉，不进 500ms 轮询）。 */
      const loadArch = React.useCallback(async () => {
        try {
          const payload = await call(`${API}/architecture`);
          setArch(payload);
          setArchError('');
          // 换树后旧的选中 id 可能已经不存在，直接回到根，详情区不会空着。
          setArchPick(String(payload?.tree?.id ?? ''));
        } catch (cause) {
          setArch(null);
          setArchError(String(cause?.message || cause));
        }
      }, [call]);

      const saveRules = React.useCallback(async () => {
        setBusy(true);
        try {
          const body = { router_prompt_extra: rulesDraft };
          const stale = Number(staleDraft);
          if (Number.isFinite(stale) && stale > 0) body.stale_minutes = stale;
          const payload = await post(`${API}/watchdog`, body);
          setWatch(payload);
          setNotice('巡查规则已更新');
          setTimeout(() => setNotice(null), 2600);
        } catch (cause) {
          setError(String(cause?.message || cause));
        } finally {
          setBusy(false);
        }
      }, [post, rulesDraft, staleDraft]);

      /**
       * 一轮快照。v2.3.2（C2）重写了失败与残留语义：
       *  - 失败不再清空数据，而是把上一份好快照留在屏上并打「数据已过期」标记；
       *  - 执行层一旦拿不到（null），必须把旧值清成 null，否则「执行层不可用」永远挂在屏幕上；
       *  - 内容没变就不 setState，500ms 的轮询才不至于每拍把整棵树重画一遍；
       *  - 上一轮还没回来就丢帧（不排队），后台标签页直接跳过。
       */
      const refresh = React.useCallback(async () => {
        if (inflightRef.current) return;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        inflightRef.current = true;
        try {
          const suffix = project ? `?project=${encodeURIComponent(project)}` : '';
          let nextBoard = null;
          let logs = snapRef.current.logs;
          let requests = snapRef.current.requests;
          let nextRoster = snapRef.current.roster;
          let nextExecutor = snapRef.current.executor;
          let gotFresh = false;
          let poll = null;
          if (!pollUnsupportedRef.current) {
            try {
              poll = await fetchPoll(`${suffix}${suffix ? '&' : '?'}logLimit=120`);
            } catch (cause) {
              // 聚合路由不存在（老宿主/路由没装上）：退回 5 请求，只这一次。
              pollUnsupportedRef.current = true;
              poll = undefined;
              // 继续走下面的降级分支，不把这一拍当失败。
              if (typeof console !== 'undefined') console.debug?.('butler: /api/poll unavailable，回退 5 请求', cause?.message ?? cause);
            }
          }

          if (poll) {
            gotFresh = true;
            nextBoard = poll.board ?? null;
            logs = poll.logs?.entries ?? [];
            requests = poll.requests?.requests ?? [];
            nextRoster = poll.roster ?? null;
            nextExecutor = poll.executor ?? null;
            // 子块失败（服务端 per-block try/catch）时该块是 null：保持上一份，并在
            // 状态里留一句，免得「某一栏悄悄不更新」被当成没变化。
            if (poll.blockErrors) {
              snapRef.current = { ...snapRef.current, blockErrors: poll.blockErrors };
            }
          } else if (pollUnsupportedRef.current) {
            // 降级路径：5 个接口各打一次（老行为，保证功能不因聚合路由缺失而消失）。
            const [b, l, r, ro, ex] = await Promise.all([
              fetchBoard(suffix),
              call(`${API}/logs?limit=120${project ? `&project=${encodeURIComponent(project)}` : ''}`),
              call(`${API}/requests?status=open`),
              call(`${API}/roster`),
              call(`${API}/executor`).catch(() => null),
            ]);
            gotFresh = true;
            nextBoard = b;
            logs = l?.entries ?? [];
            requests = r?.requests ?? [];
            nextRoster = ro;
            nextExecutor = ex;
          }

          if (gotFresh) {
            // 304（poll === null）时什么都没变：沿用上一份，别触发重渲染。
            if (nextBoard) setBoard(nextBoard);
            if (!sameJson(logs, snapRef.current.logs)) setLogs(logs);
            if (!sameJson(requests, snapRef.current.requests)) setRequests(requests);
            if (!sameJson(nextRoster, snapRef.current.roster)) setRoster(nextRoster);
            // 这里必须无条件 set：拿到 null 就是 null，旧值不能留。
            if (!sameJson(nextExecutor, snapRef.current.executor)) setExecutor(nextExecutor);
            snapRef.current = {
              board: nextBoard ?? snapRef.current.board,
              logs,
              requests,
              roster: nextRoster,
              executor: nextExecutor,
            };
          }
          lastOkRef.current = Date.now();
          setStale(null);
          setError(null);
          // 只在「角色」页才拉面板：这是会读旁路日志与时间线的重查询，
          // 收件箱页每 500ms 拉一次纯属浪费。
          const wanted = activeRoleRef.current || nextRoster?.roles?.[0]?.id || '';
          if (viewRef.current === 'role' && wanted) {
            if (!activeRoleRef.current) {
              activeRoleRef.current = wanted;
              setActiveRole(wanted);
            }
            await loadRole(wanted);
          }
          // 巡查同理：它要读 journal + 全部卡，别在别的页白跑。
          if (viewRef.current === 'watch') await loadWatch();
        } catch (cause) {
          // 保留上一份快照，只标「过期」：屏上写「上次成功 hh:mm:ss」，比清空更好判断。
          const since = lastOkRef.current || null;
          setStale({ since, error: String(cause?.message || cause) });
          // 首屏就失败（从来没成功过）才走红条，否则红条会随每次抖动闪一下。
          if (!since) setError(String(cause?.message || cause));
        } finally {
          inflightRef.current = false;
        }
      }, [call, project, loadRole, loadWatch, fetchBoard, fetchPoll, sameJson]);

      React.useEffect(() => {
        refresh();
        const timer = setInterval(refresh, POLL_MS);
        // 后台标签页不轮询；切回来立刻补一拍（不然要等满一个周期才更新）。
        const onVisible = () => {
          if (typeof document === 'undefined') return;
          if (document.visibilityState === 'visible') refresh();
        };
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
        return () => {
          clearInterval(timer);
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
        };
      }, [refresh]);

      // 架构页：被选中且还没有数据/没有报过错时才拉；成功一次后不再重复请求。
      React.useEffect(() => {
        if (view === 'arch' && !arch && !archError) loadArch();
      }, [view, arch, archError, loadArch]);

      const guard = React.useCallback(
        async (label, action) => {
          setBusy(true);
          try {
            const message = await action();
            setNotice(typeof message === 'string' && message ? message : `${label} 已提交`);
            setTimeout(() => setNotice(null), 2600);
            await refresh();
            return true;
          } catch (cause) {
            setError(String(cause?.message || cause));
            return false;
          } finally {
            setBusy(false);
          }
        },
        [refresh],
      );

      const onDispatch = React.useCallback(
        (taskId, body) => guard(`派发 ${taskId}`, () => post(`${API}/dispatch`, { task_id: taskId, ...body })),
        [guard, post],
      );
      const onApprove = React.useCallback(
        (taskId) => guard(`通过 ${taskId}`, async () => {
          await post(`${API}/review`, { task_id: taskId, status: 'approve' });
          // r-708 #4：通过后回到「已完成」。清掉先前手动展开的状态，
          // 这样「完成即收起」勾选时新通过的卡一定落回收起的矮条里；
          // 开关关闭时 autoCollapse=false，这里不影响完整留档展示。
          setDoneOpen(false);
          return `已通过 ${taskId}，卡片进入「已完成」`;
        }),
        [guard, post],
      );
      const onReject = React.useCallback(
        (taskId, feedback) => guard(`打回 ${taskId}`, () => post(`${API}/review`, { task_id: taskId, status: 'reject', feedback })),
        [guard, post],
      );
      const onIngest = React.useCallback(
        (requestId, sessionId) =>
          guard(`拆解 ${requestId}`, async () => {
            const payload = await post(`${API}/ingest`, {
              request_id: requestId,
              project_id: project || undefined,
              // 需求属于哪个会话，卡片就绑哪个会话：派发时优先派回那条线。
              session_id: sessionId || undefined,
              auto_dispatch: true,
            });
            const dispatched = (payload?.dispatched ?? []).filter((item) => item.ok).length;
            const viaSession = (payload?.dispatched ?? []).filter((item) => item.ok && item.target === 'session').length;
            setNotice(
              `已拆解 ${requestId} → 建卡 ${payload?.count ?? 0} 张，已派发 ${dispatched} 张`
              + (viaSession > 0 ? `（其中 ${viaSession} 张派回原会话）` : ''),
            );
          }),
        [guard, post, project],
      );
      const onIgnore = React.useCallback(
        (requestId) => guard(`忽略 ${requestId}`, () => post(`${API}/ignore`, { request_id: requestId, reason: '界面忽略' })),
        [guard, post],
      );

      const projects = board?.projects ?? [];
      const current = projects.find((item) => item.id === (project || item.id)) ?? projects[0] ?? null;
      const stats = current?.stats ?? { queue: 0, work: 0, review: 0, done: 0, cancelled: 0 };

      const grouped = React.useMemo(() => {
        const map = new Map();
        for (const entry of logs) {
          // 需求派回原会话时 workerId 是 session id，一长串 uuid 会把列头撑爆。
          const raw = entry.workerId || 'router';
          const who = raw.length > 20 ? `会话 ${raw.slice(-6)}` : raw;
          if (!map.has(who)) map.set(who, []);
          map.get(who).push(entry);
        }
        return [...map.entries()].map(([who, entries]) => [who, collapseRuns(entries)]);
      }, [logs]);

      // 兜底：手动粘贴一条需求，仍走同一条 analyze → ingest 流水线。
      // 跨会话挖掘：新会话里收件箱是空的，但项目往往还有没接的活。
      // 这个按钮直接读 DSH 的会话存档，把用户真提过的需求搬进收件箱。
      // r-708 #4「留档开关」：POST 返回的就是落盘后的设置。先按服务端返回值更新
      // board.settings，再收起/展开——不把界面反馈押在下一拍轮询上；
      // guard 随后仍会 refresh()，刷新、重新进入页面后以服务端 settings 为准。
      const onToggleAutoClose = (next) =>
        guard(next ? '开启完成即收起' : '关闭完成即收起（完整展示已完成）', async () => {
          const payload = await post(`${API}/settings`, { auto_cancel_on_done: Boolean(next) });
          const enabled = payload?.autoCancelOnDone ?? payload?.settings?.autoCancelOnDone ?? Boolean(next);
          setBoard((prev) => (prev ? { ...prev, settings: { ...(prev.settings ?? {}), autoCancelOnDone: enabled } } : prev));
          // 勾选时立刻折叠（包括之前手动展开过的「已完成」）；取消勾选时保持展开留档。
          if (enabled) setDoneOpen(false);
          return enabled
            ? '已开启完成即收起：通过后的卡片折叠在「已完成」矮条'
            : '已关闭完成即收起：已完成卡片完整展示并留档';
        });
      // v1.7.0：需求进箱后要不要立刻拆卡派角色。默认开——用户的原话是
      // 「就算收集了也没有自动拆解派发发给那五个角色」，那就不该再让人点一次。
      const onToggleAutoIngest = (next) =>
        guard(next ? '开启自动拆解派发' : '关闭自动拆解派发', async () => {
          // post() 不会自动补 API 前缀；旧代码打 /settings 到了宿主根路径，点了没反应。
          const payload = await post(`${API}/settings`, { auto_ingest: Boolean(next) });
          const enabled = payload?.autoIngest ?? payload?.settings?.autoIngest ?? Boolean(next);
          return enabled
            ? '自动拆解派发已开启：后台巡查会处理积压需求'
            : '自动拆解派发已关闭：后台巡查暂停拆卡派发与清理';
        });
      const onToggleAutoDeletePending = (next) =>
        guard(next ? '开启自动删除待处理信件' : '关闭自动删除待处理信件', async () => {
          const payload = await post(`${API}/settings`, { auto_delete_pending_requests: Boolean(next) });
          const enabled = payload?.autoDeletePendingRequests
            ?? payload?.settings?.autoDeletePendingRequests
            ?? Boolean(next);
          return enabled
            ? '自动删除待处理信件已开启：后台按既有规则清理'
            : '自动删除待处理信件已关闭：待处理信件保留，不再自动删除';
        });

      const onScan = () =>
        guard('扫描历史会话', async () => {
          const payload = await post(`${API}/scan`, { max_sessions: 8, limit: 12, persist: true });
          setNotice(
            `扫描 ${payload?.scanned ?? 0} 个会话 → 候选 ${payload?.candidates ?? 0} 条，新入箱 ${payload?.added ?? 0} 条`,
          );
        });

      const submitPaste = () => {
        const text = draftText.trim();
        if (text.length < 8) return;
        guard('粘贴需求', async () => {
          await post(`${API}/capture`, { text });
          setDraftText('');
          setPasteOpen(false);
        });
      };

      const openCount = board?.requests?.count ?? requests.length;

      const requestsNode =
        openCount > 0
          ? h(
              'div',
              { className: 'ab-panel', style: { paddingBottom: '0', flex: '0 0 auto' } },
              h(
                'div',
                { className: 'ab-head', style: { padding: '0 0 8px', border: 'none' } },
                h('span', { className: 'ab-logs-title' }, '需求收件箱（自动侦测）'),
                h('span', { className: 'ab-sub' }, `待拆解 ${openCount} 条 · 来自你的对话与历史会话`),
                h(
                  'button',
                  { className: 'ab-btn mini', style: { marginLeft: 'auto' }, onClick: () => setShowRequests((v) => !v) },
                  showRequests ? '收起' : '展开',
                ),
              ),
              showRequests
                ? requests.slice(0, 6).map((row) =>
                    h(
                      'div',
                      { className: 'ab-req', key: row.id },
                      h(
                        'div',
                        { className: 'ab-req-head' },
                        h('span', { className: 'ab-req-id' }, row.id),
                        h('span', { className: 'ab-tag' }, kindLabelOf(row.kind)),
                        h('span', { className: 'ab-sub' }, `${row.chars} 字`),
                        // 什么时候提的：早上 / 中午 / 晚上——收件箱本来就是给人看的时间线
                        h('span', { className: 'ab-tag quiet' }, row.timeLabel ?? '—'),
                        // 这条是不是「已经在做的事」：会话还在推进时打一枚进行中标签。
                        // 用户原话「没有收集已经在工作的需求任务」——光收不标，人分不清
                        // 哪条是待开工、哪条是半路接过来的。
                        row.inProgress
                          ? h('span', { className: 'ab-tag live' }, '进行中')
                          : null,
                        // 哪个会话提的：当前会话最要紧（用户正在这件事上）
                        h(
                          'span',
                          { className: `ab-tag${row.isCurrentSession ? ' live' : ' quiet'}` },
                          row.isCurrentSession
                            ? '当前会话'
                            : row.source === 'manual'
                              ? '手动粘贴'
                              : row.sessionTitle
                                ? `会话《${String(row.sessionTitle).slice(0, 12)}》`
                                : row.sessionId
                                  ? `会话 ${String(row.sessionId).slice(0, 8)}`
                                  : '本次对话',
                        ),
                        row.suggestedRole ? h('span', { className: 'ab-tag' }, `建议 ${row.suggestedRole}`) : null,
                        h(
                          'span',
                          { className: 'ab-actions', style: { marginLeft: 'auto' } },
                          h(
                            'button',
                            // 早先这里用 solid-primary（品牌底色 + bg-base 文字）。在深色主题下
                            // 两者可能撞成同一层蓝，按钮看着像空的。改成「品牌色描边」这种已
                            // 在多处验证可见的样式，文字用常规 label 色。
                            { className: 'ab-btn primary mini', disabled: busy, onClick: () => onIngest(row.id, row.sessionId) },
                            '拆解并派发',
                          ),
                          h('button', { className: 'ab-btn mini', disabled: busy, onClick: () => onIgnore(row.id) }, '忽略'),
                        ),
                      ),
                      h('div', { className: 'ab-req-text' }, row.text),
                      row.acceptance ? h('div', { className: 'ab-req-crit' }, row.acceptance) : null,
                    ),
                  )
                : null,
            )
          : null;

      // ------------------------------------------------------------ 架构页（默认）
      const archLayout = layoutTree(arch?.tree ?? null, collapsed);
      const archVisible = archLayout.nodes.filter((entry) => entry.visible);
      const archCounts = archLayout.counts;
      // v2.9.3：stats 由 /api/architecture 在服务端算（treeStats 去重后数工具与路由），
      // 面板不再自己数 items——职责还给数据源，画布只负责画。
      const archStats = arch?.stats ?? null;
      const archTools = Number(archStats?.tools);
      const archRoutes = Number(archStats?.routes);
      const archStatText = Number.isFinite(archTools) && Number.isFinite(archRoutes)
        ? ` · 工具 ${archTools} · 路由 ${archRoutes}`
        : '';
      // 漂移检查：服务端数与画布数不一致时直接说出来，免得两边各说各的。
      const archDrift =
        archStats &&
        (archStats.modules !== archCounts.modules || archStats.features !== archCounts.features);
      const archTitleOf = new Map(archLayout.nodes.map((entry) => [entry.id, entry.node.title]));
      const archPicked =
        archVisible.find((entry) => entry.id === archPick) ??
        archLayout.nodes.find((entry) => entry.id === archPick) ??
        archLayout.nodes[0] ??
        null;
      const toggleCollapsed = (id) =>
        setCollapsed((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
      const zoomBy = (delta) =>
        setZoom((prev) => Math.min(1.6, Math.max(0.4, Math.round((prev + delta) * 10) / 10)));

      const archNode = !arch
        ? h(
            'div',
            { className: 'ab-panel ab-arch' },
            h(
              'div',
              { className: 'ab-arch-empty' },
              h('div', { className: 'ab-arch-empty-title' }, '架构图未加载'),
              h('div', { className: 'ab-arch-sub' }, archError || '宿主未提供 /api/architecture'),
              h('button', { className: 'ab-btn', disabled: Boolean(busy), onClick: loadArch }, '重新加载'),
            ),
          )
        : h(
            'div',
            { className: 'ab-panel ab-arch' },
            h(
              'div',
              { className: 'ab-arch-bar' },
              h('span', { className: 'ab-logs-title' }, '架构'),
              h(
                'span',
                { className: 'ab-sub' },
                `节点 ${archCounts.total} · 模块 ${archCounts.modules} · 功能项 ${archCounts.features}${archStatText}`,
              ),
              archDrift
                ? h(
                    'span',
                    { className: 'ab-tag gate-fail' },
                    `统计口径不一致：服务端 ${archStats.modules}/${archStats.features}，画布 ${archCounts.modules}/${archCounts.features}`,
                  )
                : null,
              h(
                'button',
                {
                  className: 'ab-btn mini',
                  disabled: Boolean(busy),
                  onClick: () => setCollapsed(archLayout.nodes.filter((entry) => entry.hasChildren).map((entry) => entry.id)),
                },
                '折叠全部',
              ),
              h('button', { className: 'ab-btn mini', disabled: Boolean(busy), onClick: () => setCollapsed([]) }, '展开全部'),
              h('button', { className: 'ab-btn mini', onClick: () => zoomBy(-0.1) }, '−'),
              h('span', { className: 'ab-arch-zoom' }, `${Math.round(zoom * 100)}%`),
              h('button', { className: 'ab-btn mini', onClick: () => zoomBy(0.1) }, '+'),
              h('button', { className: 'ab-btn mini', disabled: Boolean(busy), onClick: loadArch }, '刷新'),
              h(
                'div',
                { className: 'ab-arch-legend' },
                ...Object.keys(ARCH_STATUS).map((status) =>
                  h(
                    'span',
                    { className: 'ab-arch-legend-item', key: status },
                    h('i', { className: `ab-arch-dot ${status}` }),
                    ARCH_STATUS[status],
                  ),
                ),
              ),
            ),
            h(
              'div',
              { className: 'ab-arch-canvas' },
              h(
                'svg',
                {
                  className: 'ab-arch-svg',
                  viewBox: `0 0 ${Math.max(1, archLayout.width)} ${Math.max(1, archLayout.height)}`,
                  width: Math.max(1, Math.round(archLayout.width * zoom)),
                  height: Math.max(1, Math.round(archLayout.height * zoom)),
                  role: 'img',
                  'aria-label': 'dsh-Agent-Butler 架构思维脑图',
                },
                // 绘制顺序：父子分支 → 箭头 → 节点卡片；连线永远在卡片下面。
                ...archLayout.edges
                  .filter((edge) => edge.visible)
                  .map((edge, index) =>
                    h(
                      'g',
                      { key: `edge-${index}`, className: `ab-arch-branch ${edge.side}` },
                      h('path', { className: 'ab-arch-edge', d: edge.d }),
                      h('path', { className: 'ab-arch-arrow', d: edge.head }),
                    ),
                  ),
                ...archVisible.map((entry) => {
                  return h(
                    'g',
                    {
                      key: entry.id,
                      className: `ab-arch-node role-${entry.role}${entry.hasChildren ? ' has-children' : ''}${entry.collapsed ? ' collapsed' : ''}${archPicked?.id === entry.id ? ' selected' : ''}`,
                      'data-node-id': entry.id,
                      // v2.9.3：单击选中（下方详情卡跟着换），双击折叠/展开。
                      // 原来单击就折叠，选不中节点，note/items/deps 只能靠悬停看。
                      onClick: () => setArchPick(entry.id),
                      onDoubleClick: entry.hasChildren ? () => toggleCollapsed(entry.id) : undefined,
                    },
                    h('title', null, entry.hint),
                    h('rect', {
                      className: 'ab-arch-node-rect',
                      x: entry.x,
                      y: entry.y,
                      width: entry.w,
                      height: entry.h,
                      rx: entry.role === 'root' ? 12 : 9,
                    }),
                    h('rect', {
                      className: `ab-arch-pill ${entry.status}`,
                      x: entry.pill.x,
                      y: entry.pill.y,
                      width: entry.pill.w,
                      height: entry.pill.h,
                      rx: 9,
                    }),
                    ...entry.texts.map((text, index) => {
                      const className =
                        text.kind === 'title'
                          ? `ab-arch-node-title${entry.role === 'root' ? ' root' : ''}`
                          : text.kind === 'file'
                            ? 'ab-arch-node-file'
                            : `ab-arch-pill-text ${entry.status}`;
                      return h(
                        'text',
                        {
                          key: `${text.kind}-${index}`,
                          className,
                          x: text.x,
                          y: text.y,
                          fontSize: text.fontSize,
                          fontWeight: text.fontWeight,
                          textAnchor: text.anchor,
                        },
                        text.text,
                      );
                    }),
                    entry.collapsed && entry.more
                      ? h(
                          'text',
                          { className: 'ab-arch-pill-text', x: entry.x + entry.w - 8, y: entry.y + entry.h + 14, textAnchor: 'end', fontSize: 12 },
                          `+${entry.more}`,
                        )
                      : null,
                  );
                }),
              ),
            ),
            // v2.9.3 节点详情：数据全部来自同一棵树，不额外请求、不写任何文件。
            archPicked
              ? h(
                  'div',
                  { className: 'ab-arch-detail' },
                  h(
                    'div',
                    { className: 'ab-arch-detail-head' },
                    h('span', { className: `ab-arch-dot ${archPicked.status}` }),
                    h('span', { className: 'ab-arch-detail-title' }, archPicked.node.title ?? archPicked.id),
                    h('span', { className: 'ab-tag' }, archPicked.statusLabel),
                    h('span', { className: 'ab-arch-detail-file' }, archPicked.node.file ?? '—'),
                    h(
                      'span',
                      { className: 'ab-sub' },
                      `${archPicked.role === 'root' ? '根节点' : archPicked.node.kind === 'module' ? '模块' : '功能项'} · ${archPicked.id}`,
                    ),
                    archPicked.hasChildren
                      ? h(
                          'span',
                          { style: { marginLeft: 'auto', display: 'flex', gap: '6px' } },
                          h(
                            'button',
                            { className: 'ab-btn mini', onClick: () => toggleCollapsed(archPicked.id) },
                            archPicked.collapsed ? '展开此支' : '折叠此支',
                          ),
                        )
                      : null,
                  ),
                  archPicked.node.note
                    ? h('div', { className: 'ab-arch-detail-note' }, archPicked.node.note)
                    : null,
                  Array.isArray(archPicked.node.items) && archPicked.node.items.length
                    ? h(
                        'div',
                        { className: 'ab-arch-detail-col' },
                        h('span', { className: 'ab-arch-detail-key' }, '内含'),
                        h(
                          'ul',
                          { className: 'ab-arch-detail-list' },
                          ...archPicked.node.items.map((item) => h('li', { key: String(item) }, String(item))),
                        ),
                      )
                    : null,
                  Array.isArray(archPicked.node.deps) && archPicked.node.deps.length
                    ? h(
                        'div',
                        { className: 'ab-arch-detail-col' },
                        h('span', { className: 'ab-arch-detail-key' }, '依赖'),
                        h(
                          'ul',
                          { className: 'ab-arch-detail-list' },
                          ...archPicked.node.deps.map((dep, index) =>
                            h(
                              'li',
                              { key: `${dep?.to ?? index}` },
                              `${dep?.label ? `${dep.label} → ` : ''}${archTitleOf.get(dep?.to) ?? dep?.to ?? '未知'}`,
                            ),
                          ),
                        ),
                      )
                    : null,
                )
              : null,
            h(
              'p',
              { className: 'ab-sub' },
              `数据来自 ${API}/architecture（契约 ${arch.schema ?? '未知'} · 版本 ${arch.plugin?.version ?? '未知'}）：箭头由上级指向下级；单击节点看下方详情，双击有子项的节点折叠/展开。`,
            ),
          );

      const terminalOversight = ['resolved', 'closed', 'cancelled'];
      const oversightStatusLabel = {
        unassigned: '待派管理者',
        assigned: '管理者已接单',
        open: '待处理',
        escalated: '已升级',
        resolved: '已解决',
        closed: '已关闭',
        cancelled: '已取消',
        human: '待人工',
      };
      const oversightOrder = (order) => {
        const terminal = terminalOversight.includes(order.status);
        const who = order.assigneeName || order.assigneeRole || '未指派';
        const statusLabel = oversightStatusLabel[order.status] || order.status;
        // v2.9.4：指派失败的码要说人话——「工位已满」和「管理者会话没起来」是两件事，
        // 旧版一律写「指派失败 SPAWN_FAILED」，看着像插件坏了。
        const assignCode = order.managerError;
        const assignLabel = ASSIGN_ERROR_LABELS[assignCode] || `指派失败 ${assignCode}`;
        const assignWhy = order.capacityWait
          ? `宿主子会话名额已满（${clampText(order.managerDetail || 'active child limit reached', 90)}）：等空位后会自动重试，也可点「重试指派」立即再试。`
          : assignCode === 'NO_HOST'
            ? '宿主还没就绪（插件未拿到会话服务）：恢复后定时补派会自己重试。'
            : assignCode
              ? '由上游管理者/宿主的补派流程处理；Router 不直接回收或改派。'
              : '';
        const details = [
          assignWhy,
          order.managerSession ? `管理者会话：${order.managerSession}` : '',
          order.status === 'human' && order.assigneeRole && !assignCode
            ? '交人工：没人接得住这张单（或等人工裁决）。点「重试指派」可把它拉回派发队列。'
            : '',
        ].filter(Boolean);
        return h(
          'div',
          { key: order.id, className: 'ab-org-order', style: { padding: '10px', marginTop: '8px' } },
          h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
            h('strong', null, order.id),
            h('span', { className: 'ab-tag' }, order.kind === 'review' ? '待自查终审' : '巡查处置'),
            h('span', { className: 'ab-sub' }, `${order.taskId ?? order.workerId ?? ''} · 责任管理者：${who} · ${statusLabel}${order.status !== statusLabel ? `（${order.status}）` : ''}`),
            assignCode ? h('span', { className: order.capacityWait ? 'ab-tag' : 'ab-tag gate-fail' }, assignLabel) : null,
          ),
          details.length ? h('div', { className: order.capacityWait || assignCode === 'NO_HOST' ? 'ab-sub' : order.managerError ? 'ab-err' : 'ab-sub', style: { marginTop: '6px' } }, details.join(' · ')) : null,
          terminal ? null : h('div', { style: { display: 'flex', gap: '6px', marginTop: '8px', flexWrap: 'wrap' } },
            // v2.9.4：交人工但还有责任角色的单，能够一键拉回派发队列（不必转交或关掉）。
            order.status === 'human' && order.assigneeRole
              ? h('button', {
                className: 'ab-btn mini primary', disabled: Boolean(busy),
                onClick: () => guard('重试指派', async () => {
                  const out = await post(`${API}/oversight`, { action: 'retry', force: true });
                  await loadOversight();
                  const revived = Number(out?.revived ?? 0);
                  return `重试 ${out?.attempted ?? 0} 张（复活交人工 ${revived} 张，退避跳过 ${out?.skipped ?? 0} 张）`;
                }),
              }, '重试指派')
              : null,
            h('button', {
              className: 'ab-btn mini', disabled: Boolean(busy),
              onClick: () => guard('转交上级', async () => {
                await post(`${API}/oversight`, { action: 'escalate', order_id: order.id, reason: '人工从面板转交上级' });
                await loadOversight();
                return `监督单 ${order.id} 已转交上级`;
              }),
            }, '转交上级'),
            h('button', {
              className: 'ab-btn mini', disabled: Boolean(busy),
              onClick: () => {
                if (!window.confirm(`人工关闭监督单 ${order.id}？此操作只关闭监督单，不替管理者做业务终审。`)) return;
                guard('人工关闭监督单', async () => {
                  await post(`${API}/oversight`, { action: 'close', order_id: order.id, reason: '人工从面板关闭' });
                  await loadOversight();
                  return `监督单 ${order.id} 已人工关闭`;
                });
              },
            }, '人工关闭'),
          ),
        );
      };
      const orders = (oversight?.orders ?? []).filter((order) => !terminalOversight.includes(order.status));
      const waitingAssignment = orders.filter((order) => order.status === 'unassigned');
      const failedAssignment = orders.filter((order) => Boolean(order.managerError));
      // 码翻成人话再报数：CAPACITY_WAIT 与 SPAWN_FAILED 是两件事，不该混在一句「指派失败」里。
      const failedCodes = [...new Set(failedAssignment.map((order) => order.managerError).filter(Boolean))]
        .map((code) => ASSIGN_ERROR_LABELS[code] || code);
      const humanRevivable = orders.filter((order) => order.status === 'human' && order.assigneeRole);
      const oversightNode = h(
        'div',
        { className: 'ab-org-oversight', style: { marginTop: '12px' } },
        h('div', { className: 'ab-logs-head' },
          h('span', { className: 'ab-logs-title' }, '待自查与巡查处置单'),
          h('span', { className: 'ab-sub' }, `未结 ${orders.length} 张 · 由绑定的上游管理者处理`),
        ),
        h('div', { className: failedAssignment.length ? 'ab-err' : 'ab-sub', style: { marginTop: '6px' } },
          `待管理者接单 ${waitingAssignment.length} 张 · 待人工 ${humanRevivable.length} 张可重试 · 最近指派失败 ${failedAssignment.length} 张${failedCodes.length ? `（${failedCodes.join(' / ')}）` : ''}`,
        ),
        h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', margin: '8px 0' } },
          h('button', { className: 'ab-btn mini', disabled: Boolean(busy), onClick: () => loadOversight() }, '刷新监督单'),
          h('button', { className: 'ab-btn mini', disabled: Boolean(busy), onClick: () => guard('立即巡查', async () => {
            const out = await post(`${API}/oversight`, { action: 'sweep' });
            await loadOversight();
            return `巡查完成：发现 ${out?.count ?? 0} 项，新建监督单 ${out?.created?.length ?? 0} 张`;
          }) }, '立即巡查'),
          h('button', { className: 'ab-btn mini', disabled: Boolean(busy), onClick: () => guard('重试指派管理者', async () => {
            const out = await post(`${API}/oversight`, { action: 'retry', force: true });
            await loadOversight();
            const skipped = out?.skipped ?? 0;
            const revived = Number(out?.revived ?? 0);
            return `已尝试 ${out?.attempted ?? 0} 张，成功 ${out?.results?.filter((r) => r.ok)?.length ?? 0} 张${revived ? `，复活交人工 ${revived} 张` : ''}${skipped ? `，退避跳过 ${skipped} 张（点按钮会越过退避）` : ''}`;
          }) }, '重试指派'),
        ),
        orders.length ? orders.map(oversightOrder) : h('div', { className: 'ab-sub' }, '当前没有未结的监督单。'),
      );

      const orgRows = roster ? buildOrgRows(roster) : [];
      const orgHumanCount = orgRows.filter((row) => row.human).length;
      const orgAgentCount = orgRows.length - orgHumanCount;
      const orgNode = h(
        'div',
        { className: 'ab-panel', style: { paddingBottom: '24px' } },
        h(
          'div',
          { className: 'ab-logs-head' },
          h('span', { className: 'ab-logs-title' }, '组织视图'),
          h(
            'span',
            { className: 'ab-sub' },
            roster
              ? `容量 ${roster.totals.capacity} · 在制 ${roster.totals.inflight}${roster.totals.overloaded ? ` · ${roster.totals.overloaded} 个超载` : ''}`
              : '加载中…',
          ),
        ),
        roster
          ? h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', margin: '8px 0' } },
              ...(roster.templates ?? []).map((template) => h('button', {
                key: template.id,
                className: roster.templateId === template.id ? 'ab-btn mini active' : 'ab-btn mini',
                disabled: Boolean(busy),
                onClick: () => guard('切换组织模板', async () => {
                  if (!window.confirm(`切换到「${template.name ?? template.id}」模板？组织将整体替换为精简定稿版（2 部门 / 3 类常驻 Agent），旧部门与旧职位不再保留；历史卡片仍可查看。`)) return;
                  await post(`${API}/roster`, { action: 'apply_template', template_id: template.id });
                  etags.current.clear();
                  return `已切换为 ${template.name ?? template.id}，请刷新查看`;
                }),
              }, template.name ?? template.id)),
            )
          : null,
        roster
          ? h('p', { className: 'ab-sub' },
              `常驻 Agent 类（${roster.agentClasses?.length ?? 0}）：${(roster.agentClasses ?? []).map((item) => item.name).join(' · ')}。汇报根：总经理/分管副总（人工，不创建 Agent）。`)
          : null,
        roster
          ? h('p', { className: 'ab-sub' },
              `全部组织职位 ${orgRows.length} 个：${orgAgentCount} 个智能体职位 + ${orgHumanCount} 个人工节点；常驻 Agent ${roster.agentClasses?.length ?? 0} 类。`)
          : null,
        roster
          ? h('div', { className: 'ab-org-tree', style: { marginBottom: '12px' } },
              h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', marginBottom: '8px' } },
                h('input', {
                  className: 'ab-input',
                  style: { flex: '1 1 180px' },
                  placeholder: '新部门名称，例如：算法部',
                  value: deptDraft,
                  onChange: (event) => setDeptDraft(event.target.value),
                }),
                h('button', {
                  className: 'ab-btn mini primary',
                  disabled: Boolean(busy) || !deptDraft.trim(),
                  onClick: () => guard('新增部门', async () => {
                    const out = await post(`${API}/roster`, { action: 'create_department', name: deptDraft.trim() });
                    setDeptDraft('');
                    etags.current.clear();
                    return `已新增部门「${out?.department?.name ?? deptDraft.trim()}」`;
                  }),
                }, '新增部门'),
              ),
              ...(roster.departments ?? []).map((dept) => {
                const positions = (roster.positions ?? []).filter((p) => p.departmentId === dept.id);
                return h('div', { key: dept.id, style: { padding: '6px 0' } },
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginBottom: '4px' } },
                    h('span', { style: { fontWeight: 600 } }, `${dept.name}（${positions.length} 个职位）`),
                    h('span', { className: 'ab-req-id' }, dept.id),
                    h('button', {
                      className: 'ab-btn mini',
                      disabled: Boolean(busy),
                      onClick: () => {
                        const next = window.prompt('新的部门名称', dept.name);
                        if (!next || !next.trim() || next.trim() === dept.name) return;
                        guard('重命名部门', async () => {
                          await post(`${API}/roster`, { action: 'rename_department', department_id: dept.id, name: next.trim() });
                          etags.current.clear();
                          return `已将部门重命名为「${next.trim()}」`;
                        });
                      },
                    }, '重命名'),
                    h('button', {
                      className: 'ab-btn mini danger',
                      disabled: Boolean(busy),
                      onClick: () => {
                        if (!window.confirm(`删除部门「${dept.name}」？仅空部门可删除。`)) return;
                        guard('删除部门', async () => {
                          await post(`${API}/roster`, { action: 'delete_department', department_id: dept.id });
                          etags.current.clear();
                          return `已删除部门「${dept.name}」`;
                        });
                      },
                    }, '删除'),
                  ),
                  h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '4px' } },
                    ...positions.map((position) => h('span', {
                      key: position.id,
                      title: `${position.id} · 职责 ${(position.duties ?? []).join('/')} · 监督单 ${position.oversightOpen ?? 0}`,
                      className: position.oversightOverloaded ? 'ab-tag gate-fail' : 'ab-tag',
                    }, `${position.name}${position.oversightOpen ? ` ·${position.oversightOpen}` : ''}`)),
                  ),
                );
              }),
            )
          : null,
        h(
          'table',
          { className: 'ab-table' },
          h('thead', null, h('tr', null, ...['组织职位', '部门/组', '常驻 Agent 类', '接受类型/职责', '负载/监督单', '状态'].map((t) => h('th', { key: t }, t)))),
          h(
            'tbody',
            null,
            ...orgRows.map((row) => {
              const statusClass = row.tone === 'pass'
                ? 'ab-tag gate-pass'
                : row.tone === 'fail'
                  ? 'ab-tag gate-fail'
                  : row.tone === 'quiet' ? 'ab-tag quiet' : 'ab-tag';
              return h(
                'tr',
                { key: row.id },
                h('td', null, h('div', { style: { fontWeight: 600 } }, row.name), h('div', { className: 'ab-req-id' }, row.id)),
                h('td', null, row.org),
                h('td', null, row.agentLabel),
                h('td', null, row.accepts),
                h(
                  'td',
                  null,
                  row.loadKind === 'none'
                    ? '—'
                    : h(
                        'div',
                        { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                        h('span', null, row.loadText),
                        h(
                          'div',
                          { className: row.overloaded ? 'ab-bar over' : 'ab-bar' },
                          h('i', { style: { width: `${Math.min(100, Math.round(row.utilization * 100))}%` } }),
                        ),
                      ),
                ),
                h(
                  'td',
                  null,
                  h('span', { className: statusClass }, row.status),
                ),
              );
            }),
          ),
        ),
        h(
          'p',
          { className: 'ab-sub' },
          `组织表来自 .dsh-butler/roster.json（当前模板：${roster?.templateId ?? '未知'}）；共 ${roster?.totals?.departments ?? 0} 个部门、${roster?.totals?.positions ?? 0} 个组织节点、${roster?.totals?.agentClasses ?? 0} 类常驻 Agent。`,
        ),
        h(
          'label',
          // style 必须是对象：字符串在真实 React 里会被判为非法 style 并丢弃（开发版还会刷警告），
          // 这里之前写成字符串，勾选框那行的布局一直没生效。
          { className: 'ab-sub', style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '10px' } },
          h('input', {
            type: 'checkbox',
            className: 'ab-icon-checkbox',
            checked: Boolean(board?.settings?.autoCancelOnDone),
            disabled: Boolean(busy),
            onChange: (event) => onToggleAutoClose(event.target.checked),
          }),
          h(
            'span',
            null,
            '完成即收起：通过后把已完成卡折叠为看板矮条，可点击展开；不改状态、不删记录（取消勾选则完整展示已完成泳道）',
          ),
        ),
        h(
          'label',
          { className: 'ab-sub', style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '6px' } },
          h('input', {
            type: 'checkbox',
            className: 'ab-icon-checkbox',
            checked: Boolean(board?.settings?.autoIngest),
            disabled: Boolean(busy),
            onChange: (event) => onToggleAutoIngest(event.target.checked),
          }),
          h(
            'span',
            null,
            '自动拆解派发：每 60 秒检查积压，所属会话有工作的需求自动拆卡并派给对应部门，无工作的满 5 分钟清理（取消勾选则暂停，保留在收件箱等人工）',
          ),
        ),
        h(
          'label',
          { className: 'ab-sub ab-check-row' },
          h('input', {
            type: 'checkbox',
            className: 'ab-icon-checkbox',
            checked: board?.settings?.autoDeletePendingRequests !== false,
            disabled: Boolean(busy),
            onChange: (event) => onToggleAutoDeletePending(event.target.checked),
          }),
          h('span', null, '自动删除待处理信件：沿用既有条件自动清理（取消勾选只停删除，自动拆解和派发照常）'),
        ),
        h(
          'p',
          { className: 'ab-sub', style: { marginTop: '10px' } },
          // 说明「为什么 QQ 的消息不在收件箱里」——否则用户会以为漏收了。
          'QQ/IM 聊天机器人的消息不进收件箱：那条会话自己回答，不算待办。需要接管时才用 butler_settings{capture_im:true} 打开。',
        ),
        oversightNode,
      );

      const roleOptions = roster?.roles ?? [];
      const roleView = roleData ?? null;
      const roleCounts = roleView?.counts ?? { total: 0, queue: 0, work: 0, review: 0, done: 0, cancelled: 0 };
      const roleGate = roleView?.gate ?? { passed: 0, failed: 0 };
      const roleSide = roleView?.sidechannel ?? { events: 0, chars: 0, estTokens: 0 };
      const roleTimeline = (roleView?.timeline ?? []).slice(0, 40);
      const roleTasks = roleView?.tasks ?? { queue: [], work: [], review: [], done: [], cancelled: [] };
      const roleArtifacts = roleView?.artifacts ?? [];
      const roleMeta = roleView?.role ?? null;

      const statCard = (key, label, value, hint) =>
        h(
          'div',
          { className: 'ab-stat', key },
          h('span', { className: 'ab-stat-k' }, label),
          h('span', { className: 'ab-stat-v' }, value),
          hint ? h('span', { className: 'ab-stat-h' }, hint) : null,
        );

      const taskGroup = (key, label, cards) =>
        h(
          'div',
          { key },
          h('div', { className: 'ab-group-h' }, label, h('span', { className: 'ab-sub' }, ` · ${cards.length}`)),
          cards.length === 0
            ? h('div', { className: 'ab-empty' }, '空')
            : h(
                'div',
                null,
                ...cards.slice(0, 8).map((task) =>
                  h(
                    'div',
                    { className: 'ab-tl-item', key: task.id },
                    h('span', { className: 'ab-tl-t' }, task.id),
                    h('span', { className: 'ab-tl-l' }, task.title),
                    h(
                      'span',
                      { className: 'ab-sub' },
                      `${task.attempt ? `attempt ${task.attempt}` : ''}${task.gate ? ` · 闸门 ${task.gate.passed ? '通过' : '未过'}` : ''}`,
                    ),
                  ),
                ),
              ),
        );

      // ---------------------------------------------------------- 巡查（v2.0.0）
      // 这里看发现与调规矩；具体催办/延期/回收由绑定的上游管理者在监督单中执行。
      // 人工覆盖只走监督单的显式按钮（转交上级 / 人工关闭），并写入 actions 审计。
      const watchFindings = watch?.watchdog?.findings ?? [];
      const watchSummary = watch?.watchdog?.summary ?? {};
      const severityOf = (item) => item.severity ?? 'info';
      const openOrders = (oversight?.orders ?? []).filter((order) => !['resolved', 'closed', 'cancelled'].includes(order.status));
      const unassignedOrders = openOrders.filter((order) => order.status === 'unassigned');
      const failedOrders = openOrders.filter((order) => Boolean(order.managerError));
      const failedOrderCodes = [...new Set(failedOrders.map((order) => order.managerError).filter(Boolean))];
      const watchNode = h(
        'div',
        { className: 'ab-panel' },
        h(
          'div',
          { className: 'ab-logs-head' },
          h('span', { className: 'ab-logs-title' }, '巡查（外挂的架构师视角）'),
          h(
            'span',
            { className: 'ab-sub' },
            watch
              ? `${watch.watchdog?.verdict ?? ''}${watchSummary.capacity ? ` · 组织容量 ${watchSummary.capacity}` : ''}`
              : '正在扫描…',
          ),
        ),
        h(
          'div',
          { className: 'ab-stats' },
          statCard('stale', '卡住阈值', `${watch?.rules?.staleMinutes ?? board?.settings?.staleMinutes ?? 45} 分钟`, '超过就算不动了'),
          statCard('err', 'error', String(watchSummary.error ?? 0), '必须处理'),
          statCard('warn', 'warn', String(watchSummary.warn ?? 0), '该看一眼'),
          statCard('sessions', '活跃会话', String(watchSummary.activeSessions ?? 0), '建议 ≤ 5'),
          statCard('oversight', '待管理者接单', String(unassignedOrders.length), '由对应上游管理者处理'),
          statCard('assignfail', '指派失败', String(failedOrders.length), failedOrderCodes.length ? failedOrderCodes.join(' / ') : '当前没有失败单'),
        ),
        watchFindings.length === 0
          ? h('div', { className: 'ab-empty' }, '没有发现需要处理的项。巡检每 10 分钟自动跑一次，结果会写进日志。')
          : h(
              'div',
              null,
              ...watchFindings.slice(0, 20).map((item, index) =>
                h(
                  'div',
                  { className: `ab-tl-item ${severityOf(item) === 'error' ? 'error' : severityOf(item) === 'warn' ? 'warn' : 'ok'}`, key: `${item.kind}-${item.taskId ?? index}` },
                  h('span', { className: 'ab-tl-t' }, severityOf(item) === 'error' ? '✖' : severityOf(item) === 'warn' ? '!' : '·'),
                  h('span', { className: 'ab-tl-l' }, item.detail),
                  item.hint ? h('span', { className: 'ab-tl-d' }, `→ ${item.hint}`) : null,
                ),
              ),
            ),
        h(
          'div',
          { className: 'ab-form-row', style: { marginTop: '10px' } },
          h('button', { className: 'ab-btn', disabled: busy, onClick: loadWatch }, '重新巡查'),
        ),
        h('div', { className: 'ab-group-h', style: { marginTop: '14px' } }, '在线改规矩', h('span', { className: 'ab-sub' }, ' · 只影响 Router 的补充规范与巡查阈值')),
        h(
          'div',
          { className: 'ab-form' },
          h(
            'div',
            { className: 'ab-form-row' },
            h('span', { className: 'ab-sub' }, '卡住阈值（分钟）'),
            h('input', {
              className: 'ab-input',
              style: { width: '90px' },
              value: staleDraft,
              onChange: (event) => setStaleDraft(event.target.value),
              placeholder: '45',
            }),
          ),
          h('textarea', {
            className: 'ab-area',
            placeholder: '追加到 Router 规范末尾的临时规则，例如：先别自动派给 docs；文档活优先给 docs 之前先问我',
            value: rulesDraft,
            onChange: (event) => setRulesDraft(event.target.value),
          }),
          h(
            'div',
            { className: 'ab-form-row' },
            h('button', { className: 'ab-btn solid-primary', disabled: busy, onClick: saveRules }, '保存规则'),
            h('span', { className: 'ab-sub' }, '清空文本框即恢复代码里的默认规范；改动在下一次组装提示词时生效'),
          ),
        ),
        oversightNode,
      );

      const roleNode = h(
        'div',
        { className: 'ab-panel' },
        h(
          'div',
          { className: 'ab-logs-head' },
          h('span', { className: 'ab-logs-title' }, '角色工作面板'),
          h(
            'span',
            { className: 'ab-sub' },
            roleMeta
              ? `${roleMeta.name}（${roleMeta.id}）· 容量 ${roleMeta.capacity} · 接受 ${(roleMeta.kinds ?? []).map((kind) => kindLabelOf(kind)).join(' / ')}`
              : '选一个角色看它在干什么',
          ),
        ),
        h(
          'div',
          { className: 'ab-chips' },
          ...roleOptions.map((role) =>
            h(
              'button',
              {
                key: role.id,
                className: (activeRole || roleOptions[0]?.id) === role.id ? 'ab-chip active' : 'ab-chip',
                onClick: () => {
                  setActiveRole(role.id);
                  activeRoleRef.current = role.id;
                  loadRole(role.id);
                },
              },
              role.name,
              h('span', { className: 'ab-sub' }, ` ${role.inflight}/${role.capacity}`),
            ),
          ),
        ),

        roleView
          ? h(
              'div',
              null,
              h(
                'div',
                { className: 'ab-stats' },
                statCard('work', '在制', `${roleCounts.work}/${roleMeta?.capacity ?? '?'}`, '含待自查不重复计'),
                statCard('review', '待自查', String(roleCounts.review), '已提交等闸门'),
                statCard('done', '已完成', String(roleCounts.done), '闸门通过的卡'),
                statCard(
                  'gate',
                  '闸门战绩',
                  `${roleGate.passed}/${roleGate.passed + roleGate.failed}`,
                  roleGate.failed ? `${roleGate.failed} 次未过` : '暂无未过',
                ),
                statCard('side', '旁路思考', String(roleSide.events), `${roleSide.chars} 字符 · ≈${roleSide.estTokens} token`),
              ),
              // P2-4：原来的「负载」把 112 张已取消的卡也算进经手总量，看着像这个角色爆了。
              // 口径改成：在制才是负载，取消/完成只是历史，单独列示。
              h(
                'div',
                { className: 'ab-group-h', style: { marginTop: '14px' } },
                '负载',
                h('span', { className: 'ab-sub' }, ` 在制 ${roleCounts.work ?? 0}/${roleMeta?.capacity ?? '?'} · 队列 ${roleCounts.queue} · 完成 ${roleCounts.done} · 取消 ${roleCounts.cancelled}`),
              ),
              h(
                'div',
                { className: roleMeta?.overloaded ? 'ab-bar over' : 'ab-bar' },
                h('i', {
                  style: {
                    width: `${Math.min(100, Math.round(((roleMeta?.utilization ?? 0) || 0) * 100))}%`,
                  },
                }),
              ),
              taskGroup('g-work', '执行中', roleTasks.work ?? []),
              taskGroup('g-review', '待自查', roleTasks.review ?? []),
              h(
                'div',
                { className: 'ab-group-h', style: { marginTop: '14px' } },
                '思考与执行时间线',
                h('span', { className: 'ab-sub' }, ` 最近 ${roleTimeline.length} 条（宿主事件 + 旁路日志合并）`),
              ),
              roleTimeline.length === 0
                ? h('div', { className: 'ab-empty' }, '还没有这个角色的动作记录')
                : h(
                    'div',
                    { className: 'ab-tl' },
                    ...roleTimeline.map((item, index) =>
                      h(
                        'div',
                        { className: `ab-tl-item ${item.severity ?? ''}`.trim(), key: `${item.at}-${index}` },
                        h('span', { className: 'ab-tl-t' }, String(item.at ?? '').slice(11, 19)),
                        h('span', { className: 'ab-tl-l' }, item.label ?? item.type ?? '事件'),
                        h('span', { className: 'ab-tl-d' }, String(item.detail ?? '')),
                      ),
                    ),
                  ),
              h(
                'div',
                { className: 'ab-group-h', style: { marginTop: '14px' } },
                '产出工件',
                h('span', { className: 'ab-sub' }, ` ${roleArtifacts.length} 个 art:// 引用`),
              ),
              roleArtifacts.length === 0
                ? h('div', { className: 'ab-empty' }, '还没有工件')
                : h(
                    'div',
                    null,
                    ...roleArtifacts.slice(0, 8).map((item) =>
                      h(
                        'div',
                        { className: 'ab-tl-item', key: `${item.taskId}-${item.at}` },
                        h('span', { className: 'ab-tl-t' }, item.taskId),
                        h('span', { className: 'ab-tl-l' }, item.ref),
                        h('span', { className: 'ab-tl-d' }, String(item.summary ?? '').slice(0, 100)),
                      ),
                    ),
                  ),
              h(
                'p',
                { className: 'ab-sub' },
                '时间线来自 journal.jsonl 与 .dsh-butler/sidechannel/：Worker 的过程噪声不进 Router 上下文，但在这里可查。',
              ),
            )
          : h('div', { className: 'ab-empty' }, '加载中…'),
      );

      // P2-3：「粘贴」是收件箱的兜底进件通道，表单就该长在收件箱页顶部，
      // 而不是原来挂在「巡查」页旁边（那里是读 journal 的扫描结果，语义完全不同）。
      const pasteNode = pasteOpen
        ? h(
            'div',
            { className: 'ab-form', style: { margin: '8px 16px 0' } },
            h('textarea', {
              className: 'ab-area',
              placeholder: '兜底通道：粘贴一段需求原文，系统会照样分类、生成验收标准、拆成任务卡',
              value: draftText,
              onChange: (event) => setDraftText(event.target.value),
            }),
            h(
              'div',
              { className: 'ab-form-row' },
              h('button', { className: 'ab-btn solid-primary', disabled: busy, onClick: submitPaste }, '收进收件箱'),
              h('span', { className: 'ab-sub' }, '之后可一键「拆解并派发」，或让 Router 用 butler_ingest_request 处理'),
            ),
          )
        : null;

      return h(
        'div',
        // v2.3.2（C2）：根节点标出「当前数据已过期」，便于样式与外部检查；不新增 DOM 节点。
        { className: 'ab-root', 'data-stale': stale ? '1' : '0' },
        h(
          'div',
          { className: 'ab-head' },
          h(
            'div',
            null,
            h('h2', { className: 'ab-title' }, 'dsh-Agent-Butler 收件箱'),
            h(
              'p',
              { className: 'ab-sub' },
              current
                ? `项目 ${current.id} · ${
                    current.stats.queue + current.stats.work + current.stats.review + current.stats.done
                  } 张卡 · 每 ${POLL_MS}ms 刷新${
                    stale
                      ? ` · 数据已过期（上次成功 ${stale.since ? new Date(stale.since).toLocaleTimeString() : '尚未成功'}）`
                      : ''
                  }`
                : '等你的第一条需求：说一句要做什么，卡片会自己长出来',
            ),
          ),
          h(
            'div',
            { className: 'ab-head-right' },
            ...LANES.map((lane) =>
              h(
                'span',
                { className: 'ab-pill', key: lane.key },
                lane.label,
                ' ',
                // stats.done 已含「完成即关闭」的归档卡（由板快照统一折算），这里不再自己加。
                h('b', null, stats[lane.key] ?? 0),
              ),
            ),
            board?.inbox?.count
              ? h('span', { className: 'ab-pill warn', key: 'inbox' }, '待处理驳回 ', h('b', null, board.inbox.count))
              : null,
            board?.sidechannel?.chars
              ? h(
                  'span',
                  { className: 'ab-pill', key: 'side' },
                  '旁路 ',
                  h('b', null, board.sidechannel.events),
                  ` 条 · 已隔离 ${board.sidechannel.chars} 字符`,
                )
              : null,
            openCount
              ? h('span', { className: 'ab-pill warn', key: 'req' }, '待拆解 ', h('b', null, openCount))
              : null,
            h(
              'button',
              {
                className: 'ab-btn',
                title: '把租约过期的卡收回来（释放锁 + 回到待处理）',
                onClick: () =>
                  guard('回收过期租约', async () => {
                    const out = await post(`${API}/reclaim`, { dry_run: false });
                    setNotice(`回收 ${out?.reclaimed?.length ?? 0} 张卡（共 ${out?.count ?? 0} 张租约过期）`);
                  }),
              },
              '回收过期',
            ),
            h('button', { className: 'ab-btn', onClick: refresh }, '刷新'),
          ),
        ),

        // P0-1 的可见面：宿主没给 agents/subagents（或 spawnWorkers 关了）时，
        // 顶部直接说清「执行层不可用」，卡片就不会再静默记账派发。
        executor && !executor.available
          ? h(
              'div',
              {
                className: 'ab-err',
                // v2.3.2（C2）：把宿主能力摊在 title 里，不必去翻 journal 才知道差在哪。
                title: [
                  `canCreate=${executor.canCreate}`,
                  `canSend=${executor.canSend}`,
                  `spawnWorkers=${executor.spawnWorkers}`,
                  `live=${executor.liveWorkers ?? '-'}/${executor.maxLiveWorkers ?? '-'}`,
                ].join(' · '),
              },
              `执行层不可用：${executor.reason ?? '原因未知'}。卡片只会记账，不会真的开执行体。`,
            )
          : null,

        projects.length > 1
          ? h(
              'div',
              { className: 'ab-toolbar' },
              h(
                'select',
                {
                  className: 'ab-input',
                  style: { width: 'auto', minWidth: '160px' },
                  value: current?.id ?? '',
                  // v2.3.2（C2）：切项目必须先丢掉旧项目的快照与 ETag，
                  // 否则新项目会先显示上一个项目的卡（直到下一拍数据回来）。
                  onChange: (event) => {
                    etags.current.clear();
                    snapRef.current = { board: null, logs: [], requests: [], roster: null, executor: null };
                    setBoard(null);
                    setLogs([]);
                    setRequests([]);
                    setRoster(null);
                    setStale(null);
                    setError(null);
                    setProject(event.target.value);
                  },
                },
                ...projects.map((item) => h('option', { key: item.id, value: item.id }, item.id)),
              ),
            )
          : null,

        h(
          'div',
          { className: 'ab-tabs' },
          ...[
            { key: 'arch', label: '架构' },
            { key: 'board', label: '收件箱' },
            { key: 'role', label: '角色' },
            { key: 'org', label: '组织' },
            { key: 'watch', label: '巡查' },
          ].map((tab) =>
            h(
              'button',
              {
                key: tab.key,
                className: view === tab.key ? 'ab-tab active' : 'ab-tab',
                onClick: () => {
                  setView(tab.key);
                  // 架构页是只读快照：切过去时还没有数据就立即拉一次。
                  if (tab.key === 'arch' && !arch) loadArch();
                  // 切到「角色」页时立刻拉一次，别等下一次 500ms 轮询。
                  if (tab.key === 'role') loadRole(activeRole || roster?.roles?.[0]?.id || '');
                  // 巡查同理：它是扫描型查询，切过去就该有内容。
                  if (tab.key === 'org') loadOversight();
                  if (tab.key === 'watch') { loadWatch(); loadOversight(); }
                },
              },
              tab.label,
            ),
          ),
          h(
            'button',
            { className: 'ab-tab', style: { marginLeft: 'auto' }, disabled: busy, onClick: onScan },
            '扫描历史会话',
          ),
          h(
            'button',
            { className: 'ab-tab', onClick: () => { setPasteOpen((v) => !v); setView('board'); } },
            pasteOpen ? '取消粘贴' : '粘贴',
          ),
        ),

        error ? h('pre', { className: 'ab-err' }, error) : null,
        notice ? h('div', { className: 'ab-notice' }, notice) : null,

        view === 'arch' ? archNode : null,
        view === 'org' ? orgNode : null,
        view === 'role' ? roleNode : null,
        view === 'watch' ? watchNode : null,
        view === 'board' ? pasteNode : null,
        view === 'board' ? requestsNode : null,

        view === 'board'
          ? (() => {
              const doneCards = current?.lanes?.done ?? [];
              const autoCollapse = board?.settings?.autoCancelOnDone !== false;
              const collapsed = autoCollapse && !doneOpen;
              return h(
                'div',
                { className: `ab-done-lane${collapsed ? ' collapsed' : ''}` },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'ab-done-head',
                    disabled: !autoCollapse,
                    'aria-expanded': !collapsed,
                    onClick: () => { if (autoCollapse) setDoneOpen((value) => !value); },
                  },
                  h('b', null, '已完成'),
                  h('span', null, `${doneCards.length} 条`),
                  h('span', { className: 'ab-done-hint' }, autoCollapse ? (collapsed ? '已收起 · 点击展开' : '点击收起') : '自动收起已关 · 完整展示'),
                ),
                !collapsed
                  ? h(
                      'div',
                      { className: 'ab-done-body' },
                      doneCards.length === 0
                        ? h('div', { className: 'ab-empty' }, '空')
                        : doneCards.map((task) =>
                            h(DoneTask, {
                              key: task.id,
                              task,
                              roster,
                              busy,
                              onDispatch,
                              onApprove,
                              onReject,
                              onCancel: (taskId) =>
                                guard(`取消 ${taskId}`, () => post(`${API}/cancel`, { task_id: taskId, reason: '前端取消' })),
                              onHeartbeat: (taskId) =>
                                guard(`续租 ${taskId}`, () => post(`${API}/heartbeat`, { task_id: taskId })),
                            }),
                          ),
                    )
                  : null,
              );
            })()
          : null,

        view === 'board'
          ? h(
          'div',
          { className: 'ab-lanes' },
          ...VISIBLE_LANES.map((lane) => {
            const cards = current?.lanes?.[lane.key] ?? [];
            return h(
              'div',
              { className: 'ab-lane', key: lane.key },
              h(
                'div',
                { className: 'ab-lane-head' },
                h('span', { className: 'ab-lane-name' }, lane.label),
                h('span', { className: 'ab-lane-count' }, `${cards.length} · ${lane.hint}`),
              ),
              h(
                'div',
                { className: 'ab-lane-body' },
                cards.length === 0
                  ? h('div', { className: 'ab-empty' }, '空')
                  : cards.map((task) =>
                      h(Card, {
                        key: task.id,
                        task,
                        roster,
                        busy,
                        onDispatch,
                        onApprove,
                        onReject,
                        onCancel: (taskId) =>
                          guard(`取消 ${taskId}`, () => post(`${API}/cancel`, { task_id: taskId, reason: '前端取消' })),
                        onHeartbeat: (taskId) =>
                          guard(`续租 ${taskId}`, () => post(`${API}/heartbeat`, { task_id: taskId })),
                      }),
                    ),
              ),
            );
          }),
          )
          : null,

        h(
          'div',
          { className: 'ab-logs' },
          h(
            'div',
            { className: 'ab-logs-head' },
            h('span', { className: 'ab-dot' }),
            h('span', { className: 'ab-logs-title' }, '实时日志（按 Worker 分列，互不干扰）'),
            h('span', { className: 'ab-sub' }, `${logs.length} 条`),
          ),
          grouped.length === 0
            ? h('div', { className: 'ab-empty' }, '暂无事件；派发任务后这里会出现每个 Worker 的独立流水。')
            : h(
                'div',
                { className: 'ab-log-cols' },
                ...grouped.map(([who, entries]) =>
                  h(
                    'div',
                    { className: 'ab-log-col', key: who },
                    h('div', { className: 'ab-log-who' }, h('span', { className: who === 'router' ? 'ab-dot idle' : 'ab-dot' }), who),
                    ...entries
                      .slice(-14)
                      .reverse()
                      .map((entry, index) =>
                        h(
                          'div',
                          { className: `ab-log-line ${entry.severity ?? ''}`, key: `${entry.at}-${index}` },
                          h(
                            'span',
                            {
                              className: 'ab-log-time',
                              // P2-2：正文统一本地时间（一眼能对上刚才发生的事），
                              // 原始 ISO 放 title，排查时照样能精确到毫秒。
                              title: entry.at && !Number.isNaN(new Date(entry.at).getTime()) ? new Date(entry.at).toISOString() : '',
                            },
                            timeOf(entry.at),
                          ),
                          entry.label ?? entry.type ?? 'event',
                          entry.taskId ? ` ${shortId(entry.taskId)}` : '',
                          entry.count > 1 ? h('span', { className: 'ab-log-count' }, `×${entry.count}`) : null,
                          entry.detail ? h('span', { className: 'ab-log-detail' }, ` · ${entry.detail}`) : null,
                        ),
                      ),
                  ),
                ),
              ),
        ),
      );
    }

    /**
     * 面板级错误边界。
     *
     * 真实 React 里，slot 内容一旦在渲染期抛错，整块主区域就变成空白——什么提示都没有，
     * 用户只能看到「刷不出来」。这个边界把异常收敛成一行可见的文字 + 堆栈，
     * 同时给出一个不依赖客户端 bundle 的备用入口（服务端渲染的独立看板）。
     */
    class PanelBoundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { error: null };
      }

      static getDerivedStateFromError(error) {
        return { error: error instanceof Error ? error : new Error(String(error)) };
      }

      componentDidCatch(error, info) {
        // 保留完整堆栈，方便用户把这一行原样回帖。
        console.error('[agent-butler] panel render failed', error, info);
      }

      render() {
        const error = this.state.error;
        if (error) {
          return h(
            'div',
            { className: 'ab-root' },
            h('h2', { className: 'ab-title' }, 'dsh-Agent-Butler 面板渲染出错'),
            h('pre', { className: 'ab-err' }, String(error.stack || error.message || error)),
            h(
              'p',
              { className: 'ab-sub' },
              '这是界面层的错误，看板数据没有丢：同一个面板可以用 /dsh-agent-butler/kanban 打开，或按 Ctrl+R 重试。',
            ),
          );
        }
        return this.props.children;
      }
    }

    /** slot 注册用包装组件：把 Panel 包进边界，避免一次渲染异常把主区域清空。 */
    function ButlerPanel() {
      return h(PanelBoundary, null, h(Panel));
    }

    exports.inject = ['slots'];

    // 架构布局的纯函数挂到导出面：Node 侧可以直接断言层级与折叠，不必渲染整棵树。
    exports.ARCH_STATUS = ARCH_STATUS;
    exports.MIND = MIND;
    exports.layoutMindmap = layoutMindmap;
    exports.layoutTree = layoutTree;
    exports.edgePath = edgePath;
    exports.arrowHead = arrowHead;
    exports.textWidth = textWidth;
    exports.wrapLines = wrapLines;
    exports.truncate = truncate;
    exports.buildOrgRows = buildOrgRows;

    function apply(ctx) {
      ctx.effect(() => {
        const style = document.createElement('style');
        style.dataset.plugin = NS;
        style.textContent = CSS;
        document.head.appendChild(style);
        return () => style.remove();
      }, 'dsh-agent-butler: panel styles');

      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register({ name: 'sidebar.panellist', id: SLOT_ID, order: 47, label: 'dsh-Agent-Butler' }, Glyph),
      );

      ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: SLOT_ID, label: 'dsh-Agent-Butler' }, ButlerPanel));
    }

    exports.apply = apply;
    return module.exports;
  },
});
