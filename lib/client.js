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
    const POLL_MS = 3000;

    const LANES = [
      { key: 'queue', label: '待处理', hint: '等待派发' },
      { key: 'work', label: '执行中', hint: 'Worker 持锁作业' },
      { key: 'review', label: '待自查', hint: '已提交，等待硬闸门' },
      { key: 'done', label: '已完成', hint: '闸门通过' },
    ];

    // Byte-identical to KIND_LABELS in lib/ingest.js — the browser bundle cannot
    // import host ESM, so a parity test in tests/log-labels.test.mjs guards drift.
    const KIND_LABELS = { code: '代码', doc: '文档', research: '调研', design: '设计', ops: '运维' };
    const kindLabelOf = (kind) => KIND_LABELS[kind] ?? (kind ? String(kind) : '未分类');

    const CSS = `
.ab-root{display:flex;flex-direction:column;height:100%;min-height:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:13px}
.ab-head{display:flex;align-items:flex-start;gap:12px;flex-wrap:wrap;padding:12px 16px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.ab-title{font-size:15px;font-weight:600;margin:0}
.ab-sub{color:var(--dsw-alias-label-secondary);font-size:11.5px;margin:3px 0 0}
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
.ab-lanes{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;padding:12px 16px;flex:1;min-height:0;overflow:hidden;align-items:stretch}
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
/* 架构页（v2.3.0）：三层卡片图，所有颜色都走主题变量，禁止字面色值。 */
.ab-arch{overflow:auto}
.ab-arch-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.ab-arch-zoom{font-size:11.5px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;min-width:38px;text-align:center}
.ab-arch-legend{display:flex;gap:10px;align-items:center;margin-left:auto;font-size:11px;color:var(--dsw-alias-label-secondary)}
.ab-arch-legend-item{display:inline-flex;align-items:center;gap:5px}
.ab-arch-dot{width:8px;height:8px;border-radius:50%;display:inline-block;background:var(--dsw-alias-state-idle-primary)}
.ab-arch-dot.ok{background:var(--dsw-alias-state-success-primary)}
.ab-arch-dot.warn{background:var(--dsw-alias-state-warn-primary)}
.ab-arch-canvas{flex:1;min-height:0;overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);padding:6px}
.ab-arch-svg{display:block}
.ab-arch-svg text{fill:var(--dsw-alias-label-primary);font-size:11px;font-family:inherit;pointer-events:none}
.ab-arch-node{cursor:pointer}
.ab-arch-node-rect{fill:var(--dsw-alias-bg-layer-2);stroke:var(--dsw-alias-border-l1);stroke-width:1.2}
.ab-arch-node:hover .ab-arch-node-rect{stroke:var(--dsw-alias-brand-primary)}
.ab-arch-node.collapsed .ab-arch-node-rect{stroke-dasharray:5 3}
.ab-arch-svg .ab-arch-node-title{font-size:11.5px;font-weight:600}
.ab-arch-svg .ab-arch-node-file{fill:var(--dsw-alias-label-secondary);font-size:9.5px;font-family:ui-monospace,Menlo,Consolas,monospace}
.ab-arch-svg .ab-arch-more{fill:var(--dsw-alias-label-secondary);font-size:9.5px}
.ab-arch-edge{fill:none;stroke:var(--dsw-alias-border-l1);stroke-width:1.4}
.ab-arch-edge.dep{stroke:var(--dsw-alias-label-secondary);stroke-width:1.1;stroke-dasharray:4 4;opacity:.65}
.ab-arch-arrow{fill:var(--dsw-alias-label-secondary);opacity:.8}
.ab-arch-pill{stroke-width:1;fill-opacity:.14}
.ab-arch-pill.ok{fill:var(--dsw-alias-state-success-primary);stroke:var(--dsw-alias-state-success-primary)}
.ab-arch-pill.warn{fill:var(--dsw-alias-state-warn-primary);stroke:var(--dsw-alias-state-warn-primary)}
.ab-arch-pill.idle{fill:var(--dsw-alias-state-idle-primary);stroke:var(--dsw-alias-state-idle-primary)}
.ab-arch-svg .ab-arch-pill-text{font-size:9.5px}
.ab-arch-svg .ab-arch-pill-text.ok{fill:var(--dsw-alias-state-success-primary)}
.ab-arch-svg .ab-arch-pill-text.warn{fill:var(--dsw-alias-state-warn-primary)}
.ab-arch-svg .ab-arch-pill-text.idle{fill:var(--dsw-alias-label-secondary)}
.ab-arch-empty{display:flex;flex-direction:column;gap:6px;align-items:flex-start;padding:18px 4px}
.ab-arch-empty-title{font-size:13px;font-weight:600}
.ab-arch-sub{font-size:12px;color:var(--dsw-alias-label-secondary)}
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

    // ---------------------------------------------------------------- 架构树（v2.3.0）
    /**
     * 面板默认页：把 t-134 的 `dsh.plugin-tree/1` 画成竖向三层卡片图。
     *
     * 布局与连线都是纯函数（`tests/client.test.mjs` 直接从 exports 里取来断言），
     * 渲染侧只消费 layout 结果——「第几层」「父节点是否居中」这类判断因此可以在
     * Node 里跑，不必靠肉眼看截图。约束：不新增任何 DOM id 与 SVG marker 元素，
     * 因为侧栏与主面板可能同时挂载同一个 bundle，id 一定会撞。
     */
    const ARCH_STATUS = { ok: '已实现', warn: '进行中', idle: '计划中' };
    const ARCH_W = 176;
    const ARCH_H = 58;
    const ARCH_GAP_X = 26;
    const ARCH_GAP_Y = 76;
    const ARCH_PAD = 24;

    const truncate = (text, n) => {
      const value = String(text ?? '');
      const max = Number(n) > 0 ? Math.floor(Number(n)) : 0;
      if (value.length <= max) return value;
      return `${value.slice(0, Math.max(0, max - 1))}…`;
    };

    /** 父 → 子连线：三次贝塞尔，控制点落在两端点正上/正下方。 */
    const edgePath = (x1, y1, x2, y2) => `M ${x1} ${y1} C ${x1} ${y1 + 40} ${x2} ${y2 - 40} ${x2} ${y2}`;

    /** 依赖连线用横向控制点，避免同一排节点之间画出一条穿过节点的 S 形。 */
    const depPath = (x1, y1, x2, y2) => `M ${x1} ${y1} C ${x1 + 64} ${y1} ${x2 - 64} ${y2} ${x2} ${y2}`;

    /**
     * 用 path 画三角箭头，不用 SVG marker 元素：marker 需要 id，
     * 而侧栏与主面板会同时挂载同一个 bundle，id 冲突会让箭头错位/消失。
     */
    const arrowHead = (x, y, dir = 'down') => {
      if (dir === 'right') return `M ${x} ${y} L ${x - 9} ${y - 5} L ${x - 9} ${y + 5} Z`;
      if (dir === 'left') return `M ${x} ${y} L ${x + 9} ${y - 5} L ${x + 9} ${y + 5} Z`;
      if (dir === 'up') return `M ${x} ${y} L ${x - 5} ${y + 9} L ${x + 5} ${y + 9} Z`;
      return `M ${x} ${y} L ${x - 5} ${y - 9} L ${x + 5} ${y - 9} Z`;
    };

    /**
     * 把架构树摊成绝对坐标。
     *
     * 规则：root 是第 1 层，纵向 y 由层号决定；叶子按先序从左到右铺 x；
     * 父节点居中于其可见子节点的跨度；`collapsedIds` 里的节点不展开子节点，
     * 其子孙以 `hidden: true` 的条目留在 nodes 里（渲染侧过滤掉），
     * 并在父节点上给出 `more`（被折叠掉的子孙数，用来画 +N）。
     */
    function layoutTree(tree, collapsedIds) {
      if (!tree || typeof tree !== 'object') return { nodes: [], edges: [], width: 0, height: 0 };
      const collapsed = new Set(Array.isArray(collapsedIds) ? collapsedIds : []);
      const nodes = [];
      const edges = [];
      const kidsOf = (current) => (Array.isArray(current.children) ? current.children : []);
      const countDescendants = (current) =>
        kidsOf(current).reduce((sum, kid) => sum + 1 + countDescendants(kid), 0);

      // 第一遍：量出每棵子树的横向宽度（折叠的子树按一个节点算）。
      const measure = (current, depth) => {
        const kids = collapsed.has(current.id) ? [] : kidsOf(current);
        if (kids.length === 0) return { node: current, depth, width: ARCH_W };
        const parts = kids.map((kid) => measure(kid, depth + 1));
        const width = parts.reduce((sum, part) => sum + part.width, 0) + ARCH_GAP_X * (parts.length - 1);
        return { node: current, depth, width, parts };
      };

      // 折叠节点的子孙：坐标沿用折叠点，只作为 hidden 条目存在。
      const markHidden = (current, x, y) => {
        for (const kid of kidsOf(current)) {
          nodes.push({ id: kid.id, x, y, w: ARCH_W, h: ARCH_H, node: kid, collapsed: false, hidden: true, more: 0 });
          markHidden(kid, x, y);
        }
      };

      // 第二遍：自上而下分配坐标，父节点等子节点都落位后再居中。
      const place = (part, left) => {
        let x = left;
        if (part.parts) {
          let cursor = left;
          const childXs = [];
          for (const child of part.parts) {
            const entry = place(child, cursor);
            childXs.push(entry.x);
            cursor += child.width + ARCH_GAP_X;
          }
          x = (childXs[0] + childXs[childXs.length - 1] + ARCH_W) / 2 - ARCH_W / 2;
        }
        const y = ARCH_PAD + (part.depth - 1) * (ARCH_H + ARCH_GAP_Y);
        const isCollapsed = collapsed.has(part.node.id);
        const entry = {
          id: part.node.id,
          x,
          y,
          w: ARCH_W,
          h: ARCH_H,
          node: part.node,
          collapsed: isCollapsed,
          hidden: false,
          more: isCollapsed ? countDescendants(part.node) : 0,
        };
        nodes.push(entry);
        if (part.parts) {
          for (const child of part.parts) {
            edges.push({
              from: part.node.id,
              to: child.node.id,
              kind: 'parent',
              d: edgePath(x + ARCH_W / 2, y + ARCH_H, child.x + ARCH_W / 2, child.y),
            });
          }
        } else if (isCollapsed) {
          markHidden(part.node, x, y);
        }
        return entry;
      };

      place(measure(tree, 1), ARCH_PAD);

      // 跨层依赖：只连两端都可见的节点，箭头落在目标节点左沿。
      const byId = new Map();
      for (const entry of nodes) if (!entry.hidden) byId.set(entry.id, entry);
      for (const entry of nodes) {
        if (entry.hidden) continue;
        for (const dep of Array.isArray(entry.node.deps) ? entry.node.deps : []) {
          const target = byId.get(dep?.to);
          if (!target || target.id === entry.id) continue;
          const sx = entry.x + entry.w;
          const sy = entry.y + entry.h / 2;
          const tx = target.x - 2;
          const ty = target.y + target.h / 2;
          edges.push({
            from: entry.id,
            to: target.id,
            kind: 'dep',
            label: dep?.label ?? '',
            d: depPath(sx, sy, tx, ty),
            head: arrowHead(tx, ty, 'right'),
          });
        }
      }

      let width = 0;
      let height = 0;
      for (const entry of nodes) {
        if (entry.hidden) continue;
        width = Math.max(width, entry.x + entry.w + ARCH_PAD);
        height = Math.max(height, entry.y + entry.h + ARCH_PAD);
      }
      return { nodes, edges, width: Math.round(width), height: Math.round(height) };
    }

    function gateTag(task) {
      if (!task?.gate) return h('span', { className: 'ab-tag gate-idle' }, '闸门未跑');
      return task.gate.passed
        ? h('span', { className: 'ab-tag gate-pass' }, `闸门 ${task.gate.evaluated}/${task.gate.evaluated}`)
        : h('span', { className: 'ab-tag gate-fail' }, '闸门 FAIL');
    }

    // 租约倒计时：面板每 3 秒刷一次，足够看出「还剩几分钟」和「已经过期」。
    function leaseTag(task) {
      if (!task?.lease?.expiresAt) return null;
      const left = Date.parse(task.lease.expiresAt) - Date.now();
      if (!Number.isFinite(left)) return null;
      if (left <= 0) return h('span', { className: 'ab-tag gate-fail', key: 'lease' }, '租约已过期');
      const minutes = Math.max(1, Math.round(left / 60000));
      return h('span', { className: 'ab-tag', key: 'lease' }, `租约 ${minutes}m`);
    }

    function Card({ task, onDispatch, onApprove, onReject, onCancel, onHeartbeat, busy }) {
      const [mode, setMode] = React.useState(null);
      const [worker, setWorker] = React.useState(task.workerId || '');
      const [files, setFiles] = React.useState((task.targetFiles || []).join(', '));
      const [feedback, setFeedback] = React.useState('');
      // 自查结果：点「自查」现拉，不参与 3s 轮询（它是按需的检查，不是状态）。
      const [check, setCheck] = React.useState(null);
      const [checkBusy, setCheckBusy] = React.useState(false);

      const runCheck = async () => {
        setCheckBusy(true);
        try {
          const response = await fetch(`${API}/selfcheck?task_id=${encodeURIComponent(task.id)}`);
          const payload = await response.json();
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

      const submitDispatch = () => {
        if (!worker.trim()) return;
        onDispatch(task.id, {
          worker_id: worker.trim(),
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
          task.workerId ? h('span', { className: 'ab-tag' }, `@${task.workerId}`) : null,
          task.attempt ? h('span', { className: 'ab-tag' }, `attempt ${task.attempt}`) : null,
          gateTag(task),
          leaseTag(task),
          task.workerSession ? h('span', { className: 'ab-tag' }, `执行体 ${String(task.workerSession).slice(-8)}`) : null,
          // P0-2：连续申请失败的卡停在 queue 并标 spawn_blocked，人看一眼就知道是宿主坏了，而不是牌烂了。
          task.spawnBlocked ? h('span', { className: 'ab-tag bad' }, `执行体阻断 ×${task.spawnFailCount ?? 0}`) : null,
          task.leaseHeartbeatBy ? h('span', { className: 'ab-tag' }, `续租 ${task.leaseHeartbeatBy}`) : null,
        ),
        task.workerSpawnError
          ? h('div', { className: 'ab-feedback' }, `执行体申请失败：${task.workerSpawnError}${task.workerAssignError ? ` · 派活 ${task.workerAssignError}` : ''}`)
          : null,
        task.mandate?.scoped ? h('div', { className: 'ab-art' }, `授权范围 ${task.mandate.scope.join(', ')}`) : null,
        task.artifact ? h('div', { className: 'ab-art' }, task.artifact.ref) : null,
        task.artifact && task.artifact.summary ? h('div', { className: 'ab-feedback' }, task.artifact.summary) : null,
        task.lastFeedback ? h('div', { className: 'ab-feedback' }, `驳回意见：${task.lastFeedback}`) : null,
        task.autoDispatchError
          ? h('div', { className: 'ab-feedback' }, `自动派发失败：${task.autoDispatchError}${task.autoDispatchNote ? ` · ${task.autoDispatchNote}` : ''}`)
          : null,
        task.targetFiles?.length ? h('div', { className: 'ab-art' }, `锁定 ${task.targetFiles.join(', ')}`) : null,

        mode === 'dispatch'
          ? h(
              'div',
              { className: 'ab-card' },
              h('input', {
                className: 'ab-input',
                placeholder: 'worker_id（角色 id 或名字），如 frontend / 前端',
                value: worker,
                onChange: (event) => setWorker(event.target.value),
              }),
              h('input', {
                className: 'ab-input',
                placeholder: 'target_files，逗号分隔，如 src/hero.jsx',
                value: files,
                onChange: (event) => setFiles(event.target.value),
              }),
              h(
                'div',
                { className: 'ab-actions' },
                h('button', { className: 'ab-btn solid-primary mini', disabled: busy, onClick: submitDispatch }, '派发'),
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
                { className: 'ab-btn mini', disabled: busy || !onHeartbeat, onClick: () => onHeartbeat(task.id) },
                '续租',
              )
            : null,
          task.status === 'work' ? h('span', { className: 'ab-card-meta' }, 'Worker 作业中…') : null,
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
      // v2.0.0 巡查：只在「巡查」页拉，且不在 3 秒轮询里重复扫
      const [watch, setWatch] = React.useState(null);
      // P0-1 的可见面：执行层到底能不能开执行体，由服务端如实汇报
      // （inject 缺失 / 服务未加载 / spawnWorkers 关闭），不再让看板假装派发成功。
      const [executor, setExecutor] = React.useState(null);
      const [rulesDraft, setRulesDraft] = React.useState('');
      const [staleDraft, setStaleDraft] = React.useState('');
      // v2.3.0 架构页（序号 18-21 只能追加，不能插到前面：假 React 按调用序号存 state）。
      // 架构是只读快照，切到该页时拉一次，不进 3 秒轮询。
      const [arch, setArch] = React.useState(null);
      const [archError, setArchError] = React.useState('');
      const [collapsed, setCollapsed] = React.useState([]);
      const [zoom, setZoom] = React.useState(1);
      // view / activeRole 放进 ref，refresh 才能读到最新值又不重建成新的 useCallback
      // （每次重建都会重置轮询计时器，切换标签时会出现一次空档）。
      // v2.3.0 起默认页是「架构」，ref 的初值必须跟着改，否则首轮 refresh 仍以为在看板页。
      const viewRef = React.useRef('arch');
      const activeRoleRef = React.useRef('');

      const call = React.useCallback(async (path, options) => {
        const response = await fetch(path, options);
        const payload = await response.json().catch(() => null);
        if (!response.ok || payload?.ok === false) {
          const message = [payload?.code, payload?.error].filter(Boolean).join(' · ') || `HTTP ${response.status}`;
          throw new Error(message);
        }
        return payload;
      }, []);

      // P1-4：board 是最大的响应，服务端已经会发弱 ETag。这里按 URL 记住 etag，
      // 命中 304 就跳过 setBoard——3 秒一轮的轮询不该把 345KB 的板子重画一遍。
      const etags = React.useRef(new Map());
      const fetchBoard = React.useCallback(async (suffix) => {
        const url = `${API}/board${suffix}`;
        const known = etags.current.get(url);
        const response = await fetch(url, known ? { headers: { 'if-none-match': known } } : undefined);
        if (response.status === 304) return null;
        const tag = response.headers.get('etag');
        if (tag) etags.current.set(url, tag);
        else etags.current.delete(url);
        const payload = await response.json().catch(() => null);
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
          const payload = await call(`${API}/watchdog`);
          setWatch(payload);
          setRulesDraft((prev) => (prev === '' ? String(payload?.rules?.routerPromptExtra ?? '') : prev));
          setStaleDraft((prev) => (prev === '' ? String(payload?.rules?.staleMinutes ?? '') : prev));
        } catch (cause) {
          setWatch(null);
          setError(String(cause?.message || cause));
        }
      }, [call]);

      /** 拉架构树（只读；切到「架构」页才拉，不进 3 秒轮询）。 */
      const loadArch = React.useCallback(async () => {
        try {
          const payload = await call(`${API}/architecture`);
          setArch(payload);
          setArchError('');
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

      const refresh = React.useCallback(async () => {
        try {
          const suffix = project ? `?project=${encodeURIComponent(project)}` : '';
          const [nextBoard, nextLogs, nextRequests, nextRoster, nextExecutor] = await Promise.all([
            fetchBoard(suffix),
            call(`${API}/logs?limit=120${project ? `&project=${encodeURIComponent(project)}` : ''}`),
            call(`${API}/requests?status=open`),
            call(`${API}/roster`),
            call(`${API}/executor`).catch(() => null),
          ]);
          // 304 时 nextBoard 为 null：板子没变，别触发重渲染。
          if (nextBoard) setBoard(nextBoard);
          setLogs(nextLogs?.entries ?? []);
          setRequests(nextRequests?.requests ?? []);
          setRoster(nextRoster);
          if (nextExecutor) setExecutor(nextExecutor);
          setError(null);
          // 只在「角色」页才拉面板：这是会读旁路日志与时间线的重查询，
          // 收件箱页每 3 秒拉一次纯属浪费。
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
          setError(String(cause?.message || cause));
        }
      }, [call, project, loadRole, loadWatch]);

      React.useEffect(() => {
        refresh();
        const timer = setInterval(refresh, POLL_MS);
        return () => clearInterval(timer);
      }, [refresh]);

      // 架构页：被选中且还没有数据/没有报过错时才拉；成功一次后不再重复请求。
      React.useEffect(() => {
        if (view === 'arch' && !arch && !archError) loadArch();
      }, [view, arch, archError, loadArch]);

      const guard = React.useCallback(
        async (label, action) => {
          setBusy(true);
          try {
            await action();
            setNotice(`${label} 已提交`);
            setTimeout(() => setNotice(null), 2600);
            await refresh();
          } catch (cause) {
            setError(String(cause?.message || cause));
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
        (taskId) => guard(`通过 ${taskId}`, () => post(`${API}/review`, { task_id: taskId, status: 'approve' })),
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
      const onToggleAutoClose = (next) =>
        guard(next ? '开启完成即关闭' : '关闭完成即关闭', () => post('/settings', { auto_cancel_on_done: Boolean(next) }));
      // v1.7.0：需求进箱后要不要立刻拆卡派角色。默认开——用户的原话是
      // 「就算收集了也没有自动拆解派发发给那五个角色」，那就不该再让人点一次。
      const onToggleAutoIngest = (next) =>
        guard(next ? '开启自动拆解派发' : '关闭自动拆解派发', () => post('/settings', { auto_ingest: Boolean(next) }));
      // v1.8.0：建出来的卡要不要立刻按类型派给部门。分两层是因为有人想「先收着，
      // 等我看看再派人」，也有人想「收了就直接干」——两个开关各管一段。
      const onToggleAutoDispatch = (next) =>
        guard(next ? '开启自动派发' : '关闭自动派发', () => post('/settings', { auto_dispatch: Boolean(next) }));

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
      const archVisible = archLayout.nodes.filter((entry) => !entry.hidden);
      const archCounts = archVisible.reduce(
        (acc, entry) => {
          acc.total += 1;
          if (entry.node.kind === 'module') acc.modules += 1;
          if (entry.node.kind === 'feature') acc.features += 1;
          return acc;
        },
        { total: 0, modules: 0, features: 0 },
      );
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
                `节点 ${archCounts.total} · 模块 ${archCounts.modules} · 功能项 ${archCounts.features}`,
              ),
              h(
                'button',
                {
                  className: 'ab-btn mini',
                  disabled: Boolean(busy),
                  onClick: () => setCollapsed(archVisible.filter((entry) => entry.node.kind !== 'feature').map((entry) => entry.id)),
                },
                '折叠全部',
              ),
              h('button', { className: 'ab-btn mini', disabled: Boolean(busy), onClick: () => setCollapsed([]) }, '展开全部'),
              h('button', { className: 'ab-btn mini', onClick: () => zoomBy(-0.1) }, '−'),
              h('span', { className: 'ab-arch-zoom' }, `${Math.round(zoom * 100)}%`),
              h('button', { className: 'ab-btn mini', onClick: () => zoomBy(0.1) }, '+'),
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
                  'aria-label': '插件架构树',
                },
                // 绘制顺序：父→子实线 → 跨层依赖虚线 + 箭头 + <title> 说明 → 节点卡片。
                ...archLayout.edges
                  .filter((edge) => edge.kind === 'parent')
                  .map((edge, index) => h('path', { key: `parent-${index}`, className: 'ab-arch-edge', d: edge.d })),
                ...archLayout.edges
                  .filter((edge) => edge.kind === 'dep')
                  .map((edge, index) =>
                    h(
                      'g',
                      { key: `dep-${index}`, className: 'ab-arch-dep' },
                      h('path', { className: 'ab-arch-edge dep', d: edge.d }),
                      h('path', { className: 'ab-arch-arrow', d: edge.head }),
                      h('title', null, `${edge.from} → ${edge.to}${edge.label ? `：${edge.label}` : ''}`),
                    ),
                  ),
                ...archVisible.map((entry) => {
                  const status = entry.node.status ?? 'ok';
                  return h(
                    'g',
                    {
                      key: entry.id,
                      className: entry.collapsed ? 'ab-arch-node collapsed' : 'ab-arch-node',
                      onClick: () => toggleCollapsed(entry.id),
                    },
                    h('rect', {
                      className: 'ab-arch-node-rect',
                      x: entry.x,
                      y: entry.y,
                      width: entry.w,
                      height: entry.h,
                      rx: 10,
                    }),
                    h(
                      'text',
                      { className: 'ab-arch-node-title', x: entry.x + 12, y: entry.y + 24 },
                      truncate(entry.node.title, entry.collapsed && entry.more ? 6 : 8),
                    ),
                    h(
                      'text',
                      { className: 'ab-arch-node-file', x: entry.x + 12, y: entry.y + 42 },
                      truncate(entry.node.file ?? '', 22),
                    ),
                    h('rect', {
                      className: `ab-arch-pill ${status}`,
                      x: entry.x + entry.w - 56,
                      y: entry.y + 8,
                      width: 44,
                      height: 15,
                      rx: 8,
                    }),
                    h(
                      'text',
                      {
                        className: `ab-arch-pill-text ${status}`,
                        x: entry.x + entry.w - 34,
                        y: entry.y + 19,
                        textAnchor: 'middle',
                      },
                      ARCH_STATUS[status] ?? String(status),
                    ),
                    entry.collapsed && entry.more
                      ? h(
                          'text',
                          { className: 'ab-arch-more', x: entry.x + entry.w - 10, y: entry.y + entry.h - 8, textAnchor: 'end' },
                          `+${entry.more}`,
                        )
                      : null,
                  );
                }),
              ),
            ),
            h(
              'p',
              { className: 'ab-sub' },
              `数据来自 ${API}/architecture（契约 ${arch.schema ?? '未知'} · 版本 ${arch.plugin?.version ?? '未知'}）：实线是父子层级，虚线是跨层依赖；点节点折叠/展开。`,
            ),
          );

      const orgNode = h(
        'div',
        { className: 'ab-panel' },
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
        h(
          'table',
          { className: 'ab-table' },
          h('thead', null, h('tr', null, ...['角色', '接受类型', '负载', '占比', '状态'].map((t) => h('th', { key: t }, t)))),
          h(
            'tbody',
            null,
            ...((roster?.roles ?? []).map((role) =>
              h(
                'tr',
                { key: role.id },
                h('td', null, h('div', { style: { fontWeight: 600 } }, role.name), h('div', { className: 'ab-req-id' }, role.id)),
                h('td', null, (role.kinds ?? []).map((kind) => kindLabelOf(kind)).join(' / ')),
                h('td', null, `${role.inflight}/${role.capacity}`),
                h(
                  'td',
                  null,
                  h(
                    'div',
                    { className: role.overloaded ? 'ab-bar over' : 'ab-bar' },
                    h('i', { style: { width: `${Math.min(100, Math.round(role.utilization * 100))}%` } }),
                  ),
                ),
                h(
                  'td',
                  null,
                  h(
                    'span',
                    { className: role.overloaded ? 'ab-tag gate-fail' : 'ab-tag gate-pass' },
                    role.enabled === false ? '停用' : role.overloaded ? '超载' : '可用',
                  ),
                ),
              ),
            )),
          ),
        ),
        h(
          'p',
          { className: 'ab-sub' },
          '组织表来自 .dsh-butler/roster.json；Router 可用 butler_roster 调整容量与接受类型，新需求会按 kinds 自动选角色。',
        ),
        h(
          'label',
          // style 必须是对象：字符串在真实 React 里会被判为非法 style 并丢弃（开发版还会刷警告），
          // 这里之前写成字符串，勾选框那行的布局一直没生效。
          { className: 'ab-sub', style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '10px' } },
          h('input', {
            type: 'checkbox',
            checked: Boolean(board?.settings?.autoCancelOnDone),
            disabled: Boolean(busy),
            onChange: (event) => onToggleAutoClose(event.target.checked),
          }),
          h(
            'span',
            null,
            '完成即关闭：approve 通过后把卡片收起来，不让做完的卡堵住泳道（取消勾选则保留在「已完成」留档）',
          ),
        ),
        h(
          'label',
          { className: 'ab-sub', style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '6px' } },
          h('input', {
            type: 'checkbox',
            checked: Boolean(board?.settings?.autoIngest),
            disabled: Boolean(busy),
            onChange: (event) => onToggleAutoIngest(event.target.checked),
          }),
          h(
            'span',
            null,
            '自动拆解派发：需求一进箱就拆卡（取消勾选则留在收件箱等人工拆解）',
          ),
        ),
        h(
          'label',
          { className: 'ab-sub', style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '6px' } },
          h('input', {
            type: 'checkbox',
            checked: Boolean(board?.settings?.autoDispatch),
            disabled: Boolean(busy),
            onChange: (event) => onToggleAutoDispatch(event.target.checked),
          }),
          h(
            'span',
            null,
            '自动派发：建出来的卡按类型（代码/文档/调研/设计/运维）直接派给对应部门，不用再点「派发」',
          ),
        ),
        h(
          'p',
          { className: 'ab-sub', style: { marginTop: '10px' } },
          // 说明「为什么 QQ 的消息不在收件箱里」——否则用户会以为漏收了。
          'QQ/IM 聊天机器人的消息不进收件箱：那条会话自己回答，不算待办。需要接管时才用 butler_settings{capture_im:true} 打开。',
        ),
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
      // 这里刻意只有「看」和「调规矩」两件事：巡查发现问题后要不要取消/重派，
      // 交给 Router 或人决定，面板不替人做不可逆的动作。
      const watchFindings = watch?.watchdog?.findings ?? [];
      const watchSummary = watch?.watchdog?.summary ?? {};
      const severityOf = (item) => item.severity ?? 'info';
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
              taskGroup('g-done', '已完成', roleTasks.done ?? []),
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
        { className: 'ab-root' },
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
                ? `项目 ${current.id} · ${current.stats.queue + current.stats.work + current.stats.review + current.stats.done} 张卡 · 每 ${POLL_MS / 1000}s 刷新`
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
          ? h('div', { className: 'ab-err' }, `执行层不可用：${executor.reason ?? '原因未知'}。卡片只会记账，不会真的开执行体。`)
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
                  onChange: (event) => setProject(event.target.value),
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
                  // 切到「角色」页时立刻拉一次，别等下一次 3 秒轮询。
                  if (tab.key === 'role') loadRole(activeRole || roster?.roles?.[0]?.id || '');
                  // 巡查同理：它是扫描型查询，切过去就该有内容。
                  if (tab.key === 'watch') loadWatch();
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
          ? h(
          'div',
          { className: 'ab-lanes' },
          ...LANES.map((lane) => {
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
    exports.layoutTree = layoutTree;
    exports.edgePath = edgePath;
    exports.arrowHead = arrowHead;
    exports.truncate = truncate;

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
