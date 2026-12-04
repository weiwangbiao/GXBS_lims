// ==UserScript==
// @name         LIMS 助手 · 浮动面板版
// @namespace    https://hima.eu.org/
// @version      2.4.0
// @description  LIMS 样品/任务查询、质控样抽取、标准品信息查看，界面为可拖动、可折叠、可缩放的浮动面板
// @match        http://59.211.223.38:8080/*
// @grant        GM_xmlhttpRequest
// @connect      api.hima.eu.org
// @connect      59.211.223.38
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    /* ========================= 配置 ========================= */
    const LIMS_HOST = 'http://59.211.223.38:8080';   // 换服务器改这里
    const API_HOST = 'https://api.hima.eu.org';
    const LS_SAMPLES = 'samples';
    const LS_FILTERS = 'data_opts';
    const LS_UI = 'fxcklims.ui.v2';

    /* ========================= 基础工具 ========================= */
    const $ = (sel, root = document) => root.querySelector(sel);
    const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

    const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ESC_MAP[c]);

    const safeGet = (obj, path, dft = null) => {
        const val = path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
        return val === undefined || val === null ? dft : val;
    };

    const readLS = (key, dft = null) => {
        try { const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : dft; }
        catch (e) { return dft; }
    };
    const writeLS = (key, val) => {
        try { localStorage.setItem(key, JSON.stringify(val)); return true; }
        catch (e) { return false; }
    };

    /**
     * 统一 POST（站内同源请求用这个）：带 cookie、统一错误处理、
     * 显式 referrerPolicy: no-referrer，避免被站点或网关的 referrer 策略拦掉
     */
    async function postJSON(url, body, opts = {}) {
        const res = await fetch(url, {
            method: opts.method || 'POST',
            credentials: opts.credentials || 'include',
            referrerPolicy: opts.referrerPolicy || 'no-referrer',
            mode: opts.mode || 'cors',
            cache: 'no-store',
            headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
            body: typeof body === 'string' ? body : JSON.stringify(body)
        });
        const text = await res.text();
        if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText || ''}`.trim() + (text ? `：${text.slice(0, 80)}` : ''));
        if (!text) return {};
        try { return JSON.parse(text); }
        catch (e) { throw new Error('返回内容不是合法 JSON（可能登录已失效）：' + text.slice(0, 80)); }
    }

    /* ---------- 跨域请求：优先 GM_xmlhttpRequest，绕开 CORS / Referrer 限制 ---------- */
    const HAS_GM = typeof GM_xmlhttpRequest === 'function';

    function gmPost(url, data, timeout = 30000) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'POST',
                url,
                headers: { 'Content-Type': 'application/json' },
                data: JSON.stringify(data),
                timeout,
                responseType: 'text',
                // 关键：不带 Referer，也不带页面 cookie 去第三方域
                referrer: '',
                onload(res) {
                    if (res.status >= 200 && res.status < 300) {
                        const txt = res.responseText || '';
                        if (!txt) return resolve({});
                        try { resolve(JSON.parse(txt)); }
                        catch (e) { reject(Object.assign(new Error('返回内容不是合法 JSON：' + txt.slice(0, 80)), { stage: 'body' })); }
                        return;
                    }
                    reject(Object.assign(
                        new Error(`HTTP ${res.status}` + (res.responseText ? `：${res.responseText.slice(0, 80)}` : '')),
                        { stage: 'http', status: res.status }
                    ));
                },
                onerror() { reject(Object.assign(new Error('网络层失败（GM 未能发出请求）'), { stage: 'network' })); },
                ontimeout() { reject(Object.assign(new Error(`请求超时（${timeout / 1000}s）`), { stage: 'network' })); }
            });
        });
    }

    /**
     * 第三方接口统一走这里：
     * 1) 优先 GM 通道（不受 CORS / Referrer 限制，DevTools 的网络面板看不到它，属正常现象）
     * 2) 仅当 GM 在网络层失败时，才回退 fetch 再发一次（避免服务端已处理却又重复提交）
     * 所有请求都会在控制台打点，便于确认到底发没发出去
     */
    async function apiPost(path, data) {
        const url = API_HOST + path;
        const payload = JSON.stringify(data);
        console.log(`[api] POST ${url}，约 ${(payload.length / 1024).toFixed(1)} KB`);

        if (HAS_GM) {
            try {
                const r = await gmPost(url, data);
                console.log('[api] GM 通道成功', r);
                return r;
            } catch (e1) {
                if (e1.stage !== 'network') {
                    console.warn('[api] GM 返回异常（不重发，避免重复入库）：', e1.message);
                    throw e1;
                }
                console.warn('[api] GM 网络层失败，回退 fetch 重试：', e1.message);
                try {
                    const r = await postJSON(url, data, { credentials: 'omit' });
                    console.log('[api] fetch 回退成功', r);
                    return r;
                } catch (e2) {
                    throw new Error(`GM：${e1.message}；fetch：${e2.message}`);
                }
            }
        }

        const r = await postJSON(url, data, { credentials: 'omit' });
        console.log('[api] fetch 成功', r);
        return r;
    }

    /**
     * 并发池：固定 limit 个 worker 依次取任务，避免原脚本里 next() 递归自调用的问题
     */
    async function mapLimit(items, limit, worker, onProgress) {
        const results = new Array(items.length);
        let cursor = 0, done = 0;
        const size = Math.max(1, Math.min(limit, items.length || 1));
        const run = async () => {
            while (true) {
                const i = cursor++;
                if (i >= items.length) return;
                results[i] = await worker(items[i], i);
                done++;
                onProgress && onProgress(done, items.length);
            }
        };
        await Promise.all(Array.from({ length: size }, run));
        return results;
    }

    /** 复制文本：https 走 Clipboard API，http 环境回退 execCommand */
    async function copyText(text) {
        if (!text) return false;
        try {
            if (navigator.clipboard && window.isSecureContext) {
                await navigator.clipboard.writeText(text);
                return true;
            }
        } catch (e) { /* 继续走回退 */ }
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0;';
        document.body.appendChild(ta);
        ta.select();
        let ok = false;
        try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
        document.body.removeChild(ta);
        return ok;
    }

    /* ========================= 面板状态与 UI 骨架 ========================= */
    const state = {
        samples: null,      // { cyds, ypfzs, yps, QCs }
        visibleIds: [],     // 当前表格展示的样品编号
        renderKind: 'samples',   // samples | detail | oos —— 决定筛选时是重渲染还是隐藏行
        adv: { page: 1, pageNumber: 1, totalPages: 1, query: {} }
    };

    const ui = {};

    const STYLE = `
#flx-panel{position:fixed;z-index:2147483000;display:flex;flex-direction:column;
  background:#fff;border:1px solid #ccd6dd;border-radius:10px;overflow:hidden;
  box-shadow:0 12px 32px rgba(15,40,60,.20);
  font:13px/1.55 "Microsoft YaHei",system-ui,-apple-system,sans-serif;color:#1f2d3d;
  min-width:340px;min-height:46px;}
#flx-panel.collapsed{width:auto!important;height:46px!important;}
#flx-panel .flx-head{display:flex;align-items:center;gap:8px;height:44px;flex:0 0 44px;
  padding:0 8px 0 12px;background:#00b8af;color:#fff;cursor:move;user-select:none;}
#flx-panel .flx-dot{width:8px;height:8px;border-radius:50%;background:#fff;opacity:.85;flex:0 0 8px;}
#flx-panel .flx-title{font-weight:600;letter-spacing:.5px;white-space:nowrap;}
#flx-panel .flx-status{margin-left:4px;font-size:12px;opacity:.92;white-space:nowrap;
  overflow:hidden;text-overflow:ellipsis;max-width:280px;}
#flx-panel .flx-status.warn{color:#ffe08a;}
#flx-panel .flx-status.err{color:#ffd0d0;font-weight:600;}
#flx-panel .flx-head-actions{margin-left:auto;display:flex;gap:4px;}
#flx-panel .flx-ico{width:26px;height:26px;line-height:1;border:0;border-radius:6px;
  background:rgba(255,255,255,.18);color:#fff;cursor:pointer;font-size:15px;padding:0;}
#flx-panel .flx-ico:hover{background:rgba(255,255,255,.34);}
#flx-panel .flx-ico.wide{width:auto;padding:0 8px;font-size:11px;}
#flx-panel .flx-ico.wide.off{opacity:.55;text-decoration:line-through;}
#flx-panel .flx-body{flex:1 1 auto;overflow:auto;padding:10px 12px 14px;background:#fbfdfd;}
#flx-panel.collapsed .flx-body,#flx-panel.collapsed .flx-resize{display:none;}
#flx-panel .flx-progress{display:flex;align-items:center;gap:8px;margin:0 0 8px;}
#flx-panel .flx-progress .bar{flex:1 1 auto;height:6px;border-radius:4px;background:#e4ecec;overflow:hidden;}
#flx-panel .flx-progress .bar i{display:block;height:100%;width:0;background:#00b8af;transition:width .2s;}
#flx-panel .flx-progress .txt{font-size:12px;color:#5b7080;white-space:nowrap;}
#flx-panel .flx-sec{border:1px solid #e3ecec;border-radius:8px;background:#fff;padding:8px 10px;margin-bottom:8px;}
#flx-panel .flx-sec-title{display:flex;align-items:center;gap:6px;font-weight:600;color:#0e6f6a;margin:0 0 6px;font-size:12px;}
#flx-panel .flx-sec-title .tag{font-weight:400;color:#8aa0a8;font-size:11px;}
#flx-panel .flx-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:4px 0;}
#flx-panel .flx-label{color:#5b7080;white-space:nowrap;}
#flx-panel input[type=text],#flx-panel input[type=number],#flx-panel select{
  height:28px;padding:0 8px;border:1px solid #cfdbe0;border-radius:6px;background:#fff;
  font:13px/26px "Microsoft YaHei",system-ui,sans-serif;color:#1f2d3d;outline:none;}
#flx-panel input[type=text]{width:150px;}
#flx-panel input[type=number]{width:74px;}
#flx-panel input.w120{width:118px;}
#flx-panel input.w72{width:66px;}
#flx-panel .flx-row-tight{gap:5px;margin:2px 0;}
#flx-panel .flx-row-tight button{height:26px;padding:0 9px;font-size:12px;}
#flx-panel .flx-row-tight input{height:26px;}
#flx-panel .flx-row-tight .flx-label{font-size:12px;}
#flx-panel input:focus,#flx-panel select:focus{border-color:#00b8af;box-shadow:0 0 0 2px rgba(0,184,175,.15);}
#flx-panel button{border:1px solid #00a89f;background:#00b8af;color:#fff;border-radius:6px;
  height:28px;padding:0 12px;font:13px/26px "Microsoft YaHei",system-ui,sans-serif;cursor:pointer;}
#flx-panel button:hover{background:#00a497;}
#flx-panel button:active{transform:translateY(1px);}
#flx-panel button.ghost{background:#fff;color:#0e6f6a;}
#flx-panel button.ghost:hover{background:#effaf9;}
#flx-panel button:disabled{background:#c9d6d6;border-color:#c9d6d6;cursor:not-allowed;}
#flx-panel .flx-out{overflow:auto;border-radius:6px;}
#flx-panel table{border-collapse:collapse;width:100%;font-size:12px;}
#flx-panel table th,#flx-panel table td{border:1px solid #dfe8e8;padding:4px 6px;text-align:left;vertical-align:top;}
#flx-panel table th{background:#00b8af;color:#fff;font-weight:600;position:sticky;top:0;z-index:1;}
#flx-panel table tr.odd td{background:#f3fbfa;}
#flx-panel table tr.even td{background:#fff;}
#flx-panel table th select{width:100%;height:24px;background:#009a92;color:#fff;border:0;font-size:12px;}
#flx-panel table th select option{background:#fff;color:#1f2d3d;}
#flx-panel table th select.flx-hfilter,#flx-panel table th select.flx-filter{margin-top:3px;}
#flx-panel table th input.flx-hfilter-input{width:100%;height:22px;margin-top:3px;padding:0 5px;
  border:0;border-radius:4px;background:#fff;color:#1f2d3d;font-size:11px;outline:none;}
#flx-panel .flx-empty{color:#8aa0a8;text-align:center;padding:18px 6px;font-size:12px;}
#flx-panel .sinfo{cursor:pointer;color:#0e6f6a;}
#flx-panel .sinfo:hover{background:#e8f7f6!important;}
#flx-panel .flx-cond{display:flex;align-items:center;gap:6px;margin:4px 0;}
#flx-panel .flx-cond select{width:118px;}
#flx-panel .flx-cond input{flex:1 1 auto;}
#flx-panel .flx-cond .del{width:26px;padding:0;background:#fff;color:#c0392b;border-color:#e6c3bf;}
#flx-panel .flx-cond .del:hover{background:#fff3f2;}
#flx-panel .flx-note{font-size:11px;color:#8aa0a8;line-height:1.5;}
#flx-panel table th{position:sticky;top:0;}
#flx-panel .flx-grip{position:absolute;top:0;right:-3px;width:7px;height:100%;cursor:col-resize;z-index:4;}
#flx-panel .flx-grip::after{content:"";position:absolute;top:0;right:3px;width:1px;height:100%;background:rgba(255,255,255,.55);}
#flx-panel .flx-grip:hover::after{background:#fff;box-shadow:0 0 0 1px rgba(0,0,0,.12);}
#flx-panel .flx-resize{position:absolute;right:0;bottom:0;width:16px;height:16px;cursor:nwse-resize;
  background:linear-gradient(135deg,transparent 46%,#b9c9ce 46%,#b9c9ce 58%,transparent 58%);}
#flx-panel .flx-top{position:absolute;right:14px;bottom:26px;width:34px;height:34px;padding:0;
  border:0;border-radius:50%;background:rgba(0,184,175,.94);color:#fff;font-size:16px;line-height:34px;
  text-align:center;cursor:pointer;z-index:8;box-shadow:0 4px 14px rgba(0,40,40,.28);}
#flx-panel .flx-top:hover{background:#00a497;}
#flx-panel .flx-top[hidden]{display:none;}
`;

    /* --------------------- 面板 DOM --------------------- */
    function mountPanel() {
        if ($('#flx-panel')) return;

        const style = document.createElement('style');
        style.textContent = STYLE;
        document.head.appendChild(style);

        const panel = document.createElement('div');
        panel.id = 'flx-panel';
        panel.innerHTML = `
<div class="flx-head" data-role="head">
  <span class="flx-dot"></span>
  <span class="flx-title">LIMS 助手</span>
  <span class="flx-status" data-role="status"></span>
  <div class="flx-head-actions">
    <button class="flx-ico wide" data-act="autoHide" data-role="autoHideBtn" title="鼠标离开自动收起（点击切换）">自动收起</button>
    <button class="flx-ico" data-act="collapse" title="收起 / 展开">—</button>
  </div>
</div>
<div class="flx-body">
  <div class="flx-progress" data-role="progress" hidden>
    <div class="bar"><i data-role="progressBar"></i></div>
    <span class="txt" data-role="progressText"></span>
  </div>

  <section class="flx-sec">
    <div class="flx-sec-title">查询 <span class="tag">样品编号 / 任务号 / 质控样数量</span></div>
    <div class="flx-row flx-row-tight">
      <span class="flx-label">样品编号</span>
      <input type="text" class="w120" data-role="sampleNo" placeholder="样品编号">
      <button data-act="detail">查任务</button>

      <span class="flx-label" style="margin-left:8px">任务号</span>
      <input type="text" class="w120" data-role="orderNo" placeholder="任务号">
      <button data-act="samples">查样品</button>
      <button class="ghost" data-act="runResult">查质控</button>

      <span class="flx-label" style="margin-left:8px">数量</span>
      <input type="number" class="w72" data-role="updateNum" step="100" min="1" value="200">
      <button class="ghost" data-act="updateQC">更新质控库</button>
    </div>
  </section>

  <section class="flx-sec">
    <div class="flx-sec-title">
      质控条件查询
      <button class="ghost" data-act="advToggle" data-role="advToggle" style="margin-left:auto;height:22px;font-size:12px;padding:0 8px;">展开</button>
    </div>
    <div data-role="advBox" hidden>
      <div data-role="advConds"></div>
      <div class="flx-row">
        <button class="ghost" data-act="advAdd">+ 添加条件</button>
        <button data-act="advSubmit">查询</button>
        <span class="flx-label" data-role="advPage"></span>
      </div>
      <div class="flx-note">条件为 AND 关系，字段自动追加 _CISC 后缀；回车可直接查询。结果表的每列表头都有下拉筛选。</div>
    </div>
  </section>

  <section class="flx-sec">
    <div class="flx-sec-title">结果 <span class="tag" data-role="outHint"></span></div>
    <div class="flx-out" data-role="output">
      <div class="flx-empty">暂无样品数据。输入任务号后点击「查样品」。</div>
    </div>
  </section>
</div>
<div class="flx-resize" data-role="resize"></div>
<button class="flx-top" data-act="toTop" title="回到顶部（结果区已滚动时出现）" hidden>↑</button>`;

        document.body.appendChild(panel);

        ui.panel = panel;
        ui.head = $('[data-role="head"]', panel);
        ui.status = $('[data-role="status"]', panel);
        ui.progress = $('[data-role="progress"]', panel);
        ui.progressBar = $('[data-role="progressBar"]', panel);
        ui.progressText = $('[data-role="progressText"]', panel);
        ui.output = $('[data-role="output"]', panel);
        ui.outHint = $('[data-role="outHint"]', panel);
        ui.sampleNo = $('[data-role="sampleNo"]', panel);
        ui.orderNo = $('[data-role="orderNo"]', panel);
        ui.updateNum = $('[data-role="updateNum"]', panel);
        ui.advBox = $('[data-role="advBox"]', panel);
        ui.advConds = $('[data-role="advConds"]', panel);
        ui.advPage = $('[data-role="advPage"]', panel);
        ui.advToggle = $('[data-role="advToggle"]', panel);
        ui.body = $('.flx-body', panel);
        ui.topBtn = $('[data-act="toTop"]', panel);

        restoreUI();
        bindPanelEvents();
        buildAdvancedForm();
    }

    /* --------------------- 面板位置 / 折叠 / 缩放 --------------------- */
    const prefs = { autoHide: true };   // 鼠标离开自动收起

    function restoreUI() {
        const saved = readLS(LS_UI, null);
        const p = ui.panel;
        if (saved && typeof saved.left === 'number') {
            p.style.left = saved.left + 'px';
            p.style.top = saved.top + 'px';
            p.style.width = Math.max(340, saved.width) + 'px';
            p.style.height = Math.max(120, saved.height) + 'px';
        } else {
            p.style.width = Math.min(820, window.innerWidth - 48) + 'px';
            p.style.height = Math.min(760, Math.max(320, window.innerHeight - 140)) + 'px';
            p.style.top = '72px';
            p.style.left = Math.max(12, window.innerWidth - p.offsetWidth - 24) + 'px';
        }
        if (saved && typeof saved.autoHide === 'boolean') prefs.autoHide = saved.autoHide;
        renderAutoHideBtn();
        // 开启自动收起的用户，每次加载都先展开，避免一上来只有一条标题
        if (saved && saved.collapsed && !prefs.autoHide) toggleCollapse(true);
        clampPanel();
    }

    function renderAutoHideBtn() {
        const btn = ui.panel && $('[data-role="autoHideBtn"]', ui.panel);
        if (!btn) return;
        btn.classList.toggle('off', !prefs.autoHide);
        btn.title = prefs.autoHide ? '鼠标离开自动收起（已开启，点击关闭）' : '鼠标离开自动收起（已关闭，点击开启）';
    }

    function toggleAutoHide() {
        prefs.autoHide = !prefs.autoHide;
        renderAutoHideBtn();
        saveUI();
        setStatus(prefs.autoHide ? '已开启：鼠标离开面板自动收起' : '已关闭自动收起');
    }

    function saveUI() {
        const p = ui.panel;
        const r = p.getBoundingClientRect();
        writeLS(LS_UI, {
            left: Math.round(r.left), top: Math.round(r.top),
            width: Math.round(r.width), height: Math.round(r.height),
            collapsed: p.classList.contains('collapsed'),
            autoHide: prefs.autoHide
        });
    }

    function toggleCollapse(force) {
        const p = ui.panel;
        const next = typeof force === 'boolean' ? force : !p.classList.contains('collapsed');
        p.classList.toggle('collapsed', next);
        ui.advBox.hidden = next ? true : !state.advOpen;
        const btn = $('[data-act="collapse"]', p);
        btn.textContent = next ? '+' : '—';
        btn.title = next ? '展开' : '收起';
        if (next) ui.topBtn.hidden = true;
        else updateTopBtn();
        saveUI();
    }

    /* --------------------- 快速回到顶部 --------------------- */
    function scrollPanelToTop() {
        ui.body.scrollTo({ top: 0, behavior: 'smooth' });
        $$('.flx-out', ui.panel).forEach(el => {
            if (el.scrollTop > 0) el.scrollTo({ top: 0, behavior: 'smooth' });
        });
        setTimeout(updateTopBtn, 350);
    }

    function updateTopBtn() {
        if (!ui.topBtn || !ui.body) return;
        if (ui.panel.classList.contains('collapsed')) { ui.topBtn.hidden = true; return; }
        const innerScrolled = $$('.flx-out', ui.panel).some(el => el.scrollTop > 60);
        ui.topBtn.hidden = !(ui.body.scrollTop > 60 || innerScrolled);
    }

    function clampPanel() {
        const p = ui.panel;
        if (p.classList.contains('collapsed')) return;
        const r = p.getBoundingClientRect();
        let left = r.left, top = r.top;
        if (left < 4) left = 4;
        if (top < 4) top = 4;
        if (left + r.width > window.innerWidth - 2) left = Math.max(4, window.innerWidth - r.width - 2);
        if (top + 46 > window.innerHeight - 2) top = Math.max(4, window.innerHeight - 46 - 2);
        p.style.left = left + 'px';
        p.style.top = top + 'px';
    }

    /* --------------------- 状态 / 进度提示 --------------------- */
    let statusTimer = null;
    function setStatus(text, type) {
        ui.status.textContent = text || '';
        ui.status.className = 'flx-status' + (type ? ' ' + type : '');
        clearTimeout(statusTimer);
        if (text && (type === 'warn' || type === 'err')) {
            statusTimer = setTimeout(() => setStatus(''), 6000);
        }
    }

    function showProgress(done, total, label) {
        ui.progress.hidden = false;
        const pct = total ? Math.round(done / total * 100) : 0;
        ui.progressBar.style.width = pct + '%';
        ui.progressText.textContent = `${label ? label + ' ' : ''}${done}/${total}（${pct}%）`;
    }

    function hideProgress() {
        ui.progress.hidden = true;
        ui.progressBar.style.width = '0';
        ui.progressText.textContent = '';
    }

    /* ========================= 事件绑定 ========================= */
    function bindPanelEvents() {
        const p = ui.panel;

        // 统一按钮分发
        p.addEventListener('click', e => {
            const btn = e.target.closest('[data-act]');
            if (!btn || !p.contains(btn)) return;
            const act = btn.dataset.act;
            const map = {
                collapse: () => toggleCollapse(),
                autoHide: () => toggleAutoHide(),
                toTop: () => scrollPanelToTop(),
                detail: () => searchDetail(ui.sampleNo.value.trim()),
                samples: () => searchSamples(ui.orderNo.value.trim()),
                runResult: () => runResult(ui.orderNo.value.trim()),
                updateQC: () => updateQC(ui.updateNum.value),
                advToggle: () => toggleAdv(),
                advAdd: () => addCondition(),
                advSubmit: () => submitAdvanced(1),
                advPrev: () => submitAdvanced(state.adv.pageNumber - 1),
                advNext: () => submitAdvanced(state.adv.pageNumber + 1)
            };
            if (map[act]) { map[act](); }
        });

        // 结果表：筛选下拉 / 复制全部 / 展开标准品明细（事件委托，避免每次渲染重复绑定）
        ui.output.addEventListener('change', e => {
            const sel = e.target.closest('.flx-filter');
            if (!sel) return;
            const filters = readLS(LS_FILTERS, {}) || {};
            filters[sel.dataset.key] = sel.value;
            writeLS(LS_FILTERS, filters);
            renderSampleTable();
        });

        ui.output.addEventListener('click', async e => {
            // 拖列宽、表头筛选控件上的点击不触发复制
            if (e.target.closest('.flx-grip, .flx-hfilter, .flx-hfilter-input, select, input')) return;
            const copyBtn = e.target.closest('[data-copy-all]');
            if (!copyBtn) return;
            const ok = await copyText(state.visibleIds.join(','));
            setStatus(ok ? `已复制 ${state.visibleIds.length} 个样品编号` : '复制失败，请手动选择', ok ? '' : 'warn');
        });

        // 浓度/稀释 单元格：面板级委托，样品结果表与质控条件查询结果表都能展开明细
        p.addEventListener('click', e => {
            const cell = e.target.closest('.sinfo');
            if (!cell) return;
            if (e.target.closest('.flx-grip')) return;     // 拖列宽时不展开/收起
            if (e.target.closest('.flx-stock')) return;    // 点明细表格内部时不收起
            if (cell.dataset.loading === '1') return;
            toggleStockInfo(cell, cell.dataset.stockId, cell.dataset.onlyNo);
        });

        // 回车即查
        ui.sampleNo.addEventListener('keydown', e => { if (e.key === 'Enter') searchDetail(ui.sampleNo.value.trim()); });
        ui.orderNo.addEventListener('keydown', e => { if (e.key === 'Enter') searchSamples(ui.orderNo.value.trim()); });

        // 表头下拉筛选：统一委托，支持表格重渲染后仍生效
        p.addEventListener('change', e => {
            const ctl = e.target.closest('.flx-hfilter');
            if (!ctl) return;
            const table = ctl.closest('table');
            if (!table) return;
            applyHeaderFilters(table);
        });
        p.addEventListener('input', e => {
            const ctl = e.target.closest('.flx-hfilter-input');
            if (!ctl) return;
            const table = ctl.closest('table');
            if (table) applyHeaderFilters(table);
        });

        // 表头列宽拖拽（委托到面板，表格重渲染后依然有效）
        p.addEventListener('pointerdown', e => {
            if (e.button !== 0) return;
            startColDrag(e);
        }, true);
        p.addEventListener('pointermove', moveColDrag);
        p.addEventListener('pointerup', endColDrag);
        p.addEventListener('pointercancel', endColDrag);

        // 拖动
        let drag = null;
        ui.head.addEventListener('pointerdown', e => {
            if (e.button !== 0) return;
            if (e.target.closest('button,input,select,textarea')) return;
            const r = p.getBoundingClientRect();
            drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
            p.style.right = 'auto';
            ui.head.setPointerCapture(e.pointerId);
            e.preventDefault();
        });
        ui.head.addEventListener('pointermove', e => {
            if (!drag) return;
            p.style.left = Math.max(2, e.clientX - drag.dx) + 'px';
            p.style.top = Math.max(2, e.clientY - drag.dy) + 'px';
        });
        const endDrag = e => {
            if (!drag) return;
            drag = null;
            clampPanel();
            saveUI();
        };
        ui.head.addEventListener('pointerup', endDrag);
        ui.head.addEventListener('pointercancel', endDrag);

        // 缩放
        const handle = $('[data-role="resize"]', p);
        let resizing = null;
        handle.addEventListener('pointerdown', e => {
            if (e.button !== 0) return;
            const r = p.getBoundingClientRect();
            resizing = { w: r.width, h: r.height, x: e.clientX, y: e.clientY };
            handle.setPointerCapture(e.pointerId);
            e.preventDefault();
            e.stopPropagation();
        });
        handle.addEventListener('pointermove', e => {
            if (!resizing) return;
            p.style.width = Math.max(340, resizing.w + (e.clientX - resizing.x)) + 'px';
            p.style.height = Math.max(160, resizing.h + (e.clientY - resizing.y)) + 'px';
        });
        const endResize = () => { if (!resizing) return; resizing = null; clampPanel(); saveUI(); };
        handle.addEventListener('pointerup', endResize);
        handle.addEventListener('pointercancel', endResize);

        window.addEventListener('resize', () => { clampPanel(); saveUI(); });

        // 回到顶部：面板内容或任一结果区滚动后显示
        p.addEventListener('scroll', updateTopBtn, true);

        // 鼠标离开自动收起：延迟 420ms，拖拽/缩放/正在输入/展开下拉时不收起
        let leaveTimer = null;
        p.addEventListener('mouseenter', () => {
            clearTimeout(leaveTimer);
            leaveTimer = null;
        });
        p.addEventListener('mouseleave', () => {
            if (!prefs.autoHide) return;
            if (p.classList.contains('collapsed')) return;
            if (drag || resizing || colDrag) return;
            const ae = document.activeElement;
            if (ae && p.contains(ae) && /^(INPUT|SELECT|TEXTAREA)$/.test(ae.tagName)) return;

            clearTimeout(leaveTimer);
            leaveTimer = setTimeout(() => {
                leaveTimer = null;
                if (!prefs.autoHide || p.classList.contains('collapsed')) return;
                if (p.matches(':hover')) return;      // 已经回到面板
                toggleCollapse(true);
            }, 420);
        });
    }

    function toggleAdv() {
        state.advOpen = !state.advOpen;
        ui.advBox.hidden = !state.advOpen;
        ui.advToggle.textContent = state.advOpen ? '收起' : '展开';
    }

    /* ========================= 1. 按样品编号查任务 ========================= */
    async function searchDetail(sampleNo) {
        if (!sampleNo) { setStatus('请输入样品编号', 'warn'); return; }
        setStatus('查询中…');
        try {
            const data = await postJSON(`${LIMS_HOST}/secure/emc/module/bp/disposal-records/queries/raw`, {
                p: {
                    f: { orgId_SEQ: '101009', analysisType: '1' },
                    n: 1, s: 50,
                    qf: { 'ext$.orderContainerNo_CISC': sampleNo }
                }
            });
            const rows = data.rows || [];
            if (!rows.length) {
                ui.output.innerHTML = '<div class="flx-empty">未查到该样品编号对应的处置记录。</div>';
                setStatus('未查到记录', 'warn');
                clearOutputHint();
                return;
            }
            ui.output.innerHTML = `
<table>
  <thead><tr><th>采样单编号</th><th>任务名称</th><th>样品编号</th><th>项目</th></tr></thead>
  <tbody>
    ${rows.map(r => `<tr>
      <td>${esc(safeGet(r, 'ext$.orderno', ''))}</td>
      <td>${esc(safeGet(r, 'ext$.projname', ''))}</td>
      <td>${esc(r.orderContainerNo)}</td>
      <td>${esc(r.testName)}</td>
    </tr>`).join('')}
  </tbody>
</table>`;
            const table = ui.output.querySelector('table');
            decorateTable(table, 'detail');
            installHeaderFilters(table, 'detail');
            state.renderKind = 'detail';
            state.visibleIds = [];
            ui.outHint.textContent = `处置记录 ${rows.length} 条`;
            setStatus(`查到 ${rows.length} 条记录`);
        } catch (err) {
            setStatus('查询失败：' + err.message, 'err');
            ui.output.innerHTML = `<div class="flx-empty">查询失败：${esc(err.message)}</div>`;
            state.renderKind = 'detail';
        }
    }

    function clearOutputHint() { ui.outHint.textContent = ''; }

    /* ========================= 2. 按任务号查样品（三层） ========================= */
    const EMPTY_QUERY = () => ({ p: { f: {}, n: 1, s: 99999, qf: {} } });

    async function searchSamples(orderNo) {
        if (!orderNo) { setStatus('请输入任务号', 'warn'); return; }
        setStatus('查询中…');
        ui.output.innerHTML = '<div class="flx-empty">正在加载样品数据…</div>';
        clearOutputHint();
        try {
            // 第一层：任务下的采样单
            const first = await postJSON(`${LIMS_HOST}/secure/emc/module/bp/sample/samples/queries/undoable`, {
                p: {
                    f: { status_IN: 'preLogged,done' },
                    n: 1, s: 99999,
                    qf: { projNo_CISC: orderNo }
                }
            });
            const cyds = first.rows || [];
            if (!cyds.length) {
                ui.output.innerHTML = '<div class="flx-empty">未找到该任务号对应的采样单。</div>';
                setStatus('未找到采样单', 'warn');
                hideProgress();
                return;
            }

            // 第二层：采样单 -> 样品分装单（并发 5）
            const ypfzsList = await mapLimit(cyds, 5, async cyd => {
                const d = await postJSON(`${LIMS_HOST}/secure/emc/module/bp/bp/orders/${encodeURIComponent(cyd.id)}/sample-container-orders/queries`, EMPTY_QUERY());
                return (d.rows || []).map(r => Object.assign({}, r, { sampleId_SEQ: cyd.id, processed: true }));
            }, (done, total) => showProgress(done, total, '分装单'));

            const ypfzs = ypfzsList.flat();

            // 第三层：分装单 -> 样品明细（并发 10）
            const ypsList = await mapLimit(ypfzs, 10, async sample => {
                const d = await postJSON(`${LIMS_HOST}/secure/emc/module/bp/bp/orders/${encodeURIComponent(sample.id)}/order-containers/queries`, {
                    p: {
                        f: {
                            sampleId_SEQ: sample.sampleId_SEQ,
                            sampleId: sample.sampleId_SEQ,
                            orderId: sample.id,
                            orderAccept: '1'
                        },
                        n: 1, s: 99999, qf: {}
                    }
                });
                const monitorpoint = safeGet(sample, 'ext$.monitorpointname', null);
                return (d.rows || []).map(row => Object.assign({}, row, {
                    mysteryValue: (row.mysteryValue && String(row.mysteryValue).trim()) || row.testName,
                    monitorpointname: monitorpoint || null,
                    qcName: sample.qcName || null,
                    parentOrderNo: sample.parentOrderNo || null,
                    clientOrderName: sample.clientOrderName || null
                }));
            }, (done, total) => showProgress(done, total, '样品'));

            const yps = ypsList.flat();
            const samples = { cyds, ypfzs, yps, QCs: [] };

            dealData(yps);
            state.samples = samples;
            writeLS(LS_SAMPLES, samples);
            hideProgress();
            renderSampleTable();
            setStatus(`已加载 ${yps.length} 条样品`);

            // 自动补充密码质控样数据
            await fetchQCValues(samples);
        } catch (err) {
            hideProgress();
            ui.output.innerHTML = `<div class="flx-empty">加载失败：${esc(err.message)}</div>`;
            setStatus('加载失败：' + err.message, 'err');
        }
    }

    /** 关联质控父样：按点位 + 父任务号 + 项目集合包含关系匹配 */
    function dealData(yps) {
        yps.forEach(item => {
            if (!item.parentOrderNo) return;
            const parents = yps.filter(e => {
                if (e.monitorpointname !== item.monitorpointname || e.orderNo !== item.parentOrderNo) return false;
                const itemNames = splitNames(item.mysteryValue || item.testName);
                const parentNames = splitNames(e.mysteryValue || e.testName);
                if (!itemNames.length || !parentNames.length) return false;
                return itemNames.every(n => parentNames.includes(n));
            });
            item.qcParent = parents.length ? parents : null;
        });
    }

    const splitNames = v => (v ? String(v).split(',').map(s => s.trim()).filter(Boolean) : []);

    /* ========================= 3. 获取密码质控样数据 ========================= */
    async function fetchQCValues(samples) {
        const filtered = (samples.yps || []).filter(item => item.qcName === '密码质量控制');
        if (!filtered.length) return;
        showProgress(0, filtered.length, '质控样');
        setStatus('获取质控样数据…');
        try {
            const firstResults = await mapLimit(filtered, 3, async item => {
                return await postJSON(`${LIMS_HOST}/secure/emc/module/bp/bp/order-tasks/order-item-group/queries`, {
                    p: { f: { orderContainerId_SEQ: item.id }, n: 1, s: 50, qf: {} }
                });
            }, (done, total) => showProgress(done, total, '质控样'));

            const taskIds = [...new Set(firstResults
                .flatMap(r => (r.rows || []).map(row => safeGet(row, 'ext$.ordertaskid')))
                .filter(Boolean))];

            const secondResults = await mapLimit(taskIds, 3, async id => {
                return await postJSON(`${LIMS_HOST}/secure/emc/module/bp/order-task-concents/queries/raw`, {
                    p: { f: { orderTaskId_IN: id }, n: 1, s: 50, qf: {} }
                });
            }, (done, total) => showProgress(done, total, '质控浓度'));

            samples.QCs = secondResults.flatMap(r => r.rows || []);
            state.samples = samples;
            writeLS(LS_SAMPLES, samples);
            renderSampleTable();
            setStatus(`已加载 ${samples.QCs.length} 条质控数据`);
            saveSamplesToDb(samples);
        } catch (err) {
            setStatus('质控样数据获取失败：' + err.message, 'err');
        } finally {
            hideProgress();
        }
    }

    function saveSamplesToDb(samples) {
        apiPost('/savesamplestodb', samples)
            .then(d => console.log('[savesamplestodb]', d))
            .catch(e => console.warn('[savesamplestodb] 失败：', e.message));
    }

    /* ========================= 表格通用能力：列宽拖拽 + 表头筛选 ========================= */
    const LS_COLS = 'fxcklims.cols';     // 各表列宽（百分比）

    /* ---------- 列宽拖拽 ---------- */
    /**
     * 给表头加拖拽手柄，并按已保存的百分比还原列宽
     * @param {HTMLTableElement} table
     * @param {string} key 列宽记忆键（samples / detail / oos / adv / stock）
     */
    function decorateTable(table, key) {
        if (!table) return;
        if (key) table.dataset.colsKey = key;
        const head = table.tHead && table.tHead.rows[0];
        if (head) {
            Array.from(head.cells).forEach(th => {
                if (th.querySelector('.flx-grip')) return;
                const grip = document.createElement('span');
                grip.className = 'flx-grip';
                grip.title = '拖动调整列宽';
                th.appendChild(grip);
            });
        }
        applyColWidths(table);
        requestAnimationFrame(updateTopBtn);
    }

    function applyColWidths(table) {
        const key = table.dataset.colsKey;
        if (!key || !table.tHead || !table.tHead.rows[0]) return;
        const widths = (readLS(LS_COLS, {}) || {})[key];
        const ths = Array.from(table.tHead.rows[0].cells);
        if (!Array.isArray(widths) || widths.length !== ths.length) return;
        table.style.tableLayout = 'fixed';
        ths.forEach((th, i) => {
            th.style.width = Math.max(2, Number(widths[i]) || 0) + '%';
        });
    }

    /* ---------- 表头下拉筛选（处置记录 / OOS / 质控查询结果） ---------- */
    const HEAD_FILTER_MAX_OPTIONS = 300;   // 唯一值超过该数量时退化为表头文本框

    /**
     * 给每个表头单元格挂一个下拉筛选；样品表已有业务下拉，这里识别到就跳过
     * @param {HTMLTableElement} table
     * @param {string} key 用于统计展示
     */
    function installHeaderFilters(table, key) {
        if (!table || !table.tHead || !table.tBodies.length) return;
        const head = table.tHead.rows[0];
        const body = table.tBodies[0];
        const rows = Array.from(body.rows).filter(tr => !(tr.cells.length === 1 && tr.cells[0].colSpan > 1));
        if (!rows.length) return;

        table.dataset.filterKey = key || '';

        Array.from(head.cells).forEach((th, i) => {
            if (th.querySelector('.flx-hfilter, .flx-hfilter-input, .flx-filter')) return;
            const values = [...new Set(rows.map(tr => {
                const c = tr.cells[i];
                return c ? c.innerText.trim() : '';
            }))].filter(v => v !== '');

            // 只要该列有值就挂筛选（哪怕只有一个取值，也保留“全部”选项，保证每列都能筛）
            if (!values.length) return;
            values.sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }));

            if (values.length <= HEAD_FILTER_MAX_OPTIONS) {
                const sel = document.createElement('select');
                sel.className = 'flx-hfilter';
                sel.dataset.col = String(i);
                sel.title = `按「${th.innerText.trim().slice(0, 12)}」筛选`;
                sel.innerHTML = `<option value="">全部</option>` +
                    values.map(v => `<option value="${esc(v)}">${esc(v.length > 42 ? v.slice(0, 42) + '…' : v)}</option>`).join('');
                th.appendChild(sel);
            } else {
                const inp = document.createElement('input');
                inp.type = 'text';
                inp.className = 'flx-hfilter-input';
                inp.dataset.col = String(i);
                inp.placeholder = '筛选';
                th.appendChild(inp);
            }
        });
    }

    /** 按表头控件现状过滤行 */
    function applyHeaderFilters(table) {
        if (!table || !table.tBodies.length) return;
        const ctls = Array.from(table.tHead.rows[0].cells)
            .map(th => th.querySelector('.flx-hfilter, .flx-hfilter-input'))
            .filter(Boolean);

        let shown = 0, total = 0;
        Array.from(table.tBodies[0].rows).forEach(tr => {
            if (tr.cells.length === 1 && tr.cells[0].colSpan > 1) return;
            total++;
            let ok = true;
            for (const ctl of ctls) {
                const raw = ctl.value.trim();
                if (!raw) continue;
                const cell = tr.cells[Number(ctl.dataset.col)];
                const txt = cell ? cell.innerText.trim() : '';
                if (ctl.classList.contains('flx-hfilter')) {
                    if (txt !== raw) { ok = false; break; }
                } else if (!txt.toLowerCase().includes(raw.toLowerCase())) {
                    ok = false; break;
                }
            }
            tr.style.display = ok ? '' : 'none';
            if (ok) shown++;
        });

        const key = table.dataset.filterKey;
        const filtered = ctls.some(c => c.value.trim());
        if (key === 'samples') {
            state.visibleIds = Array.from(table.tBodies[0].rows)
                .filter(tr => tr.style.display !== 'none' && tr.dataset.id)
                .map(tr => tr.dataset.id);
            const allCount = (state.samples && state.samples.yps ? state.samples.yps.length : total);
            ui.outHint.textContent = filtered
                ? `显示 ${shown}/${total} 条（共 ${allCount}）`
                : `${total} 条 · 质控 ${(state.samples && state.samples.QCs ? state.samples.QCs.length : 0)}`;
            return shown;
        }
        if (key === 'detail' || key === 'oos') {
            ui.outHint.textContent = filtered ? `显示 ${shown}/${total} 条（已筛选）` : `${total} 条`;
        }
        return shown;
    }

    let colDrag = null;

    function startColDrag(e) {
        const grip = e.target.closest('.flx-grip');
        if (!grip) return false;
        const th = grip.closest('th');
        const table = th && th.closest('table');
        if (!table || !table.tHead) return false;

        const ths = Array.from(table.tHead.rows[0].cells);
        const idx = ths.indexOf(th);
        const tableW = table.getBoundingClientRect().width;
        const widths = ths.map(x => x.getBoundingClientRect().width);

        table.style.tableLayout = 'fixed';
        ths.forEach((x, i) => { x.style.width = widths[i] + 'px'; });

        colDrag = { table, ths, widths, tableW, idx, startX: e.clientX };
        grip.setPointerCapture(e.pointerId);
        e.preventDefault();
        e.stopPropagation();
        return true;
    }

    function moveColDrag(e) {
        if (!colDrag) return;
        const w = Math.max(48, colDrag.widths[colDrag.idx] + (e.clientX - colDrag.startX));
        colDrag.ths[colDrag.idx].style.width = w + 'px';
    }

    function endColDrag() {
        if (!colDrag) return;
        const { table, ths, tableW } = colDrag;
        const key = table.dataset.colsKey;
        if (key && tableW > 0) {
            const store = readLS(LS_COLS, {}) || {};
            store[key] = ths.map(th => Math.round(th.getBoundingClientRect().width / tableW * 1000) / 10);
            writeLS(LS_COLS, store);
        }
        colDrag = null;
    }

    /* ========================= 4. 样品结果表渲染 ========================= */
    function renderSampleTable() {
        const s = state.samples || readLS(LS_SAMPLES, null);
        if (!s || !s.yps || !s.yps.length) {
            ui.output.innerHTML = '<div class="flx-empty">暂无样品数据。输入任务号后点击「查样品」。</div>';
            clearOutputHint();
            return;
        }
        state.samples = s;

        const filters = readLS(LS_FILTERS, {}) || {};
        const all = s.yps;

        // 过滤：表头四个下拉（项目 / 采样单 / 点位 / 采样时间），条件持久化
        let list = all.filter(item =>
            Object.keys(filters).every(key => {
                const v = filters[key];
                if (!v) return true;
                const iv = item[key];
                return iv === undefined || iv === null ? false : String(iv) === v;
            })
        );

        // 排序：无完成日期在前，再按日期、采样单号
        list.sort((a, b) => {
            const da = a.sampleCompleteDate || '';
            const db = b.sampleCompleteDate || '';
            if (da !== db) return da < db ? -1 : 1;
            const oa = a.orderNo || '', ob = b.orderNo || '';
            return oa < ob ? -1 : oa > ob ? 1 : 0;
        });

        // 质控浓度按样品编号建索引，避免每行 filter 全表
        const qcMap = new Map();
        (s.QCs || []).forEach(q => {
            const key = safeGet(q, 'ext$.ordercontainerno');
            if (!key) return;
            if (!qcMap.has(key)) qcMap.set(key, []);
            qcMap.get(key).push(q);
        });

        const filtersDef = [
            { key: 'mysteryValue', title: '项目', empty: '=====选择项目=====' },
            { key: 'orderNo', title: '采样单', empty: '==选择采样单==' },
            { key: 'monitorpointname', title: '点位', empty: '==选择点位==' },
            { key: 'sampleCompleteDate', title: '采样时间', empty: '==选择采样时间==' }
        ];

        const headSelect = def => {
            const uniq = [...new Set(all.map(i => i[def.key]))].sort((a, b) =>
                a === b ? 0 : a == null ? -1 : b == null ? 1 : String(a) < String(b) ? -1 : 1);
            const opts = uniq.map(v =>
                `<option value="${esc(v)}" ${filters[def.key] === String(v ?? '') ? 'selected' : ''}>${v ? esc(v) : '<不可选>'}</option>`
            ).join('');
            return `<select class="flx-filter" data-key="${def.key}">
                <option value="">${def.empty}</option>${opts}
            </select>`;
        };

        const qcText = item => {
            if (item.qcParent && item.qcParent.length) return item.qcParent[0].orderContainerNo || '';
            const list = qcMap.get(item.orderContainerNo);
            if (!list || !list.length) return '';
            return list.map(q =>
                `${esc(q.category)}(${esc(q.onlyNo)}):${esc(q.lowLimit)}~${esc(q.highLimit)}${esc(q.concentUnit || '')}`
            ).join('<br>');
        };

        const rows = list.map((item, i) => `<tr class="${i % 2 ? 'even' : 'odd'}" data-id="${esc(item.orderContainerNo)}">
            <td>${esc(item.orderContainerNo)} ${item.qcName && item.qcName !== 'N/A' ? '(' + esc(item.qcName) + ')' : ''}</td>
            <td>${qcText(item)}</td>
            <td>${esc(item.mysteryValue || item.testName)}</td>
            <td>${esc(item.orderNo || '')}</td>
            <td>${esc(item.monitorpointname || item.clientOrderName || '')}</td>
            <td>${esc(item.sampleCompleteDate || '')}</td>
        </tr>`).join('');

        ui.output.innerHTML = `
<table>
  <thead><tr>
    <th data-copy-all="1" title="点击复制下列全部样品编号" style="cursor:pointer">样品编号 ⧉</th>
    <th>关联样品信息</th>
    <th>${headSelect(filtersDef[0])}</th>
    <th>${headSelect(filtersDef[1])}</th>
    <th>${headSelect(filtersDef[2])}</th>
    <th>${headSelect(filtersDef[3])}</th>
  </tr></thead>
  <tbody>${rows || `<tr><td colspan="6"><div class="flx-empty">当前筛选条件下没有样品。</div></td></tr>`}</tbody>
</table>`;

        decorateTable(ui.output.querySelector('table'), 'samples');
        installHeaderFilters(ui.output.querySelector('table'), 'samples');
        state.renderKind = 'samples';
        state.visibleIds = list.map(i => i.orderContainerNo).filter(Boolean);
        ui.outHint.textContent = `${list.length}/${all.length} 条 · 质控 ${(s.QCs || []).length}`;
    }

    /* ========================= 5. 质控样数据库更新 ========================= */
    async function updateQC(count) {
        const s = parseInt(count, 10) || 200;
        if (!HAS_GM) {
            console.warn('[updateQC] 未检测到 GM_xmlhttpRequest，将直接走 fetch（可能被 CORS 拦截）');
        }
        setStatus('① 读取质控样数据…');
        try {
            const data = await postJSON(`${LIMS_HOST}/secure/emc/module/mdm/basemdm/mtl-receives/queries/searchable`, {
                p: { f: {}, n: 1, s: s, qf: {}, o: [{ receiveDate: 'desc' }] }
            });
            const rows = data.rows || [];
            if (!rows.length) {
                setStatus('未读取到质控样数据（检查条数或登录状态）', 'warn');
                return;
            }

            setStatus(`② 提交 ${rows.length} 条到质控样数据库…`);
            const t0 = Date.now();
            const r = await apiPost('/stort_qc', rows);
            state.lastStore = { count: rows.length, at: new Date().toISOString(), resp: r };

            const msg = (r && (r.msg || r.message || r.status)) || (Array.isArray(r) ? `接口返回 ${r.length} 条` : '');
            const secs = ((Date.now() - t0) / 1000).toFixed(1);
            setStatus(`✔ 已提交 ${rows.length} 条（${secs}s）${msg ? '：' + msg : ''}`);
        } catch (err) {
            setStatus('更新失败：' + err.message, 'err');
            console.error('[updateQC] 失败', err);
        }
    }

    /** 兼容旧调用：按接收日期更新，控制台执行 __lims.updateQCByDate('2024-05-01') */
    async function updateQCByDate(date) {
        const data = await postJSON(`${LIMS_HOST}/secure/emc/module/mdm/basemdm/mtl-receives/queries/searchable`, {
            p: { f: {}, n: 1, s: 500, qf: { receiveDate_CISC: date }, o: [] }
        });
        const rows = data.rows || [];
        if (!rows.length) { setStatus('该日期无数据', 'warn'); return; }
        const r = await apiPost('/stort_qc', rows);
        setStatus((r && (r.msg || r.message)) || `已提交 ${rows.length} 条`);
    }

    /* ========================= 7. 质控结果检查 ========================= */
    async function runResult(orderNo) {
        if (!orderNo) { setStatus('请输入任务号', 'warn'); return; }
        setStatus('查询质控结果…');
        try {
            const proj = await postJSON(`${LIMS_HOST}/secure/emc/module/bp/project/projects/queries`, {
                p: {
                    f: { targetType: 'projEdit', taskStatus_SEQ: 'normal', orgId_SEQ: '101009' },
                    n: 1, s: 50, qf: { projNo_CISC: orderNo }
                }
            });
            const projects = proj.rows || [];
            if (!projects.length) {
                ui.output.innerHTML = '<div class="flx-empty">未找到该任务号对应的项目。</div>';
                setStatus('未找到项目', 'warn');
                return;
            }

            const results = await mapLimit(projects, 3, async p => {
                const d = await postJSON(`${LIMS_HOST}/secure/emc/module/bp/bp/order-task-results/queries/run-result`, {
                    p: { f: { projId: p.id }, n: -1, s: 50, qf: { resultStatus_IN: 'OOS' } }
                });
                return (d.rows || []).map(row => ({
                    itemName: row.itemName, orderNo: row.orderNo,
                    qcName: row.qcName, reportResult: row.reportResult
                }));
            }, (done, total) => showProgress(done, total, '项目'));

            const flat = results.flat();
            hideProgress();
            if (!flat.length) {
                ui.output.innerHTML = '<div class="flx-empty">没有 OOS（不合格）结果。</div>';
                ui.outHint.textContent = '0 条 OOS';
                setStatus('无不合格结果');
                return;
            }
            ui.output.innerHTML = `
<table>
  <thead><tr><th>项目</th><th>采样单号</th><th>质控</th><th>上报结果</th></tr></thead>
  <tbody>${flat.map(r => `<tr>
    <td>${esc(r.itemName)}</td><td>${esc(r.orderNo)}</td>
    <td>${esc(r.qcName)}</td><td>${esc(r.reportResult)}</td>
  </tr>`).join('')}</tbody>
</table>`;
            const table = ui.output.querySelector('table');
            decorateTable(table, 'oos');
            installHeaderFilters(table, 'oos');
            state.renderKind = 'oos';
            ui.outHint.textContent = `OOS ${flat.length} 条`;
            setStatus(`发现 ${flat.length} 条 OOS`);
        } catch (err) {
            hideProgress();
            state.renderKind = 'oos';
            setStatus('查询失败：' + err.message, 'err');
            ui.output.innerHTML = `<div class="flx-empty">查询失败：${esc(err.message)}</div>`;
        }
    }

    /* ========================= 8. 质控条件查询 ========================= */
    const ADV_FIELDS = ['only No', 'batch No', 'category', 'createdById', 'remark', 'application'];

    function buildAdvancedForm() {
        ui.advConds.innerHTML = '';
        addCondition();
    }

    function addCondition() {
        const rows = $$('.flx-cond', ui.advConds);
        if (rows.length >= ADV_FIELDS.length) {
            setStatus(`最多 ${ADV_FIELDS.length} 个条件`, 'warn');
            return;
        }
        const row = document.createElement('div');
        row.className = 'flx-cond';
        row.innerHTML = `
            <select class="adv-key">
                ${ADV_FIELDS.map(f => `<option value="${esc(f.replace(/\s+/g, ''))}">${esc(f)}</option>`).join('')}
            </select>
            <input type="text" class="adv-val" placeholder="输入查询值，回车查询">
            <button class="ghost del" title="删除该条件">×</button>`;
        row.querySelector('.del').addEventListener('click', () => {
            if ($$('.flx-cond', ui.advConds).length <= 1) return;
            row.remove();
        });
        row.querySelector('.adv-val').addEventListener('keydown', e => {
            if (e.key === 'Enter') submitAdvanced(1);
        });
        ui.advConds.appendChild(row);
        row.querySelector('.adv-val').focus();
    }

    async function submitAdvanced(page) {
        const rows = $$('.flx-cond', ui.advConds);
        const values = rows.map(r => ({
            key: r.querySelector('.adv-key').value,
            val: r.querySelector('.adv-val').value.trim()
        }));
        if (values.some(v => !v.val)) { setStatus('请填写所有条件值', 'warn'); return; }
        if (!values.length) { setStatus('请至少添加一个条件', 'warn'); return; }

        const qf = {};
        values.forEach(v => { qf[v.key + '_CISC'] = v.val; });
        state.adv.query = qf;
        const pageNo = page || 1;

        setStatus('查询中…');
        try {
            const data = await postJSON(`${LIMS_HOST}/secure/emc/module/mdm/basemdm/mtl-receives/queries/searchable`, {
                p: { n: pageNo, s: 10, o: [{ receiveDate: 'desc' }], qf: qf }
            });
            renderAdvancedResults(data);
        } catch (err) {
            setStatus('查询失败：' + err.message, 'err');
        }
    }

    function renderAdvancedResults(results) {
        if (results.code === 0) { setStatus(results.msg || '接口返回错误', 'err'); return; }
        const rows = results.rows || [];
        if (!rows.length) {
            ui.advPage.innerHTML = '无结果';
            setStatus('未查到结果', 'warn');
            return;
        }

        const html = `
<table>
  <thead><tr>
    <th style="width:18%">类别</th><th style="width:12%">批号</th><th style="width:10%">唯一号</th>
    <th style="width:10%">标称值</th><th style="width:26%">浓度 / 稀释</th>
    <th style="width:10%">有效期</th><th style="width:8%">录入人</th><th style="width:14%">备注</th>
  </tr></thead>
  <tbody>${rows.map(item => `<tr>
    <td>${esc(item.category)}</td>
    <td>${esc(item.batchNo)}</td>
    <td>${esc(item.onlyNo)}</td>
    <td>${esc(item.stdValue || '')}</td>
    <td class="sinfo" data-stock-id="${esc(item.stockId)}" data-only-no="${esc(item.onlyNo)}">
      ${esc(safeGet(item, 'ext$.concentration', ''))}${safeGet(item, 'ext$.stockdilutionmethod') ? `<span style="color:#1a7f37">【稀释:${esc(safeGet(item, 'ext$.stockdilutionmethod'))}】</span>` : ''}
    </td>
    <td>${esc(item.effectiveDate)}</td>
    <td>${esc(item.createdById)}</td>
    <td>${esc(item.remark || '')}${item.remark ? '<br>' : ''}${esc(item.receiveDate)}</td>
  </tr>`).join('')}</tbody>
</table>`;

        let box = $('#flx-adv-result', ui.panel);
        if (!box) {
            box = document.createElement('div');
            box.id = 'flx-adv-result';
            ui.advConds.parentElement.appendChild(box);
        }
        box.innerHTML = `<div class="flx-out" style="max-height:32vh">${html}</div>`;
        decorateTable($('table', box), 'adv');
        installHeaderFilters($('table', box), 'adv');

        state.adv.pageNumber = results.pageNumber || 1;
        state.adv.totalPages = results.totalPages || 1;

        ui.advPage.innerHTML = `
            <span style="margin:0 8px">第 ${state.adv.pageNumber || 1} / ${state.adv.totalPages || 1} 页</span>
            ${state.adv.pageNumber > 1 ? '<button class="ghost" data-act="advPrev">上一页</button>' : ''}
            ${state.adv.pageNumber < state.adv.totalPages ? '<button class="ghost" data-act="advNext">下一页</button>' : ''}`;

        setStatus(`共 ${results.totalRows ?? rows.length} 条，当前页 ${rows.length} 条`);
    }

    /* ========================= 9. 标准品浓度明细展开 ========================= */
    async function toggleStockInfo(cell, stockId, onlyNo) {
        const existing = cell.querySelector('.flx-stock');
        if (existing) { existing.remove(); return; }
        if (!stockId) { setStatus('缺少库存ID，无法查询明细', 'warn'); return; }

        cell.dataset.loading = '1';
        cell.style.opacity = '.55';
        try {
            const data = await postJSON(`${LIMS_HOST}/secure/emc/module/mdm/basemdm/mtls/stocks/${encodeURIComponent(stockId)}/concents/queries`, EMPTY_QUERY());
            const rows = data.rows || [];
            if (!rows.length) { setStatus('该标准品无浓度数据', 'warn'); return; }

            const wrap = document.createElement('div');
            wrap.className = 'flx-stock';
            wrap.style.cssText = 'margin-top:4px;border-top:1px dashed #cfdbe0;padding-top:4px;';
            wrap.innerHTML = `<table>
                <thead><tr><th>类别</th><th>标称±不确定度</th><th>下限~上限</th></tr></thead>
                <tbody>${rows.map(it => `<tr>
                    <td>${esc(it.category)}</td>
                    <td>${esc(it.stdValue || '')}${it.uncertainty ? ' ± ' + esc(it.uncertainty) : ''}${esc(it.concentUnitName || '')}</td>
                    <td>${esc(it.lowLimit || '')}${it.highLimit ? '~' + esc(it.highLimit) : ''}</td>
                </tr>`).join('')}</tbody>
            </table>`;
            cell.appendChild(wrap);
            decorateTable($('table', wrap), 'stock');
            setStatus(`标准品 ${onlyNo || ''} 明细 ${rows.length} 条`);

            // 异步上报，不阻塞界面
            apiPost('/stort_qcxq', rows)
                .then(d => console.log('[stort_qcxq]', d))
                .catch(e => console.warn('[stort_qcxq] 失败：', e.message));
        } catch (err) {
            setStatus('读取标准品浓度失败：' + err.message, 'err');
        } finally {
            delete cell.dataset.loading;
            cell.style.opacity = '';
        }
    }

    /* ========================= 启动 ========================= */
    function boot() {
        mountPanel();
        // 页面已有缓存数据时直接还原，不必重新拉取
        const cached = readLS(LS_SAMPLES, null);
        if (cached && cached.yps && cached.yps.length) {
            dealData(cached.yps);
            state.samples = cached;
            renderSampleTable();
            setStatus(`上次数据 ${cached.yps.length} 条`);
        }
        // 对外暴露少量入口，便于控制台调试
        window.__lims = {
            searchSamples, searchDetail, runResult,
            updateQC, updateQCByDate, fetchQCValues, renderSampleTable,
            get state() { return state; }
        };
        console.log('[LIMS 助手] 已加载 v2.4.0');
    }

    if (document.body) boot();
    else window.addEventListener('DOMContentLoaded', boot, { once: true });
})();
//（注：内容由AI生成）
