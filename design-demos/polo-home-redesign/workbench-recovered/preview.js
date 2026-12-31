(function () {
  'use strict';

  /* ================= lucide 图标（内联，离线） ================= */
  function svg(d) {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + d + '</svg>';
  }
  var I = {
    home: svg('<path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"/><path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'),
    folder: svg('<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>'),
    messageSquare: svg('<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>'),
    plus: svg('<path d="M5 12h14"/><path d="M12 5v14"/>'),
    chevronRight: svg('<path d="m9 18 6-6-6-6"/>'),
    chevronDown: svg('<path d="m6 9 6 6 6-6"/>'),
    x: svg('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>'),
    ellipsis: svg('<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>'),
    users: svg('<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>'),
    search: svg('<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>'),
    pin: svg('<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>'),
    settings: svg('<path d="M20 7h-9"/><path d="M14 17H5"/><circle cx="17" cy="17" r="3"/><circle cx="7" cy="7" r="3"/>'),
    archive: svg('<rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/>'),
    pencil: svg('<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/>'),
    sparkles: svg('<path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/><path d="M20 3v4"/><path d="M22 5h-4"/><path d="M4 17v2"/><path d="M5 18H3"/>'),
    arrowUp: svg('<path d="m5 12 7-7 7 7"/><path d="M12 19V5"/>'),
    fileText: svg('<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>'),
    layoutGrid: svg('<rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/>'),
    bell: svg('<path d="M10.268 21a2 2 0 0 0 3.464 0"/><path d="M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326"/>'),
    building: svg('<path d="M6 22V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v18Z"/><path d="M6 12H4a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h2"/><path d="M18 9h2a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-2"/><path d="M10 6h4"/><path d="M10 10h4"/><path d="M10 14h4"/><path d="M10 18h4"/>'),
    gem: svg('<path d="M6 3h12l4 6-10 13L2 9Z"/><path d="M11 3 8 9l4 13 4-13-3-6"/><path d="M2 9h20"/>'),
    graduation: svg('<path d="M21.42 10.922a1 1 0 0 0-.019-1.838L12.83 5.18a2 2 0 0 0-1.66 0L2.6 9.08a1 1 0 0 0 0 1.832l8.57 3.908a2 2 0 0 0 1.66 0z"/><path d="M22 10v6"/><path d="M6 12.5V16a6 3 0 0 0 12 0v-3.5"/>'),
    chart: svg('<path d="M3 3v16a2 2 0 0 0 2 2h16"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/>'),
    music: svg('<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>'),
    check: svg('<path d="M20 6 9 17l-5-5"/>'),
    scale: svg('<path d="m16 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z"/><path d="m2 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z"/><path d="M7 21h10"/><path d="M12 3v18"/><path d="M3 7h2c2 0 5-1 7-2 2 1 5 2 7 2h2"/>'),
    upload: svg('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" x2="12" y1="3" y2="15"/>'),
    shapes: svg('<path d="M8.3 10a.7.7 0 0 1-.626-1.079L11.4 3a.7.7 0 0 1 1.198-.043L16.3 8.9a.7.7 0 0 1-.572 1.1Z"/><rect x="3" y="14" width="7" height="7" rx="1"/><circle cx="17.5" cy="17.5" r="3.5"/>'),
    userRoundPlus: svg('<path d="M2 21a8 8 0 0 1 13.292-6"/><circle cx="10" cy="8" r="5"/><path d="M19 16v6"/><path d="M22 19h-6"/>')
  };

  /* ================= 色板与数据 ================= */
  var PALETTE = [
    ['#eeebf9', '#5b45b8'], ['#e5eefb', '#2f63c4'], ['#e3f3ea', '#1f7a4d'], ['#fcede0', '#b25c18'],
    ['#fae7f0', '#b23a6b'], ['#e1f2f4', '#1e7378'], ['#fbf1d8', '#8a6412'], ['#e9edf2', '#47566a']
  ];
  var REC = { q1: 'A', q2: 'A', q3: 'A', q4: 'A', q5: 'A', q6: 'A', q7: 'B', q8: 'A', q9: 'A', q10: 'A', q11: 'A' };
  var P = {
    p1: { id: 'p1', name: '花火知识库', purpose: '花火活动策划的资料与对话', last: '整理 12 月第三周周报', when: '2 小时前', chats: 12, files: 30, members: ['wy', 'lm', 'xm'], role: '管理员', open: true, emoji: '🎆', c: 0 },
    p2: { id: 'p2', name: '圣诞树活动', purpose: '线下活动的方案、物料和排期', last: '生成活动海报文案', when: '昨天 16:40', chats: 5, files: 8, members: ['wy', 'xm'], role: '管理员', emoji: '🎄', c: 3 },
    p3: { id: 'p3', name: '客户周报', purpose: '', ai: '每周汇总客户反馈，生成周报', last: '汇总本周客户反馈', when: '3 天前', chats: 4, files: 2, members: ['wy'], role: '成员', emoji: '📊', c: 1 },
    p4: { id: 'p4', name: '合同审查', purpose: '', ai: '对照规则审查合同条款，标出风险', last: '审阅采购合同第三版', when: '上周四', chats: 2, files: 6, members: ['wy', 'pz'], role: '管理员', emoji: '📝', c: 4 },
    p5: { id: 'p5', name: '门店巡检', purpose: '每周门店巡查记录', last: '生成 12 家门店巡检汇总', when: '上周二', chats: 7, files: 14, members: ['wy', 'lm', 'pz', 'zl', 'xm'], role: '成员', emoji: '🏪', c: 5 },
    p6: { id: 'p6', name: '新员工入职', purpose: '入职材料与培训安排', last: '起草入职培训计划', when: '12 月 3 日', chats: 1, files: 4, members: ['wy', 'lm'], role: '成员', emoji: '🗂️', c: 7 }
  };
  var PEOPLE = { wy: ['悟', '#5b6bd6'], lm: ['铭', '#b5567f'], xm: ['马', '#2f8f6b'], pz: ['品', '#b06a2c'], zl: ['张', '#4a7fb5'] };
  var APPS = {
    space: [
      { id: 'a1', name: '园区入驻材料核验', icon: 'building', c: 1, desc: '上传入驻材料，自动核对缺项与格式', by: 'Polo 官方' },
      { id: 'a2', name: '珠宝 SKU 上架质检', icon: 'gem', c: 4, desc: '检查标题、主图与属性是否齐全', by: '花火' },
      { id: 'a3', name: '培训课后交付报告', icon: 'graduation', c: 2, desc: '按模板生成课后交付报告', by: '花火' },
      { id: 'a4', name: '门店经营周报', icon: 'chart', c: 3, desc: '汇总各门店数据，生成经营周报', by: 'Polo 官方' },
      { id: 'a5', name: '合同比对', icon: 'scale', c: 5, desc: '标出两版合同的差异', by: '花火' }
    ],
    mine: [
      { id: 'm1', name: '周报生成器', icon: 'sparkles', c: 0, desc: '', by: '仅本机' },
      { id: 'm2', name: '投票小工具', icon: 'check', c: 2, desc: '', by: '未发布' }
    ]
  };
  var TEAM_PROJECTS = [P.p1, P.p2, P.p3, P.p4, P.p5, P.p6];
  var STATE = { page: 'projects', lastQ1: null };

  function sceneData(scene) {
    if (scene === 'personal') {
      return { kind: 'personal', who: '悟知', projects: [P.p1, P.p3, P.p4], spaceApps: [], myApps: APPS.mine, openTab: false };
    }
    if (scene === 'first') {
      return {
        kind: 'team', who: '悟知', spaceApps: [], myApps: [], openTab: false,
        projects: [{ id: 'd', name: '默认项目', purpose: '', last: '', when: '', chats: 0, files: 0, members: ['wy'], role: '管理员', emoji: '📁', c: 7 }]
      };
    }
    return { kind: 'team', who: '悟知', projects: TEAM_PROJECTS, spaceApps: APPS.space, myApps: APPS.mine, openTab: true };
  }
  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; });
  }

  /* ================= 小零件 ================= */
  function tile(p, q4, cls) {
    var c = PALETTE[p.c % PALETTE.length];
    var base = 'ph-tile' + (cls ? ' ' + cls : '');
    var style = ' style="--c1:' + c[0] + ';--c2:' + c[1] + '"';
    if (q4 === 'C') return '<span class="' + base + ' is-icon"' + style + '>' + I.messageSquare + '</span>';
    if (q4 === 'B') return '<span class="' + base + ' is-emoji"' + style + '>' + p.emoji + '</span>';
    if (q4 === 'D') return '<span class="' + base + ' is-emoji"' + style + '>' + p.emoji + '<span class="ph-ai">' + I.sparkles + '</span></span>';
    return '<span class="' + base + '"' + style + '>' + esc(p.name.charAt(0)) + '</span>';
  }
  function moreBtn() { return '<button class="ph-more" aria-label="更多操作">' + I.ellipsis + '</button>'; }

  function descHtml(p, q5, cls) {
    cls = cls || 'ph-card-desc';
    if (q5 === 'C') return '';
    if (p.purpose) return '<div class="' + cls + '" title="' + esc(p.purpose) + '">' + esc(p.purpose) + '</div>';
    if (q5 === 'A' && p.ai) return '<div class="' + cls + ' is-ai" title="' + esc(p.ai) + '"><span class="ph-ai-mark">✦</span>' + esc(p.ai) + '</div>';
    return q5 === 'A' ? '<div class="' + cls + '"></div>' : '';
  }
  function lastHtml(p, q6, cls) {
    cls = cls || 'ph-card-last';
    if (q6 === 'D') return '';
    if (!p.chats) return '<div class="' + cls + ' is-empty">还没有对话</div>';
    if (q6 === 'A') return '<div class="' + cls + '"><span class="ph-k">上次</span><span class="ph-t">' + esc(p.last) + '</span><span class="ph-w">· ' + esc(p.when) + '</span></div>';
    if (q6 === 'B') return '<div class="' + cls + '"><span class="ph-t">' + p.chats + ' 个对话 · ' + p.files + ' 份文件</span><span class="ph-w">· ' + esc(p.when) + '</span></div>';
    return '<div class="' + cls + '"><span class="ph-w">' + esc(p.when) + '</span></div>';
  }
  function lastText(p, q6) {
    if (q6 === 'D') return '';
    if (!p.chats) return '还没有对话';
    if (q6 === 'A') return '上次 ' + p.last + ' · ' + p.when;
    if (q6 === 'B') return p.chats + ' 个对话 · ' + p.files + ' 份文件 · ' + p.when;
    return p.when;
  }
  function chatsMeta(p, q6) {
    if (q6 !== 'A' || !p.chats) return '';
    return '<span class="ph-meta">' + p.chats + ' 个对话</span>';
  }
  function openMark(p) {
    return p.open ? '<span class="ph-open"><i></i>已打开</span>' : '';
  }
  function membersHtml(p, q7, kind, cls) {
    cls = cls || 'ph-members';
    if (kind === 'personal' || q7 === 'D') return '';
    if (q7 === 'A') {
      var h = '<span class="ph-avatars ' + cls + '">';
      p.members.slice(0, 4).forEach(function (id) {
        var pr = PEOPLE[id];
        h += '<span class="ph-av" style="background:' + pr[1] + '">' + pr[0] + '</span>';
      });
      if (p.members.length > 4) h += '<span class="ph-av is-more">+' + (p.members.length - 4) + '</span>';
      return h + '</span>';
    }
    if (q7 === 'B') return '<span class="' + cls + '">' + p.members.length + ' 位成员</span>';
    return '<span class="ph-chip ' + cls + '">' + p.role + '</span><span class="' + cls + '">' + p.members.length + ' 位成员</span>';
  }
  function menuHtml(sel, p, on, kind) {
    if (!on) return '';
    function item(icon, t) { return '<div class="ph-menu-item">' + icon + t + '</div>'; }
    var h = '<div class="ph-menu">';
    if (sel.q7 === 'B' && kind !== 'personal') h += '<div class="ph-menu-item is-role">' + I.users + '我在这个项目是' + p.role + '</div><div class="ph-menu-sep"></div>';
    h += item(I.pin, '置顶') + item(I.pencil, '重命名') + item(I.settings, '项目设置') + item(I.users, '成员');
    h += '<div class="ph-menu-sep"></div>' + item(I.archive, '归档');
    return h + '</div>';
  }

  /* ================= 项目：三种形态 + 现状 ================= */
  function workCard(p, sel, kind, st) {
    var hover = Boolean(st.hover), menu = Boolean(st.menu) && sel.q8 !== 'C';
    var legacy = sel.q8 === 'C';
    var h = '<article class="ph-card' + (hover || menu ? ' is-hover' : '') + '" data-p="' + p.id + '">';
    h += '<div class="ph-card-top">' + tile(p, sel.q4) + '<div class="ph-card-name">' + esc(p.name) + '</div>' + (legacy ? '' : moreBtn()) + '</div>';
    h += descHtml(p, sel.q5);
    h += lastHtml(p, sel.q6);
    h += '<div class="ph-card-foot">';
    if (legacy) h += membersHtml(p, sel.q7, kind) + '<span class="ph-b-enter">进入项目' + I.chevronRight + '</span>';
    else h += chatsMeta(p, sel.q6) + openMark(p) + membersHtml(p, sel.q7, kind);
    h += '</div>';
    if (!legacy) h += '<button class="ph-btn ph-btn-sm ph-btn-continue">' + (p.chats ? '继续对话' : '开始对话') + '</button>';
    h += menuHtml(sel, p, menu, kind);
    return h + '</article>';
  }
  function listRow(p, sel, kind, st) {
    var hover = Boolean(st.hover), menu = Boolean(st.menu) && sel.q8 !== 'C';
    var legacy = sel.q8 === 'C';
    var desc = sel.q5 === 'C' ? '' : (p.purpose || (sel.q5 === 'A' && p.ai ? '✦ ' + p.ai : ''));
    var h = '<div class="ph-row' + (hover || menu ? ' is-hover' : '') + '" data-p="' + p.id + '">' + tile(p, sel.q4);
    h += '<div class="ph-row-name">' + esc(p.name) + '</div><div class="ph-row-desc">' + esc(desc) + '</div>';
    h += '<div class="ph-row-last">' + (sel.q6 === 'A' && p.chats ? '<span class="ph-k">上次 </span>' + esc(p.last) + ' · ' + esc(p.when) : esc(lastText(p, sel.q6))) + '</div>';
    h += '<div class="ph-row-meta">';
    if (legacy) h += membersHtml(p, sel.q7, kind);
    else h += (sel.q6 === 'B' ? '' : chatsMeta(p, sel.q6)) + openMark(p) + membersHtml(p, sel.q7, kind);
    h += '</div>';
    h += legacy ? '<span class="ph-enter-row">进入项目' + I.chevronRight + '</span>' : moreBtn();
    h += menuHtml(sel, p, menu, kind);
    return h + '</div>';
  }
  function coverCard(p, sel, kind, st) {
    var c = PALETTE[p.c % PALETTE.length];
    var hover = Boolean(st.hover), menu = Boolean(st.menu) && sel.q8 !== 'C';
    var legacy = sel.q8 === 'C';
    var h = '<article class="ph-cover' + (hover || menu ? ' is-hover' : '') + '" data-p="' + p.id + '" style="--c1:' + c[0] + '">';
    h += '<div class="ph-cover-band"></div><div class="ph-cover-body">';
    h += '<div class="ph-card-top">' + tile(p, sel.q4) + '<div class="ph-card-name">' + esc(p.name) + '</div>' + (legacy ? '' : moreBtn()) + '</div>';
    h += descHtml(p, sel.q5) + lastHtml(p, sel.q6);
    h += '<div class="ph-card-foot">';
    if (legacy) h += membersHtml(p, sel.q7, kind) + '<span class="ph-b-enter ph-enter-fixed">进入项目' + I.chevronRight + '</span>';
    else h += chatsMeta(p, sel.q6) + openMark(p) + membersHtml(p, sel.q7, kind);
    h += '</div></div>';
    if (!legacy) h += '<button class="ph-btn ph-btn-sm ph-btn-continue">' + (p.chats ? '继续对话' : '开始对话') + '</button>';
    h += menuHtml(sel, p, menu, kind);
    return h + '</article>';
  }
  function basicCard(p, kind) {
    var h = '<article class="ph-b-card"><div class="ph-b-card-name">' + I.messageSquare + '<span>' + esc(p.name) + '</span>' + (p.open ? '<span class="ph-chip" style="background:var(--ph-accent-soft);color:var(--ph-accent)">已打开</span>' : '') + '</div>';
    if (p.purpose) h += '<div class="ph-b-card-purpose">' + esc(p.purpose) + '</div>';
    h += '<div class="ph-b-card-foot">';
    if (kind !== 'personal') h += '<span class="ph-chip">' + p.role + '</span><span>' + p.members.length + ' 位成员</span>';
    return h + '<span class="ph-b-enter">进入项目' + I.chevronRight + '</span></div></article>';
  }
  function itemHtml(p, sel, kind, st) {
    if (sel.q3 === 'B') return listRow(p, sel, kind, st);
    if (sel.q3 === 'C') return coverCard(p, sel, kind, st);
    if (sel.q3 === 'D') return basicCard(p, kind);
    return workCard(p, sel, kind, st);
  }
  function newTile() {
    return '<div class="ph-new" role="button"><span class="ph-plus">' + I.plus + '</span>新建项目</div>';
  }
  function newListRow() {
    return '<div class="ph-row ph-row-new" role="button">' + I.plus + '新建项目</div>';
  }

  function projTitle(sel, d) {
    if (sel.q11 === 'A') return '项目';
    return d.kind === 'personal' ? '我的项目' : '我们的项目';
  }
  function projHint(sel, d) {
    if (sel.q11 === 'A') return '资料和对话都在这里';
    return d.kind === 'personal' ? '' : '和同事一起看资料、聊工作。';
  }

  function projectsSection(sel, d, probes) {
    if (sel.q1 === 'D') {
      var b = '<section class="ph-b-sec"><div class="ph-b-sec-head"><div><h2 class="ph-b-sec-title">' + projTitle(sel, d) + '</h2>' + (d.kind === 'personal' ? '' : '<p class="ph-b-sec-desc">和同事一起看资料、聊工作。</p>') + '</div>';
      b += '<div class="ph-input" style="flex:1 1 0;min-width:0">' + I.search + '搜索项目名称</div><button class="ph-btn">' + I.plus + '创建项目</button></div>';
      b += '<div class="ph-grid3">' + d.projects.slice(0, 3).map(function (p) { return basicCard(p, d.kind); }).join('') + '</div>';
      if (d.projects.length > 3) b += '<button class="ph-b-showall">查看全部（' + d.projects.length + '）</button>';
      return b + '</section>';
    }
    var list = sel.q3 === 'B';
    var hasTile = sel.q9 !== 'B';
    var n = list ? 4 : (hasTile ? 2 : 3);
    var visible = d.projects.slice(0, n);
    var st0 = { hover: Boolean(probes.hover), menu: Boolean(probes.menu) };
    var h = '<section class="ph-sec"><div class="ph-sec-head"><h2>' + projTitle(sel, d) + '</h2>';
    if (projHint(sel, d)) h += '<span class="ph-sec-hint">' + projHint(sel, d) + '</span>';
    h += '<span class="ph-spacer"></span>';
    if (d.projects.length > visible.length) h += '<button class="ph-link">全部 ' + d.projects.length + ' 个' + I.chevronRight + '</button>';
    h += '<div class="ph-input ph-search">' + I.search + '搜索项目</div>';
    if (sel.q9 !== 'C') h += '<button class="ph-btn ph-btn-sm">' + I.plus + '新建项目</button>';
    h += '</div>';
    if (list) {
      h += '<div class="ph-list">' + visible.map(function (p, i) { return itemHtml(p, sel, d.kind, i === 0 ? st0 : {}); }).join('') + (hasTile ? newListRow() : '') + '</div>';
    } else {
      h += '<div class="ph-grid">' + visible.map(function (p, i) { return itemHtml(p, sel, d.kind, i === 0 ? st0 : {}); }).join('') + (hasTile ? newTile() : '') + '</div>';
    }
    return h + '</section>';
  }

  /* ================= 应用 ================= */
  function appIcon(a, cls) {
    var c = PALETTE[a.c % PALETTE.length];
    return '<span class="' + (cls || 'ph-app-icon') + '" style="--c1:' + c[0] + ';--c2:' + c[1] + '">' + (I[a.icon] || I.shapes) + '</span>';
  }
  function appBtn(a, tag) {
    return '<button class="ph-app" title="' + esc(a.desc || a.name) + '">' + appIcon(a) + '<span class="ph-app-name">' + esc(a.name) + '</span>' + (tag ? '<span class="ph-app-tag">' + tag + '</span>' : '') + '</button>';
  }
  function appTile(a, tag, page) {
    return '<div class="ph-app-tile' + (page ? ' is-page' : '') + '" role="button">' + appIcon(a) + '<b>' + esc(a.name) + '</b><span>' + esc(a.desc || tag || '') + '</span>' + (tag ? '<span class="ph-app-tag">' + tag + '</span>' : '') + '</div>';
  }
  function stripHtml(d) {
    if (!d.spaceApps.length && !d.myApps.length) {
      return '<div class="ph-app-strip is-empty">还没有应用。在对话里让 AI 做一个，保存后会出现在这里。</div>';
    }
    var h = '<div class="ph-app-strip">';
    d.spaceApps.forEach(function (a) { h += appBtn(a, ''); });
    if (d.myApps.length) {
      if (d.spaceApps.length) h += '<div class="ph-app-div"></div>';
      d.myApps.forEach(function (a) { h += appBtn(a, '我的'); });
    }
    return h + '</div>';
  }
  function appTitle(sel) { return sel.q11 === 'A' ? '应用' : '空间应用'; }
  function appHint(sel) { return sel.q11 === 'C' ? '' : '现成的小工具，点开就能用'; }
  function appCount(d) { return d.spaceApps.length + d.myApps.length; }

  function baselineAppCard(a) {
    return '<article class="ph-b-app"><div class="ph-b-app-icon">' + esc(a.name.charAt(0)) + '</div><div class="ph-b-app-name">' + esc(a.name) + '</div><div class="ph-b-app-sub">' + esc(a.by) + '</div><div class="ph-b-app-desc">' + esc(a.desc || '暂无描述。') + '</div><button class="ph-ghost-btn">打开</button></article>';
  }
  function baselineApps(sel, d) {
    var personalSub = d.kind === 'personal';
    var h = '';
    if (d.spaceApps.length) {
      h += '<section class="ph-b-sec"><h2 class="ph-b-sec-title">空间应用</h2>';
      h += '<div class="ph-b-app-tools" style="margin-top:10px"><div><div class="ph-b-app-tools-label">搜索应用</div><div class="ph-input">名称或用途</div></div>';
      h += '<div><div class="ph-b-app-tools-label">来源</div><div class="ph-select">全部来源' + I.chevronDown + '</div></div>';
      h += '<div><div class="ph-b-app-tools-label">排序</div><div class="ph-select">最近使用' + I.chevronDown + '</div></div></div>';
      h += '<div class="ph-grid3">' + d.spaceApps.slice(0, 3).map(baselineAppCard).join('') + '</div></section>';
    }
    h += '<section class="ph-b-sec"><div style="display:flex;align-items:baseline;gap:10px;flex-wrap:wrap"><h2 class="ph-b-sec-title" style="display:inline-flex;align-items:center">我的应用<span class="ph-count">' + d.myApps.length + '</span></h2>';
    h += '<span class="ph-b-sec-desc">' + (personalSub ? '你在对话里做出来的应用。' : '你在对话里做出来的应用，发布后空间成员可见。') + '</span></div>';
    if (d.myApps.length && personalSub) h += '<div class="ph-grid3" style="margin-top:12px">' + d.myApps.map(baselineAppCard).join('') + '</div>';
    return h + '</section>';
  }
  function appsSection(sel, d) {
    if (sel.q1 === 'D' || sel.q2 === 'D') return baselineApps(sel, d);
    var h = '<section class="ph-sec"><div class="ph-sec-head"><h2>' + appTitle(sel) + '</h2>';
    if (appHint(sel)) h += '<span class="ph-sec-hint">' + appHint(sel) + '</span>';
    h += '<span class="ph-spacer"></span>';
    if (appCount(d)) h += '<button class="ph-link">全部应用' + I.chevronRight + '</button>';
    h += '</div>';
    if (sel.q2 === 'C') {
      h += '<div class="ph-app-grid">' + d.spaceApps.map(function (a) { return appTile(a, '', false); }).join('') + d.myApps.map(function (a) { return appTile(a, '我的', false); }).join('') + '</div>';
    } else {
      h += stripHtml(d);
    }
    return h + '</section>';
  }
  function appsPage(sel, d) {
    var h = '<section class="ph-sec"><div class="ph-sec-head"><h2>应用</h2><span class="ph-sec-hint">现成的小工具，点开就能用</span><span class="ph-spacer"></span><div class="ph-input ph-search" style="width:220px">' + I.search + '名称或用途</div></div>';
    if (d.spaceApps.length) h += '<div class="ph-app-sub">空间应用 · ' + d.spaceApps.length + '</div><div class="ph-app-grid is-page">' + d.spaceApps.map(function (a) { return appTile(a, '', true); }).join('') + '</div>';
    if (d.myApps.length) h += '<div class="ph-app-sub">我的应用 · ' + d.myApps.length + '</div><div class="ph-app-grid is-page">' + d.myApps.map(function (a) { return appTile(a, '我的', true); }).join('') + '</div>';
    if (!appCount(d)) h += '<div class="ph-app-strip is-empty" style="border-radius:16px">此空间还没有可访问的应用。</div>';
    return h + '</section>';
  }

  /* ================= 顶部：标题行 / 继续卡 / 启动台 / 页签 ================= */
  function topbar(d) {
    var h = '<div class="ph-topbar"><span class="ph-tab is-active">' + I.home + '首页</span>';
    if (d.openTab) h += '<span class="ph-tab">' + I.folder + '花火知识库<span class="ph-tab-x">' + I.x + '</span></span>';
    h += '<div class="ph-topbar-right"><span><i class="ph-space-dot"></i>' + (d.kind === 'personal' ? '我的空间' : '花火') + '</span><span class="ph-bell">' + I.bell + '</span><span class="ph-avatar">悟</span></div></div>';
    return h;
  }
  function seg() {
    return '<div class="ph-seg" role="tablist"><button type="button" role="tab" data-act="seg" data-v="projects" class="' + (STATE.page === 'projects' ? 'is-active' : '') + '">项目</button><button type="button" role="tab" data-act="seg" data-v="apps" class="' + (STATE.page === 'apps' ? 'is-active' : '') + '">应用</button></div>';
  }
  function hero(sel, d) {
    if (sel.q1 === 'D') {
      return '<div class="ph-b-hero"><div><h1>首页</h1><p>' + (d.kind === 'personal' ? '把资料放进项目，随时开聊。' : '企业分发给你的工作应用。') + '</p></div>' + (d.kind === 'personal' ? '<button class="ph-b-circles">' + I.userRoundPlus + '我的圈子</button>' : '') + '</div>';
    }
    var title, lead;
    if (sel.q11 === 'A') {
      title = '下午好，' + d.who;
      lead = d.kind === 'personal' ? '回到项目继续，资料和对话都在里面。' : '项目里放着资料和对话，和 AI 一起把事做完。';
    } else {
      title = '首页';
      lead = d.kind === 'personal' ? '把资料放进项目，随时开聊。' : (sel.q11 === 'B' ? '回到项目继续干活，或打开一个应用。' : '企业分发给你的工作应用。');
    }
    var right = (sel.q1 === 'B' ? seg() : '') + (d.kind === 'personal' ? '<button class="ph-link is-muted">' + I.userRoundPlus + '我的圈子</button>' : '');
    return '<div class="ph-hero"><div class="ph-hero-main"><h1>' + title + '</h1><span class="ph-lead">' + lead + '</span></div><div class="ph-hero-right">' + right + '</div></div>';
  }
  function continueCard(p, sel, kind) {
    var last = p.chats ? '上次：' + p.last + ' · ' + p.when : '还没有对话，进去说第一句就开始了';
    return '<section class="ph-continue">' + tile(p, sel.q4) + '<div class="ph-continue-main"><div class="ph-continue-k">继续上次</div><div class="ph-continue-name">' + esc(p.name) + '</div><div class="ph-continue-last">' + esc(last) + '</div></div>'
      + (kind !== 'personal' && p.members.length > 1 && sel.q7 !== 'D' ? membersHtml(p, sel.q7 === 'C' ? 'A' : (sel.q7 === 'A' ? 'A' : 'B'), kind, 'ph-continue-members') : '')
      + '<button class="ph-btn ph-btn-sm">' + (p.chats ? '继续对话' : '开始对话') + '</button>' + moreBtn() + '</section>';
  }
  function startBlock(d, sel) {
    var p = d.projects[0];
    function sugg(icon, t) { return '<button class="ph-sugg">' + icon + t + '</button>'; }
    return '<section class="ph-start"><div class="ph-start-input"><span class="ph-ph">想做什么？在</span><span class="ph-proj-chip">' + tile(p, sel.q4 === 'C' ? 'A' : sel.q4) + esc(p.name) + I.chevronDown + '</span><span class="ph-ph">里</span><span class="ph-caret"></span></div>'
      + '<div class="ph-start-foot">' + sugg(I.upload, '把资料拖进来，让它先读懂') + sugg(I.fileText, '写一份周报') + sugg(I.shapes, '做一个网页小工具') + '<button class="ph-send" aria-label="发送">' + I.arrowUp + '</button></div></section>';
  }
  function guideBlock(q10) {
    if (q10 === 'D') return '';
    if (q10 === 'B') {
      return '<section class="ph-sample"><span class="ph-sample-icon">' + I.sparkles + '</span><div class="ph-sample-main"><b>不知道放什么？先逛逛示例项目</b><span>里面有示例资料和 3 个现成的问题，照着问一遍就会了。</span></div><button class="ph-btn ph-btn-sm">试用示例项目</button></section>';
    }
    if (q10 === 'C') {
      function chip(icon, t) { return '<button class="ph-sugg">' + icon + t + '</button>'; }
      return '<div class="ph-chips-row"><span class="ph-k">第一次来？试试：</span>' + chip(I.upload, '把资料拖进项目') + chip(I.fileText, '写一份周报') + chip(I.shapes, '让 AI 做个小工具') + '</div>';
    }
    function step(n, t, s) { return '<div class="ph-step"><span class="ph-step-n">' + n + '</span><div><b>' + t + '</b><span>' + s + '</span></div></div>'; }
    return '<section class="ph-guide"><div class="ph-guide-head"><b>第一次用？三步就上手</b><span>点任意一步直接开始</span></div>'
      + step(1, '新建一个项目', '一件事一个项目，资料和对话都放里面') + step(2, '把资料拖进来', '文档、表格、图片都行，AI 能读懂') + step(3, '直接问它', '比如「根据这些资料写一份周报」') + '</section>';
  }

  /* ================= 舞台 ================= */
  function renderStage(ctx) {
    var sel = ctx.selections || {};
    var probes = ctx.probes || {};
    var scene = ctx.scene || 'team';
    var q1 = sel.q1 || 'A';
    if (STATE.lastQ1 !== q1) { STATE.lastQ1 = q1; STATE.page = 'projects'; }
    var d = sceneData(scene);
    var isBase = q1 === 'D';
    var appsFirst = sel.q2 === 'B' && !isBase;

    var h = '<div class="ph-scope"><div class="ph-window" data-dir="' + q1 + '" data-page="' + (q1 === 'B' ? STATE.page : '') + '">';
    h += topbar(d);
    h += '<div class="ph-page">';
    h += hero(sel, d);
    if (q1 === 'A') h += continueCard(d.projects[0], sel, d.kind);
    if (q1 === 'C') h += startBlock(d, sel);
    if (scene === 'first' && !isBase) h += guideBlock(sel.q10);
    if (q1 === 'B' && STATE.page === 'apps') {
      h += appsPage(sel, d);
    } else {
      if (appsFirst) h += appsSection(sel, d);
      h += projectsSection(sel, d, probes);
      if (!appsFirst) h += appsSection(sel, d);
    }
    h += '</div></div></div>';
    return h;
  }

  /* ================= Mini 缩略图 ================= */
  function m(inner, capL, capR) {
    return '<div class="ph-m">' + ((capL || capR) ? '<div class="ph-m-cap"><b>' + (capL || '') + '</b><span>' + (capR || '') + '</span></div>' : '') + inner + '</div>';
  }
  function sk(t, cls) { return '<div class="ph-sk ' + (cls || '') + '">' + t + '</div>'; }
  function row3(inner, cls) { return '<div class="ph-sk-row ' + (cls || '') + '">' + inner + '</div>'; }
  var CARD_SK = sk('项目', 'is-card is-tall');
  var CARDS_SK = row3(CARD_SK + CARD_SK + CARD_SK);
  var DOTS = (function () {
    var s = '<div class="ph-dots">';
    [0, 1, 2, 3, 4].forEach(function (i) { s += '<i style="--c1:' + PALETTE[i][0] + '"></i>'; });
    return s + '</div>';
  })();
  function selFor(q, o) { var s = {}; Object.keys(REC).forEach(function (k) { s[k] = REC[k]; }); s[q] = o; return s; }
  function miniCard(sel, hover) { return m(workCard(P.p1, sel, 'team', { hover: hover !== false, menu: false })); }

  function renderMini(qId, optId) {
    var sel = selFor(qId, optId);
    if (qId === 'q1') {
      if (optId === 'A') return m(sk('下午好，悟知 · 项目里放着资料和对话', 'is-title') + sk('继续上次 · 花火知识库 · 2 小时前 · [继续对话]', 'is-hl') + CARDS_SK + DOTS, '首屏 = 继续上次', '项目卡 → 应用图标行在底部');
      if (optId === 'B') return m(sk('首页　[ 项目 | 应用 ]', 'is-title') + CARDS_SK + sk('应用在另一个页签：图标宫格', ''), '项目、应用两个页签', '首页只剩项目');
      if (optId === 'C') return m(sk('下午好，悟知', 'is-title') + sk('想做什么？在「花火知识库 ▾」里 __', 'is-hl') + sk('把资料拖进来 · 写一份周报 · 做个小工具', '') + CARDS_SK + DOTS, '首屏 = 开始一件事', '项目卡 → 应用图标行在底部');
      return m(sk('首页', 'is-bigtitle') + sk('企业分发给你的工作应用。', '') + sk('我们的项目　[搜索项目名称]　[+ 创建项目]', '') + CARDS_SK + sk('空间应用：一张大卡片约 210px 高', 'is-card'), '线上现状', '项目区块 → 应用大卡片');
    }
    if (qId === 'q2') {
      if (optId === 'A') return m(CARDS_SK + sk(DOTS, 'is-hl'), '页面底部一行图标', '项目占主体，应用点到即用');
      if (optId === 'B') return m(sk(DOTS, 'is-hl') + CARDS_SK, '项目上方一行图标', '先用应用的人少滚一屏');
      if (optId === 'C') return m(CARDS_SK + sk('应用　现成的小工具，点开就能用', 'is-title') + sk('▣ 园区入驻材料核验　▣ 珠宝 SKU 上架质检　▣ 合同比对', 'is-hl'), '独立区块、小图标宫格', '带名称和一句话说明');
      return m(CARDS_SK + sk('空间应用　[搜索] [来源] [排序]', 'is-title') + sk('▣ 大卡片\n名称 · 来源 · 描述三行 · 打开', 'is-card is-tall'), '线上现状', '一张应用卡 ≈ 两张项目卡高');
    }
    if (qId === 'q3') {
      if (optId === 'A') return m(workCard(P.p1, sel, 'team', { hover: true, menu: false }), '卡片网格', '信息最全，一屏 3 列');
      if (optId === 'B') return m('<div class="ph-list">' + listRow(P.p1, sel, 'team', { hover: true, menu: false }) + listRow(P.p2, sel, 'team', {}) + '</div>', '一行一个项目', '项目多时最省空间');
      if (optId === 'C') return m(coverCard(P.p1, sel, 'team', { hover: true, menu: false }), '带彩色封面', '最好看，占高一些');
      return m(basicCard(P.p1, 'team'), '线上现状', '只有名称、角色、人数');
    }
    if (qId === 'q4') {
      var ps = [P.p1, P.p2, P.p3];
      var tiles = '<div class="ph-m-tiles">' + ps.map(function (p) { return tile(p, optId); }).join('') + '</div>';
      var note = { A: '按名称自动配色，同名的也不会认错', B: '新建项目时自己挑一个，随时能换', C: '所有项目同一个图标，只能靠名字认', D: '建好后 AI 按用途自动配一个，不满意可以换' }[optId];
      return m(tiles + '<div class="ph-m-note">' + note + '</div>');
    }
    if (qId === 'q5') {
      var l1 = '花火活动策划的资料与对话';
      if (optId === 'A') return m(sk(l1) + sk('✦ 每周汇总客户反馈，生成周报', 'is-hl'), '填了用填的', '没填的 AI 补一句（✦ 标记，可改）');
      if (optId === 'B') return m(sk(l1) + sk('（空）', ''), '只显示填写的项目介绍', '没填的卡片少一行');
      return m(sk('（不显示）', ''), '卡片更紧凑', '靠名称和「上次」一行识别');
    }
    if (qId === 'q6') {
      if (optId === 'A') return m(sk('上次 整理 12 月第三周周报 · 2 小时前', 'is-hl') + sk('12 个对话'), '上次在做什么', '接着上次继续，最省脑子');
      if (optId === 'B') return m(sk('12 个对话 · 30 份文件 · 2 小时前', 'is-hl'), '数量概览', '一眼看出里面有多少东西');
      if (optId === 'C') return m(sk('2 小时前', 'is-hl'), '只显示时间', '最克制');
      return m(sk('管理员　1 位成员', ''), '线上现状', '不显示任何活动信息');
    }
    if (qId === 'q7') {
      if (optId === 'A') return m(sk('<span class="ph-avatars"><span class="ph-av" style="background:#5b6bd6">悟</span><span class="ph-av" style="background:#b5567f">铭</span><span class="ph-av" style="background:#2f8f6b">马</span></span>'), '成员头像堆叠', '一眼看到谁在里头');
      if (optId === 'B') return m(sk('3 位成员'), '只显示人数', '「管理员/成员」收进 ⋯ 菜单');
      if (optId === 'C') return m(sk('<span class="ph-chip">管理员</span>　1 位成员'), '线上现状', '角色徽标 + 人数');
      return m('<div class="ph-m-empty">卡片上不显示成员</div>', '不显示', '个人空间现在就是这样');
    }
    if (qId === 'q8') return miniCard(sel, true);
    if (qId === 'q9') {
      var head = function (btn) { return sk('项目' + (btn ? '　[搜索]　[+ 新建项目]' : '　[搜索]')); };
      if (optId === 'A') return m(head(true) + row3(CARD_SK + CARD_SK + sk('＋ 新建项目', 'is-card is-hl')), '标题行按钮 + 末尾虚线卡', '两个入口都在');
      if (optId === 'B') return m(head(true) + CARDS_SK, '只留标题行按钮', '线上现状');
      return m(head(false) + row3(CARD_SK + CARD_SK + sk('＋ 新建项目', 'is-card is-hl')), '只留末尾虚线卡', '标题行更干净');
    }
    if (qId === 'q10') {
      if (optId === 'A') return m(guideBlock('A'), '三步上手卡', '只在新用户回来时出现');
      if (optId === 'B') return m(guideBlock('B'), '示例项目', '照着做一遍就会');
      if (optId === 'C') return m(guideBlock('C'), '一行起步动作', '最轻');
      return m(workCard({ q3: 'A', q4: 'A', q5: 'A', q6: 'A', q7: 'B', q8: 'A' }, sceneData('first').projects[0], 'team', {}), '线上现状', '只有一张默认项目卡');
    }
    if (qId === 'q11') {
      if (optId === 'A') return m('<div class="ph-m-hero"><b>下午好，悟知</b><span>项目里放着资料和对话，和 AI 一起把事做完。</span></div>' + sk('项目　资料和对话都在这里', 'is-title') + sk('应用　现成的小工具，点开就能用', 'is-title'), '新文案', '用一句话讲清项目和应用');
      if (optId === 'B') return m('<div class="ph-m-hero"><b>首页</b><span>回到项目继续干活，或打开一个应用。</span></div>' + sk('我们的项目　和同事一起看资料、聊工作。', 'is-title') + sk('空间应用　现成的小工具，点开就能用', 'is-title'), '保留区块名', '只给应用补一句说明');
      return m('<div class="ph-m-hero"><b style="font-size:17px;letter-spacing:-0.05em">首页</b><span>企业分发给你的工作应用。</span></div>' + sk('我们的项目　和同事一起看资料、聊工作。', 'is-title') + sk('空间应用', 'is-title'), '线上现状', '标题讲的是应用，内容却先是项目');
    }
    return '';
  }

  /* ================= 摘要与交互 ================= */
  var LBL = {
    q1: { A: '继续工作首页', B: '项目 / 应用双页签', C: '开始启动台', D: '现状首页' },
    q2: { A: '应用收成底部图标行', B: '应用图标行放顶部', C: '应用独立小宫格', D: '应用大卡片（现状）' },
    q3: { A: '工作卡', B: '紧凑列表', C: '封面卡', D: '现状极简卡' },
    q4: { A: '彩色首字母图标', B: '自选 emoji 图标', C: '统一图标（现状）', D: 'AI 配 emoji 图标' },
    q5: { A: '简介：我填的 + AI 补', B: '简介：只显示我填的', C: '不显示简介' },
    q6: { A: '上次对话 + 对话数', B: '对话数·文件数·时间', C: '只显示时间', D: '不显示活动（现状）' },
    q7: { A: '成员头像', B: '人数、去掉角色徽标', C: '角色徽标 + 人数（现状）', D: '不显示成员' },
    q8: { A: '整卡可点 + 悬停出继续/⋯', B: '整卡可点 + 悬停出⋯', C: '固定「进入项目」（现状）' },
    q9: { A: '标题行按钮 + 末尾新建卡', B: '只留标题行按钮（现状）', C: '只留末尾新建卡' },
    q10: { A: '三步上手卡', B: '示例项目', C: '一行起步动作', D: '不做引导（现状）' },
    q11: { A: '问候语 + 项目/应用各一句说明', B: '保留区块名、只给应用加说明', C: '现状文案' }
  };
  function renderSummary(ctx) {
    var sel = ctx.selections || {};
    var order = ['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7', 'q8', 'q9', 'q10', 'q11'];
    var parts = [];
    order.forEach(function (k) {
      if (k === 'q2' && sel.q1 === 'B') { parts.push('应用在独立页签里'); return; }
      if (k === 'q10' && ctx.scene !== 'first') { return; }
      var v = LBL[k][sel[k]];
      if (v) parts.push(v);
    });
    return (ctx.isComparingBaseline ? '现状：' : '当前组合：') + parts.join(' · ');
  }
  function afterRender(stageEl, ctx, api) {
    if (!stageEl || !api) return;
    stageEl.querySelectorAll('[data-act="seg"]').forEach(function (b) {
      b.addEventListener('click', function () {
        STATE.page = b.getAttribute('data-v');
        api.rerender();
      });
    });
  }

  window.UI_GRILLING_PREVIEW = {
    renderStage: renderStage,
    renderMini: renderMini,
    renderSummary: renderSummary,
    afterRender: afterRender
  };
})();

