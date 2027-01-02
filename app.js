// Habit PWA. Data lives in the Google Sheet behind the Apps Script endpoint; this file only draws and syncs.
// Check-ins are applied locally first and queued, so tapping works offline and syncs when the network returns.
(function () {
  'use strict';

  var VERSION = '2027-01-02 v68';
  var SLOT_ORDER = ['早', '午', '晚', '不限'];
  var DIMS = ['健康', '財商', '學習', '情緒', '工作', '娛樂'];
  var FREQ_LABEL = {
    daily: '每天', weekdays: '指定星期', weekly_n: '每週 N 次', monthly_n: '每月 N 次', quarterly_n: '每季 N 次',
    weekly_min: '每週累計 N 分鐘', monthly_min: '每月累計 N 分鐘'
  };
  var UNIT = { weekly_n: '週', monthly_n: '月', quarterly_n: '季', weekly_min: '週', monthly_min: '月' };
  var WEEKDAY_NAMES = ['一', '二', '三', '四', '五', '六', '日'];
  var ICON_CHOICES = ['💪', '🏃', '🚶', '🤸', '🏋️', '🧘', '🙆', '👟', '💧', '😴', '🧴', '🥗', '📖', '✍️', '💰', '📒', '🎯', '🎮', '🎨', '🧹', '💊', '☀️', '🌙'];
  var TABS = ['today', 'ledger', 'train', 'effort', 'health', 'more', 'game', 'rewards', 'events', 'dreams', 'map', 'tasks', 'plan', 'settings'];

  var LS = {
    get: function (k, d) { try { var v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
    set: function (k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* private mode: run without persistence */ } }
  };

  // Animation, vibration and sound switches. Animations ignore the system "reduce motion" setting on purpose.
  var PREFS = Object.assign({ anim: true, vibrate: true, sound: false, phoneSync: false, eventPop: true, eventDock: true }, LS.get('habit.prefs', {}));
  function savePrefs() { LS.set('habit.prefs', PREFS); }

  function localDate(d) {
    return d.getFullYear() + '-' + pad2_(d.getMonth() + 1) + '-' + pad2_(d.getDate());
  }

  var state = {
    cfg: LS.get('habit.cfg', null),
    data: LS.get('habit.data', null),
    dreams: LS.get('habit.dreams', null),
    queue: LS.get('habit.queue', []),
    parked: LS.get('habit.parked', []),   // changes that kept failing: listed on the settings page until you retry or delete them
    mutations: 0,   // bumped by every local change; a sync answer that started before the latest change is stale
    tab: 'today',
    date: localDate(new Date()),
    trainDate: localDate(new Date()),
    openedOn: localDate(new Date()),
    planMode: 'month',
    editing: null,
    modal: null,
    busy: false,
    rev: 0,
    pop: null,
    preview: null,
    challenge: LS.get('habit.challenge', null),
    quick: LS.get('habit.quick', null),   // 先動 5 分鐘 in progress: {date, start, seed}
    place: LS.get('habit.place', '在家')
  };

  var qTab = new URLSearchParams(location.search).get('tab');
  if (TABS.indexOf(qTab) >= 0) state.tab = qTab;
  var qDiary = new URLSearchParams(location.search).get('diary');   // from the Telegram nudge: open the diary form on that day

  function today() { return localDate(new Date()); }

  function h(tag, attrs) {
    var el = document.createElement(tag);
    for (var k in (attrs || {})) {
      var v = attrs[k];
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
      else if (k === 'value') el.value = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    function put(c) {   // a node, a text, or a list of them (lists may be nested)
      if (Array.isArray(c)) c.forEach(function (x) { if (x) put(x); });
      else if (c !== null && c !== undefined && c !== false) el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
    }
    for (var i = 2; i < arguments.length; i++) put(arguments[i]);
    return el;
  }

  var toastTimer;
  // action = {label, fn}: the toast becomes tappable for 6 seconds (used for 復原 after a swipe delete).
  function toast(msg, action) {
    var el = document.getElementById('toast');
    el.textContent = msg;
    el.onclick = null;
    el.classList.toggle('act', !!action);
    if (action) {
      el.appendChild(document.createTextNode('　'));
      el.appendChild(h('b', null, action.label));
      el.onclick = function () { el.classList.remove('on', 'act'); el.onclick = null; action.fn(); };
    }
    el.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('on', 'act'); el.onclick = null; }, action ? 6000 : 3200);
  }

  // ---- API ----

  // Every request has a time limit: on a weak connection (or after the phone put the page to sleep) a fetch can hang for good,
  // and a hung request used to keep the whole send queue stuck without any error showing.
  var API_TIMEOUT_MS = { bootstrap: 60000, mutate: 45000 };   // the backend waits up to 20 s for its lock, so 45 s still leaves room
  function api(action, payload, opId) {
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = ctl ? setTimeout(function () { ctl.abort(); }, action === 'bootstrap' ? API_TIMEOUT_MS.bootstrap : API_TIMEOUT_MS.mutate) : null;
    var body = JSON.stringify(Object.assign({ secret: state.cfg.secret, action: action, opId: opId || undefined }, payload || {}));
    return fetch(state.cfg.url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: body, redirect: 'follow', signal: ctl ? ctl.signal : undefined })
      .then(function (r) {
        // Google sometimes answers with an HTML error page instead of JSON: that is a hiccup, not a bad request.
        return r.json().catch(function () { var e = new Error(ctl && ctl.signal.aborted ? '伺服器回應太慢' : '伺服器暫時沒回應'); e.transient = true; throw e; });
      }, function () { var e = new Error(ctl && ctl.signal.aborted ? '伺服器回應太慢' : '連不上伺服器'); e.network = true; throw e; })
      .then(function (res) {
        if (timer) clearTimeout(timer);
        if (!res.ok) {
          var e = new Error(res.error === 'unauthorized' ? '暗號不正確' : res.error);
          e.unauthorized = res.error === 'unauthorized';
          e.transient = TRANSIENT_ERROR.test(String(res.error || ''));
          throw e;
        }
        return res;
      }, function (e) { if (timer) clearTimeout(timer); throw e; });
  }

  // Server-side hiccups (lock timeout while another job writes the sheet, quota, overload): the request is fine, so keep it queued and try again.
  var TRANSIENT_ERROR = /lock|timeout|timed out|too many|try again|quota|server error|overload|service invoked|service error|unavailable|backend|暫時|逾時|忙碌/i;
  var retryTimer = null;
  function retryFlushLater() {
    if (retryTimer) return;
    retryTimer = setTimeout(function () { retryTimer = null; flush().then(function () { if (state.tab === 'settings') render(); }); }, 15000);
  }

  // 同步狀態：上次成功的時間（存手機上）、目前的失敗原因、後端回報的 API 級別
  var sync = { lastOk: LS.get('habit.syncOk', 0) || 0, err: '', apiLevel: undefined, apiSeen: false };
  var loadInfo = LS.get('habit.loadInfo', null);   // 上次成功重抓：{rows 紀錄列數, ms 載入毫秒, at 時間}，設定頁監看資料量用
  var watchAt = '';   // when the phone last sent watch data, told by the backend
  function hhmm(ms) { var d = new Date(ms); return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2); }
  function setSyncErr(err) {
    if (sync.err === err) return;
    sync.err = err;
    updateSyncBanner();
  }
  // Redraw only the banner (a full render would cut running animations short). It must follow the queue: before this, the
  // banner drawn when a check-in was queued stayed on screen after the send had finished, until something else redrew the page.
  function updateSyncBanner() {
    if (state.tab !== 'today') return;
    var old = document.getElementById('syncbanner'), nu = syncBannerNode();
    if (old && nu) old.replaceWith(nu);
    else if (old) old.remove();
    else if (nu) { var v = document.getElementById('view'); if (v) v.insertBefore(nu, v.firstChild); }
  }
  function syncOk() { sync.lastOk = Date.now(); LS.set('habit.syncOk', sync.lastOk); setSyncErr(''); }
  function syncErrOf(e) { return e.network ? (e.message || '連不上伺服器') : e.transient ? (e.message === '伺服器回應太慢' ? e.message : '伺服器暫時忙碌') : '伺服器回報錯誤：' + e.message; }

  var flushing = false, flushingSince = 0;
  function flush() {
    if (flushStuck(flushing, flushingSince, Date.now())) flushing = false;   // last-resort guard: a stuck flag would stop every later send
    if (flushing || !state.cfg || !state.queue.length) return Promise.resolve();
    flushing = true; flushingSince = Date.now();
    function next() {
      if (!state.queue.length) return Promise.resolve();
      var op = state.queue[0];
      return api(op.action, op.payload, op.id).then(function () {
        state.queue.shift();
        LS.set('habit.queue', state.queue);
        return next();
      });
    }
    return next().then(syncOk).catch(function (e) {
      var op = state.queue[0], verdict = sendVerdict(e, op || {}, Date.now());
      if (verdict === 'auth') { toast('暗號不正確，請到設定重新輸入'); state.tab = 'settings'; return; }
      if (op && !e.network && !e.transient) { op.tries = (op.tries || 0) + 1; op.failedAt = op.failedAt || Date.now(); op.err = e.message; }
      if (verdict === 'park') {   // out of the way of the changes behind it, but never thrown away
        state.parked.push(state.queue.shift());
        LS.set('habit.parked', state.parked);
        setSyncErr('');
      } else setSyncErr(syncErrOf(e));
      LS.set('habit.queue', state.queue);
      retryFlushLater();   // nothing is dropped: whatever is queued goes out on the next try
    }).then(function () { flushing = false; updateSyncBanner(); });
  }

  // Send whatever is waiting: called whenever the page comes back, the network returns, and every few seconds while something is queued.
  function kickFlush() {
    if (!state.cfg || !state.queue.length || document.hidden) return;
    flush().then(function () { if (state.tab === 'settings') render(); });
  }

  // quiet = background poll: draw again only when the server data really differs from what is on screen.
  // force = 立即同步: the backend also skips its own cached copy of the tabs that hardly change.
  function refresh(quiet, force) {
    if (!state.cfg) { render(); return Promise.resolve(); }
    var stale = false, changed = true;
    return flush().then(function () {
      if (state.queue.length) return;
      var seq = state.mutations, t0 = Date.now();
      return api('bootstrap', force ? { force: true } : {}).then(function (res) {
        // You may have ticked something while this request was on its way: the answer was read before that change, so applying it
        // would put the task back to unchecked. Drop it and sync again once the new change has been sent.
        if (state.mutations !== seq || state.queue.length || flushing) { stale = true; return; }
        var keepLedger = state.data && state.data.ledger;
        var before = quiet === true && state.data ? JSON.stringify(Object.assign({}, state.data, { ledger: null })) : '';
        state.data = { ledger: keepLedger, tasks: res.tasks, logs: res.logs, leave: res.leave, goals: res.goals, history: res.history, train: res.train || [], settings: res.settings || {},
          slipItems: res.slipItems || [], slips: res.slips || [], rewards: res.rewards || [], redemptions: res.redemptions || [],
          library: res.library || [], challenges: res.challenges || [], exempts: res.exempts || [], events: res.events || [],
          workouts: res.workouts || [], health: res.health || [], screen: res.screen || [], strengthMoves: res.strengthMoves || [], strength: res.strength || [], goalMap: res.goalMap || [] };
        changed = !before || before !== JSON.stringify(Object.assign({}, state.data, { ledger: null }));
        state.rev++;
        LS.set('habit.data', state.data);
        sync.apiLevel = res.apiLevel; sync.apiSeen = true;
        loadInfo = { rows: (res.logs || []).length, ms: Date.now() - t0, at: Date.now(), srv: res.ms, batch: res.batch }; LS.set('habit.loadInfo', loadInfo);
        watchAt = res.watchAt || '';
        syncOk();
      });
    }).catch(function (e) {
      if (e.unauthorized) { toast('暗號不正確，請到設定重新輸入'); state.tab = 'settings'; }
      else if (!e.network && !e.transient) toast(e.message);
      else { changed = false; setSyncErr(syncErrOf(e)); }
    }).then(function () { setTimeout(evPopup, 400); if (quiet === true && !changed && !stale) return; render(); celebrate(); if (stale) setTimeout(refresh, 600); });   // the 記錄 data (another spreadsheet) loads when that page or 「記一筆」 opens
  }

  // Opens the 健康同步 app (v1.9+, SyncNowActivity), which uploads the watch data at once and closes itself.
  var PHONE_SYNC_URL = 'intent://now#Intent;scheme=habitsync;package=tw.personal.healthsync;end', PHONE_SYNC_MAX_MS = 50000;
  var phoneSyncInfo = LS.get('habit.phoneSyncInfo', null);   // how long the last one took: {total, load, save, auto} in ms, shown in 設定
  function unsavedText() { return state.tab !== 'ledger' && typedIn && typedIn.isConnected && typedIn.value; }
  // 右下角常駐的同步按鈕：先送出排隊的紀錄，再重抓全部資料，最後說結果。
  var syncBusy = false, typedIn = null;   // typedIn = the last box typed in; a redraw would empty it (記錄 keeps its own drafts)
  document.getElementById('view').addEventListener('input', function (ev) {
    typedIn = ev.target.matches('textarea,input:not([type=checkbox]):not([type=radio]):not([type=range])') ? ev.target : null;
  });
  function syncNow() {
    if (syncBusy || !state.cfg) return;
    if (unsavedText()) { toast('有還沒儲存的內容，先儲存再同步'); return; }
    var btn = document.getElementById('syncbtn'), t0 = Date.now(), seen = {};
    dget('workouts').forEach(function (w) { seen[w.start + '|' + w.rawType] = true; });
    syncBusy = true; btn.classList.add('busy'); btn.setAttribute('aria-busy', 'true');
    var phone = PREFS.phoneSync && /Android/i.test(navigator.userAgent), stamp = null, t1 = t0;
    toast(phone ? '已請手機上傳手錶資料，好了會通知你…' : '同步中…');
    if (phone) location.href = PHONE_SYNC_URL;   // must happen inside the tap, or the browser refuses to open the other app
    // Ask only "is the upload finished?" about once a second (a tiny answer), and load everything once, right after it is.
    function wait(ms) { return new Promise(function (done) { setTimeout(done, ms); }); }
    function arrived() {
      return wait(1000).then(function () { return api('syncStamp'); }).then(function (r) {
        if (r.stamp && r.stamp.ago !== null && r.stamp.ago < Date.now() - t0) stamp = r.stamp;   // finished after the tap
      }, function (e) { if (e.unauthorized) throw e; }).then(function () { if (!stamp && Date.now() - t0 < PHONE_SYNC_MAX_MS) return arrived(); });
    }
    (phone ? flush().then(arrived).catch(function () { /* the load below reports it */ }) : Promise.resolve()).then(function () {
      if (phone && unsavedText()) { toast('手錶資料好了，先儲存內容再按一次 ↻'); return 'typing'; }
      t1 = Date.now();
      return refresh(phone, true);
    }).then(function (r) {
      if (r === 'typing') return;
      if (stamp) { phoneSyncInfo = { total: Date.now() - t0, load: Date.now() - t1, save: stamp.save, auto: stamp.auto }; LS.set('habit.phoneSyncInfo', phoneSyncInfo); if (state.tab === 'settings') render(); }
      if (loadInfo && loadInfo.at >= t0) {
        var added = dget('workouts').filter(function (w) { return !seen[w.start + '|' + w.rawType]; }).length;
        if (phone && !stamp) toast('手機還沒傳上來，等一下再按一次 ↻');
        else toast(syncDoneText(added, watchAt, today() + ' ' + hhmm(Date.now())));
      } else if (sync.err) toast('同步失敗：' + sync.err);
      else if (state.parked.length || state.queue.length) toast('還有紀錄沒送出，稍後會自動重試');
    }).then(function () { syncBusy = false; btn.classList.remove('busy'); btn.removeAttribute('aria-busy'); });
  }
  document.getElementById('syncbtn').addEventListener('click', syncNow);

  function enqueue(action, payload) {
    state.mutations++;
    state.queue.push({ action: action, payload: payload, id: newOpId(Date.now(), Math.random()), t: Date.now() });
    LS.set('habit.queue', state.queue);
    LS.set('habit.data', state.data);
    state.rev++;
    render();
    celebrate();
    // The screen is already up to date (changes are applied locally first), so only the settings page, which shows the
    // unsent count and any password error, needs another draw; redrawing elsewhere would cut the animations short.
    flush().then(function () { if (state.tab === 'settings') render(); });
  }

  // ---- derived data ----

  function ctx() {
    var d = state.data;
    return { tasks: d.tasks, logs: d.logs, idx: indexLogs(d.logs, d.exempts || [], extras()), leave: indexLeave(d.leave) };
  }

  // ---- borrowed from MyRoutine: cue text, per-habit totals and milestones, new-habit hint ----

  // 情境提示 ("上班路上", "飯後"...): kept as JSON {taskId: text} in the 設定 sheet under taskCues.
  function cuesOf() {
    try { var o = JSON.parse((state.data && state.data.settings && state.data.settings.taskCues) || '{}'); return o && typeof o === 'object' ? o : {}; } catch (e) { return {}; }
  }

  // How many different days each task has been checked, cached per data revision.
  var doneCache = { rev: -1, map: {} };
  function doneCountOf(t) {
    if (doneCache.rev !== state.rev || !doneCache.map) {
      var seen = {}, map = {};
      ((state.data && state.data.logs) || []).forEach(function (l) {
        var k = l.date + '|' + l.taskId;
        if (seen[k]) return;
        seen[k] = true;
        map[l.taskId] = (map[l.taskId] || 0) + 1;
      });
      doneCache = { rev: state.rev, map: map };
    }
    return doneCache.map[t.id] || 0;
  }

  var MILESTONES = [[10, '🥉'], [30, '🥈'], [100, '🏆']];
  function milestoneOf(n) {
    var got = '', next = 0;
    MILESTONES.forEach(function (m) { if (n >= m[0]) got = m[1]; else if (!next) next = m[0]; });
    return { got: got, next: next };
  }

  // The first three days of a new habit are the hardest ("跨過 3 天門檻").
  function newHabitDay(t, date) {
    if (!t.since) return 0;
    var d = daysBetween(t.since, date);
    return d >= 0 && d < 3 ? d + 1 : 0;
  }

  // Low-energy days and the 核心 tasks, from the 訓練 state rows and the settings.
  function extras() {
    return extrasFrom(dget('train'), (state.data && state.data.settings) || {});
  }

  function dateTitle(s) {
    var d = toDate_(s);
    return (d.getUTCMonth() + 1) + ' 月 ' + d.getUTCDate() + ' 日（週' + WEEKDAY_NAMES[weekdayOf(s) - 1] + '）';
  }

  function pct(r) { return r === null || r === undefined ? '—' : Math.round(r * 100) + '%'; }
  function dimCls(d) { return 'd' + DIMS.indexOf(d); }
  // 必做 and 加分 get their own background and label wherever a task is listed
  function clsName(t, date) { return isBonus(t, date) ? ' bonus' : ' must'; }
  function clsChip(t, date) { return isBonus(t, date) ? h('span', { class: 'chip cls-bonus' }, '加分') : h('span', { class: 'chip cls-must' }, '必做'); }
  function nameLine(t) { return h('div', { class: 'name' }, h('span', { class: 'ico', 'aria-hidden': 'true' }, iconOf(t)), t.name); }
  function hasOptions(t) { return !!(t.options && t.options.length); }

  // ---- game state (derived from the data, see shared/game.js) ----

  function dget(k) { return (state.data && state.data[k]) || []; }

  function gameData() {
    var d = state.data;
    return { tasks: d.tasks, logs: d.logs, leave: d.leave, train: dget('train'), slips: dget('slips'), slipItems: dget('slipItems'),
      redemptions: dget('redemptions'), challenges: dget('challenges'), exempts: dget('exempts'), settings: d.settings || {}, workouts: dget('workouts'), events: dget('events') };
  }

  var gameCache = { rev: -1, today: '', g: null };
  function game() {
    if (gameCache.rev !== state.rev || gameCache.today !== today()) gameCache = { rev: state.rev, today: today(), g: computeGame(gameData(), today()) };
    return gameCache.g;
  }

  function fmtPts(n) { return n % 1 ? n.toFixed(1) : String(n); }

  function perfectNow(date) {
    var st = dayStats(state.data.tasks, date, indexLogs(state.data.logs, dget('exempts'), extras()), indexLeave(state.data.leave));
    return !st.leave && st.due > 0 && st.done === st.due;
  }

  function stamp() {
    var n = new Date();
    return localDate(n) + 'T' + pad2_(n.getHours()) + ':' + pad2_(n.getMinutes()) + ':' + pad2_(n.getSeconds());
  }

  // ---- feedback: confetti, banner, vibration, sound ----

  function buzz() { if (PREFS.vibrate && navigator.vibrate) { try { navigator.vibrate(18); } catch (e) { /* not supported */ } } }

  var audioCtx = null;
  function beep() {
    if (!PREFS.sound) return;
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      var o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.frequency.value = 880; g.gain.value = 0.04;
      o.connect(g); g.connect(audioCtx.destination);
      o.start(); o.stop(audioCtx.currentTime + 0.12);
    } catch (e) { /* no audio */ }
  }

  function confetti() {
    if (!PREFS.anim) return;
    var colors = ['#f29058', '#f0b84a', '#6aa3f0', '#d783c4', '#4cc38a'];
    var box = h('div', { class: 'confetti', 'aria-hidden': 'true' });
    for (var i = 0; i < 26; i++) {
      box.appendChild(h('i', { style: 'left:' + Math.round(Math.random() * 100) + '%;background:' + colors[i % colors.length] +
        ';animation-delay:' + Math.round(Math.random() * 180) + 'ms;--dx:' + Math.round(Math.random() * 60 - 30) + 'px' }));
    }
    document.body.appendChild(box);
    setTimeout(function () { if (box.parentNode) box.parentNode.removeChild(box); }, 1300);
  }

  var bannerQueue = [], bannerBusy = false;
  function pushBanner(icon, text) {
    bannerQueue.push({ icon: icon, text: text });
    if (!bannerBusy) nextBanner();
  }
  function nextBanner() {
    var b = bannerQueue.shift(), el = document.getElementById('banner');
    if (!b) { bannerBusy = false; return; }
    bannerBusy = true;
    el.textContent = '';
    el.appendChild(h('span', { class: 'bi' }, b.icon));
    el.appendChild(document.createTextNode(b.text));
    el.className = '';
    void el.offsetWidth; // restart the CSS animation
    el.className = PREFS.anim ? 'show' : 'show still';
    buzz(); beep();
    setTimeout(function () { el.className = ''; setTimeout(nextBanner, 150); }, PREFS.anim ? 1500 : 2500);
  }

  // Banners for what is new since this phone last looked. The first run only records the current state.
  function celebrate() {
    if (!state.data || !state.data.tasks) return;
    var g = game(), seen = LS.get('habit.seen', null);
    var cur = { ach: g.achievements.filter(function (a) { return a.unlocked; }).map(function (a) { return a.id; }), levels: {} };
    SKILLS.forEach(function (s) { cur.levels[s] = g.skills[s].level; });
    var win = winterNow();
    cur.winter = win.steps.filter(function (x) { return x.reached; }).length;
    var evs = g.events.filter(function (e) { return e.type === 'event' && e.text !== '快閃完成'; }).slice(-60);
    cur.ev = evs.map(function (e) { return e.date + e.text; });
    if (!seen) { LS.set('habit.seen', cur); return; }
    var items = [];
    g.achievements.forEach(function (a) {
      if (a.unlocked && seen.ach.indexOf(a.id) < 0) items.push({ icon: '🏅', text: '解鎖成就「' + a.name + '」' + (a.coins ? '　+' + a.coins + ' 星幣' : '') });
    });
    SKILLS.forEach(function (s) {
      if (g.skills[s].level > (seen.levels[s] || 1)) items.push({ icon: '⬆️', text: s + ' 升到 Lv' + g.skills[s].level + '「' + g.skills[s].title + '」' });
    });
    if (seen.winter !== undefined && cur.winter > seen.winter) { var wn = win.steps[cur.winter - 1]; items.unshift({ icon: '❄️', text: '冬季挑戰滿 ' + wn.at + ' 格，解鎖' + (wn.name ? '「' + wn.name + '」！' : '獎勵！去選一個') }); }
    if (seen.ev) evs.forEach(function (e) { if (seen.ev.indexOf(e.date + e.text) < 0) items.push({ icon: '🎪', text: e.text + (e.coins ? '　+' + e.coins + ' 星幣' : '') }); });
    LS.set('habit.seen', cur);
    if (items.length > 3) items = [{ icon: '🎉', text: '新增 ' + items.length + ' 項成就、升級與活動獎勵' }];
    items.forEach(function (i) { pushBanner(i.icon, i.text); });
  }

  // ---- 免責券: waive one 必做 task on one day ----

  function tickets() { return game().tickets; }

  function canExempt(t, date, c) {
    if (isAccumFreq(t.freq) || isBonus(t, date) || !isScheduled(t, date) || isDone(t, date, c.idx) || isExempt(t, date, c.idx) || c.leave[date]) return false;
    var n = daysBetween(today(), date);
    return n >= -7 && n <= 14 && tickets() > 0;
  }

  function exemptTask(t, date) {
    if (!confirm('用 1 張免責券，抵免 ' + date + ' 的「' + t.name + '」？這天它不算失敗，也不加技能點。')) return;
    state.data.exempts = dget('exempts').concat([{ date: date, taskId: t.id }]);
    enqueue('exempt', { date: date, taskId: t.id });
  }

  function unexemptTask(t, date) {
    state.data.exempts = dget('exempts').filter(function (e) { return !(e.date === date && e.taskId === t.id); });
    enqueue('unexempt', { date: date, taskId: t.id });
  }

  // ---- check-in actions (local first, then queued) ----

  function setLog(t, date, entry) {
    var d = state.data;
    d.logs = d.logs.filter(function (l) { return !(l.date === date && l.taskId === t.id); });
    if (entry) d.logs.push(Object.assign({ date: date, taskId: t.id, ts: stamp() }, entry));
  }

  function checkTask(t, date, tier, note) {
    var drunk = isCounterTask(t) ? game().coins.drinks : 0;
    var isNow = date === today(), before = isNow ? game() : null, wasPerfect = isNow ? perfectNow(date) : false;
    setLog(t, date, { tier: tier, minutes: 0, note: note });
    state.rev++;
    var pop = { id: t.id, text: '', confetti: false }, sk = skillOf(t);
    if (isNow) {
      var after = game();
      if (sk) { var diff = after.skills[sk].gain - before.skills[sk].gain; if (diff > 0) pop.text = '+' + fmtPts(diff) + ' ' + sk; }
      if (!wasPerfect && perfectNow(date)) pop.confetti = true;
    }
    state.pop = pop;
    enqueue('toggle', { date: date, taskId: t.id, done: true, tier: tier, note: note });
    if (isCounterTask(t) && game().coins.drinks !== drunk) { var dd = game().coins.drinks - drunk; pushBanner('🥤', (dd > 0 ? '−' + dd : '退回 ' + -dd) + ' 星幣・本週 ' + game().drink.week + '/' + game().drink.cap + ' 杯'); }
  }

  function uncheckTask(t, date) {
    setLog(t, date, null);
    enqueue('toggle', { date: date, taskId: t.id, done: false });
  }

  function saveMinutes(t, date, minutes) {
    setLog(t, date, minutes > 0 ? { tier: '', minutes: minutes, note: '' } : null);
    enqueue('setMinutes', { date: date, taskId: t.id, minutes: minutes });
  }

  function toggleLeave(date, on) {
    var d = state.data;
    d.leave = d.leave.filter(function (x) { return x !== date; });
    if (on) d.leave.push(date);
    enqueue('setLeave', { date: date, on: on });
  }

  // ---- training (the 訓練 tab: suggestions, never obligations) ----

  function trainStart() { return (state.data.settings && state.data.settings.trainStart) || '2026-10-19'; }
  function trainRows() { return state.data.train || []; }
  // The rolling week plan for the week of `date` (what was done is credited, the rest is re-planned from today on).
  // The strength table (逐動作記錄) has no tick of its own, so those days are added as home-a / home-b ticks for the plan.
  function trainRowsAll() { return trainRows().concat(homeStrengthTrainRows(trainRows(), dget('strength'), dget('strengthMoves'))); }
  // The Zone 2 heart-rate band for watch walks: sheet 設定 zone2Hr ("113,132"), same default as the backend.
  function zone2Band() {
    var m = /^\s*(\d+)\s*,\s*(\d+)\s*$/.exec((state.data.settings && state.data.settings.zone2Hr) || '');
    return m && Number(m[1]) < Number(m[2]) ? [Number(m[1]), Number(m[2])] : null;
  }
  // No workout row carries a heart rate (the backend Store.gs is not updated yet): count the walks by minutes instead of dropping them all, and say so.
  function hrKnown() { return dget('workouts').some(function (w) { return Number(w.hr) > 0; }); }
  function zoneForPlan() { return zone2Band() || (hrKnown() ? undefined : [0, 999]); }
  function trainPlan(date) { return trainingWeekPlan(date, trainStart(), trainRowsAll(), dget('workouts'), today(), zoneForPlan()); }
  function trainOn(id, date) { return trainRows().filter(function (r) { return r.item === id && r.date === date; })[0]; }
  function trainStateOn(date) { var r = trainOn('_state', date); return r ? r.version : ''; }
  // The habit tasks this tab feeds, by id (the same ids Health.gs uses), so renaming a task never breaks the link.
  var TASK_ID = { run: 't3fa08612', strength: 'tb7a1c4e0' };
  function taskById(id) { return state.data.tasks.filter(function (t) { return t.id === id && t.active; })[0]; }
  function runTask() { return taskById(TASK_ID.run); }
  // ---- 深蹲／腹肌（常駐加分，同一個任務、同一則備註）：訓練頁卡片與今日頁彈窗共用同一組按鈕，左右滑動切換 ----
  var SQUAT_PANES = [{ name: SQUAT_NAME, icon: '🦵' }, { name: ABS_NAME, icon: '💪' }];
  function squatTask() { return taskById(SQUAT_TASK_ID); }
  // set one move's total for the day and keep the other moves in the same note; nothing left -> the day's check-in is taken back
  function setMove(date, name, total) {
    var t = squatTask();
    if (!t) return;
    var note = moveNoteSet(noteOn(t, date, ctx().idx), name, total);
    if (!note) { if (isDone(t, date, ctx().idx)) uncheckTask(t, date); return; }
    checkTask(t, date, '標準', note);
  }
  function squatBox(date, noHead, name) {
    name = name || SQUAT_NAME;
    var pane = SQUAT_PANES.filter(function (p) { return p.name === name; })[0], t = squatTask(), box = h('div', { class: 'squat' });
    function now() { return moveTotal(noteOn(t, date, ctx().idx), name); }
    function bump(delta) {
      var n = Math.max(0, now() + delta);
      if (n === now()) return;
      setMove(date, name, n); paint();
    }
    function paint() {
      box.textContent = '';
      var cur = now();
      if (!noHead) box.appendChild(h('div', { class: 'row' },
        h('div', { class: 'grow' }, h('div', { class: 'name' }, pane.icon + ' ' + name), h('div', { class: 'muted' }, '加分・隨時記，沒有目標、不催')),
        h('div', null, h('b', { class: 'squat-n' }, cur), ' 下')));
      box.appendChild(h('div', { class: 'muted' }, (date === today() ? '今天' : dateTitle(date)) + ' ' + name + ' ' + cur + ' 下・本週 ' + moveWeekSum(state.data.logs, date, name) + ' 下'));
      var btns = h('div', { class: 'row squat-btns' });
      [10, 20, 30].forEach(function (n) { btns.appendChild(h('button', { class: 'btn small', type: 'button', onclick: function () { bump(n); } }, '+' + n)); });
      btns.appendChild(h('button', { class: 'btn small', type: 'button', disabled: cur <= 0, onclick: function () { bump(-10); } }, '−10'));
      box.appendChild(btns);
      var input = h('input', { type: 'number', min: '1', max: '1000', step: '1', inputmode: 'numeric', placeholder: '自訂', 'aria-label': '自訂' + name + '次數', class: 'squat-in' });
      box.appendChild(h('form', { class: 'row squat-btns', onsubmit: function (ev) {
        ev.preventDefault();
        var v = parseInt(input.value, 10);
        if (!(v >= 1 && v <= 1000)) { toast('次數要在 1 到 1000 之間'); return; }
        bump(v);
      } }, input, h('button', { class: 'btn small', type: 'submit' }, '加入')));
    }
    paint();
    return box;
  }
  // 深蹲在左、腹肌在右，左右滑動（或點上面的小標籤）切換；停在哪一格記在 state，重畫後不會跳回深蹲
  function squatSwipe(date) {
    var track = h('div', { class: 'swipe', role: 'group', 'aria-label': '深蹲與腹肌，左右滑動切換' }, SQUAT_PANES.map(function (p) {
      return h('div', { class: 'swipe-pane' }, squatBox(date, true, p.name));
    }));
    var tabs = h('div', { class: 'swipe-tabs' });
    function paintTabs() {
      tabs.textContent = '';
      SQUAT_PANES.forEach(function (p, i) {
        tabs.appendChild(h('button', { class: 'chip' + ((state.squatPane || 0) === i ? ' on' : ''), type: 'button', 'aria-pressed': String((state.squatPane || 0) === i),
          onclick: function () { track.scrollTo({ left: i * track.clientWidth, behavior: 'smooth' }); } }, p.icon + ' ' + p.name));
      });
      tabs.appendChild(h('span', { class: 'muted' }, '← 左右滑動 →'));
    }
    paintTabs();
    track.addEventListener('scroll', function () {
      var i = Math.round(track.scrollLeft / Math.max(1, track.clientWidth));
      if (i !== (state.squatPane || 0)) { state.squatPane = i; paintTabs(); }
    });
    setTimeout(function () { track.scrollLeft = (state.squatPane || 0) * track.clientWidth; }, 0);
    return h('div', null, tabs, track);
  }
  // 訓練頁的深蹲／腹肌卡片：標題列點一下收合／展開（記在手機上），收合時只剩一行今天的下數
  function squatCard(date) {
    var t = squatTask();
    if (!t || date > today()) return null;
    var folded = !!LS.get('habit.squatFold', false), note = noteOn(t, date, ctx().idx);
    var head = h('button', { class: 'squat-head', type: 'button', 'aria-expanded': String(!folded), onclick: function () { LS.set('habit.squatFold', !folded); render(); } },
      h('span', { class: 'grow' }, h('span', { class: 'name' }, '🦵 深蹲・腹肌'), h('span', { class: 'muted' }, '　' + (date === today() ? '今天' : md(date)) + ' 深蹲 ' + moveTotal(note, SQUAT_NAME) + '・腹肌 ' + moveTotal(note, ABS_NAME) + ' 下')),
      h('span', { 'aria-hidden': 'true' }, folded ? '▸' : '▾'));
    return h('div', { class: 'card' }, head, folded ? null : squatSwipe(date));
  }
  function squatModal(m) {
    return modalShell('深蹲・腹肌', h('div', null, squatSwipe(m.date),
      h('div', { class: 'row', style: 'margin-top:14px' }, h('button', { class: 'btn primary grow', type: 'button', onclick: closeModal }, '完成'))));
  }


  function tickById(id, date, note) {
    var t = taskById(id);
    if (t && !isDone(t, date, ctx().idx)) checkTask(t, date, '標準', note || '');
  }
  // The watch sync (Health.gs) is what writes the weekly Zone 2 minutes. Typing minutes in here is only the fallback for a day the watch has no Zone 2 session
  // (you forgot to wear it), so it can never overwrite or clear minutes the watch wrote.
  function watchCardioOn(date) {
    return trainingActivities(date, [], dget('workouts'), zoneForPlan()).some(function (a) { return a.date === date && a.source === 'watch' && a.kind === 'cardio' && !a.off; });
  }
  function runMinutesOn(rt, date) {
    var l = dget('logs').filter(function (x) { return x.date === date && x.taskId === rt.id; })[0];
    return l ? Number(l.minutes) || 0 : 0;
  }

  function setTrainLocal(id, date, row) {
    state.data.train = trainRows().filter(function (r) { return !(r.item === id && r.date === date); });
    if (row) state.data.train.push(Object.assign({ date: date, item: id, minutes: 0, rpe: 0, version: '', note: '' }, row));
  }

  // A finished run also feeds the 跑步 weekly-minutes goal, so the two views never disagree.
  function trainDone(item, date, minutes, rpe, note, version) {
    setTrainLocal(item.id, date, { minutes: minutes, rpe: rpe, version: version, note: note });
    enqueue('trainSet', { date: date, item: item.id, done: true, minutes: minutes, rpe: rpe, version: version, note: note });
    var rt = runTask();
    if (item.isRun && rt && minutes > 0 && !watchCardioOn(date)) saveMinutes(rt, date, minutes);
    // every strength item counts toward the weekly 重量訓練 task, ticked from its card or from 本週一覽
    if (item.kind === 'strength' || item.kind === 'strength-home') tickById(TASK_ID.strength, date, item.gym || item.kind === 'strength' ? '健身房' : item.day + ' 日');
  }

  function trainUndo(item, date) {
    var prev = trainOn(item.id, date), rt = runTask();
    setTrainLocal(item.id, date, null);
    enqueue('trainSet', { date: date, item: item.id, done: false });
    // only take back minutes this tick itself wrote (never the watch's)
    if (item.isRun && rt && prev && !watchCardioOn(date) && runMinutesOn(rt, date) === (Number(prev.minutes) || 0)) saveMinutes(rt, date, 0);
  }

  function vacOn(date) { var r = trainOn('_mode', date); return !!r && r.version === '休假'; }
  function setVacMode(date, on) {
    setTrainLocal('_mode', date, on ? { version: '休假' } : null);
    enqueue('trainSet', { date: date, item: '_mode', done: on, version: on ? '休假' : '' });
  }

  function setTrainState(date, st) {
    var on = trainStateOn(date) !== st;
    setTrainLocal('_state', date, on ? { version: st } : null);
    enqueue('trainSet', { date: date, item: '_state', done: on, version: on ? st : '' });
  }

  // ---- modals ----

  function closeModal() { state.modal = null; renderModal(); }

  function modalShell(title, body) {
    return h('div', { class: 'overlay', onclick: function (ev) { if (ev.target === ev.currentTarget) closeModal(); } },
      h('div', { class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
        h('h1', null, title), body));
  }

  function optionsModal(m, c) {
    var t = m.task, date = m.date;
    var done = isDone(t, date, c.idx);
    var picked = parseNote(noteOn(t, date, c.idx)), pickedMap = {};
    picked.forEach(function (p) { pickedMap[p.base] = p.count; });
    var bases = t.options.map(function (o) { return parseOption(o).base; });
    var extras = picked.filter(function (p) { return bases.indexOf(p.base) < 0; }).map(function (p) { return noteItem(p.base, p.count); });
    var form = h('form', { onsubmit: function (ev) {
      ev.preventDefault();
      var chosen = [];
      t.options.forEach(function (o, i) {
        if (!form.elements['opt' + i].checked) return;
        chosen.push(noteItem(parseOption(o).base, parseInt(form.elements['cnt' + i].value, 10) || 0));
      });
      var other = form.elements.other.value.split(/[、,，]/).map(function (x) { return x.trim(); }).filter(function (x) { return x; });
      var all = chosen.concat(other);
      if (!all.length) { toast('請至少選一項，或在「其他」填寫'); return; }
      state.modal = null; renderModal();
      checkTask(t, date, '標準', all.join('、'));
    } },
      h('p', { class: 'muted' }, '勾選你今天做了什麼，次數可以自己改（選填；至少一項就算完成）'),
      t.options.map(function (o, i) {
        var p = parseOption(o), on = pickedMap[p.base] !== undefined, cnt = on ? pickedMap[p.base] : p.count;
        function step(delta) {
          var box = form.elements['cnt' + i], n = Math.max(0, Math.min(9999, (parseInt(box.value, 10) || 0) + delta));
          box.value = n ? String(n) : '';
          if (n) form.elements['opt' + i].checked = true;
        }
        return h('div', { class: 'opt' },
          h('label', { class: 'optl' }, h('input', { type: 'checkbox', name: 'opt' + i, checked: on }), h('span', null, p.base)),
          h('button', { class: 'btn small stp', type: 'button', 'aria-label': p.base + ' 減 10', onclick: function () { step(-10); } }, '−10'),
          h('input', { class: 'cnt', type: 'number', name: 'cnt' + i, min: '0', max: '9999', inputmode: 'numeric', placeholder: '次數', value: cnt || '', 'aria-label': p.base + ' 次數',
            oninput: function (ev) { if (ev.target.value) form.elements['opt' + i].checked = true; } }),
          h('button', { class: 'btn small stp', type: 'button', 'aria-label': p.base + ' 加 10', onclick: function () { step(10); } }, '+10'));
      }),
      h('label', { class: 'f', for: 'm-other' }, '其他（選填，多項用頓號分隔，可寫「跳繩*100」）'),
      h('input', { type: 'text', id: 'm-other', name: 'other', value: extras.join('、'), maxlength: '60' }),
      h('div', { class: 'row', style: 'margin-top:14px' },
        h('button', { class: 'btn primary grow', type: 'submit' }, done ? '更新' : '完成'),
        done ? h('button', { class: 'btn danger', type: 'button', onclick: function () { closeModal(); uncheckTask(t, date); } }, '取消完成') : null,
        h('button', { class: 'btn', type: 'button', onclick: closeModal }, '關閉')));
    return modalShell(t.name, form);
  }

  // 飲食狀態: tap = +1, tap again = +2, "−" takes one back (same feel as the 小失誤 buttons). 「普通」 and the others exclude each other.
  // 飲食狀態的按鈕（飲食任務的視窗和記餐費共用）。counts：{選項: 次數}，直接改這個物件
  function counterCounts(t, date, idx) {
    var counts = {};
    parseNote(noteOn(t, date, idx)).forEach(function (p) { counts[p.base] = p.count > 0 ? p.count : 1; });
    return counts;
  }
  function counterBases(t) { return counterLabels(t).map(function (o) { return parseOption(o).base; }); }
  function counterNote(t, counts) {
    return counterBases(t).filter(function (l) { return counts[l]; }).map(function (l) { return l === DIET_PLAIN ? l : noteItem(l, counts[l]); }).join('、');
  }
  function counterRow(t, counts, onChange) {
    var labels = counterBases(t), row = h('div', { class: 'slips' });
    function bump(label, delta) {
      var n = Math.max(0, (counts[label] || 0) + delta);
      if (label === DIET_PLAIN) { n = Math.min(n, 1); if (n) Object.keys(counts).forEach(function (k) { delete counts[k]; }); }
      else if (n) delete counts[DIET_PLAIN];
      if (n) counts[label] = n; else delete counts[label];
      if (onChange) onChange();
      paint();
    }
    function paint() {
      row.textContent = '';
      labels.forEach(function (label) {
        var n = counts[label] || 0, plain = label === DIET_PLAIN;
        row.appendChild(h('div', { class: 'slip' + (n ? ' has' : '') },
          h('button', { class: 'slipmain', type: 'button', 'aria-label': (plain ? '選 ' : '加一 ') + label, onclick: function () { bump(label, plain && n ? -1 : 1); } },
            label, n && !plain ? h('b', null, ' ×' + n) : n ? h('b', null, ' ✓') : null),
          n && !plain ? h('button', { class: 'slipundo', type: 'button', 'aria-label': '少一 ' + label, onclick: function () { bump(label, -1); } }, '−') : null));
      });
    }
    paint();
    return row;
  }

  function counterModal(m, c) {
    var t = m.task, date = m.date, done = isDone(t, date, c.idx), counts = counterCounts(t, date, c.idx), row = counterRow(t, counts);
    function save() {
      var note = counterNote(t, counts);
      if (!note) { toast('請至少按一項，或選「普通」'); return; }
      state.modal = null; renderModal();
      checkTask(t, date, '標準', note);
    }
    return modalShell(t.name, h('div', null,
      h('p', { class: 'muted' }, '這餐有什麼就按一下（按兩下算 2，「−」減少）；沒有特別的就按「普通」。'),
      row, h('p', { class: 'muted' }, drinkText(game().drink)),
      h('div', { class: 'row', style: 'margin-top:14px' },
        h('button', { class: 'btn primary grow', type: 'button', onclick: save }, done ? '更新' : '完成'),
        done ? h('button', { class: 'btn danger', type: 'button', onclick: function () { closeModal(); uncheckTask(t, date); } }, '取消完成') : null,
        h('button', { class: 'btn', type: 'button', onclick: closeModal }, '關閉'))));
  }

  function tierModal(m, c) {
    var t = m.task, date = m.date, cur = tierOn(t, date, c.idx);
    function choice(tier, text) {
      return h('button', { class: 'btn tier' + (cur === tier ? ' on' : ''), type: 'button', onclick: function () { closeModal(); checkTask(t, date, tier, ''); } },
        h('b', null, tier), h('span', null, text));
    }
    return modalShell(t.name, h('div', null,
      h('p', { class: 'muted' }, '身體狀況不同，做到哪一檔都算完成，連續不會斷。'),
      t.tierUp ? choice('進階', t.tierUp) : null,
      choice('標準', t.name),
      t.tierDown ? choice('最低', t.tierDown) : null,
      h('div', { class: 'row', style: 'margin-top:14px' },
        cur ? h('button', { class: 'btn danger', type: 'button', onclick: function () { closeModal(); uncheckTask(t, date); } }, '取消完成') : null,
        h('button', { class: 'btn grow', type: 'button', onclick: closeModal }, '關閉'))));
  }

  function minutesModal(m, c) {
    var t = m.task, date = m.date, cur = minutesOn(t, date, c.idx);
    var form = h('form', { onsubmit: function (ev) {
      ev.preventDefault();
      var v = parseInt(form.elements.mins.value, 10);
      if (!(v >= 0 && v <= 1440)) { toast('分鐘數要在 0 到 1440 之間'); return; }
      closeModal(); saveMinutes(t, date, v);
    } },
      h('p', { class: 'muted' }, dateTitle(date) + ' 一共做了幾分鐘？（重新輸入會覆蓋當天的數字）'),
      h('label', { class: 'f', for: 'm-mins' }, '分鐘'),
      h('input', { type: 'number', id: 'm-mins', name: 'mins', min: '0', max: '1440', step: '1', inputmode: 'numeric', value: cur || '', required: true }),
      h('div', { class: 'row', style: 'margin-top:8px' }, [10, 20, 30, 45].map(function (n) {
        return h('button', { class: 'btn small', type: 'button', onclick: function () { form.elements.mins.value = (parseInt(form.elements.mins.value, 10) || 0) + n; } }, '+' + n);
      })),
      h('div', { class: 'row', style: 'margin-top:14px' },
        h('button', { class: 'btn primary grow', type: 'submit' }, '儲存'),
        cur ? h('button', { class: 'btn danger', type: 'button', onclick: function () { closeModal(); saveMinutes(t, date, 0); } }, '清除') : null,
        h('button', { class: 'btn', type: 'button', onclick: closeModal }, '關閉')));
    return modalShell(t.name, form);
  }

  function trainModal(m) {
    var item = m.task, date = m.date, cur = trainOn(item.id, date);
    var st = trainStateOn(date);
    var form = h('form', { onsubmit: function (ev) {
      ev.preventDefault();
      var mins = parseInt(form.elements.mins.value, 10) || 0;
      if (mins < 0 || mins > 1440) { toast('分鐘數要在 0 到 1440 之間'); return; }
      var ver = st === '疲勞' && item.easy ? '輕鬆' : st === '精神好' && item.up ? '進階' : '標準';
      closeModal();
      trainDone(item, date, mins, parseInt(form.elements.rpe.value, 10) || 0, form.elements.note.value.trim(), ver);
    } },
      h('p', { class: 'muted' }, dateTitle(date) + '：做了就記一筆，沒做不會被記成失敗。'),
      h('label', { class: 'f', for: 't-mins' }, '實際分鐘' + (item.isRun ? '（會一併計入跑步每週累計）' : '（選填）')),
      h('input', { type: 'number', id: 't-mins', name: 'mins', min: '0', max: '1440', inputmode: 'numeric', value: cur ? cur.minutes || '' : item.planned || item.minutes || '' }),
      h('label', { class: 'f', for: 't-rpe' }, '費力程度 RPE（選填，1 輕鬆 ～ 10 全力）'),
      h('select', { id: 't-rpe', name: 'rpe' }, [h('option', { value: '' }, '不填')].concat([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(function (n) { return h('option', { value: String(n), selected: !!cur && cur.rpe === n }, String(n)); }))),
      h('label', { class: 'f', for: 't-note' }, '備註（選填，例如髖緊、睡不好）'),
      h('input', { type: 'text', id: 't-note', name: 'note', maxlength: '60', value: cur ? cur.note : '' }),
      h('div', { class: 'row', style: 'margin-top:14px' },
        h('button', { class: 'btn primary grow', type: 'submit' }, cur ? '更新' : '做了'),
        cur ? h('button', { class: 'btn danger', type: 'button', onclick: function () { closeModal(); trainUndo(item, date); } }, '取消') : null,
        h('button', { class: 'btn', type: 'button', onclick: closeModal }, '關閉')));
    return modalShell(item.title, form);
  }

  // 一次補登: one sheet for today and the last two days. Tap the items you did, then one 送出; nothing you leave alone is marked or penalised.
  function catchupModal() {
    var c = ctx(), t0 = today(), days = catchupDays(c.tasks, t0, c.idx, c.leave), sel = {};
    var body = h('div');
    function dayLabel(d) { return d === t0 ? '今天' : d === addDays(t0, -1) ? '昨天' : '前天'; }
    function count() { return Object.keys(sel).length; }
    function setDay(d, on) { days.forEach(function (day) { if (day.date === d) day.items.forEach(function (i) { if (i.simple) { if (on) sel[d + '|' + i.task.id] = true; else delete sel[d + '|' + i.task.id]; } }); }); paint(); }
    function paint() {
      body.textContent = '';
      days.forEach(function (day) {
        var simple = day.items.filter(function (i) { return i.simple; }), other = day.items.filter(function (i) { return !i.simple; });
        var allOn = simple.length && simple.every(function (i) { return sel[day.date + '|' + i.task.id]; });
        body.appendChild(h('div', { class: 'row', style: 'margin-top:10px' }, h('b', { class: 'grow' }, dayLabel(day.date) + ' ' + md(day.date)),
          simple.length ? h('button', { class: 'btn small', type: 'button', onclick: function () { setDay(day.date, !allOn); } }, allOn ? '取消全選' : '這天全選') : null));
        simple.forEach(function (i) {
          var k = day.date + '|' + i.task.id, on = !!sel[k];
          body.appendChild(h('button', { class: 'btn catchrow' + (on ? ' on' : ''), type: 'button', 'aria-pressed': String(on),
            onclick: function () { if (sel[k]) delete sel[k]; else sel[k] = true; paint(); } },
            (on ? '✓ ' : '') + iconOf(i.task) + ' ' + i.task.name + (isBonus(i.task) ? '（加分）' : '')));
        });
        if (other.length) {
          body.appendChild(h('div', { class: 'muted', style: 'margin:6px 0' }, '要填內容或選項的，到那天的頁面處理：' + other.map(function (i) { return i.task.name; }).join('、') + '　',
            h('button', { class: 'btn small', type: 'button', onclick: function () { state.modal = null; renderModal(); state.tab = 'today'; state.date = day.date; render(); } }, '去' + dayLabel(day.date))));
        }
      });
      if (!days.length) body.appendChild(h('p', { class: 'muted' }, '這三天都處理完了。'));
      send.textContent = '送出（' + count() + ' 項）';
      send.disabled = !count();
    }
    var send = h('button', { class: 'btn primary grow', type: 'button', onclick: function () {
      var picks = [];
      days.forEach(function (day) { day.items.forEach(function (i) { if (sel[day.date + '|' + i.task.id]) picks.push([i.task, day.date]); }); });
      state.modal = null; renderModal();
      picks.forEach(function (p) { checkTask(p[0], p[1], '標準', ''); });
      toast('已補登 ' + picks.length + ' 項');
    } }, '送出');
    paint();
    return modalShell('一次補登', h('div', null,
      h('p', { class: 'muted' }, '點你做了的項目，最後按一次「送出」。沒點的不會記，也不扣分；補的點數和當天打勾一樣。'),
      body,
      h('div', { class: 'row', style: 'margin-top:14px' }, send, h('button', { class: 'btn', type: 'button', onclick: closeModal }, '關閉'))));
  }

  // ---- 就地快速記帳／記餐費（今日頁的「記一筆」）：沿用「記錄」頁的欄位、驗證與寫入規則，不用跳頁 ----
  function quickLedger() { var lg = state.data && state.data.ledger; return lg && lg.categories ? lg : null; }
  function quickNotReady() {
    loadLedger();
    return modalShell('記一筆', h('div', { id: 'quickwait' }, h('p', { class: 'muted' }, '記錄資料載入中，好了會自動出現（需要網路）。'),
      h('button', { class: 'btn', type: 'button', onclick: closeModal }, '關閉')));
  }
  function quickSeg(values, current, onPick) {
    var box = h('div', { class: 'seg' });
    function paint() {
      box.textContent = '';
      values.forEach(function (v) {
        box.appendChild(h('button', { class: 'btn' + (current() === v ? ' on' : ''), type: 'button', 'aria-pressed': String(current() === v), onclick: function () { onPick(v); paint(); } }, v));
      });
    }
    paint();
    box.paint = paint;
    return box;
  }

  // 視窗上方的「記帳／餐費」，和「記錄」頁一樣。打到一半的內容放在 m.exp、m.meal，切來切去不會不見。
  function quickPane(m) {
    return quickSeg(['記帳', '餐費'], function () { return m.type === 'qmeal' ? '餐費' : '記帳'; }, function (v) { m.type = v === '餐費' ? 'qmeal' : 'qexp'; redrawModal(); });
  }
  function redrawModal() { document.getElementById('modal').dataset.key = ''; renderModal(); }

  function quickExpenseModal(m) {
    var lg = quickLedger();
    if (!lg) return quickNotReady();
    var q = m.exp || (m.exp = { cid: uuid(), type: '支出', category: '', sub: '', desc: '', amount: '', method: LS.get('habit.ledger.method', '刷卡'), card: '', account: '' });
    var income = q.type === '收入', cats = lg.categories[income ? 'income' : 'expense'];
    if (cats.big.indexOf(q.category) < 0) q.category = cats.big[0];
    function text(key, attrs) { return h('input', Object.assign({ type: 'text', autocomplete: 'off', value: q[key], oninput: function (ev) { q[key] = ev.target.value; } }, attrs)); }
    var save = h('button', { class: 'btn primary grow', type: 'submit' }, '記下這筆');
    var recent = LS.get('habit.ledger.recent', []).filter(function (r) { return r.type === q.type; }).slice(0, 6);
    var form = h('form', { onsubmit: function (ev) {
      ev.preventDefault();
      var entry = { date: m.date, type: q.type, category: q.category, sub: q.sub, desc: q.desc.trim(), amount: q.amount, method: income ? '現金' : q.method, card: usedCard(q), note: cardNote(q, ''), account: q.account };
      try { expenseRow(entry); } catch (e) { toast(e.message); return; }
      if (accountProblem(entry)) { toast(accountProblem(entry)); return; }
      save.disabled = true; save.textContent = '寫入中…';
      api('ledgerExpense', { clientId: q.cid, entry: entry }).then(function (res) {
        state.modal = null; renderModal();
        noteExpense(lg, entry, res.result);
      }).catch(function (e) {
        toast(e.network ? '需要網路才能記錄，內容還在，連上網再按一次' : e.message);
        save.disabled = false; save.textContent = '記下這筆';
      });
    } },
      quickPane(m),
      quickSeg(['支出', '收入'], function () { return q.type; }, function (v) { if (v === q.type) return; q.type = v; q.category = ''; q.sub = ''; q.account = ''; redrawModal(); }),
      recent.length ? h('div', null, h('div', { class: 'muted' }, '常用（點一下帶入）'),
        h('div', { class: 'flags' }, recent.map(function (r) {
          return h('button', { class: 'fl', type: 'button', onclick: function () { Object.assign(q, { category: r.category, sub: r.sub || '', desc: r.desc, amount: r.amount, method: r.method, card: r.card || '', account: r.account || '' }); redrawModal(); } }, (r.desc || r.category) + ' ' + r.amount);
        }))) : null,
      h('label', { class: 'f', for: 'q-cat' }, '大類'),
      h('select', { id: 'q-cat', name: 'category', onchange: function (ev) { q.category = ev.target.value; q.sub = ''; } }, cats.big.map(function (o) { return h('option', { value: o, selected: o === q.category }, o); })),
      h('label', { class: 'f', for: 'q-desc' }, '項目描述'), text('desc', { id: 'q-desc' }),
      h('label', { class: 'f', for: 'q-amt' }, '金額'), text('amount', { id: 'q-amt', inputmode: 'decimal' }),
      income ? [h('label', { class: 'f', for: 'q-acc' }, '存到哪個帳戶'), accountSelect('q-acc', q.type, q.account, lg, function (v) { q.account = v; })]
        : quickSeg(['刷卡', '現金'], function () { return q.method; }, function (v) { if (v === q.method) return; q.method = v; redrawModal(); }),
      !income && q.method === '刷卡' ? cardPick(q) : null,
      h('div', { class: 'row', style: 'margin-top:12px' }, save,
        income ? null : h('button', { class: 'btn', type: 'button', onclick: function () {
          api('ledgerNoSpend', { clientId: q.cid, date: m.date }).then(function () { state.modal = null; renderModal(); tickByName(/記帳/, m.date, '今天沒花錢'); toast('好的，記為「沒花錢」'); })
            .catch(function (e) { toast(e.network ? '需要網路' : e.message); });
        } }, '沒花錢'),
        h('button', { class: 'btn', type: 'button', onclick: closeModal }, '關閉')));
    return modalShell('記一筆・' + dayLabel(m.date), form);
  }

  function quickMealModal(m) {
    var lg = quickLedger();
    if (!lg) return quickNotReady();
    var q = m.meal || (m.meal = { cid: uuid(), meal: defaultMeal(new Date().getHours()), content: '', mamount: '', manual: false });
    var save = h('button', { class: 'btn primary grow', type: 'submit' }, '記下這餐');
    function send(skipped) {
      var diet = skipped ? null : q.diet;
      if (!skipped && onlyDiet(q)) { state.modal = null; renderModal(); saveMealDiet(diet); toast('已更新' + q.meal + '飲食狀態'); return; }
      var entry = mealEntry(m.date, q.meal, q, skipped);
      try { mergeMeal(null, entry); } catch (e) { toast(e.message); return; }
      save.disabled = true; save.textContent = '儲存中…';
      api('ledgerMeal', { clientId: q.cid, entry: entry }).then(function (res) {
        state.modal = null; renderModal();
        saveMealDiet(diet);
        noteMeal(lg, entry, res.result);
      }).catch(function (e) {
        toast(e.network ? '需要網路才能記錄，內容還在，連上網再按一次' : e.message);
        save.disabled = false; save.textContent = '記下這餐';
      });
    }
    var form = h('form', { onsubmit: function (ev) { ev.preventDefault(); send(false); } },
      quickPane(m),
      quickSeg(MEAL_NAMES, function () { return q.meal; }, function (v) { if (v === q.meal) return; q.meal = v; redrawModal(); }),
      mealInputs('qm', q, m.date),
      h('div', { class: 'row', style: 'margin-top:12px' }, save,
        h('button', { class: 'btn', type: 'button', onclick: function () { send(true); } }, '沒吃'),
        h('button', { class: 'btn', type: 'button', onclick: closeModal }, '關閉')));
    return modalShell('記一筆・' + dayLabel(m.date), form);
  }

  function renderModal() {
    navSync(); // 彈窗常被直接開關（不經 render），這裡也要同步手機返回鍵的歷史
    var host = document.getElementById('modal');
    if (!state.modal || !state.data) { host.textContent = ''; host.dataset.key = ''; return; }
    var m = state.modal, key = m.type + '|' + m.task.id + '|' + m.date;
    if (host.dataset.key === key && host.firstChild) return; // keep what the user is typing across background re-renders
    host.textContent = '';
    host.dataset.key = key;
    var c = ctx();
    host.appendChild(m.type === 'counter' ? counterModal(m, c) : m.type === 'options' ? optionsModal(m, c) : m.type === 'tier' ? tierModal(m, c) : m.type === 'train' ? trainModal(m) : m.type === 'manualTrain' ? manualTrainModal(m) : m.type === 'workoutType' ? workoutTypeModal(m) : m.type === 'catchup' ? catchupModal() : m.type === 'strength' ? strengthModal(m) : m.type === 'redeem' ? redeemModal() : m.type === 'squat' ? squatModal(m) : m.type === 'winter' ? winterModal() : m.type === 'evflash' ? flashModal(m) : m.type === 'evdone' ? flashDoneModal(m) : m.type === 'evnews' ? newsModal(m) : m.type === 'qexp' ? quickExpenseModal(m) : m.type === 'qmeal' ? quickMealModal(m) : minutesModal(m, c));
    var first = host.querySelector('input,button');
    if (first) first.focus();
  }

  // ---- today ----

  function taskItem(t, c, date) {
    var done = isDone(t, date, c.idx), tier = tierOn(t, date, c.idx), note = noteOn(t, date, c.idx);
    var streak = taskStreak(t, date, c.idx, c.leave);
    var tiered = !!(t.tierUp || t.tierDown), ex = isExempt(t, date, c.idx), rel = isRelieved(t, date, c.idx);
    var sub = [clsChip(t, date), h('span', { class: 'chip dc' }, t.dim)];
    if (ex) sub.push(h('span', { class: 'chip on' }, '🎫 免責'));
    if (rel && !done) sub.push(h('span', { class: 'chip' }, '🌙 今天放過'));
    if (done && tier && tier !== '標準') sub.push(h('span', { class: 'chip on' }, tier));
    if (streak > 0) sub.push(h('span', { class: 'muted' }, '🔥' + streak + '天'));
    var nd = newHabitDay(t, date);
    if (nd) sub.push(h('span', { class: 'chip on' }, '🌱 跨過 3 天門檻 第 ' + nd + '/3 天'));
    var total = doneCountOf(t), ms = milestoneOf(total);
    if (total > 0) sub.push(h('span', { class: 'muted' }, (ms.got ? ms.got + ' ' : '') + '累計 ' + total + ' 次' + (ms.next ? '・再 ' + (ms.next - total) + ' 次到 ' + ms.next : '')));
    var cue = cuesOf()[t.id];
    var tap = function () {
      if (t.id === SQUAT_TASK_ID) { state.modal = { type: 'squat', task: t, date: date }; renderModal(); }
      else if (isCounterTask(t)) { state.modal = { type: 'counter', task: t, date: date }; renderModal(); }
      else if (hasOptions(t)) { state.modal = { type: 'options', task: t, date: date }; renderModal(); }
      else if (done) uncheckTask(t, date);
      else if (ledgerKindOf(t) === 'diary') openLedger('diary', date);   // an entry of at least DIARY_MIN_CHARS characters is what ticks it
      else checkTask(t, date, '標準', '');
    };
    return h('div', { class: 'card item row ' + dimCls(t.dim) + (done ? ' done' : '') + clsName(t, date) + (ex ? ' exempt' : '') + (rel && !done ? ' relieved' : '') },
      h('button', { class: 'check' + (state.pop && state.pop.id === t.id && PREFS.anim ? ' pop' : ''), 'aria-pressed': String(done), 'aria-label': (done ? '取消完成 ' : '完成 ') + t.name, onclick: tap }, '✓'),
      state.pop && state.pop.id === t.id && state.pop.text && PREFS.anim ? h('span', { class: 'float', 'aria-hidden': 'true' }, state.pop.text) : null,
      h('div', { class: 'grow' },
        nameLine(t),
        h('div', null, sub),
        cue ? h('div', { class: 'muted' }, '📍 ' + cue) : null,
        done && note ? h('div', { class: 'muted' }, moodOf(note) ? '今天心情 ' + moodLabel(moodOf(note)) : note) : null,
        !done && hasOptions(t) ? h('div', { class: 'muted' }, '點勾選，選今天做了什麼') : (t.id === SQUAT_TASK_ID && !done ? h('div', { class: 'muted' }, '點勾記次數，隨時都能記') : null)),
      isCounterTask(t) && !done ? h('button', { class: 'btn small', type: 'button', 'aria-label': t.name + ' 一鍵記為普通', onclick: function () { checkTask(t, date, '標準', DIET_PLAIN); } }, '普通') : null,
      ex ? h('button', { class: 'btn small', 'aria-label': '取消免責 ' + t.name, onclick: function () { unexemptTask(t, date); } }, '取消免責') : null,
      canExempt(t, date, c) ? h('button', { class: 'btn small', 'aria-label': '用免責券抵免 ' + t.name, onclick: function () { exemptTask(t, date); } }, '🎫') : null,
      tiered ? h('button', { class: 'btn small', 'aria-label': t.name + ' 選擇進階或最低', onclick: function () { state.modal = { type: 'tier', task: t, date: date }; renderModal(); } }, '⋯') : null,
      (function () {
        var k = ledgerKindOf(t);
        if (k === 'expense' || k === 'meal') return h('button', { class: 'btn small primary', type: 'button', onclick: function () { state.modal = { type: k === 'meal' ? 'qmeal' : 'qexp', task: t, date: date }; renderModal(); } }, done ? '再記一筆' : '記一筆');
        return k && !done ? h('button', { class: 'btn small primary', onclick: function () { openLedger(k, date); } }, '填寫') : null;
      })(),
      t.link ? h('a', { href: t.link, target: '_blank', rel: 'noopener', class: 'btn small' }, '開啟') : null);
  }

  function accumItem(t, c, date) {
    var p = progress(t, date, c.idx), min = isMinFreq(t.freq), unit = min ? ' 分' : ' 次';
    var streak = taskStreak(t, date, c.idx, c.leave);
    var doneToday = isDone(t, date, c.idx), cue = cuesOf()[t.id];
    var action;
    if (min) {
      var m = minutesOn(t, date, c.idx);
      action = h('button', { class: 'btn small primary', onclick: function () { state.modal = { type: 'minutes', task: t, date: date }; renderModal(); } }, m ? '今天 ' + m + ' 分 ✎' : '＋記錄');
    } else {
      action = h('button', { class: 'btn small' + (doneToday ? ' primary' : ''), onclick: function () { if (doneToday) uncheckTask(t, date); else checkTask(t, date, '標準', ''); } }, doneToday ? '今天已記 ✓' : '＋今天');
    }
    return h('div', { class: 'card ' + dimCls(t.dim) + clsName(t, date) },
      h('div', { class: 'row' },
        h('div', { class: 'grow' },
          nameLine(t),
          h('div', null, clsChip(t, date), h('span', { class: 'chip dc' }, t.dim), h('span', { class: 'muted' }, '本' + UNIT[t.freq] + ' ' + p.done + '/' + p.target + unit + (streak > 0 ? ' 🔥' + streak + UNIT[t.freq] : ''))),
          cue ? h('div', { class: 'muted' }, '📍 ' + cue) : null),
        action),
      h('div', { class: 'bar', style: 'margin-top:8px' }, h('i', { style: 'width:' + Math.round(Math.min(1, p.done / p.target) * 100) + '%' })));
  }

  // One block per time slot, in the sheet's 排序 order (real-life order: 飯前 before 飯後, even when 飯前 is 加分).
  function groupBySlot(items, c, date, nodes) {
    SLOT_ORDER.forEach(function (slot) {
      var list = items.filter(function (t) { return (t.slot || '不限') === slot; });
      if (!list.length) return;
      var left = list.filter(function (t) { return isDone(t, date, c.idx); }).length;
      nodes.push(h('h2', { class: 'slothead' }, (slot === '不限' ? '全天' : slot), h('span', { class: 'slotcount' + (left === list.length ? ' full' : '') }, left + '/' + list.length)));
      list.forEach(function (t) { nodes.push(taskItem(t, c, date)); });
    });
  }

  // 今日頁頂端：只在「有沒送出的紀錄、同步失敗、後端不是最新版」時出現；點一下立刻重試
  function syncBannerNode() {
    if (!state.cfg) return null;
    var txt = syncBannerText(overdueOps(state.queue, Date.now()), sync.lastOk ? hhmm(sync.lastOk) : '', sync.err, state.parked.length);
    var mis = sync.apiSeen && apiMismatch(sync.apiLevel) ? apiMismatchText(sync.apiLevel) : '';
    if (!txt && !mis) return null;
    return h('button', { id: 'syncbanner', class: 'card sync-banner', type: 'button', onclick: function () { if (state.parked.length) { goTab('settings'); return; } toast('重試中…'); refresh(false); } },
      txt ? h('div', null, txt) : null, mis ? h('div', { class: 'muted' }, mis) : null, txt && !state.parked.length ? h('div', { class: 'muted' }, '點一下立刻重試') : null);
  }

  // ---- 先動 5 分鐘 (quickstart.js): one tap and a countdown leads through three indoor moves. The hard part in winter is starting, so there is nothing to choose. ----
  var quickTimer = null, quickLock = null;
  function quickElapsed() { return Math.floor((Date.now() - state.quick.start) / 1000); }
  function setQuick(q) {
    state.quick = q; LS.set('habit.quick', q);
    // keep the screen on while it runs, where the phone allows it
    if (q && navigator.wakeLock) navigator.wakeLock.request('screen').then(function (l) { if (state.quick) quickLock = l; else l.release(); }).catch(function () { /* not allowed: the countdown still works */ });
    if (!q && quickLock) { quickLock.release(); quickLock = null; }
    render();
  }
  function quickSeed() { return daysBetween('2026-01-01', today()) + (state.quickShift || 0); }
  function quickTick() {
    if (quickTimer) return;
    var at = quickStep(quickElapsed()).i;
    quickTimer = setInterval(function () {
      if (!state.quick) { clearInterval(quickTimer); quickTimer = null; return; }
      var s = quickStep(quickElapsed()), el = document.getElementById('qk-timer');
      if (s.i !== at) { at = s.i; buzz(); if (PREFS.sound) beep(); if (state.tab === 'today') render(); return; }
      if (el) el.textContent = fmtTime(s.left);
    }, 1000);
  }
  function quickFinish() {
    var mins = quickMinutes(quickElapsed()), date = state.quick.date, prev = trainOn(QUICK_ITEM, date), g0 = game().coins.earned;
    if (mins) {
      var row = { minutes: Math.min(600, (prev ? Number(prev.minutes) || 0 : 0) + mins), rpe: 0, version: '標準', note: '' };
      setTrainLocal(QUICK_ITEM, date, row);
      enqueue('trainSet', Object.assign({ date: date, item: QUICK_ITEM, done: true }, row));
      var got = game().coins.earned - g0;
      state.pop = { id: '', text: '', confetti: true };
      toast('動了 ' + mins + ' 分鐘，做得好！' + (got > 0 ? '　+' + got + ' 星幣' : ''));
    } else toast('先休息也沒關係，滿 ' + QUICK_MIN_SECS / 60 + ' 分鐘才會記錄');
    setQuick(null);
  }
  function quickCard(date) {
    var q = state.quick;
    if (q && q.date !== date) { q = state.quick = null; LS.set('habit.quick', null); }   // left over from another day
    var easy = trainStateOn(date) === '疲勞';
    if (q) {
      var s = quickStep(quickElapsed()), moves = quickMoves(q.seed, easy), m = moves[s.i];
      quickTick();
      return h('div', { class: 'card challenge quick' }, h('div', { class: 'name' }, '🔥 先動 5 分鐘'),
        m ? h('div', null, h('div', { class: 'qk-move' }, (s.i + 1) + '/3　' + m.name), h('div', { class: 'muted' }, m.how), h('div', { id: 'qk-timer', class: 'timer', 'aria-live': 'off' }, fmtTime(s.left)),
          moves[s.i + 1] ? h('div', { class: 'muted' }, '接下來：' + moves[s.i + 1].name) : null) : h('div', { class: 'qk-move' }, '5 分鐘到了！身體熱了就接著練，想停也已經算有做。'),
        h('div', { class: 'row', style: 'margin-top:8px' },
          h('button', { class: 'btn grow' + (m ? '' : ' primary'), type: 'button', onclick: quickFinish }, m ? '先停在這裡' : '記下來'),
          m ? null : h('button', { class: 'btn', type: 'button', onclick: function () { quickFinish(); goTab('train'); } }, '記下來，接著練'),
          h('button', { class: 'btn', type: 'button', onclick: function () { setQuick(null); } }, '不記錄')));
    }
    var done = trainOn(QUICK_ITEM, date), moved = moveDays(gameData()), gap = moved[date] ? 0 : moveGap(moved, date);
    var start = h('button', { class: 'btn' + (moved[date] ? ' small' : ' primary grow'), type: 'button', onclick: function () { setQuick({ date: date, start: Date.now(), seed: quickSeed() }); } }, done ? '再動 5 分鐘' : '🔥 先動 5 分鐘');
    var win = winterLine(moved);
    if (moved[date]) return h('div', { class: 'card quick moved' }, h('div', { class: 'row' }, h('span', { class: 'grow muted' }, done ? '✓ 今天先動了 ' + done.minutes + ' 分鐘' : '✓ 今天已經運動過了'), start), win);
    return h('div', { class: 'card quick' },
      gap >= RETURN_GAP_DAYS ? h('div', null, h('b', null, '👋 歡迎回來'), '　今天動一下就多 ' + RETURN_COINS + ' 星幣') : h('div', null, '天氣冷，先動 5 分鐘就好，做完想停就停。'),
      h('div', { class: 'muted' }, quickMoves(quickSeed(), easy).map(function (x) { return x.name; }).join(' → ') + '（室內、不用器材、不用跳）'),
      h('div', { class: 'row', style: 'margin-top:8px' }, start,
        h('button', { class: 'btn', type: 'button', onclick: function () { state.quickShift = (state.quickShift || 0) + 1; render(); } }, '換一組')), win);
  }

  // ---- 冬季挑戰 (quickstart.js): one line on 今日, the squares and the rewards in a sheet ----
  function winterNow(moved) { return winterState(moved || moveDays(gameData()), today(), (state.data.settings || {}).winter); }
  function winterLine(moved) {
    var w = winterNow(moved), ready = w.steps.filter(function (x) { return x.reached && !x.got; });
    if (!w.show || (w.over && !ready.length)) return null;
    var nx = w.steps.filter(function (x) { return !x.reached; })[0];
    var tail = ready.length ? '🎁 有獎勵可以領' : nx ? '再 ' + w.next + ' 格' + (nx.name ? '解鎖「' + nx.name + '」' : '解鎖獎勵（還沒選）') : '全部集滿！';
    return h('button', { class: 'btn winline', type: 'button', onclick: function () { state.modal = { type: 'winter', task: { id: 'winter' }, date: today() }; renderModal(); } },
      h('span', { class: 'row' }, h('span', { class: 'grow' }, '❄️ 冬季挑戰 ' + w.n + '/' + WINTER_STEPS[2]), h('span', { class: ready.length ? '' : 'muted' }, tail + ' ›')),
      h('span', { class: 'bar thin', 'aria-hidden': 'true' }, h('i', { style: 'width:' + Math.min(100, Math.round(w.n / WINTER_STEPS[2] * 100)) + '%' })));
  }
  // change(names, got) edits the copies; shown at once, taken back when the server does not accept it
  function saveWinter(change, okText) {
    var st = state.data.settings = state.data.settings || {}, old = st.winter || '', sv = winterSaved(old) || winterSaved('');
    change(sv.names, sv.got);
    var value = JSON.stringify(sv);
    function show(v) { st.winter = v; LS.set('habit.data', state.data); render(); if (state.modal && state.modal.type === 'winter') redrawModal(); }
    show(value);
    api('setSetting', { key: 'winter', value: value }).then(function () { if (okText) { state.pop = { id: '', text: '', confetti: true }; toast(okText); render(); } })
      .catch(function (e) { (state.data.settings = state.data.settings || {}).winter = old; show(old); toast(e.network ? '需要網路，沒有存到' : e.message); });
  }
  function winterModal() {
    var w = winterNow(), max = WINTER_STEPS[2], cells = [];
    for (var i = 0; i < max; i++) {
      var d = w.dates[i], gift = WINTER_STEPS.indexOf(i + 1) >= 0;
      cells.push(h('span', { class: 'wc' + (d ? ' on' : '') + (gift ? ' gift' : ''), title: d || '' }, gift ? '🎁' : d ? '❄️' : String(i + 1), d ? h('small', null, md(d)) : null));
    }
    var names = dget('rewards').filter(function (r) { return r.active && r.type !== '免責券'; }).map(function (r) { return r.name; });
    var rows = w.steps.map(function (x, k) {
      var opts = (x.name && names.indexOf(x.name) < 0 ? [x.name] : []).concat(names);
      var pick = h('select', { class: 'grow', 'aria-label': x.at + ' 格的獎勵', onchange: function () {
        var v = pick.value;
        if (v === '_own') { v = (prompt('想要什麼獎勵？（30 字內）', x.name) || '').trim().slice(0, 30); if (!v) { redrawModal(); return; } }
        saveWinter(function (n) { n[k] = v; });
      } }, [h('option', { value: '', selected: !x.name }, '選一個獎勵…')].concat(opts.map(function (n) { return h('option', { value: n, selected: n === x.name }, n); }), [h('option', { value: '_own' }, '✏️ 自己輸入…')]));
      return h('div', { class: 'winstep' + (x.reached ? ' on' : '') }, h('div', null, h('b', null, '🎁 ' + x.at + ' 格'), h('span', { class: 'muted' }, x.got ? '　已領取 ' + md(x.got) : x.reached ? '　' + md(x.date) + ' 解鎖！' : '　還差 ' + (x.at - w.n) + ' 格')),
        x.got ? h('div', null, x.name) : h('div', { class: 'row' }, pick, x.reached ? h('button', { class: 'btn primary', type: 'button', disabled: !x.name, onclick: function () {
          if (confirm('領取「' + x.name + '」？領了就不能再換。')) saveWinter(function (n, g) { g[k] = today(); }, '🎉 好好享受「' + x.name + '」！');
        } }, '領取') : null));
    });
    return modalShell('❄️ 冬季挑戰', h('div', null,
      h('p', { class: 'muted' }, w.over ? '挑戰結束了，你一共動了 ' + w.n + ' 天。獎勵可以領到 ' + md(WINTER_CLAIM_TO) + '。' : '有運動的日子就集一格，到 ' + md(WINTER_TO) + ' 還有 ' + w.daysLeft + ' 天。中間停了也不會歸零。'),
      h('div', { class: 'wingrid' }, cells),
      w.n > max ? h('p', { class: 'muted' }, '已經動了 ' + w.n + ' 天，超過目標 ' + (w.n - max) + ' 天！') : null,
      rows,
      h('p', { class: 'muted' }, '獎勵不用花星幣。先動 5 分鐘、晨間鍛鍊、深蹲、核心、重訓、瑜珈、跑步、限時挑戰都算；一天最多一格，走路和飯前飯後運動不算。'),
      h('button', { class: 'btn', type: 'button', style: 'width:100%', onclick: closeModal }, '關閉')));
  }

  // ---- 活動 (shared/events.js)：全部可加入、可忽略；沒完成就安靜消失 ----

  function coinText(n) { return n < 0 ? '欠 ' + (-n) : String(n); }
  var evCache = { rev: -1, today: '', ix: null };
  function evIx() {
    if (evCache.rev !== state.rev || evCache.today !== today()) evCache = { rev: state.rev, today: today(), ix: evIndex(gameData(), today()) };
    return evCache.ix;
  }
  function evSend(key, kind, tpl, info) {
    var row = { date: /^[fd]:/.test(key) ? key.slice(2, 12) : today(), ts: stamp(), key: key, kind: kind, tpl: tpl, info: info ? JSON.stringify(info) : '' };
    state.data.events = dget('events').concat([row]);
    enqueue('event', { event: { key: key, kind: kind, tpl: tpl, info: row.info } });
  }
  function nowMins() { var d = new Date(); return d.getHours() * 60 + d.getMinutes(); }
  // remembered on this phone only: what was waved away or already announced
  function evSeen(key) { return LS.get('habit.evSeen', []).indexOf(key) >= 0; }
  function evMark(key) { if (!evSeen(key)) LS.set('habit.evSeen', LS.get('habit.evSeen', []).concat([key]).slice(-60)); }

  // 快閃：先抽好存在手機，直到換一個、做完或換時段；整段時間都能做，不用先加入
  function flashOffer() {
    if (!state.data || !state.data.tasks || today() < EV_FROM) return null;
    var ix = evIx(), key = evFlashKey(ix, today(), evPartNow(nowMins())), late = nowMins() >= EV_LATE;
    if (!key) return null;
    var s = LS.get('habit.evFlash', null);
    if (s && s.key === key && s.late === late && s.o) return s.o;
    return drawFlash(key, late, s && s.key === key ? s.skip : []);
  }
  function drawFlash(key, late, skip) {
    var o = evFlashOffer(evIx(), today(), { mins: nowMins(), library: dget('library'), state: trainStateOn(today()), skip: skip });
    if (o && dget('library').length) LS.set('habit.evFlash', { key: key, late: late, skip: skip.slice(-60), o: o });
    return o;
  }
  // which one of this part of the day is up: '第 2/3 個'; when none is up, when the next one starts
  function flashNth(key) { return Number(key.slice(14)) || 1; }
  function flashNext() { return nowMins() < EV_PARTS.a.from ? '12:00' : evPartNow(nowMins()) === 'a' ? '18:00' : '明天'; }
  function flashWaitText() { var n = flashNext(); return n === '明天' ? '今天的快閃都做完了，明天中午 12:00 再開。' : (n === '18:00' ? '下午的都做完了，晚上場 18:00 開始。' : '下午場 12:00 開始。'); }
  function swapFlash() {
    var s = LS.get('habit.evFlash', null), o = flashOffer();
    if (o) drawFlash(o.key, nowMins() >= EV_LATE, (s && s.key === o.key ? s.skip : []).concat([o.info.n]));
    buzz(); redrawModal();
  }
  function flashLeft() { var d = new Date(), e = new Date(d); e.setHours(evPartNow(nowMins()) === 'a' ? 18 : 24, 0, 0, 0); return Math.max(0, Math.ceil((e - d) / 1000)); }
  function clockText(s) { var hh = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; return (hh ? hh + ':' + (m < 10 ? '0' : '') : '') + m + ':' + (x < 10 ? '0' : '') + x; }
  function leftShort(s) { return s >= 3600 ? '剩' + Math.floor(s / 3600) + '時' : '剩' + Math.max(1, Math.ceil(s / 60)) + '分'; }
  var FLASH_ICON = { '下肢': '🦵', '上肢': '💪', '核心': '🔥', '核心肌群': '🔥', '有氧': '🏃', '髖部放鬆': '🧘', '辦公室': '🪑' };
  function flashView(o) {
    var lib = dget('library').filter(function (r) { return r.move === o.info.n; })[0] || {};
    return { icon: FLASH_ICON[o.info.t] || '💥', title: o.info.n + ' ' + o.info.a + ' ' + o.info.u, help: challengeHelp({ move: o.info.n, howto: lib.howto, links: lib.links, images: lib.images }) };
  }
  // the loud version is for a flash that jumps out by itself; opening it from its icon stays calm
  function openFlash(loud) {
    state.modal = { type: 'evflash', task: { id: 'evflash' }, date: today(), loud: loud === true };
    renderModal();
    if (loud === true) { if (PREFS.vibrate && navigator.vibrate) { try { navigator.vibrate([70, 50, 70, 50, 160]); } catch (e) { /* not supported */ } } beep(); }
  }
  function finishFlash(o) {
    var ym = today().slice(0, 7), before = evAlbumState(evIx(), ym), coins = evFlashCoins(o.key);
    state.modal = null;
    if (!evIx().join[o.key]) evSend(o.key, 'join', o.tpl, o.info);
    state.pop = { id: '', text: '', confetti: true };
    evSend(o.key, 'done', o.tpl, null);
    var after = evAlbumState(evIx(), ym), piece = after.n > before.n ? after.items[after.open[after.n - 1]] : '';
    state.modal = { type: 'evdone', task: { id: o.key }, date: today(), coins: coins, piece: piece, album: after };
    renderModal();
  }
  // full-screen stage: dark background, turning rays, the card in the middle
  function burstShell(label, loud, body) {
    return h('div', { class: 'overlay evstage' + (PREFS.anim ? ' move' : '') + (loud ? ' loud' : ''), onclick: function (ev) { if (ev.target === ev.currentTarget) closeModal(); } },
      h('div', { class: 'evrays', 'aria-hidden': 'true' }),
      h('div', { class: 'evbox', role: 'dialog', 'aria-modal': 'true', 'aria-label': label }, body));
  }
  setInterval(function () {
    var el = document.getElementById('ev-timer');
    if (el) el.textContent = clockText(flashLeft());
  }, 1000);
  function flashModal(m) {
    var o = flashOffer();
    if (!o) return modalShell('⚡ 快閃', h('div', null, h('p', null, flashWaitText()), h('button', { class: 'btn', type: 'button', style: 'width:100%', onclick: closeModal }, '關閉')));
    var v = flashView(o);
    return burstShell('快閃', m.loud, [
      h('div', { class: 'evribbon' }, '⚡ 快閃挑戰 ⚡'),
      h('div', { class: 'evclock' }, '第 ' + flashNth(o.key) + '/' + EV_FLASH_MAX + ' 個・剩 ', h('b', { id: 'ev-timer' }, clockText(flashLeft()))),
      h('div', { class: 'evbig', 'aria-hidden': 'true' }, v.icon),
      h('div', { class: 'evtitle' }, v.title),
      h('div', { class: 'evgift' }, h('span', { 'aria-hidden': 'true' }, '🎁'), flashNth(o.key) > 1 ? ' 加碼 +1 星幣' : ' 完成才揭曉'),
      v.help && v.help.length ? h('details', null, h('summary', null, '怎麼做'), v.help) : null,
      h('button', { class: 'btn primary evgo', type: 'button', onclick: function () { finishFlash(o); } }, '做完了，開獎！'),
      h('div', { class: 'row', style: 'margin-top:10px' },
        h('button', { class: 'btn grow', type: 'button', onclick: swapFlash }, '🎲 換一個'),
        h('button', { class: 'btn grow', type: 'button', onclick: closeModal }, '先收起來')),
      h('p', { class: 'muted' }, '時間內隨時都能做，不做也沒關係。收起來後點下方的 ⚡ 再打開。')]);
  }
  function flashDoneModal(m) {
    var al = m.album;
    return burstShell('完成', true, [
      h('div', { class: 'evribbon' }, '🎉 完成！'),
      h('div', { class: 'evbig', 'aria-hidden': 'true' }, m.piece || '⭐'),
      h('div', { class: 'evtitle' }, '+' + m.coins + ' 星幣' + (m.coins >= 6 ? '　大獎！' : '')),
      h('p', { class: 'muted' }, m.piece ? '收集冊「' + al.name + '」翻開新的一格（' + al.n + '/' + al.items.length + '）' : '這個月的收集冊已經全部翻開了'),
      h('p', { class: 'muted' }, flashOffer() ? '還想動？這個時段還可以再做，點下方的 ⚡。' : flashWaitText()),
      h('button', { class: 'btn primary evgo', type: 'button', onclick: closeModal }, '收下')]);
  }

  // ---- icons above the tab bar: what is on right now ----
  function openEvent(t) { state.modal = { type: 'evnews', task: { id: t }, date: today(), ev: t }; renderModal(); }
  function renderDock(tab) {
    var box = document.getElementById('evdock'), keep = box.scrollLeft, items = [];
    box.textContent = '';
    if (state.cfg && state.data && state.data.tasks && !state.editing && tab !== 'settings' && PREFS.eventDock && today() >= EV_FROM) {
      if (flashOffer()) items.push({ icon: '⚡', text: leftShort(flashLeft()), name: '快閃', hot: true, go: openFlash });
      else items.push({ icon: '⚡', text: flashNext() === '明天' ? '明天' : flashNext() + '開', name: '快閃', idle: true, go: openFlash });
      ['w', 'e', 'm', 's'].forEach(function (t) {
        var e = evCurrent(t);
        if (!e) return;
        var text, icon = t === 's' ? evTripOf(e.key).icon : t === 'm' ? '🔳' : evMetric(e.tpl).icon;
        if (!e.joined) text = '可參加';
        else if (t === 's') { var s = evTripState(evIx(), e.row), nx = s.steps.filter(function (x) { return !x.date; })[0]; text = nx ? s.n + '/' + nx.at : '抵達'; }
        else if (t === 'm') text = evBoardState(evIx(), e.row).cells.filter(function (c) { return c.at; }).length + '/9';
        else { var w = evWeekState(evIx(), e.row), n = w.g.filter(function (x, i) { return !w.hit[i]; })[0]; text = n ? w.n + '/' + n : '✓'; }
        items.push({ icon: icon, text: text, name: EV_KIND[t] + '活動 ' + evTitle(t, e), fresh: !e.joined && !evSeen('dot' + e.key), go: function () { evMark('dot' + e.key); openEvent(t); } });
      });
    }
    // the little button at the far left folds the row away; it says so when a flash or something new is waiting
    var shut = !!LS.get('habit.dockShut', false), call = shut && items.some(function (x) { return x.hot || x.fresh; });
    if (items.length) box.appendChild(h('button', { type: 'button', class: 'evfold', 'aria-expanded': String(!shut), 'aria-label': shut ? '展開活動圖示' : '收起活動圖示', onclick: function () { LS.set('habit.dockShut', !shut); renderDock(tab); } },
      h('span', { 'aria-hidden': 'true' }, shut ? '🎪 ›' : '‹'), call ? h('span', { class: 'dot', 'aria-hidden': 'true' }) : null));
    (shut ? [] : items).forEach(function (x) {
      box.appendChild(h('button', { type: 'button', class: 'evico' + (x.idle ? ' idle' : '') + (x.hot ? ' hot' + (PREFS.anim ? ' move' : '') : ''), 'aria-label': x.name + ' ' + x.text, onclick: function () { x.go(); } },
        h('span', { class: 'i', 'aria-hidden': 'true' }, x.icon), h('span', { class: 't' }, x.text), x.fresh ? h('span', { class: 'dot', 'aria-hidden': 'true' }) : null));
    });
    box.hidden = !items.length;
    box.scrollLeft = keep;
  }

  // ---- the longer ones: season trip, month board, week jar, weekend ----
  function swapOf(key) { var x = LS.get('habit.evSwap', {}); return x[key] || 0; }
  function swapBtn(t, e) {
    if (e.joined || (t !== 'w' && t !== 'e')) return null;
    return h('button', { class: 'btn', type: 'button', style: 'width:100%;margin-top:8px', onclick: function () { var x = {}; x[e.key] = swapOf(e.key) + 1; LS.set('habit.evSwap', Object.assign(LS.get('habit.evSwap', {}), x)); render(); if (state.modal) redrawModal(); } }, '🎲 換一個');
  }
  function evCurrent(t) {
    var d = today(), wk = evMonday(d), key = t === 's' ? 's:' + evQuarter(d) : t === 'm' ? 'm:' + monthKey(d) : t === 'w' ? 'w:' + wk : 'e:' + addDays(wk, 4);
    if (t === 'e' && weekdayOf(d) < 5) return null;
    if ((t === 'w' || t === 'e') && wk < '2027-01-04') return null;
    var ix = evIx(), row = ix.join[key];
    if (row) return { key: key, tpl: row.tpl, row: row, joined: true };
    var o = t === 's' ? evTripOffer(d) : t === 'm' ? evBoardOffer(ix, monthKey(d)) : t === 'w' ? evWeekOffer(ix, wk, swapOf(key)) : evEndOffer(ix, addDays(wk, 4), swapOf(key));
    return o ? { key: key, tpl: o.tpl, info: o.info, row: { key: key, kind: 'join', tpl: o.tpl, info: JSON.stringify(o.info) }, joined: false } : null;
  }
  function daysLeftText(end) { var n = daysBetween(today(), end); return n <= 0 ? '今天結束' : '還有 ' + n + ' 天'; }
  function joinBtn(e, what) {
    return e.joined ? null : h('button', { class: 'btn primary', type: 'button', style: 'width:100%;margin-top:10px', onclick: function () { state.modal = null; evMark(e.key); evSend(e.key, 'join', e.tpl, e.info); toast('已加入，進度會自動算'); } }, what || '加入');
  }
  function jarNode(w, coins) {
    var top = w.g[w.g.length - 1] || 1;
    return h('div', { class: 'evjar' },
      h('div', { class: 'evtube', 'aria-hidden': 'true' }, h('i', { style: 'height:' + Math.min(100, Math.round(w.n / top * 100)) + '%' }),
        w.g.map(function (g) { return h('u', { style: 'bottom:' + Math.round(g / top * 100) + '%' }); })),
      h('div', { class: 'grow' }, w.g.map(function (g, i) { return h('div', { class: 'evstep' + (w.hit[i] ? ' on' : '') }, (w.hit[i] ? '✓ ' : '') + g + ' ' + w.metric.unit, h('span', null, '⭐ ' + coins[i])); }).reverse()));
  }
  function evBody(t, e) {
    var ix = evIx();
    if (t === 's') {
      var s = evTripState(ix, e.row), play = playOf(), nx = s.steps.filter(function (x) { return !x.date; })[0];
      return h('div', null,
        h('p', { class: 'muted' }, '平常的打卡就會讓你前進。走到哪裡都算數，' + daysLeftText(s.end) + '。'),
        h('div', { class: 'evtrip' }, s.steps.map(function (x, i) { return h('div', { class: 'evstop' + (x.date ? ' on' : '') }, h('b', { 'aria-hidden': 'true' }, x.date ? s.trip.stops[i] : '❔'), h('small', null, x.at), h('small', null, x.ticket ? '🎫' : '⭐' + x.coins)); })),
        h('div', { class: 'bar' }, h('i', { style: 'width:' + Math.min(100, Math.round(s.n / s.steps[s.steps.length - 1].at * 100)) + '%' })),
        h('div', { class: 'muted', style: 'margin-top:6px' }, s.trip.icon + ' 目前 ' + s.n + ' 點' + (nx ? '，再 ' + (nx.at - s.n) + ' 點到下一站' : '，全程走完了！')),
        h('button', { class: 'btn small', type: 'button', style: 'margin-top:8px', onclick: function () {
          var v = prompt('走到終點時想送自己什麼？（30 字內，可留空）', play.grand); if (v === null) return;
          savePlay(function (p) { p.grand = v.trim().slice(0, 30); });
        } }, '🎁 終點獎勵：' + (play.grand || '自己填一個')));
    }
    if (t === 'm') {
      var b = evBoardState(ix, e.row), n = b.lines.filter(Boolean).length;
      return h('div', null, h('p', { class: 'muted' }, '連成一條線就有 ⭐ ' + EV_LINE_COINS + '，全部點亮再加 ⭐ ' + EV_BOARD_COINS + '。從 1 號開始算，' + daysLeftText(b.end) + '。'),
        h('div', { class: 'evboard' }, b.cells.map(function (c) { return h('div', { class: 'evcell' + (c.at ? ' on' : '') }, h('b', { 'aria-hidden': 'true' }, c.metric.icon), h('span', null, c.metric.what), h('small', null, Math.min(c.n, c.goal) + '/' + c.goal + ' ' + c.metric.unit)); })),
        h('div', { class: 'muted' }, n ? '已連成 ' + n + ' 條線' : '還沒有連線，不急'));
    }
    var w = evWeekState(ix, e.row);
    return h('div', null, h('p', null, w.metric.what + '，' + daysLeftText(w.end) + '。'), jarNode(w, t === 'w' ? EV_WEEK_COINS : EV_END_COINS), h('div', { class: 'muted' }, '目前 ' + w.n + ' ' + w.metric.unit));
  }
  function evTitle(t, e) {
    if (t === 's') { var s = evTripOf(e.key); return s.icon + ' ' + s.name; }
    if (t === 'm') return '🔳 ' + (+e.key.slice(7)) + ' 月九宮格';
    var m = evMetric(e.tpl);
    return m.icon + ' ' + (t === 'e' ? '週末限定：' : '') + m.name;
  }
  var EV_KIND = { s: '本季', m: '本月', w: '本週', e: '週末' };
  function newsModal(m) {
    var e = evCurrent(m.ev);
    if (!e) return modalShell('活動', h('button', { class: 'btn', type: 'button', onclick: closeModal }, '關閉'));
    return modalShell('🎪 ' + EV_KIND[m.ev] + '活動', h('div', null, h('div', { class: 'evtitle' }, evTitle(m.ev, e)), evBody(m.ev, e), joinBtn(e), swapBtn(m.ev, e),
      h('button', { class: 'btn', type: 'button', style: 'width:100%;margin-top:8px', onclick: closeModal }, e.joined ? '關閉' : '先不用')));
  }

  // At most one thing pops up: a flash not seen yet, otherwise one new longer event per visit. Never over typing or another sheet.
  function evPopup() {
    if (!state.cfg || !state.data || !state.data.tasks || today() < EV_FROM || document.hidden || state.busy) return;
    var ix = evIx(), fresh = loadInfo && Date.now() - loadInfo.at < 10 * 60000;
    if (fresh && !ix.join['d:' + today()] && !state.queue.length) { var lucky = evLuckyOffer(ix, today()); if (lucky) evSend(lucky.key, 'join', lucky.tpl, null); }
    if (!fresh || !PREFS.eventPop || state.tab !== 'today' || state.date !== today() || state.modal || state.editing || state.challenge || (state.quick && state.quick.start) || unsavedText()) return;
    if (Date.now() - LS.get('habit.evPopAt', 0) < 30 * 60000) return;   // one thing at a time: whatever popped up last, the next one waits half an hour
    var o = flashOffer();
    // the 2nd and 3rd of a part of the day wait an hour before jumping out, so finishing one is not answered with the next
    var last = 0;
    if (o && flashNth(o.key) > 1) dget('events').forEach(function (r) { if (r.kind === 'done' && r.key.charAt(0) === 'f' && r.ts) last = Math.max(last, new Date(r.ts).getTime() || 0); });
    if (o && !evSeen(o.key) && Date.now() - last > 60 * 60000) { LS.set('habit.evPopAt', Date.now()); evMark(o.key); openFlash(true); return; }
    var t = ['s', 'm', 'w', 'e'].filter(function (x) { var e = evCurrent(x); return e && !e.joined && !evSeen(e.key); })[0];
    if (!t) return;
    LS.set('habit.evPopAt', Date.now());
    evMark(evCurrent(t).key);
    state.modal = { type: 'evnews', task: { id: t }, date: today(), ev: t }; renderModal();
  }

  function luckyNow() {
    var ix = evIx(), r = ix.join['d:' + today()], t = r && state.data.tasks.filter(function (x) { return x.id === r.tpl; })[0];
    return t ? { task: t, done: isDone(t, today(), ctx().idx) } : null;
  }
  // 今日頁：進行中的快閃＋一張小卡
  function evToday() {
    if (today() < EV_FROM) return [];
    var l = luckyNow(), g = game();
    var wish = wishNow(g);
    return [h('div', { class: 'card evcard' },
      h('div', { class: 'row' }, h('div', { class: 'grow' + (l && !l.done ? '' : ' muted') }, l ? '🍀 今天的幸運任務：' + l.task.name + (l.done ? ' ✓ +' : '　+') + EV_LUCKY_COINS + ' ⭐' : '有空再來看看'), h('button', { class: 'btn small', type: 'button', onclick: function () { goTab('events'); } }, '🎪 活動')),
      wish ? h('div', null, h('div', { class: 'muted' }, '🎯 ' + wish.name + '　' + (wish.left > 0 ? '還差 ' + wish.left + ' ⭐' : '可以換了！')), h('div', { class: 'bar thin' }, h('i', { style: 'width:' + wish.pct + '%' }))) : null,
      g.drink.started ? h('div', { class: 'muted' }, drinkText(g.drink)) : null)].filter(Boolean);
  }

  function renderEvents() {
    var nodes = [h('h1', null, '活動'), h('p', { class: 'muted' }, '想參加再加入。沒加入或沒完成都不會扣任何東西，進度會自動從打卡算。')], o = flashOffer(), l = luckyNow();
    if (o) { var v = flashView(o); nodes.push(h('div', { class: 'card evflash' }, h('div', { class: 'evtag' }, '⚡ 現在的快閃・' + leftShort(flashLeft())), h('div', { class: 'row' }, h('div', { class: 'grow name' }, v.icon + ' ' + v.title), h('button', { class: 'btn primary', type: 'button', onclick: openFlash }, '看看')))); }
    if (l) nodes.push(h('div', { class: 'card' }, h('div', { class: 'name' }, '🍀 今天的幸運任務'), h('div', { class: 'muted' }, l.task.name + (l.done ? '　✓ 完成，+' : '　今天做了多 ') + EV_LUCKY_COINS + ' ⭐')));
    ['w', 'e', 'm', 's'].forEach(function (t) {
      var e = evCurrent(t);
      if (e) nodes.push(h('h2', null, EV_KIND[t] + '　' + evTitle(t, e)), h('div', { class: 'card' }, evBody(t, e), joinBtn(e), swapBtn(t, e)));
    });
    var al = evAlbumState(evIx(), monthKey(today())), nx = al.steps.filter(function (x) { return !x.date; })[0];
    nodes.push(h('h2', null, '收集冊　' + al.name), h('div', { class: 'card' },
      h('div', { class: 'evalbum' }, al.items.map(function (x, i) { return h('span', { class: al.open.indexOf(i) >= 0 ? 'on' : '' }, al.open.indexOf(i) >= 0 ? x : '？'); })),
      h('div', { class: 'muted' }, al.n + '/' + al.items.length + (nx ? '　再 ' + (nx.at - al.n) + ' 格 ⭐ ' + nx.coins : '　全部翻開了！') + '。完成快閃、達成每週或週末的一段就翻一格，每月換新主題。')));
    var olds = {};
    dget('events').forEach(function (r) { if (r.kind === 'done' && r.key.slice(2, 9) < monthKey(today())) olds[r.key.slice(2, 9)] = true; });
    var list = Object.keys(olds).sort().reverse().map(function (ym) { var x = evAlbumState(evIx(), ym); return h('div', { style: 'margin:6px 0' }, h('b', null, ym.slice(0, 4) + '/' + (+ym.slice(5)) + ' ' + x.name + ' ' + x.n + '/' + x.items.length), h('div', null, x.open.map(function (i) { return x.items[i]; }).join(' '))); });
    if (list.length) nodes.push(h('details', { class: 'card' }, h('summary', null, '以前的收集冊'), list));
    return nodes;
  }

  // ---- play settings: drink limit, wish, season reward ----
  function playOf() { return playSaved((state.data.settings || {}).play) || playSaved(''); }
  function savePlay(change, okText) {
    var st = state.data.settings = state.data.settings || {}, old = st.play || '', p = playOf();
    change(p);
    var value = JSON.stringify(p);
    function show(v) { (state.data.settings = state.data.settings || {}).play = v; state.rev++; LS.set('habit.data', state.data); render(); if (state.modal) redrawModal(); }
    show(value);
    api('setSetting', { key: 'play', value: value }).then(function () { toast(okText || '已儲存'); }).catch(function (e) { show(old); toast(e.network ? '需要網路，沒有存到' : e.message); });
  }
  function wishNow(g) {
    var id = playOf().wish, r = id && dget('rewards').filter(function (x) { return x.id === id && x.active && x.cost > 0; })[0];
    return r ? { name: r.name, left: r.cost - g.coins.balance, pct: Math.max(0, Math.min(100, Math.round(g.coins.balance / r.cost * 100))) } : null;
  }
  function drinkText(d) {
    if (!d.started) return '🥤 ' + md(DRINK_FROM) + ' 起含糖飲料會扣星幣：每杯 ' + DRINK_COST + '，超過每週 ' + d.cap + ' 杯的每杯 ' + DRINK_COST * 2;
    return '🥤 本週 ' + d.week + '/' + d.cap + ' 杯・下一杯 −' + d.next + ' ⭐';
  }
  function playCard(g) {
    var p = playOf(), d = g.drink, opts = [], rewards = dget('rewards').filter(function (r) { return r.active && r.cost > 0; });
    for (var i = 0; i <= 14; i++) opts.push(i);
    var plan = p.caps.length ? p.caps[p.caps.length - 1] : null, shown = plan ? plan[1] : d.cap;
    var cap = h('select', { id: 'drinkcap', 'aria-label': '每週含糖飲料上限', onchange: function () {
      var n = parseInt(cap.value, 10), from = drinkCapSet(playOf(), today(), n, d.week);
      savePlay(function (x) { drinkCapSet(x, today(), n, d.week); }, '上限改成 ' + n + ' 杯，從 ' + md(from) + ' 那週起算');
    } }, opts.map(function (n) { return h('option', { value: String(n), selected: n === shown }, n + ' 杯'); }));
    var wish = h('select', { id: 'wish', 'aria-label': '想換的東西', onchange: function () { savePlay(function (x) { x.wish = wish.value; }); } },
      [h('option', { value: '', selected: !p.wish }, '還沒選')].concat(rewards.map(function (r) { return h('option', { value: r.id, selected: r.id === p.wish }, r.name + '（⭐ ' + r.cost + '）'); })));
    return h('div', { class: 'card' },
      h('div', { class: 'name' }, '🥤 含糖飲料'), h('div', { class: 'muted' }, drinkText(d)),
      h('label', { class: 'f', for: 'drinkcap' }, '每週上限'), cap,
      plan && plan[0] > today() ? h('div', { class: 'muted' }, md(plan[0]) + ' 起改成 ' + plan[1] + ' 杯') : null,
      h('div', { class: 'muted' }, '在飲食紀錄按 🥤 就自動扣，一杯 ' + DRINK_COST + '，超過上限的每杯 ' + DRINK_COST * 2 + '。不夠就先欠著，之後賺到的會自動補上。改上限時，這週還沒喝就馬上生效，喝過了就下週一生效。' + (g.coins.drinks ? '到目前共扣 ' + g.coins.drinks + '。' : '')),
      h('label', { class: 'f', for: 'wish' }, '🎯 想換的東西（今日頁顯示進度）'), wish);
  }

  function renderToday() {
    var ban = syncBannerNode();
    return (ban ? [ban] : []).concat(renderTodayHabits(), roadmapTodayCard() || []);
  }

  function renderTodayHabits() {
    var c = ctx(), date = state.date, isToday = date === today(), onLeave = !!c.leave[date];
    var daily = c.tasks.filter(function (t) { return !isAccumFreq(t.freq) && isScheduled(t, date); });
    var accum = c.tasks.filter(function (t) { return isAccumFreq(t.freq) && isScheduled(t, date); });
    var st = dayStats(c.tasks, date, c.idx, c.leave), bs = bonusStats(c.tasks, date, c.idx);
    var overall = overallStreak(c.tasks, date, c.idx, c.leave);
    var nodes = [
      h('div', { class: 'sticky' },
        h('div', { class: 'row' },
          h('button', { class: 'btn small', 'aria-label': '前一天', onclick: function () { state.date = addDays(date, -1); render(); } }, '‹'),
          h('h1', { class: 'grow' }, dateTitle(date) + (isToday ? ' · 今天' : '')),
          h('button', { class: 'btn small', 'aria-label': '後一天', disabled: date >= today(), onclick: function () { state.date = addDays(date, 1); render(); } }, '›')),
        isToday ? gainLine() : null,
        h('div', { class: 'bar thin', 'aria-hidden': 'true' }, h('i', { style: 'width:' + (st.rate === null ? 0 : Math.round(st.rate * 100)) + '%' }))),
      null
    ].filter(Boolean);
    briefCard(date, c, st, bs, overall, onLeave).forEach(function (n) { nodes.push(n); });
    if (!isToday && daysBetween(date, today()) <= GRACE_DAYS && !onLeave) nodes.push(h('p', { class: 'muted' }, '這天可以補登：補的點數和當天打勾完全一樣。'));
    if (onLeave) nodes.push(h('p', { class: 'muted' }, '請假日不提醒，也不計入完成率。'));
    // 加分任務很久沒做就先收起來，不佔版面；被抽中幸運任務或快閃的照樣顯示
    var lucky = isToday && luckyNow(), keep = {};
    if (lucky) keep[lucky.task.id] = true;
    function rare(t) { return !keep[t.id] && rareTask(t, date, c.idx); }
    groupBySlot(daily.filter(function (t) { return !rare(t); }), c, date, nodes);
    var accumNow = accum.filter(function (t) { return !rare(t); }), hid = daily.concat(accum).filter(rare);
    if (accumNow.length) {
      nodes.push(h('h2', { id: 'accum' }, '累計目標'));
      accumNow.forEach(function (t) { nodes.push(accumItem(t, c, date)); });
    }
    if (hid.length) nodes.push(h('details', { class: 'rare', open: !!state.rareOpen, ontoggle: function (ev) { state.rareOpen = ev.target.open; } }, h('summary', { class: 'slothead' }, '最近較少做的 ' + hid.length + ' 項（加分）'),
      hid.map(function (t) { return isAccumFreq(t.freq) ? accumItem(t, c, date) : taskItem(t, c, date); })));
    if (!daily.length && !accum.length) nodes.push(h('p', { class: 'muted' }, '這天沒有任務。到「任務」頁新增。'));
    return nodes;
  }

  // today's planned training, one line each (part of 今天重點)
  function trainToday() {
    var start = state.data.settings && state.data.settings.trainStart, out = [];
    if (!start) return out;
    trainingReminder(today(), start, trainRowsAll(), dget('workouts'), zoneForPlan()).forEach(function (it) { out.push(h('div', { class: 'li' }, (it.icon || '•') + ' ' + it.title + (it.minutes ? '　' + it.minutes + ' 分' : ''))); });
    var c = ctx(), early = c.tasks.filter(function (t) { return /晨間/.test(t.name || '') && isScheduled(t, today()); })[0];
    if (out.length && weekdayOf(today()) >= 6 && early && !isDone(early, today(), c.idx) && new Date().getHours() < WEEKEND_EARLY_HOUR) out.push(h('div', { class: 'muted' }, '☀️ 假日早鳥：' + WEEKEND_EARLY_HOUR + ' 點前完成晨間鍛鍊 +' + WEEKEND_EARLY_COINS + ' ⭐'));
    return out;
  }

  // 今天重點：完成率、最常按的兩三顆按鈕；其他提醒收在下面，點一下才展開（記在手機 habit.briefOpen）
  function briefCard(date, c, st, bs, overall, onLeave) {
    var isToday = date === today(), rate = st.rate === null ? 0 : Math.round(st.rate * 100), open = !!LS.get('habit.briefOpen', false);
    var tags = [], acts = [], more = [], running = null, moved = null;
    if (isToday && !onLeave) {
      moved = moveDays(gameData());
      var qk = quickCard(date), gap = moved[date] ? 0 : moveGap(moved, date);
      if (state.quick) running = qk;
      else {
        if (!moved[date]) acts.push(h('button', { class: 'btn small primary', type: 'button', onclick: function () { setQuick({ date: date, start: Date.now(), seed: quickSeed() }); } }, '🔥 先動 5 分鐘' + (gap >= RETURN_GAP_DAYS ? ' +' + RETURN_COINS + '⭐' : '')));
        more.push(qk);
      }
    }
    if (isToday) {
      var l = luckyNow();
      if (l) tags.push('🍀 ' + l.task.name + (l.done ? ' ✓' : ''));
      var tr = trainToday();
      if (tr.length) { tags.push('🏋 訓練 ' + tr.length + ' 項'); more.push(h('div', { class: 'card' }, h('div', { class: 'name' }, '🏋 今天的訓練'), tr)); }
      evToday().forEach(function (n) { more.push(n); });
      var dn = diaryNudge(c.tasks, c.logs, date, c.idx, c.leave);
      if (dn) {
        if (dn.dates.length) acts.push(h('button', { class: 'btn small warnline', type: 'button', onclick: function () { openLedger('diary', dn.dates[0]); } }, '📓 補' + dayLabel(dn.dates[0]) + '日記'));
        more.push(diaryNudgeCard(dn, date));
      }
      var pending = backfillPending(c.tasks, date, c.idx, c.leave), openN = catchupDays(c.tasks, date, c.idx, c.leave).reduce(function (n, d) { return n + d.items.filter(function (i) { return i.simple; }).length; }, 0);
      if (openN) acts.push(h('button', { class: 'btn small', type: 'button', onclick: function () { state.modal = { type: 'catchup', task: { id: 'catchup' }, date: date }; renderModal(); } }, '🧾 一次補登 ' + openN));
      if (pending.length) more.push(h('div', { class: 'card backfill' },
        h('div', { class: 'muted' }, '🕘 這兩天還有可以補登的（晚一點補也一樣算，連續天數會先保留）'),
        h('div', { class: 'row', style: 'margin-top:8px;flex-wrap:wrap' }, pending.slice().reverse().map(function (p) {
          return h('button', { class: 'btn small', type: 'button', onclick: function () { state.date = p.date; render(); } }, (p.date === addDays(date, -1) ? '昨天' : '前天') + ' ' + p.left + ' 項');
        }))));
    }
    if (onLeave) tags.unshift('已請假');
    else { if (trainStateOn(date) === '疲勞') tags.unshift('低潮'); if (vacOn(date)) tags.unshift('休假'); more.push(dayStateBar(date)); }
    more.push(h('button', { class: 'btn small' + (onLeave ? ' primary' : ''), type: 'button', onclick: function () { toggleLeave(date, !onLeave); } }, onLeave ? '已請假（點一下取消）' : '這天請假（不影響連續天數）'));
    var head = h('div', { class: 'card brief' },
      h('div', { class: 'stat' }, h('span', null, '必做 ', h('b', null, st.done + '/' + st.due), bs.due ? h('span', { class: 'muted' }, '　加分 ' + bs.done + '/' + bs.due) : null), h('span', null, '🔥 連續 ', h('b', null, overall), ' 天')),
      h('div', { class: 'bar', role: 'progressbar', 'aria-label': '必做完成率', 'aria-valuenow': rate, 'aria-valuemin': 0, 'aria-valuemax': 100 }, h('i', { style: 'width:' + rate + '%' })),
      acts.length ? h('div', { class: 'row', style: 'margin-top:10px;flex-wrap:wrap' }, acts) : null,
      h('button', { class: 'brieftog', type: 'button', 'aria-expanded': String(open), onclick: function () { LS.set('habit.briefOpen', !open); render(); } },
        h('span', { class: 'grow' }, (isToday ? '今天重點' : '這天的設定') + (tags.length ? '　' + tags.join('・') : '')), h('span', { 'aria-hidden': 'true' }, open ? '▴' : '▾')));
    return [head, running].concat(open ? [h('p', { class: 'muted' }, '必做完成 ≥ 80% 才算連續一天。')].concat(more) : []).filter(Boolean);
  }

  function gainLine() {
    var g = game(), pts = 0;
    SKILLS.forEach(function (s) { pts += g.skills[s].gain; });
    return h('div', { class: 'gainline' }, h('span', null, '今天 +' + fmtPts(pts) + ' 技能點'), h('span', null, '⭐ ' + coinText(g.coins.balance)));
  }

  // ---- 限時挑戰 ----

  var chTimer = null;
  function chRemaining() { var c = state.challenge; return c ? Math.max(0, Math.ceil((c.endAt - Date.now()) / 1000)) : 0; }
  function fmtTime(sec) { return pad2_(Math.floor(sec / 60)) + ':' + pad2_(sec % 60); }
  function startTicker() {
    if (chTimer) return;
    chTimer = setInterval(function () {
      if (!state.challenge) { clearInterval(chTimer); chTimer = null; return; }
      var el = document.getElementById('ch-timer');
      if (!el) return;
      var left = chRemaining();
      el.textContent = left > 0 ? fmtTime(left) : '時間到';
      if (left <= 0) el.classList.add('over');
    }, 1000);
  }

  function setPlace(p) {
    state.place = p;
    LS.set('habit.place', p);
    state.preview = null;
    render();
  }

  function linkLabel(u) {
    return /instagram\.com/.test(u) ? 'Instagram 影片／貼文' : /facebook\.com/.test(u) ? 'Facebook 影片' : /youtu\.?be/.test(u) ? 'YouTube 影片' : '參考連結';
  }

  // How to do it, plus the links and pictures from the 運動動作庫 row, so a drawn move can be followed along.
  function challengeHelp(c) {
    var nodes = [];
    if (c.howto) nodes.push(h('div', { class: 'howto' }, c.howto));
    (c.images || []).forEach(function (u) { nodes.push(h('img', { class: 'howimg', src: u, alt: c.move + ' 示範圖', loading: 'lazy' })); });
    if ((c.links || []).length) {
      nodes.push(h('div', { class: 'row', style: 'flex-wrap:wrap;margin-top:8px' }, c.links.map(function (u, i) {
        return h('a', { class: 'btn small', href: u, target: '_blank', rel: 'noopener' }, '▶ ' + linkLabel(u) + (c.links.length > 1 ? ' ' + (i + 1) : ''));
      })));
    }
    return nodes;
  }

  function drawNow() {
    var c = drawChallenge(dget('library'), trainStateOn(today()), Math.random(), state.place);
    if (!c && state.place === '在外面') { toast('「在外面」目前沒有可抽的動作：到試算表「運動動作庫」，把「地點」填成「辦公室」的動作才抽得到'); return; }
    if (!c) { toast('動作庫是空的，請到試算表「運動動作庫」新增動作'); return; }
    state.preview = c;
    render();
  }

  // 換一個：預覽階段（還沒按「開始」）不滿意就再抽一個，不會抽到同一個，也不會用掉次數
  function rerollNow() {
    var c = drawChallenge(dget('library'), trainStateOn(today()), Math.random(), state.place, state.preview && state.preview.move);
    if (!c) { toast('目前只有這一個動作可以抽，沒有別的可以換'); return; }
    state.preview = c;
    render();
  }

  function startChallenge() {
    var c = state.preview;
    if (!c) return;
    state.challenge = Object.assign({}, c, { date: today(), startedAt: Date.now(), endAt: Date.now() + c.minutes * 60000 });
    state.preview = null;
    LS.set('habit.challenge', state.challenge);
    startTicker();
    render();
  }

  // A success after the time limit counts as a miss. Nothing is ever subtracted.
  function resolveChallenge(result) {
    var c = state.challenge;
    if (!c) return;
    if (result === '成功' && Date.now() > c.endAt + 1500) result = '失敗';
    var row = { date: c.date, move: c.move, amount: c.amount, level: c.level, minutes: c.minutes, result: result, secs: Math.round((Date.now() - c.startedAt) / 1000), place: c.place || state.place, ts: stamp() };
    state.challenge = null;
    LS.set('habit.challenge', null);
    state.data.challenges = dget('challenges').concat([row]);
    if (result === '成功') { state.pop = { id: '', text: '', confetti: true }; toast('挑戰成功！'); }
    else toast(result === '失敗' ? '時間到，下次再來，沒有任何扣分' : '已放棄，沒有任何扣分');
    enqueue('challenge', { challenge: row });
  }

  function renderChallenge(date) {
    if (date !== today()) return [];
    var left = challengeDrawsLeft(date, dget('challenges'), !!state.challenge, new Date().getHours());
    var box = h('div', { class: 'card challenge' }, h('div', { class: 'name' }, h('span', { class: 'ico', 'aria-hidden': 'true' }, '⏱'), '限時挑戰'));
    var c = state.challenge;
    if (c && c.date === today()) {
      var over = chRemaining() <= 0;
      startTicker();
      box.appendChild(h('div', { class: 'muted' }, (c.place ? c.place + '・' : '') + challengeText(c) + '（' + c.level + '量）'));
      challengeHelp(c).forEach(function (n) { box.appendChild(n); });
      box.appendChild(h('div', { id: 'ch-timer', class: 'timer' + (over ? ' over' : '') }, over ? '時間到' : fmtTime(chRemaining())));
      box.appendChild(h('div', { class: 'row', style: 'margin-top:8px' },
        over ? null : h('button', { class: 'btn primary grow', onclick: function () { resolveChallenge('成功'); } }, '完成了'),
        h('button', { class: 'btn' + (over ? ' primary grow' : ''), onclick: function () { resolveChallenge(over ? '失敗' : '放棄'); } }, over ? '結束' : '放棄')));
    } else if (state.preview) {
      box.appendChild(h('div', { class: 'timer small' }, challengeText(state.preview)));
      box.appendChild(h('div', { class: 'muted' }, state.preview.place + '・' + state.preview.level + '量（依今天的狀態）・按「開始」才計時，也才用掉一次機會；不想做可以直接換一個'));
      challengeHelp(state.preview).forEach(function (n) { box.appendChild(n); });
      box.appendChild(h('div', { class: 'row', style: 'margin-top:8px' },
        h('button', { class: 'btn primary grow', onclick: startChallenge }, '開始'),
        h('button', { class: 'btn', onclick: rerollNow }, '🎲 換一個'),
        h('button', { class: 'btn', onclick: function () { state.preview = null; render(); } }, '先不要')));
    } else {
      box.appendChild(h('div', { class: 'muted' }, '隨機從你的動作庫抽一個，時間內完成有加分，沒完成不扣分。18:00 前 3 次，18:00 後再 3 次。'));
      box.appendChild(h('div', { class: 'seg', role: 'group', 'aria-label': '現在在哪裡' }, ['在家', '在外面'].map(function (p) {
        return h('button', { class: 'btn' + (state.place === p ? ' on' : ''), 'aria-pressed': String(state.place === p), onclick: function () { setPlace(p); } }, p === '在家' ? '🏠 在家' : '🚶 在外面');
      })));
      if (state.place === '在外面') box.appendChild(h('div', { class: 'muted' }, '在外面只會抽「辦公室可以做」的動作（坐著或站著就能做、不用器材）。'));
      box.appendChild(h('button', { class: 'btn primary', style: 'margin-top:8px', disabled: left <= 0, onclick: drawNow }, left > 0 ? '抽一個限時挑戰（還有 ' + left + ' 次）' : new Date().getHours() < CHALLENGE_EVENING ? '下午的次數用完了，18:00 後再來' : '今天的次數用完了'));
    }
    var todayRows = dget('challenges').filter(function (r) { return r.date === date; });
    if (todayRows.length) {
      box.appendChild(h('div', { class: 'muted', style: 'margin-top:8px' }, '今天：' + todayRows.map(function (r) { return r.move + ' ' + (r.result === '成功' ? '✅' : '▫️'); }).join('　')));
    }
    return [box];
  }

  // ---- 訓練 tab ----

  function movedNote(item) {
    return item.movedFrom ? h('div', { class: 'muted moved' }, '從週' + WEEKDAY_NAMES[weekdayOf(item.movedFrom) - 1] + ' 挪來') : null;
  }

  function trainCard(item, date, st) {
    var cur = trainOn(item.id, date), variant = trainVariant(item, st), future = date > today();
    var byCredit = !cur && item.status === 'done';
    return h('div', { class: 'card item train' + (cur || byCredit ? ' done' : '') },
      h('div', { class: 'row' },
        h('div', { class: 'grow' },
          h('div', { class: 'name' }, h('span', { class: 'ico', 'aria-hidden': 'true' }, item.icon), item.title),
          h('div', null,
            h('span', { class: 'chip' + (item.fixed ? ' on' : '') }, item.fixed ? '已排定' : '可以做'),
            h('span', { class: 'chip' }, item.time),
            item.minutes ? h('span', { class: 'muted' }, '約 ' + item.minutes + ' 分') : null,
            cur ? h('span', { class: 'chip on' }, '✓ 做了' + (cur.minutes ? ' ' + cur.minutes + ' 分' : '') + (cur.version && cur.version !== '標準' ? '（' + cur.version + '）' : '')) : null,
            byCredit ? h('span', { class: 'chip on' }, '✓ 已抵') : null,
            !cur && !byCredit && item.remainingMin > 0 && item.remainingMin < item.minutes ? h('span', { class: 'chip' }, '還差 ' + item.remainingMin + ' 分') : null)),
        future ? null : h('button', { class: 'btn small' + (cur ? '' : ' primary'), onclick: function () { state.modal = { type: 'train', task: item, date: date }; renderModal(); } }, cur ? '編輯' : '做了')),
      byCredit && item.credit ? h('div', { class: 'muted credit' }, item.credit) : null,
      movedNote(item),
      variant ? h('div', { class: 'variant' }, h('b', null, variant.label + '：'), variant.text) : null,
      item.detail && item.detail.length ? h('details', null, h('summary', null, '內容'), h('ul', null, item.detail.map(function (d) { return h('li', null, d); }))) : null);
  }

  // 本週一覽: every day of the week with a checkbox per item. Ticking = "I did it that day"; days after today can't be ticked.
  function checkRow(item, date) {
    var own = trainOn(item.id, date), box = h('input', { type: 'checkbox', checked: !!own, disabled: date > today(), 'aria-label': item.title,
      onchange: function () { if (box.checked) trainDone(item, date, item.planned || item.minutes || 0, 0, '', '標準'); else trainUndo(item, date); } });
    var tail = own ? '' : item.status === 'done' ? '　✓ 已抵' : item.status === 'missed' ? '　這週算了' : '';
    return h('label', { class: 'chk' + (item.status === 'missed' && !own ? ' missed' : '') }, box, ' ' + item.title + tail,
      item.movedFrom ? h('span', { class: 'muted' }, '（從週' + WEEKDAY_NAMES[weekdayOf(item.movedFrom) - 1] + ' 挪來）') : null);
  }

  function weekChecklistCard(plan) {
    var t0 = today();
    var rows = plan.days.map(function (d, k) {
      var head = h('b', null, '週' + WEEKDAY_NAMES[k] + ' ' + md(d.date) + (d.date === t0 ? '（今天）' : '') + ' ');
      if (d.rest) return h('li', null, head, h('span', { class: 'muted' }, '休假'));
      var items = d.items.filter(function (i) { return i.id !== 'pelvic'; });
      return h('li', null, head, items.length ? items.map(function (i) { return checkRow(i, d.date); }) : h('span', { class: 'muted' }, '休息'));
    });
    return h('details', { class: 'card', open: !!state.weekListOpen, ontoggle: function (ev) { state.weekListOpen = ev.target.open; } },
      h('summary', null, '本週一覽（可勾選補登）'), h('ul', { class: 'weeklist' }, rows),
      h('div', { class: 'muted' }, '勾選是記「這天做了」。挪來的項目如果其實做在別天，用「我做了別的」選日期補登。'));
  }

  // 這週算進來的活動: where each credit came from; a watch session can be turned off ("不抵") when it should not count.
  function offsetText(a) {
    if (a.off) return '你選了「不抵」，這筆不算';
    if (a.kind === 'other') return '只記錄，不抵任何項目';
    var parts = (a.offsets || []).map(function (o) {
      return o.title + (o.minutes !== undefined ? '（用掉 ' + o.minutes + ' 分）' : o.units < 1 ? '（半次）' : '');
    });
    var t = parts.length ? '抵了：' + parts.join('、') : '';
    if (a.extra > 0) t += (t ? '；' : '') + '多出 ' + a.extra + ' 分，沒有項目可抵，仍算進本週有氧總量';
    return t || '本週沒有對應的項目可抵，仍算進本週的量';
  }

  // 這週算進來的運動: every counted activity and what it paid for; a watch session can be turned off ("不抵") when it should not count.
  function activitiesCard(plan) {
    var list = plan.activities, odd = uncountedWorkouts(state.trainDate, dget('workouts'));
    if (!list.length && !odd.length) return h('div', { class: 'card muted' }, '這週還沒有算進來的運動。手錶的運動與你勾的訓練會自動抵掉對應的項目。');
    return h('div', { class: 'card' }, h('div', { class: 'name' }, '這週算進來的運動'),
      list.map(function (a) {
        var key = '_no-' + a.kind, canOff = a.source === 'watch' && NO_CREDIT_KINDS_.indexOf(a.kind) >= 0;
        return h('div', { class: 'row', style: 'margin:8px 0' },
          h('div', { class: 'grow' }, h('div', { class: a.off ? 'muted' : '' }, a.label), h('div', { class: 'muted credit' }, offsetText(a))),
          a.source === 'watch' && a.start ? typeFixButton(a) : null,
          canOff ? h('button', { class: 'btn small', onclick: function () {
            var on = !a.off;
            setTrainLocal(key, a.date, on ? { version: '不抵' } : null);
            enqueue('trainSet', { date: a.date, item: key, done: on, version: on ? '不抵' : '' });
          } }, a.off ? '恢復' : '不抵') : a.source === 'manual' ? h('button', { class: 'btn small danger', onclick: function () { if (confirm('刪除這筆「' + a.label + '」？')) removeManualTrain(a); } }, '刪除') : null,
          a.manualItem && canOff ? h('button', { class: 'btn small danger', onclick: function () { if (confirm('刪除你手動記的那一筆？手錶那筆會留下。')) removeManualTrain({ item: a.manualItem, date: a.date }); } }, '刪手動') : null);
      }),
      odd.length ? h('div', { class: 'muted', style: 'margin-top:8px' }, '手錶有記、但類型不在計畫裡，沒算進來：') : null,
      odd.map(function (w) {
        return h('div', { class: 'row', style: 'margin:8px 0' }, h('div', { class: 'grow muted' }, md(w.date) + ' ' + w.start.slice(11) + '　' + w.minutes + ' 分 ' + w.type), typeFixButton(w));
      }),
      !hrKnown() && dget('workouts').length ? h('div', { class: 'variant' }, '目前取不到手錶的平均心率（後端 Store.gs 還沒更新），所以走路先全部照分鐘算；更新後只算心率在 Zone 2 區間的走路。') : null,
      h('div', { class: 'muted' }, '有氧：跑步等不看心率；手錶走路要單次 10 分鐘以上、平均心率在 Zone 2（預設 113～132）才算，更短或太悠閒的走路不會列在這裡。同一天同類型的手錶運動一起處理。'));
  }

  // 手錶選錯運動類型：三星 Health 存檔後不能改，所以在這裡更正（存在「運動」分頁的更正類型欄，手錶再同步也不會蓋掉）
  function typeFixButton(w) {
    return h('button', { class: 'btn small', onclick: function () { state.modal = { type: 'workoutType', task: { id: w.start + w.rawType }, workout: w, date: w.date }; renderModal(); } }, '改類型');
  }

  function workoutTypeModal(m) {
    var w = m.workout, raw = w.rawType || w.type;
    var types = [raw].concat(WORKOUT_FIX_TYPES.filter(function (t) { return t !== raw; }));
    var form = h('form', { onsubmit: function (ev) {
      ev.preventDefault();
      var type = form.elements.type.value;
      closeModal();
      if (type === w.type) return;
      dget('workouts').forEach(function (x) { if (x.start === w.start && (x.rawType || x.type) === raw) { x.rawType = raw; x.type = type; } });
      enqueue('workoutType', { start: w.start, rawType: raw, type: type });
      // the yoga tick the sync wrote from this session is not true any more
      var yoga = trainOn('yoga', w.date);
      if (w.type === '瑜伽' && yoga && /^自動：手錶瑜伽/.test(yoga.note || '')) { setTrainLocal('yoga', w.date, null); enqueue('trainSet', { date: w.date, item: 'yoga', done: false }); }
      if (type === '重量訓練' && w.minutes >= STRENGTH_HALF_BELOW_) tickById(TASK_ID.strength, w.date, '手錶重訓');
      toast('已改成「' + type + '」');
    } },
      h('p', { class: 'muted' }, dateTitle(w.date) + ' ' + w.start.slice(11) + '・' + w.minutes + ' 分。只改習慣 App 的紀錄，三星 Health 裡不會變。'),
      h('label', { class: 'f', for: 'wt-type' }, '實際做的是'),
      h('select', { id: 'wt-type', name: 'type' }, types.map(function (t) { return h('option', { value: t, selected: t === w.type }, t + (t === raw ? '（手錶記的）' : '')); })),
      h('div', { class: 'row', style: 'margin-top:14px' },
        h('button', { class: 'btn primary grow', type: 'submit' }, '儲存'),
        h('button', { class: 'btn', type: 'button', onclick: closeModal }, '關閉')));
    return modalShell('更正運動類型', form);
  }

  // A manual entry can be taken back: its row goes, and a cardio entry gives its minutes back to the weekly run total.
  function removeManualTrain(a) {
    var prev = trainOn(a.item, a.date), rt = runTask();
    setTrainLocal(a.item, a.date, null);
    enqueue('trainSet', { date: a.date, item: a.item, done: false });
    if (a.item === 'x-cardio' && rt && prev && !watchCardioOn(a.date)) saveMinutes(rt, a.date, Math.max(0, runMinutesOn(rt, a.date) - (Number(prev.minutes) || 0)));
  }

  function manualTrainModal(m) {
    var kinds = [['x-cardio', '有氧（跑步、快走、騎車、游泳…）'], ['x-strength', '力量'], ['x-yoga', '瑜珈'], ['x-interval', '間歇'], ['x-other', '只記錄（不抵任何項目）']];
    var form = h('form', { onsubmit: function (ev) {
      ev.preventDefault();
      var item = form.elements.kind.value, date = form.elements.date.value, mins = parseInt(form.elements.mins.value, 10) || 0;
      if (mins < 0 || mins > 600) { toast('分鐘數要在 0 到 600 之間'); return; }
      if (item !== 'x-other' && mins < 1) { toast('請填做了幾分鐘'); return; }
      var prev = trainOn(item, date), rt = runTask();
      closeModal();
      setTrainLocal(item, date, { minutes: mins, version: '手動' });
      enqueue('trainSet', { date: date, item: item, done: true, minutes: mins, rpe: 0, version: '手動', note: '' });
      if (item === 'x-cardio' && rt && !watchCardioOn(date)) saveMinutes(rt, date, Math.max(0, runMinutesOn(rt, date) - (prev ? Number(prev.minutes) || 0 : 0) + mins));
      if (item === 'x-strength') tickById(TASK_ID.strength, date, '手動');
    } },
      h('p', { class: 'muted' }, '做了計畫以外的、或換天做的，在這裡補記，會自動抵掉這週對應的項目。同一天同類型只留一筆，要加總請填合計分鐘。'),
      h('label', { class: 'f', for: 'mt-date' }, '哪一天'),
      h('select', { id: 'mt-date', name: 'date' }, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14].map(function (n) {
        var d = addDays(today(), -n);
        return h('option', { value: d, selected: d === m.date }, (n === 0 ? '今天 ' : n === 1 ? '昨天 ' : '') + dateTitle(d));
      })),
      h('label', { class: 'f', for: 'mt-kind' }, '做了什麼'),
      h('select', { id: 'mt-kind', name: 'kind' }, kinds.map(function (k) { return h('option', { value: k[0] }, k[1]); })),
      h('label', { class: 'f', for: 'mt-mins' }, '分鐘'),
      h('input', { type: 'number', id: 'mt-mins', name: 'mins', min: '0', max: '600', inputmode: 'numeric', value: '' }),
      h('div', { class: 'row', style: 'margin-top:14px' },
        h('button', { class: 'btn primary grow', type: 'submit' }, '記下來'),
        h('button', { class: 'btn', type: 'button', onclick: closeModal }, '關閉')));
    return modalShell('我做了別的', form);
  }

  function renderTrain() {
    var date = state.trainDate, isToday = date === today(), future = date > today(), start = trainStart();
    var plan = trainPlan(date), dayPlan = plan.days.filter(function (d) { return d.date === date; })[0], st = trainStateOn(date);
    // days before today keep their unfinished items so they can still be ticked afterwards; today and later only show what is suggested
    var menu = { started: plan.started, cycle: plan.cycle, week: plan.week, items: dayPlan ? dayPlan.items.filter(function (i) { return i.status !== 'missed' || date < today(); }) : [] };
    var sum = trainingSummary(date, trainRows());
    var nodes = [
      h('div', { class: 'sticky' },
        h('div', { class: 'row' },
          h('button', { class: 'btn small', 'aria-label': '前一天', onclick: function () { state.trainDate = addDays(date, -1); render(); } }, '‹'),
          h('h1', { class: 'grow' }, dateTitle(date) + (isToday ? ' · 今天' : future ? ' · 預覽' : '')),
          h('button', { class: 'btn small', 'aria-label': '後一天', disabled: daysBetween(today(), date) >= 14, onclick: function () { state.trainDate = addDays(date, 1); render(); } }, '›')))
    ];
    if (future) nodes.push(h('p', { class: 'muted' }, '這是預覽，到了那天才能記錄。'));
    var sqCard = squatCard(date);
    if (!menu.started) {
      nodes.push(h('p', { class: 'muted' }, '訓練計畫從 ' + start + ' 開始，這天還沒開始。'));
      if (sqCard) nodes.push(sqCard);
    } else {
      nodes.push(h('p', { class: 'muted' }, (menu.cycle ? '每週循環 第 ' : '第 ') + menu.week + ' 週・' + (future ? '這天' : '今天') + '有哪些可以做，做了就記，沒做也沒關係。'));
      if (!menu.cycle && daysBetween(date, CYCLE_FROM) <= 14) nodes.push(h('p', { class: 'muted' }, md(CYCLE_FROM) + ' 起換成每週循環：重訓每週 2 次（下肢、上肢各一次），週五休息。'));
      if (dayPlan && dayPlan.rest) nodes.push(h('p', { class: 'muted' }, '這天是休假日，不排訓練；原本要做的會挪到之後。'));
      nodes.push(weekLoadCard(plan));
      nodes.push(h('div', { class: 'seg' }, TRAIN_STATES.map(function (s) {
        return h('button', { class: 'btn' + (st === s ? ' on' : ''), 'aria-pressed': String(st === s), disabled: future, onclick: function () { setTrainState(date, s); } }, s);
      })));
      nodes.push(h('p', { class: 'muted' }, st === '疲勞' ? '疲勞：卡片會改給輕鬆版，需要的話直接休息。' : st === '精神好' ? '精神好：有進階版的項目會多給一個選擇。' : '選今天的狀態，建議會跟著調整（可不選）。'));
      renderChallenge(date).forEach(function (n) { nodes.push(n); });
      nodes.push(h('div', { class: 'card' }, h('div', null, '本週已做 ', h('b', null, sum.sessions), ' 項、累計 ', h('b', null, sum.minutes), ' 分鐘'), h('div', { class: 'muted' }, '只是記錄，這裡沒有目標，也不影響必做完成率。')));
      if (sqCard) nodes.push(sqCard);
      var fixed = menu.items.filter(function (i) { return i.fixed; }), core = menu.items.filter(function (i) { return !i.fixed && i.tier !== 'opt'; });
      var free = menu.items.filter(function (i) { return !i.fixed && i.tier === 'opt'; });
      function addAll(list) { list.forEach(function (i) { trainNodes(i, date, st).forEach(function (n) { nodes.push(n); }); }); }
      if (core.length) { nodes.push(h('h2', null, '今天排定')); addAll(core); }
      if (fixed.length) { nodes.push(h('h2', null, '固定的課')); addAll(fixed); }
      if (free.length) { nodes.push(h('h2', null, '可以做')); addAll(free); }
      if (!future && !core.some(function (i) { return i.kind === 'strength-home'; })) { var extra = extraStrengthCard(date); if (extra) nodes.push(extra); }
      nodes.push(h('button', { class: 'btn', style: 'margin:8px 0', onclick: function () { state.modal = { type: 'manualTrain', task: { id: 'manual' }, date: date > today() ? today() : date }; renderModal(); } }, '＋ 我做了別的'));
      nodes.push(weekChecklistCard(plan));
      nodes.push(activitiesCard(plan));
    }
    if (today() >= CYCLE_FROM) return nodes;   // the repeating week has no start date to choose
    var picker = h('input', { type: 'date', id: 'ts-start', value: start });
    nodes.push(h('details', { class: 'card' }, h('summary', null, '計畫設定'),
      h('label', { class: 'f', for: 'ts-start' }, '第 1 週的星期一'), picker,
      h('button', { class: 'btn small', style: 'margin-top:8px', onclick: function () {
        api('setSetting', { key: 'trainStart', value: picker.value }).then(refresh).catch(function (e) { toast(e.network ? '需要網路' : e.message); });
      } }, '儲存')));
    return nodes;
  }

  // ---- 健康趨勢、力量紀錄、目標對應、月回顧 (10/26) ----

  function svgEl(tag, attrs) {
    var el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (var k in attrs) el.setAttribute(k, attrs[k]);
    return el;
  }

  // points: [{date, value}] in date order. invert: a bigger number is drawn lower (bedtime, heart rate: higher is worse).
  function sparkline(points, o) {
    o = o || {};
    if (points.length < 2) return h('div', { class: 'muted' }, '資料還不夠畫圖（至少要 2 天）');
    var W = 300, H = o.height || 64, P = 6;
    var vals = points.map(function (p) { return p.value; });
    var lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals);
    if (hi === lo) { hi += 1; lo -= 1; }
    var d0 = points[0].date, d1 = points[points.length - 1].date, span = Math.max(1, daysBetween(d0, d1));
    var path = points.map(function (p, i) {
      var x = P + (W - 2 * P) * daysBetween(d0, p.date) / span;
      var t = (p.value - lo) / (hi - lo);
      var y = P + (H - 2 * P) * (o.invert ? t : 1 - t);
      return (i ? 'L' : 'M') + x.toFixed(1) + ' ' + y.toFixed(1);
    }).join(' ');
    var svg = svgEl('svg', { viewBox: '0 0 ' + W + ' ' + H, class: 'spark', role: 'img', 'aria-label': o.label || '趨勢圖', preserveAspectRatio: 'none' });
    svg.appendChild(svgEl('path', { d: path, fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'vector-effect': 'non-scaling-stroke', 'stroke-linejoin': 'round' }));
    var fmt = o.fmt || String;
    // The line is drawn between this chart's own lowest and highest value (it does not start at 0). With invert, a LOW number is drawn high.
    var topV = o.invert ? lo : hi, botV = o.invert ? hi : lo;
    [P, H - P].forEach(function (y) { svg.insertBefore(svgEl('line', { x1: '0', x2: String(W), y1: String(y), y2: String(y), stroke: 'currentColor', 'stroke-width': '1', 'stroke-dasharray': '3 4', opacity: '.25', 'vector-effect': 'non-scaling-stroke' }), svg.firstChild); });
    return h('div', null,
      h('div', { class: 'sparkwrap' }, svg, h('span', { class: 'yax t' }, fmt(topV)), h('span', { class: 'yax b' }, fmt(botV))),
      h('div', { class: 'row muted', style: 'justify-content:space-between' }, h('span', null, d0.slice(5) + '　' + fmt(points[0].value)), h('span', null, d1.slice(5) + '　' + fmt(points[points.length - 1].value))),
      h('div', { class: 'muted axnote' }, '縱軸：這段期間的最低到最高（' + fmt(lo) + ' ～ ' + fmt(hi) + '），不是從 0 開始；' + (o.invert ? '線越高代表數字越小（越早、越低）。' : '線越高代表數字越大。') + '橫軸是日期，左舊右新。'));
  }

  function hoursText(min) { return min === null || min === undefined || isNaN(min) ? '—' : (min / 60).toFixed(1); }
  function num1(x) { return x === null || x === undefined || isNaN(x) ? '—' : (Math.round(x * 10) / 10).toString(); }

  // For the tiered tasks 就寢 and 步數: how the last `days` days split into 進階 / 標準 / 最低 / 沒達到.
  function tierLines(days) {
    var c = ctx(), t0 = today(), out = [];
    c.tasks.forEach(function (t) {
      if (!t.active || isAccumFreq(t.freq) || !(t.tierUp || t.tierDown) || !/就寢|步數/.test(t.name)) return;
      var n = { '進階': 0, '標準': 0, '最低': 0, miss: 0 };
      for (var i = 0; i < days; i++) {
        var d = addDays(t0, -i);
        if (!isScheduled(t, d) || c.leave[d]) continue;
        if (isDone(t, d, c.idx)) { var tr = tierOn(t, d, c.idx); n[tr] = (n[tr] || 0) + 1; }
        else if (d !== t0) n.miss++;
      }
      out.push(h('div', { style: 'margin:6px 0' }, h('b', null, t.name), '　進階 ' + n['進階'] + '・標準 ' + n['標準'] + '・最低 ' + n['最低'] + '・沒達到 ' + n.miss));
    });
    return out;
  }

  // 手機使用時間：手機「健康同步」App 從系統的使用情況存取（和數位健康與家長監護同一份資料）每小時傳來
  function screenBlock(t0) {
    var rows = dget('screen').slice().sort(function (a, b) { return a.date < b.date ? -1 : 1; }), body = [];
    if (!rows.length) return { body: h('div', { class: 'muted' }, '還沒有資料。到手機「健康同步」App 按「5. 授權手機使用時間」，開啟「使用情況存取」後再同步一次。') };
    var pts = rows.filter(function (r) { return r.date > addDays(t0, -28) && r.date <= t0 && r.minutes > 0; }).map(function (r) { return { date: r.date, value: r.minutes }; });
    var last7 = pts.filter(function (p) { return p.date > addDays(t0, -7); }), avg = mean_(last7.map(function (p) { return p.value; }));
    var tod = rows.filter(function (r) { return r.date === t0; })[0];
    function hm(m) { return Math.floor(m / 60) + ' 小時 ' + (Math.round(m) % 60) + ' 分'; }
    body.push(h('div', { class: 'stat' },
      tod ? h('span', null, '今天 ', h('b', null, hm(tod.minutes))) : null,
      avg !== null ? h('span', null, '近 7 天平均 ', h('b', null, hm(avg))) : null,
      tod && tod.unlocks ? h('span', { class: 'muted' }, '解鎖 ' + tod.unlocks + ' 次') : null));
    var ref = tod || rows[rows.length - 1];
    if (ref && ref.top) body.push(h('div', { class: 'muted' }, (ref.date === t0 ? '今天' : ref.date.slice(5)) + ' 用最多：' + ref.top));
    if (pts.length) body.push(h('div', { class: 'muted', style: 'margin-top:8px' }, '每日使用時間（近 28 天）'), sparkline(pts, { invert: true, fmt: hm, label: '手機使用時間趨勢' }));
    return { tag: avg !== null ? '平均 ' + hm(avg) : '', body: body };
  }

  // ---- 健康頁 ----
  // Each block: key -> {icon, title, make(t0) -> {tag, body} or null when it has nothing to show}. Order, hidden blocks and folding are kept on this phone.
  var HEALTH_BLOCKS = [
    { key: 'note', icon: '💬', title: '今日健康小語', make: noteBlock },
    { key: 'sleep', icon: '😴', title: '睡眠', make: sleepBlock },
    { key: 'tier', icon: '🎚️', title: '三檔任務', make: tierBlock },
    { key: 'rhr', icon: '❤️', title: '靜止心率', make: rhrBlock },
    { key: 'steps', icon: '👟', title: '步數', make: stepsBlock },
    { key: 'screen', icon: '📱', title: '手機使用時間', make: screenBlock },
    { key: 'body', icon: '⚖️', title: '體重與體脂', make: bodyBlock },
    { key: 'diet', icon: '🍽️', title: '飲食', make: dietBlock }
  ];
  var healthFold = LS.get('habit.healthFold', {});

  function healthOrder() { return healthLayout(LS.get('habit.healthLayout', null), HEALTH_BLOCKS.map(function (b) { return b.key; })); }
  function saveHealthOrder(list) {
    var hidden = {};
    list.forEach(function (x) { if (!x.show) hidden[x.key] = 1; });
    LS.set('habit.healthLayout', { order: list.map(function (x) { return x.key; }), hidden: hidden });
    render();
  }

  function renderHealth() {
    var t0 = today(), by = {}, list = healthOrder(), hiddenN = list.filter(function (x) { return !x.show; }).length;
    HEALTH_BLOCKS.forEach(function (b) { by[b.key] = b; });
    var nodes = [h('div', { class: 'row', style: 'margin-bottom:8px' }, h('h1', { class: 'grow', style: 'margin:0' }, '健康趨勢'),
      h('button', { class: 'btn small' + (state.healthEdit ? ' primary' : ''), 'aria-expanded': String(!!state.healthEdit), onclick: function () { state.healthEdit = !state.healthEdit; render(); } }, state.healthEdit ? '完成' : '⚙ 調整區塊'))];
    if (state.healthEdit) nodes.push(healthEditCard(list, by));
    if (!dget('health').length) nodes.push(h('p', { class: 'muted' }, '還沒有健康資料。手機的「健康同步」App 會把睡眠、步數、心率、體重傳到試算表「健康」分頁。'));
    list.forEach(function (x) {
      if (!x.show) return;
      var b = by[x.key], r = b.make(t0);
      if (!r) return;
      nodes.push(h('details', { class: 'card ef-fold hb-' + b.key, open: !healthFold[b.key], ontoggle: function (ev) {
        if (ev.target !== ev.currentTarget) return;
        if (ev.target.open) delete healthFold[b.key]; else healthFold[b.key] = 1;
        LS.set('habit.healthFold', healthFold);
      } }, h('summary', null, h('span', { class: 'name' }, ico(b.icon), b.title), r.tag ? h('span', { class: 'ef-tag muted' }, r.tag) : null), r.body));
    });
    if (hiddenN === list.length) nodes.push(h('p', { class: 'muted' }, '所有區塊都隱藏了，按右上角「⚙ 調整區塊」打開。'));
    return nodes;
  }

  function healthEditCard(list, by) {
    var keys = list.map(function (x) { return x.key; }), show = {};
    list.forEach(function (x) { show[x.key] = x.show; });
    function save(order) { saveHealthOrder(order.map(function (k) { return { key: k, show: show[k] }; })); }
    return h('div', { class: 'card hb-edit' },
      h('div', { class: 'muted' }, '↑↓ 調整順序，勾選的才會顯示。只記在這支手機。'),
      keys.map(function (k, i) {
        var t = by[k].title;
        return h('div', { class: 'row hb-row' + (show[k] ? '' : ' off') },
          h('label', { class: 'grow row' }, h('input', { type: 'checkbox', checked: show[k], onchange: function (ev) { show[k] = ev.target.checked; save(keys); } }), ico(by[k].icon), h('span', null, t)),
          h('button', { class: 'btn small', 'aria-label': t + ' 往上移', disabled: i === 0, onclick: function () { save(moveInList(keys, k, -1)); } }, '↑'),
          h('button', { class: 'btn small', 'aria-label': t + ' 往下移', disabled: i === keys.length - 1, onclick: function () { save(moveInList(keys, k, 1)); } }, '↓'));
      }),
      h('div', { class: 'row', style: 'margin-top:10px' },
        h('button', { class: 'btn small', onclick: function () { keys.forEach(function (k) { healthFold[k] = 1; }); LS.set('habit.healthFold', healthFold); render(); } }, '全部收合'),
        h('button', { class: 'btn small', onclick: function () { healthFold = {}; LS.set('habit.healthFold', healthFold); render(); } }, '全部展開'),
        h('button', { class: 'btn small', onclick: function () { LS.set('habit.healthLayout', null); render(); } }, '恢復預設')));
  }

  function noteBlock(t0) {
    var lines = healthNote({ health: dget('health'), workouts: dget('workouts'), train: trainRowsAll(), tasks: state.data.tasks, logs: state.data.logs, zone: zoneForPlan() }, t0);
    if (!lines.length) return { body: h('div', { class: 'muted' }, '資料還不夠。記錄幾天睡眠、運動或飲食後，這裡每天會給你幾句話。') };
    var LABEL = { praise: '稱讚', advice: '建議', cheer: '鼓勵' };
    return { tag: md(t0), body: [
      lines.map(function (l) { return h('div', { class: 'hn hn-' + l.kind }, h('span', { class: 'hn-k' }, LABEL[l.kind]), h('span', { class: 'grow' }, l.icon + ' ' + l.text)); }),
      h('div', { class: 'muted axnote' }, '依你的睡眠、心率、運動、飲食紀錄，用固定規則產生，和你自己平常比較。是生活參考，不是醫療建議。')] };
  }

  function sleepBlock(t0) {
    var hs = dget('health'), sl = sleepSummary(hs, t0), body = [];
    if (!sl.n) body.push(h('div', { class: 'muted' }, '近 7 天沒有睡眠資料。'));
    else {
      body.push(h('div', { class: 'stat' },
        h('span', null, '近 7 天平均 ', h('b', null, hoursText(sl.sleepMin)), ' 小時'),
        h('span', null, '入睡 ', h('b', null, fmtClock_(sl.bed))),
        h('span', null, '起床 ', h('b', null, fmtClock_(sl.wake)))));
      body.push(h('div', { class: 'muted' }, (sl.bedSd !== null ? '入睡時間前後差約 ' + Math.round(sl.bedSd) + ' 分鐘' : '') + (sl.deepMin ? '・深眠平均 ' + Math.round(sl.deepMin) + ' 分' : '')));
      if (sl.alert) body.push(h('div', { class: 'alert' }, '⚠️ 近 7 天平均入睡，比前兩週晚了 ' + Math.round(sl.drift) + ' 分鐘。睡眠影響恢復、荷爾蒙和皮膚，今晚試著提早 15 分鐘上床。'));
      else if (sl.drift !== null && sl.drift <= -20) body.push(h('div', { class: 'good' }, '👍 近 7 天平均入睡，比前兩週早了 ' + Math.round(-sl.drift) + ' 分鐘。'));
    }
    var bedPts = healthSeries(hs, t0, 28, 'bedLine'), durPts = healthSeries(hs, t0, 28, 'sleepMin');
    if (bedPts.length) body.push(h('div', { class: 'muted', style: 'margin-top:8px' }, '入睡時間（近 28 天，越高越早）'), sparkline(bedPts, { invert: true, fmt: fmtClock_, label: '入睡時間趨勢' }));
    if (durPts.length) body.push(h('div', { class: 'muted', style: 'margin-top:8px' }, '睡眠時數（近 28 天）'), sparkline(durPts, { fmt: function (v) { return hoursText(v) + ' 小時'; }, label: '睡眠時數趨勢' }));
    return { tag: sl.n ? hoursText(sl.sleepMin) + ' 小時' : '', body: body };
  }

  function tierBlock() {
    var tl = tierLines(28);
    return tl.length ? { tag: '近 28 天', body: [tl, h('div', { class: 'muted' }, '三檔都算完成；看「進階」和「標準」有沒有變多。')] } : null;
  }

  function trendBlock(field, o, tag, summary, empty) {
    var pts = healthSeries(dget('health'), today(), 28, field), avg = mean_(pts.slice(-7).map(function (p) { return p.value; }));
    return { tag: avg !== null ? tag(avg) : '', body: [h('div', { class: 'muted' }, avg !== null ? summary(avg) : empty), pts.length ? sparkline(pts, o) : null] };
  }
  function rhrBlock() {
    return trendBlock('rhr', { invert: true, fmt: function (v) { return v + ' bpm'; }, label: '靜止心率趨勢' }, function (a) { return Math.round(a) + ' bpm'; },
      function (a) { return '近 7 天平均 ' + Math.round(a) + ' bpm（越低通常代表心肺越好、恢復越好）'; }, '還沒有心率資料');
  }
  function stepsBlock() {
    return trendBlock('steps', { fmt: function (v) { return Math.round(v) + ' 步'; }, label: '步數趨勢' }, function (a) { return Math.round(a) + ' 步'; },
      function (a) { return '近 7 天平均 ' + Math.round(a) + ' 步'; }, '還沒有步數資料');
  }

  function bodyBlock(t0) {
    var hs = dget('health'), wPts = healthSeries(hs, t0, 90, 'weight'), fPts = healthSeries(hs, t0, 90, 'bodyFat'), body = [], tag = [];
    if (!wPts.length && !fPts.length) return { body: h('div', { class: 'muted' }, '還沒有資料。FitDays 要開啟「寫入 Health Connect」，站上體脂計量一次，再到「健康同步」App 按「補抓近 30 天」。') };
    function part(pts, name, unit, label) {
      if (!pts.length) return;
      var l = pts[pts.length - 1], f = pts[0];
      tag.push(num1(l.value) + ' ' + unit);
      body.push(h('div', { class: 'stat', style: 'margin-top:8px' }, h('span', null, name + ' ', h('b', null, num1(l.value)), ' ' + unit), pts.length > 1 ? h('span', { class: 'muted' }, (l.value - f.value >= 0 ? '+' : '') + num1(l.value - f.value) + ' ' + unit + '（自 ' + f.date.slice(5) + '）') : null),
        sparkline(pts, { fmt: function (v) { return num1(v) + ' ' + unit; }, label: label }));
    }
    body.push(h('div', { class: 'muted' }, '近 90 天'));
    part(wPts, '體重', 'kg', '體重趨勢'); part(fPts, '體脂', '%', '體脂趨勢');
    return { tag: tag.join('・'), body: body };
  }

  // 飲食: a month at a time. The rope (good ticks against bad ticks), the garden (one plant per day), the advice, and the old bars under 看明細.
  // Pure maths lives in diet.js (dietReview, dietGarden, dietTug).
  function dietBlock(t0) {
    var c = ctx(), nowM = monthKey(t0);
    if (!c.tasks.some(function (t) { return dietMealOf(t); })) return { body: h('div', { class: 'muted' }, '還沒有「早餐飲食」等任務。到任務頁新增後，每餐記錄就會在這裡統計。') };
    var firstM = dietFirstMonth(c.tasks, c.logs) || nowM, m = state.dietMonth || nowM;
    if (m > nowM) m = nowM;
    if (m < firstM) m = firstM;
    var isNow = m === nowM, r = dietReview(c.tasks, c.logs, m, t0), body = [];
    function word(s) { return isNow ? s : s.replace(/本月/g, '這個月').replace(/上月/g, '前一個月'); }
    function go(step) { return function () { state.dietMonth = monthKey(addDays(m + '-01', step < 0 ? -1 : 31)); state.dietDay = null; render(); }; }
    body.push(h('div', { class: 'row diet-nav' },
      h('button', { class: 'btn small', 'aria-label': '前一個月', disabled: m <= firstM, onclick: go(-1) }, '‹'),
      h('b', { class: 'grow' }, m + (isNow ? '（本月）' : '')),
      h('button', { class: 'btn small', 'aria-label': '後一個月', disabled: isNow, onclick: go(1) }, '›')));
    if (r.cur.days) {
      body.push(h('div', { class: 'stat' }, h('span', null, '飲食分 ', h('b', null, r.cur.score100), r.prev.days ? word('（上月 ' + r.prev.score100 + '）') : ''), h('span', { class: 'muted' }, '記了 ' + r.cur.days + ' 天')));
      body.push(tugNode(dietTug(dietWithMoves(c.tasks, c.logs, m + '-01', isNow ? t0 : m + '-31').totals)));
      body.push(gardenNode(dietGarden(c.tasks, c.logs, m, t0), t0));
    }
    body.push(h('div', { class: 'name', style: 'margin-top:12px' }, '建議'));
    r.advice.forEach(function (a) { body.push(h('div', { class: 'muted', style: 'margin-top:4px' }, word(a))); });
    if (r.cur.days) body.push(h('details', { class: 'diet-more', open: !!state.dietMore, ontoggle: function (ev) { state.dietMore = ev.target.open; } }, h('summary', null, '看明細'),
      [['👍 加分（越多越好）', true], ['👎 扣分（越少越好）', false]].map(function (g) {
        return [h('div', { class: 'muted', style: 'margin-top:10px' }, g[0]), r.items.filter(function (it) { return it.good === g[1]; }).map(function (it) {
          var vs = it.prevRate === null ? '' : word('　上月 ') + Math.round(it.prevRate * 100) + '%';
          return bar(it.emoji + ' ' + it.name, it.days + ' 天（' + Math.round(it.rate * 100) + '%）・共 ' + it.total + ' 次' + vs, it.rate, g[1] ? '健康' : '情緒');
        })];
      }),
      h('div', { class: 'muted', style: 'margin-top:8px' }, '比例＝出現的天數 ÷ 有記錄的天數。🍖 蛋白只記錄、不計分。飲食分日均 ' + r.cur.avgDaily + ' / 16，只看食物、每餐有上下限，不含飯前後運動，所以和拔河的次數不同。建議依比例自動產生，是生活參考，不是醫療建議。')));
    return { tag: r.cur.days ? m.slice(5) + ' 月 ' + r.cur.score100 + ' 分' : '', body: body };
  }

  function tugNode(t) {
    function team(list) { return list.length ? list.map(function (x) { return h('span', { title: x.name }, x.emoji + x.n); }) : h('span', { class: 'muted' }, '沒有'); }
    var win = t.lead > 0 ? 'good' : t.lead < 0 ? 'bad' : 'even', w = Math.abs(t.flag - 50);
    var say = t.lead > 0 ? '🎉 加分隊領先 ' + t.lead + ' 次。' : t.lead < 0 ? '扣分隊領先 ' + -t.lead + ' 次。' : '兩隊平手。';
    if (t.badTeam.length) say += '扣分主力是' + t.badTeam[0].name + '（' + t.badTeam[0].n + ' 次）' + (t.goodTeam.length ? '，' : '。');
    if (t.goodTeam.length) say += '最大功臣是' + t.goodTeam[0].name + '（' + t.goodTeam[0].n + ' 次）。';
    return h('div', { class: 'tug ' + win },
      h('div', { class: 'row tug-head' }, h('span', { class: 'tug-b' }, '扣分 ', h('b', null, t.bad)), h('span', { class: 'grow' }), h('span', { class: 'tug-g' }, '加分 ', h('b', null, t.good))),
      h('div', { class: 'tug-rope', role: 'img', 'aria-label': '扣分 ' + t.bad + ' 次，加分 ' + t.good + ' 次' },
        h('i', { class: 'tug-pull', style: 'left:' + Math.min(t.flag, 50) + '%;width:' + w + '%' }), h('i', { class: 'tug-mid' }), h('span', { class: 'tug-flag', style: 'left:' + Math.max(4, Math.min(96, t.flag)) + '%' }, '🚩')),
      h('div', { class: 'row tug-teams' }, h('span', { class: 'tug-team' }, team(t.badTeam)), h('span', { class: 'tug-team r' }, team(t.goodTeam))),
      h('div', { class: 'tug-say' }, say));
  }

  function gardenNode(days, t0) {
    var lead = weekdayOf(days[0].date) - 1, cells = [], n = { '2': 0, '1': 0, '0': 0, '-1': 0, '-2': 0 }, sel = null, i;
    for (i = 0; i < lead; i++) cells.push(h('span', { class: 'gd-pad' }));
    days.forEach(function (d) {
      var on = state.dietDay === d.date && d.logged, p = d.plant;
      if (on) sel = d;
      if (p) n[p.level]++;
      cells.push(h('button', { type: 'button', class: 'gd' + (p ? ' g' + (p.level < 0 ? 'm' + -p.level : p.level) : d.future ? ' future' : ' soil') + (on ? ' sel' : '') + (d.date === t0 ? ' now' : ''), disabled: !d.logged, 'aria-pressed': String(on),
        'aria-label': md(d.date) + (p ? ' ' + p.name + '，加分 ' + d.good + ' 扣分 ' + d.bad : ' 沒有記錄'), onclick: function () { state.dietDay = on ? null : d.date; render(); } },
        h('small', null, String(Number(d.date.slice(8)))), h('span', { 'aria-hidden': 'true' }, p ? p.emoji : '')));
    });
    function signed(x) { return x > 0 ? '+' + x : x < 0 ? '−' + -x : '0'; }
    return h('div', { class: 'garden' },
      h('div', { class: 'gd-grid gd-wd', 'aria-hidden': 'true' }, WEEKDAY_NAMES.map(function (w) { return h('span', null, w); })),
      h('div', { class: 'gd-grid' }, cells),
      sel ? h('div', { class: 'gd-day' }, h('b', null, md(sel.date) + ' ' + sel.plant.emoji + ' ' + signed(sel.net)),
        sel.meals.map(function (x) {
          return h('div', { class: 'row' }, h('span', { class: 'muted gd-meal' }, x.meal), h('span', { class: 'grow' }, x.items.length ? x.items.map(function (it) {
            return h('span', { class: 'gd-it ' + (it.sign > 0 ? 'p' : it.sign < 0 ? 'm' : '') }, it.emoji + it.name + (it.n > 1 ? '×' + it.n : '') + (it.sign ? ' ' + signed(it.sign * it.n) : ''));
          }) : h('span', { class: 'muted' }, '普通')));
        })) : h('div', { class: 'muted gd-hint' }, '點一天看那天的加分與扣分'),
      h('div', { class: 'gd-legend' }, [[3, '+3↑'], [1, '+1~2'], [0, '0'], [-1, '−1'], [-2, '−2↓']].map(function (x) {
        var p = dietPlant(x[0]), v = p.level;
        return h('span', { class: 'gd-key g' + (v < 0 ? 'm' + -v : v) }, p.emoji, h('small', null, x[1]), h('b', null, n[v] + ' 天'));
      })),
      h('div', { class: 'muted axnote' }, '每天的植物＝加分減扣分。好的食物每次 +1；飯前後運動每餐最多 +1。'));
  }

  // 今天的狀態: 精神好／普通／疲勞 (shared with the 訓練 tab). 疲勞 = 低能量日.
  function dayStateBar(date) {
    var st = trainStateOn(date), future = date > today(), settings = state.data.settings || {};
    var coreN = coreIdsFrom(settings).length, vacN = vacIdsFrom(settings).length, vac = vacOn(date);
    return h('div', { class: 'card' },
      h('div', { class: 'muted' }, '今天的狀態（疲勞＝低潮）'),
      h('div', { class: 'seg' }, TRAIN_STATES.map(function (s) {
        return h('button', { class: 'btn' + (st === s ? ' on' : ''), 'aria-pressed': String(st === s), disabled: future, onclick: function () { setTrainState(date, s); } }, s === '疲勞' ? '疲勞・低潮' : s);
      })),
      h('div', { class: 'muted' }, st === '疲勞'
        ? (coreN ? '低潮（低能量日）：只有標「核心」的任務還要做，其他今天放過，不影響連續天數。' : '低潮（低能量日）：還沒有設定核心任務。到「任務」頁編輯任務，勾選「低能量日仍要做」。')
        : '選「疲勞」＝低潮，只做核心任務；訓練頁也會給輕鬆版。'),
      h('div', { class: 'muted', style: 'margin-top:10px' }, '今天的模式'),
      h('div', { class: 'seg' }, [['平日', false], ['休假', true]].map(function (m) {
        return h('button', { class: 'btn' + (vac === m[1] ? ' on' : ''), 'aria-pressed': String(vac === m[1]), disabled: future, onclick: function () { if (vac !== m[1]) setVacMode(date, m[1]); } }, m[0]);
      })),
      vac ? h('div', { class: 'muted' }, vacN ? '休假日：只有標「休假日仍要做」的任務還要做，其他今天放過，不影響連續天數。' : '休假日：還沒有設定要做的任務。到「任務」頁編輯任務，勾選「休假日仍要做」。') : null);
  }

  // ---- 力量紀錄 (in the 訓練 tab) ----

  function strengthDayOn(date) {
    var moves = dget('strengthMoves'), byName = {}, rows = dget('strength');
    moves.forEach(function (m) { byName[m.name] = m; });
    var mine = rows.filter(function (r) { return r.date === date && byName[r.move]; });
    if (mine.length) return byName[mine[0].move].day;
    return nextStrengthDay(moves, rows.filter(function (r) { return r.date < date; }));
  }

  // 力量動作分「健身房」（器材）與「居家」兩份清單，記在手機上；沒有健身房動作時只顯示居家
  function strengthPlace() {
    var has = dget('strengthMoves').some(function (m) { return m.active && m.place === '健身房'; });
    return has ? LS.get('habit.strengthPlace', '健身房') : '居家';
  }
  function placeMoves(day) { var pl = strengthPlace(); return dget('strengthMoves').filter(function (m) { return m.active && m.day === day && (m.place || '居家') === pl; }); }
  function placeSwitch() {
    if (!dget('strengthMoves').some(function (m) { return m.active && m.place === '健身房'; })) return null;
    var pl = strengthPlace();
    return h('div', { class: 'seg' }, [['健身房', '🏋️ 健身房'], ['居家', '🏠 居家']].map(function (o) {
      return h('button', { class: 'btn' + (pl === o[0] ? ' on' : ''), type: 'button', 'aria-pressed': String(pl === o[0]), onclick: function () { LS.set('habit.strengthPlace', o[0]); render(); } }, o[1]);
    }));
  }
  // 勾選「照上次做了」：沿用上次的每組次數與重量（第一次就用次數下限、重量留空，之後按編輯補）
  function quickLogEntry(m, date, past) {
    var last = past.filter(function (r) { return r.move === m.name; }).sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : 0; })[0], reps = [], i, n = strengthSetCount(m, null, last);
    for (i = 0; i < n; i++) reps.push(last && last.reps.length ? (last.reps[i] || last.reps[last.reps.length - 1]) : m.repsLow);
    return { date: date, move: m.name, reps: reps, weight: last ? last.weight : 0, note: '' };
  }

  function strengthRow(m, date, past) {
    var cur = dget('strength').filter(function (r) { return r.date === date && r.move === m.name; })[0];
    var adv = strengthAdvice(m, past), next = cur ? strengthAdvice(m, past.concat([cur])) : adv;
    return h('div', { class: 'card item train' + (cur ? ' done' : '') },
      h('div', { class: 'row' },
        h('div', { class: 'grow' },
          h('div', { class: 'name' }, m.name),
          h('div', { class: 'muted' }, '目標 ' + adv.target + (adv.last ? '・上次 ' + repsText(adv.last.reps) + (adv.last.weight ? ' @' + adv.last.weight + ' kg' : '') : '')),
          cur ? h('div', null, h('span', { class: 'chip on' }, '✓ ' + repsText(cur.reps) + (cur.weight ? ' @' + cur.weight + ' kg' : ''))) : null),
        !cur && date <= today() ? h('button', { class: 'btn small', 'aria-label': m.name + ' 照上次做了', onclick: function () {
          var e = quickLogEntry(m, date, past); saveStrengthLocal(e); render();
          toast('已記 ' + e.reps.length + ' 組 ' + repsText(e.reps) + (e.weight ? ' @' + e.weight + ' kg' : m.weighted ? '，重量請按編輯補上' : ''));
        } }, '✓ 做了') : null,
        h('button', { class: 'btn small' + (cur ? '' : ' primary'), onclick: function () { state.modal = { type: 'strength', task: { id: m.id }, move: m, date: date }; renderModal(); } }, cur ? '編輯' : '記錄')),
      h('div', { class: 'variant' + (next.ready ? ' go' : '') }, (cur ? '下次：' : '') + next.text));
  }

  function strengthModal(m) {
    var mv = m.move, date = m.date;
    var cur = dget('strength').filter(function (r) { return r.date === date && r.move === mv.name; })[0];
    var past = dget('strength').filter(function (r) { return r.date < date; });
    var adv = strengthAdvice(mv, past);
    var w0 = cur ? cur.weight : adv.last ? adv.last.weight : '';
    var setN = 0, setBox = h('div', { class: 'sets' });
    function addSet() {
      var i = setN++;
      setBox.appendChild(h('label', { class: 'setb' }, '第 ' + (i + 1) + ' 組',
        h('input', { type: 'number', name: 'r' + i, min: '0', max: '999', inputmode: 'numeric', placeholder: String(mv.repsHigh), value: cur && cur.reps[i] ? cur.reps[i] : '' })));
      if (setN >= 12) moreBtn.hidden = true;
    }
    var moreBtn = h('button', { class: 'btn small', type: 'button', style: 'margin-top:8px', onclick: addSet }, '＋ 加一組');
    for (var k = strengthSetCount(mv, cur, adv.last); k > 0; k--) addSet();
    var form = h('form', { onsubmit: function (ev) {
      ev.preventDefault();
      var reps = [];
      for (var i = 0; i < setN; i++) { var n = parseInt(form.elements['r' + i].value, 10); if (n > 0) reps.push(n); }
      if (!reps.length) { toast('至少填一組的次數'); return; }
      var entry = { date: date, move: mv.name, reps: reps, weight: mv.weighted ? (parseFloat(form.elements.weight.value) || 0) : 0, note: form.elements.note.value.trim() };
      saveStrengthLocal(entry);
      closeModal();
    } },
      h('p', { class: 'muted' }, dateTitle(date) + '・目標 ' + adv.target),
      setBox, moreBtn,
      mv.weighted ? h('label', { class: 'f', for: 's-weight' }, '重量（公斤，同一個動作每組用同樣重量）') : null,
      mv.weighted ? h('input', { type: 'number', id: 's-weight', name: 'weight', min: '0', max: '500', step: '0.5', inputmode: 'decimal', value: w0 || '' }) : h('input', { type: 'hidden', name: 'weight', value: '' }),
      h('label', { class: 'f', for: 's-note' }, '備註（選填，例如手腕痠、換了彈力帶）'),
      h('input', { type: 'text', id: 's-note', name: 'note', maxlength: '100', value: cur ? cur.note : '' }),
      h('div', { class: 'variant' + (adv.ready ? ' go' : ''), style: 'margin-top:10px' }, adv.text),
      h('div', { class: 'row', style: 'margin-top:14px' },
        h('button', { class: 'btn primary grow', type: 'submit' }, cur ? '更新' : '儲存'),
        cur ? h('button', { class: 'btn danger', type: 'button', onclick: function () { closeModal(); saveStrengthLocal({ date: date, move: mv.name, reps: [], weight: 0, note: '' }); } }, '清除') : null,
        h('button', { class: 'btn', type: 'button', onclick: closeModal }, '關閉')));
    return modalShell(mv.name, form);
  }

  function saveStrengthLocal(entry) {
    state.data.strength = dget('strength').filter(function (r) { return !(r.date === entry.date && r.move === entry.move); });
    if (entry.reps.length) state.data.strength.push(entry);
    enqueue('strength', { entry: entry });
    // A logged session is also the day's 重量訓練 check-in.
    var mv = dget('strengthMoves').filter(function (m) { return m.name === entry.move; })[0];
    if (entry.reps.length) tickById(TASK_ID.strength, entry.date, mv && mv.place === '健身房' ? '健身房' : strengthDayOn(entry.date) + ' 日');
  }

  // ---- 三大目標與月回顧 (in the 月/季 tab) ----

  function goalCard() {
    var c = ctx(), prog = goalProgress(c.tasks, dget('goalMap'), c.idx, c.leave, today());
    var rows = prog.map(function (g) {
      if (!g.tasks) return h('div', { class: 'muted', style: 'margin:8px 0' }, g.icon + ' ' + g.name + '：還沒有對應的任務');
      var arrow = g.delta === null ? '' : g.delta > 0.03 ? '　▲' + Math.round(g.delta * 100) : g.delta < -0.03 ? '　▼' + Math.round(-g.delta * 100) : '　＝';
      return bar(g.icon + ' ' + g.name + '（' + g.tasks + ' 項任務）', pct(g.rate) + arrow, g.rate || 0);
    });
    return [h('h2', null, '三大目標・近 7 天'),
      h('div', { class: 'card' }, rows, h('div', { class: 'muted' }, '完成度＝對應任務近 7 天的完成比例，▲▼ 是和前 7 天比。哪些任務算哪個目標，到試算表「目標對應」調整。'))];
  }

  function reviewCard() {
    var t0 = today(), d = state.data;
    var rev = monthReview({ tasks: d.tasks, logs: d.logs, leave: d.leave, exempts: dget('exempts'), extras: extras(), health: dget('health'), strength: dget('strength') }, monthKey(t0), t0);
    var c = rev.cur, p = rev.prev;
    function row(label, a, b) { return h('tr', null, h('td', null, label), h('td', null, a), h('td', null, b)); }
    function clock(m) { return m === null || m === undefined || isNaN(m) ? '—' : fmtClock_(m); }
    function whole(x) { return x === null || x === undefined || isNaN(x) ? '—' : String(Math.round(x)); }
    function weight(r) { return r.weightFirst === null || r.weightFirst === undefined ? '—' : r.weightFirst + ' → ' + r.weightLast; }
    function fat(r) { return r.fatFirst === null || r.fatFirst === undefined ? '—' : r.fatFirst + ' → ' + r.fatLast; }
    return [h('h2', null, '月回顧（本月到今天 vs 上個月）'),
      h('div', { class: 'card scroll' }, h('table', null,
        h('thead', null, h('tr', null, h('th', null, ''), h('th', null, c.month.slice(5) + ' 月'), h('th', null, p.month.slice(5) + ' 月'))),
        h('tbody', null,
          row('必做完成率', pct(c.rate), pct(p.rate)),
          row('達標天數', String(c.qualified || 0), String(p.qualified || 0)),
          row('平均睡眠（小時）', hoursText(c.sleepMin), hoursText(p.sleepMin)),
          row('平均入睡', clock(c.bed), clock(p.bed)),
          row('平均步數', whole(c.steps), whole(p.steps)),
          row('靜止心率', whole(c.rhr), whole(p.rhr)),
          row('體重 kg', weight(c), weight(p)),
          row('體脂 %', fat(c), fat(p)),
          row('重量訓練（天）', String(c.strengthDays || 0), String(p.strengthDays || 0)),
          row('Zone 2（分鐘）', String(c.zone2Min || 0), String(p.zone2Min || 0)))),
        h('div', { class: 'row', style: 'margin-top:10px' },
          h('button', { class: 'btn small', onclick: function () {
            var text = monthReviewText(rev);
            if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(function () { toast('已複製，貼給 Claude 就能做完整回顧'); }, function () { toast('無法複製'); });
            else toast('這個瀏覽器不能複製');
          } }, '複製成文字'),
          h('span', { class: 'muted grow' }, '貼給 Claude，會幫你做完整的月回顧與下月重點。')))];
  }

  // ---- 更多 (the pages that used to be separate tabs) ----

  // ---- pages and the tab bar: 今日 and 更多 always stay, the rest is up to the user (kept on this phone) ----
  var PAGES = [
    ['today', '☀️', '今日', '今天的任務'],
    ['train', '🏋️', '訓練', '今天可以練什麼、限時挑戰'],
    ['effort', '📊', '努力', '每週運動了多少'],
    ['health', '❤️', '健康', '睡眠、步數、飲食與體重'],
    ['ledger', '📒', '記錄', '記帳、餐費、日記、預算'],
    ['events', '🎪', '活動', '想參加再加入，沒完成也沒關係'],
    ['game', '🏅', '成就', '技能等級、本月打卡、成就徽章'],
    ['rewards', '⭐', '星幣', '星幣餘額、兌換獎勵、免責券、兌換紀錄'],
    ['dreams', '🌠', '夢想', '50 夢想清單與自動進度（資料在「50夢想」試算表）'],
    ['map', '🗺', '地圖', '五個技能的冒險地圖，今天往前走了多少'],
    ['tasks', '🗂', '任務', '新增、修改、排序、設定核心任務'],
    ['plan', '📅', '月/季', '三大目標、月回顧、月/季規劃'],
    ['settings', '⚙️', '設定', '連線、動畫、同步']
  ];
  var MORE_TITLE = { rewards: '星幣與兌換', map: '冒險地圖' };
  function pageOf(id) { return PAGES.filter(function (p) { return p[0] === id; })[0]; }
  function barTabs() { return tabBarList(LS.get('habit.tabs', null), PAGES.map(function (p) { return p[0]; })); }
  function saveTabs(list) { LS.set('habit.tabs', list); render(); }
  function navTabOf(tab) { return barTabs().indexOf(tab) >= 0 ? tab : 'more'; }

  function goTab(tab) {
    state.tab = tab; state.editing = null; state.modal = null;
    if (tab === 'map') state.mapRegion = null;
    if (tab === 'ledger') loadLedger();
    if (tab === 'dreams') loadDreams();
    render(); window.scrollTo(0, 0);
  }

  var navSig = '', navOn = '';
  function renderNav(tab) {
    var list = barTabs(), sig = list.join(), on = navTabOf(tab), nav = document.getElementById('tabs');
    function btn(id, label) { return h('button', { type: 'button', 'data-tab': id, onclick: function () { goTab(id); } }, label); }
    if (sig !== navSig) {
      navSig = sig; navOn = ''; nav.textContent = '';
      nav.appendChild(h('div', { class: 'tabscroll' + (list.length > 4 ? ' many' : '') }, list.map(function (id) { return btn(id, pageOf(id)[2]); })));
      nav.appendChild(btn('more', '更多'));
    }
    Array.prototype.forEach.call(nav.querySelectorAll('button'), function (b) {
      var is = b.getAttribute('data-tab') === on;
      b.classList.toggle('on', is); b.disabled = !state.cfg;
      if (is) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
      if (is && navOn !== on && on !== 'more') { var box = b.parentNode; box.scrollLeft = b.offsetLeft - box.offsetLeft - (box.clientWidth - b.offsetWidth) / 2; }
    });
    navOn = on;
  }

  function tabEditor() {
    var list = barTabs(), rest = PAGES.filter(function (p) { return list.indexOf(p[0]) < 0; });
    function move(i, by) { var x = list.slice(), id = x.splice(i, 1)[0]; x.splice(i + by, 0, id); saveTabs(x); }
    return h('div', { class: 'card' },
      h('div', { class: 'muted' }, '勾選的會顯示在下方，超過 4 個可以左右滑動；沒勾的收進「更多」。「今日」和「更多」固定顯示。'),
      list.map(function (id, i) {
        var p = pageOf(id);
        return h('div', { class: 'opt' }, h('label', { class: 'optl' }, h('input', { type: 'checkbox', checked: true, disabled: id === 'today', onchange: function () { saveTabs(list.filter(function (x) { return x !== id; })); } }), p[1] + ' ' + p[2]),
          h('button', { class: 'btn small', type: 'button', 'aria-label': p[2] + ' 往左移', disabled: i === 0, onclick: function () { move(i, -1); } }, '▲'),
          h('button', { class: 'btn small', type: 'button', 'aria-label': p[2] + ' 往右移', disabled: i === list.length - 1, onclick: function () { move(i, 1); } }, '▼'));
      }),
      rest.map(function (p) { return h('div', { class: 'opt' }, h('label', { class: 'optl' }, h('input', { type: 'checkbox', checked: false, onchange: function () { saveTabs(list.concat([p[0]])); } }), p[1] + ' ' + p[2])); }),
      h('div', { class: 'row', style: 'margin-top:10px' },
        h('button', { class: 'btn grow', type: 'button', onclick: function () { saveTabs(null); } }, '恢復預設'),
        h('button', { class: 'btn primary grow', type: 'button', onclick: function () { state.tabEdit = false; render(); } }, '完成')));
  }

  function renderMore() {
    var list = barTabs(), nodes = [h('div', { class: 'row' }, h('h1', { class: 'grow' }, '更多'), h('button', { class: 'btn small', type: 'button', onclick: function () { state.tabEdit = !state.tabEdit; render(); } }, '⚙ 自訂下方分頁'))];
    if (state.tabEdit) nodes.push(tabEditor());
    PAGES.forEach(function (it) {
      if (list.indexOf(it[0]) >= 0) return;
      nodes.push(h('button', { class: 'card more', onclick: function () { goTab(it[0]); } },
        h('div', { class: 'name' }, h('span', { class: 'ico', 'aria-hidden': 'true' }, it[1]), MORE_TITLE[it[0]] || it[2]), h('div', { class: 'muted' }, it[3])));
    });
    return nodes;
  }

  // Pages that are not on the tab bar get a way back to 更多.
  function withBack(tab, nodes) {
    if (tab === 'more' || !state.cfg || barTabs().indexOf(tab) >= 0) return nodes;
    return [h('button', { class: 'btn small', onclick: function () { navBack('more', ''); } }, '‹ 更多')].concat(nodes);
  }

  // ---- 記錄: 記帳, 餐費, 日記 ----

  function uuid() { return (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now()) + Math.random(); }

  // 刷卡選哪家銀行的卡，寫進備註，和收支表原本的寫法一樣：「玉山卡」，有補充就「玉山卡；補充」。可以不選，再點一次取消。
  var LEDGER_CARDS = ['玉山卡', '永豐卡', '台新卡', '華南卡', '第一卡', '富邦卡'];
  function cardPick(q) {
    var box = h('div', { class: 'flags' });
    function paint() {
      box.textContent = '';
      LEDGER_CARDS.forEach(function (c) {
        box.appendChild(h('button', { class: 'fl' + (q.card === c ? ' on' : ''), type: 'button', 'aria-pressed': String(q.card === c), onclick: function () { q.card = q.card === c ? '' : c; paint(); } }, c));
      });
    }
    paint();
    return h('div', { class: 'cardpick' }, h('div', { class: 'muted' }, '哪家銀行的卡（寫進備註，可不選）'), box);
  }
  function usedCard(q) { return q.type === '支出' && q.method === '刷卡' ? q.card || '' : ''; }
  function cardNote(q, note) { return [usedCard(q), note].filter(Boolean).join('；'); }

  // 帳戶欄：收入必選；支出可留空（刷卡、身上現金都是留空，和收支表一樣）
  function accountSelect(id, type, value, lg, onPick) {
    var list = (type === '收入' ? [['', '請選擇'], [LEDGER_POCKET, LEDGER_POCKET]] : [['', '不填（刷卡或身上現金）']])
      .concat((lg.categories.accounts || []).map(function (a) { return [a, a]; }));
    return h('select', { id: id, onchange: function (ev) { onPick(ev.target.value); } }, list.map(function (o) { return h('option', { value: o[0], selected: o[0] === (value || '') }, o[1]); }));
  }

  // 餐費只打一格「69超商 50綠茶」，金額跟著算；自己改過金額就不再覆蓋。draft: {content, mamount, manual}
  function mealInputs(prefix, d, date) {
    var amt = h('input', { type: 'text', id: prefix + '-amt', inputmode: 'decimal', autocomplete: 'off', value: d.mamount, oninput: function (ev) { d.mamount = ev.target.value; d.manual = ev.target.value.trim() !== ''; } });
    function sync() { if (!d.manual) { var n = mealTotal(d.content); d.mamount = n ? String(n) : ''; amt.value = d.mamount; } }
    var text = h('input', { type: 'text', id: prefix + '-content', autocomplete: 'off', placeholder: '69超商 50綠茶', value: d.content, oninput: function (ev) { d.content = ev.target.value; sync(); } });
    return [h('label', { class: 'f', for: prefix + '-content' }, '吃了什麼（價錢寫在前面，金額自動加總）'), text,
      h('label', { class: 'f', for: prefix + '-amt' }, '金額（可自己改）'), amt, mealDietBox(d, date)];
  }

  // 記餐費時順便勾這餐的飲食狀態：和「午餐飲食」等任務是同一份紀錄，不寫進收支表的內容。
  // d.diet：{task, date, counts, touched}；沒動過就每次照最新紀錄重畫，換餐別或日期就換一份。
  function mealDiet(d, date) {
    var t = state.data.tasks.filter(function (x) { return x.active && isCounterTask(x) && dietMealOf(x) === d.meal; })[0];
    if (!t) return (d.diet = null);
    if (!d.diet || !d.diet.touched || d.diet.task.id !== t.id || d.diet.date !== date) d.diet = { task: t, date: date, counts: counterCounts(t, date, ctx().idx), touched: false };
    return d.diet;
  }
  function mealDietBox(d, date) {
    var x = mealDiet(d, date);
    return x && h('div', { class: 'mealdiet' }, h('div', { class: 'muted', style: 'margin:12px 0 6px' }, d.meal + '飲食狀態（可不按；按「記下這餐」才存）'),
      counterRow(x.task, x.counts, function () { x.touched = true; }), h('div', { class: 'muted' }, drinkText(game().drink)));
  }
  function saveMealDiet(x) {
    if (!x || !x.touched) return;
    var note = counterNote(x.task, x.counts);
    if (note) checkTask(x.task, x.date, '標準', note);
    else if (isDone(x.task, x.date, ctx().idx)) uncheckTask(x.task, x.date);
  }
  // 只勾狀態、沒打內容也沒打金額：只存飲食狀態，不記帳
  function onlyDiet(d) { return !!(d.diet && d.diet.touched && !d.content.trim() && !String(d.mamount).trim()); }

  // 「沒吃」和你在收支表的寫法一樣：內容 0、金額 0
  function mealEntry(date, meal, d, skipped) { return { date: date, meal: meal, content: skipped ? '0' : d.content, amount: skipped ? '0' : d.mamount }; }

  // 舊快取沒有 entries：當成一筆（沒有編號，不能刪），重新載入後就會有
  function mealEntries(x) { return x.entries || (x.content || x.amount ? [{ id: '', content: x.content, amount: x.amount, done: x.done }] : []); }

  function noteMeal(lg, entry, res) {
    var rows = lg.meals || [], row = rows.filter(function (r) { return r.date === entry.date; })[0];
    if (!row) { row = { date: entry.date, meals: {} }; MEAL_NAMES.forEach(function (n) { row.meals[n] = mealView([]); }); rows = rows.concat([row]); }
    var text = entry.content.trim();
    row.meals[entry.meal] = mealView(mealEntries(row.meals[entry.meal]).concat([{ id: res.id, content: text, amount: parseMealAmount(entry.amount), done: false }]));
    lg.meals = rows;
    tickByName(/餐費/, entry.date, '');
    toast(text === '0' ? entry.meal + '：沒吃' : '已記下這餐');
  }

  function noteExpense(lg, entry, res) {
    lg.expenses = (lg.expenses || []).concat([{ row: res.row, id: res.id, done: false, date: entry.date, type: entry.type, category: entry.category, sub: entry.sub, desc: entry.desc, amount: parseAmount(entry.amount), method: entry.method, note: entry.note, account: entry.account }]);
    rememberExpense(entry);
    tickByName(/記帳/, entry.date, '');
    toast('已記下：' + (entry.desc || entry.category) + ' ' + parseAmount(entry.amount));
  }

  function savedChip(done) { return h('span', { class: 'chip' + (done ? ' on' : '') }, done ? '已寫入收支表' : '待寫入'); }

  function ledgerKindOf(t) {
    if (!t.active) return '';
    if (/記餐費|餐費/.test(t.name)) return 'meal';
    if (/記帳/.test(t.name)) return 'expense';
    if (/日記/.test(t.name)) return 'diary';
    return '';
  }

  function ledgerState() {
    if (!state.ledger) {
      state.ledger = {
        pane: 'expense', date: today(), busy: false, preview: null, cid: {},
        draft: { type: '支出', category: '', sub: '', desc: '', amount: '', method: LS.get('habit.ledger.method', '刷卡'), card: '', note: '', account: '',
          meal: defaultMeal(new Date().getHours()), content: '', mamount: '', manual: false, diary: '' }
      };
    }
    return state.ledger;
  }

  function openLedger(pane, date) {
    var L0 = ledgerState();
    L0.pane = pane; L0.date = date || today(); L0.preview = null;
    goTab('ledger');
  }

  function loadLedger() {
    if (!state.cfg || state.ledgerLoading) return;
    state.ledgerLoading = true;
    api('ledgerData').then(function (res) {
      state.data.ledger = res.ledger;
      LS.set('habit.data', state.data);
    }).catch(function (e) {
      if (!e.network) state.data.ledger = { enabled: false, error: e.message };
    }).then(function () {
      state.ledgerLoading = false;
      if (state.tab === 'ledger') render();
      else if (document.getElementById('quickwait') && quickLedger()) redrawModal();
    });
  }

  // Tick the habit task that matches (記帳, 記餐費, 日記) once its entry is saved.
  function tickByName(re, date, note) {
    var t = state.data.tasks.filter(function (x) { return x.active && re.test(x.name); })[0];
    if (t && !isDone(t, date, ctx().idx)) checkTask(t, date, '標準', note || '');
  }

  function ledgerSend(kind, action, payload, onOk) {
    var L0 = ledgerState();
    L0.busy = true; render();
    api(action, Object.assign({ clientId: L0.cid[kind] || (L0.cid[kind] = uuid()) }, payload)).then(function (res) {
      L0.cid[kind] = null;
      onOk(res.result);
    }).catch(function (e) { toast(e.network ? '需要網路才能記錄，內容還在，連上網再按一次' : e.message); })
      .then(function () { L0.busy = false; render(); });
  }

  function dayChips(L0) {
    var t0 = today(), picks = [['前天', addDays(t0, -2)], ['昨天', addDays(t0, -1)], ['今天', t0]];
    return h('div', { class: 'row', style: 'flex-wrap:wrap' },
      picks.map(function (p) { return h('button', { class: 'btn small' + (L0.date === p[1] ? ' primary' : ''), type: 'button', onclick: function () { L0.date = p[1]; L0.preview = null; render(); } }, p[0]); }),
      h('input', { type: 'date', class: 'dateinp', value: L0.date, max: t0, 'aria-label': '日期', onchange: function (ev) { if (ev.target.value) { L0.date = ev.target.value; L0.preview = null; render(); } } }));
  }

  function rememberExpense(e) {
    var list = LS.get('habit.ledger.recent', []).filter(function (r) { return !(r.desc === e.desc && r.category === e.category); });
    list.unshift({ type: e.type, category: e.category, sub: e.sub, desc: e.desc, amount: e.amount, method: e.method, card: e.card || '', account: e.account || '' });
    LS.set('habit.ledger.recent', list.slice(0, 12));
    if (e.type === '支出') LS.set('habit.ledger.method', e.method);
  }

  function expenseForm(L0, lg) {
    var d = L0.draft, cats = lg.categories[d.type === '收入' ? 'income' : 'expense'];
    if (cats.big.indexOf(d.category) < 0) d.category = cats.big[0];
    var subs = (cats.subs && cats.subs[d.category]) || [];
    function bind(key) { return function (ev) { d[key] = ev.target.value; }; }
    function seg(key, values) {
      return h('div', { class: 'seg' }, values.map(function (v) {
        return h('button', { class: 'btn' + (d[key] === v ? ' on' : ''), type: 'button', 'aria-pressed': String(d[key] === v), onclick: function () { d[key] = v; if (key === 'type') { d.category = ''; d.account = ''; } render(); } }, v);
      }));
    }
    var recent = LS.get('habit.ledger.recent', []).filter(function (r) { return r.type === d.type; }).slice(0, 6);
    var form = h('form', { class: 'card', onsubmit: function (ev) {
      ev.preventDefault();
      var entry = { date: L0.date, type: d.type, category: d.category, sub: d.sub.trim(), desc: d.desc.trim(), amount: d.amount, method: d.type === '收入' ? '現金' : d.method, card: usedCard(d), note: cardNote(d, d.note.trim()), account: d.account || '' };
      try { expenseRow(entry); } catch (e) { toast(e.message); return; }
      if (accountProblem(entry)) { toast(accountProblem(entry)); return; }
      ledgerSend('expense', 'ledgerExpense', { entry: entry }, function (r) {
        noteExpense(lg, entry, r);
        d.desc = ''; d.amount = ''; d.note = ''; d.sub = ''; d.account = ''; d.card = '';
      });
    } },
      recent.length ? h('div', null, h('div', { class: 'muted' }, '常用（點一下帶入）'),
        h('div', { class: 'flags' }, recent.map(function (r) {
          return h('button', { class: 'fl', type: 'button', onclick: function () { Object.assign(d, { type: r.type, category: r.category, sub: r.sub || '', desc: r.desc, amount: r.amount, method: r.method, card: r.card || '', account: r.account || '' }); render(); } }, (r.desc || r.category) + ' ' + r.amount);
        }))) : null,
      seg('type', ['支出', '收入']),
      h('label', { class: 'f', for: 'x-cat' }, '大類'),
      h('select', { id: 'x-cat', name: 'category', onchange: function (ev) { d.category = ev.target.value; d.sub = ''; render(); } }, cats.big.map(function (o) { return h('option', { value: o, selected: o === d.category }, o); })),
      h('label', { class: 'f', for: 'x-sub' }, '子類（可自己輸入）'),
      h('input', { type: 'text', id: 'x-sub', list: 'x-subs', autocomplete: 'off', value: d.sub, oninput: bind('sub') }),
      h('datalist', { id: 'x-subs' }, subs.map(function (s) { return h('option', { value: s }); })),
      h('label', { class: 'f', for: 'x-desc' }, '項目描述'),
      h('input', { type: 'text', id: 'x-desc', autocomplete: 'off', value: d.desc, oninput: bind('desc') }),
      h('label', { class: 'f', for: 'x-amt' }, '金額'),
      h('input', { type: 'text', id: 'x-amt', inputmode: 'decimal', autocomplete: 'off', value: d.amount, oninput: bind('amount') }),
      d.type === '收入' ? null : seg('method', ['刷卡', '現金']),
      d.type === '支出' && d.method === '刷卡' ? cardPick(d) : null,
      h('label', { class: 'f', for: 'x-acc' }, d.type === '收入' ? '存到哪個帳戶' : '帳戶（從銀行帳戶直接付款才選）'),
      accountSelect('x-acc', d.type, d.account, lg, function (v) { d.account = v; }),
      h('label', { class: 'f', for: 'x-note' }, '備註'),
      h('input', { type: 'text', id: 'x-note', autocomplete: 'off', value: d.note, oninput: bind('note') }),
      h('div', { class: 'row', style: 'margin-top:12px' },
        h('button', { class: 'btn primary grow', type: 'submit', disabled: L0.busy }, L0.busy ? '寫入中…' : '記下這筆'),
        h('button', { class: 'btn', type: 'button', disabled: L0.busy, onclick: function () {
          ledgerSend('nospend', 'ledgerNoSpend', { date: L0.date }, function () { tickByName(/記帳/, L0.date, '今天沒花錢'); toast('好的，記為「沒花錢」'); });
        } }, '沒花錢')));
    return form;
  }

  function mealForm(L0, lg) {
    var d = L0.draft;
    function send(skipped) {
      var diet = skipped ? null : d.diet;
      if (!skipped && onlyDiet(d)) { d.diet = null; saveMealDiet(diet); toast('已更新' + d.meal + '飲食狀態'); render(); return; }
      var entry = mealEntry(L0.date, d.meal, d, skipped);
      try { mergeMeal(null, entry); } catch (e) { toast(e.message); return; }
      ledgerSend('meal', 'ledgerMeal', { entry: entry }, function (r) {
        if (!skipped) { d.content = ''; d.mamount = ''; d.manual = false; d.diet = null; }
        saveMealDiet(diet);
        noteMeal(lg, entry, r);
      });
    }
    var form = h('form', { class: 'card', onsubmit: function (ev) { ev.preventDefault(); send(false); } },
      h('div', { class: 'seg' }, MEAL_NAMES.map(function (m) {
        return h('button', { class: 'btn' + (d.meal === m ? ' on' : ''), type: 'button', 'aria-pressed': String(d.meal === m), onclick: function () { d.meal = m; render(); } }, m);
      })),
      mealInputs('m', d, L0.date),
      h('div', { class: 'row', style: 'margin-top:12px' },
        h('button', { class: 'btn primary grow', type: 'submit', disabled: L0.busy }, L0.busy ? '儲存中…' : '記下這餐'),
        h('button', { class: 'btn', type: 'button', disabled: L0.busy, onclick: function () { send(true); } }, '沒吃')));
    return form;
  }

  // ---- 日記習慣: stats, the "already missed" nudge, and the minimum length ----

  function dayLabel(date) {
    var n = daysBetween(date, today());
    return n === 1 ? '昨天' : n === 2 ? '前天' : date.slice(5).replace('-', '/');
  }

  function diaryNudgeCard(n, date) {
    var btns = n.dates.slice(0, 2).map(function (d) {
      return h('button', { class: 'btn small primary', type: 'button', onclick: function () { openLedger('diary', d); } }, '補 ' + dayLabel(d));
    });
    btns.push(h('button', { class: 'btn small', type: 'button', onclick: function () { openLedger('diary', date); } }, '寫今天'));
    return h('div', { class: 'card dnudge' },
      h('div', null, diaryNudgeText(n, 'app')),
      h('div', { class: 'row', style: 'margin-top:8px;flex-wrap:wrap' }, btns));
  }

  function diaryStatsCard() {
    var c = ctx(), st = diaryStats(c.tasks, c.logs, today(), c.idx, c.leave, DIARY_WINDOW);
    if (!st) return null;
    var done = st.same + st.late, total = done + st.missed;
    var card = h('div', { class: 'card' }, h('div', { class: 'name' }, '📝 日記習慣（近 ' + st.days.length + ' 天）'));
    if (!total) { card.appendChild(h('div', { class: 'muted' }, '還沒有可統計的天數。')); return card; }
    card.appendChild(h('div', { class: 'stat' },
      h('span', null, '當晚寫 ', h('b', null, st.same)),
      h('span', null, '隔天後補 ', h('b', null, st.late)),
      h('span', null, '漏 ', h('b', null, st.missed))));
    card.appendChild(h('div', { class: 'dstrip', role: 'img', 'aria-label': '每天日記狀態，左舊右新' }, st.days.map(function (d) {
      var label = d.status === 'same' ? '當晚寫' : d.status === 'late' ? '隔 ' + d.lag + ' 天補' : d.status === 'missed' ? '漏' : '請假／免責';
      return h('i', { class: d.status, title: d.date + ' ' + label });
    })));
    var bits = ['實心＝當晚寫、空心＝事後補、紅＝漏，左舊右新'];
    if (st.avgLag !== null) bits.push('補寫平均晚 ' + st.avgLag + ' 天');
    if (st.longestMissRun >= 2) bits.push('最長連漏 ' + st.longestMissRun + ' 天');
    card.appendChild(h('div', { class: 'muted', style: 'margin-top:6px' }, bits.join('・')));
    card.appendChild(h('div', { style: 'margin-top:6px' },
      st.streak > 0 ? h('span', { class: 'chip on' }, '🔥 當晚連續 ' + st.streak + ' 天') : h('span', { class: 'chip' }, '當晚連續 0 天'),
      st.missRun > 0 ? h('span', { class: 'chip', style: 'border-color:var(--warn);color:var(--warn)' }, '已連漏 ' + st.missRun + ' 天') : null));
    var ms = moodStats(diaryTaskOf(c.tasks), c.logs, today(), DIARY_WINDOW);
    if (ms.n) {
      card.appendChild(h('div', { style: 'margin-top:8px' }, '今天心情：近 ' + DIARY_WINDOW + ' 天平均 ', h('b', null, ms.avg), ' / 5（記了 ' + ms.n + ' 天）'));
      card.appendChild(h('div', { class: 'moods', role: 'img', 'aria-label': '每天心情，左舊右新，越高越好' }, ms.days.map(function (x) { return h('i', { class: 'm' + x.mood, title: x.date + ' ' + (moodLabel(x.mood) || '沒記') }); })));
    }
    var n = diaryNudge(c.tasks, c.logs, today(), c.idx, c.leave);
    if (n) card.appendChild(h('div', { class: 'alert' }, diaryNudgeText(n, 'app')));
    else if (st.missed && !st.missRun) card.appendChild(h('div', { class: 'muted', style: 'margin-top:6px' }, '目標順序：先讓「漏」歸零，再把「事後補」變成「當晚寫」。每次補寫只需要 ' + DIARY_MIN_CHARS + ' 個字。'));
    return card;
  }

  // The mood goes into the check-in note. An entry that is already ticked keeps the time it was first written (當晚／事後補 depends on it).
  function saveMood(task, date, mood) {
    var old = state.data.logs.filter(function (l) { return l.taskId === task.id && l.date === date; })[0];
    if (!old || moodOf(old.note) === mood) return;
    setLog(task, date, { tier: old.tier, minutes: 0, note: moodNote(mood), ts: old.ts });
    state.rev++;
    enqueue('toggle', { date: date, taskId: task.id, done: true, tier: old.tier || '標準', note: moodNote(mood) });
  }

  function diaryForm(L0, lg) {
    var d = L0.draft, c = ctx(), task = diaryTaskOf(c.tasks);
    if (!lg.diary) return h('div', { class: 'card muted' }, '日記資料庫還沒設定：到 Apps Script 執行 setupLedger()。');
    var preview = L0.preview && L0.preview.date === L0.date ? h('div', { class: 'howto', style: 'white-space:pre-wrap' }, L0.preview.text || '（這天還沒有內容）') : null;
    var alreadyDone = task && isDone(task, L0.date, c.idx);
    var mood = d.mood && d.mood.date === L0.date ? d.mood.n : 0, saved = task ? moodOf(noteOn(task, L0.date, c.idx)) : 0;
    var moodRow = h('div', { class: 'moodrow', role: 'group', 'aria-label': '今天心情' }, MOODS.map(function (m) {
      var on = (mood || saved) === m[0];
      return h('button', { class: 'btn' + (on ? ' on' : ''), type: 'button', 'aria-pressed': String(on), onclick: function () { d.mood = { date: L0.date, n: m[0] }; if (alreadyDone) { saveMood(task, L0.date, m[0]); toast('心情記下了'); } render(); } }, m[1], h('small', null, m[2]));
    }));
    var counter = h('div', { class: 'dcount' });
    var submit = h('button', { class: 'btn primary grow', type: 'submit', disabled: true }, '寫進日記');
    function refreshCount() {
      var n = diaryChars(d.diary), ok = n >= DIARY_MIN_CHARS;
      counter.className = 'dcount' + (ok ? ' ok' : '');
      counter.textContent = ok ? '✓ ' + n + ' 字，夠了' + (alreadyDone ? '（這天已打勾）' : '，寫進去就會打勾') : n + ' / ' + DIARY_MIN_CHARS + ' 字，再 ' + (DIARY_MIN_CHARS - n) + ' 字就算完成';
      submit.disabled = L0.busy || !ok;
      submit.textContent = L0.busy ? '寫入中…' : ok ? '寫進日記' : '再 ' + (DIARY_MIN_CHARS - n) + ' 字';
    }
    refreshCount();
    var form = h('form', { class: 'card', onsubmit: function (ev) {
      ev.preventDefault();
      if (diaryChars(d.diary) < DIARY_MIN_CHARS) { toast('至少 ' + DIARY_MIN_CHARS + ' 個字才算寫日記'); return; }
      ledgerSend('diary', 'ledgerDiary', { date: L0.date, text: d.diary + (mood ? '\n今天心情：' + moodLabel(mood) : '') }, function (r) {
        d.diary = ''; d.mood = null; L0.preview = null;
        tickByName(/日記/, L0.date, moodNote(mood));
        toast('已接在 ' + r.cell + ' 後面，日記打勾了');
      });
    } },
      h('label', { class: 'f', for: 'd-text' }, dayLabel(L0.date) + '發生了什麼？至少 ' + DIARY_MIN_CHARS + ' 個字（會接在 Year at a Glance 當天格子後面）'),
      h('textarea', { id: 'd-text', rows: '8', oninput: function (ev) { d.diary = ev.target.value; refreshCount(); } }, d.diary),
      counter,
      h('div', { class: 'f', style: 'margin-top:10px' }, '今天心情（選填，點一下）'), moodRow,
      preview,
      h('div', { class: 'row', style: 'margin-top:12px' },
        submit,
        h('button', { class: 'btn', type: 'button', onclick: function () {
          api('ledgerDiaryRead', { date: L0.date }).then(function (res) { L0.preview = { date: L0.date, text: res.result.text }; render(); })
            .catch(function (e) { toast(e.network ? '需要網路' : e.message); });
        } }, '看當天已寫的')));
    var nodes = [];
    var sc = diaryStatsCard();
    if (sc) nodes.push(sc);
    nodes.push(form);
    if (task && !alreadyDone) {
      nodes.push(h('div', { class: 'row', style: 'margin-top:8px' }, h('button', { class: 'btn small', type: 'button', onclick: function () {
        if (window.confirm(dayLabel(L0.date) + '的日記已經寫在別的地方（例如直接在 Year at a Glance）？這樣只會打勾，不會檢查字數。')) { checkTask(task, L0.date, '標準', ''); toast('已打勾'); render(); }
      } }, '已在別處寫好，直接打勾')));
    }
    return h('div', null, nodes);
  }

  // 還沒寫進收支表的才有刪除按鈕。remove：從畫面上拿掉
  function deleteButton(id, label, remove) {
    return h('button', { class: 'btn small', type: 'button', 'aria-label': '刪除 ' + label, onclick: function () { deleteEntry(id, label, remove); } }, '刪除');
  }
  function deleteEntry(id, label, remove) {
    if (!confirm('刪除「' + label + '」？')) return;
    api('ledgerDelete', { id: id }).then(function () {
      remove();
      toast('已刪除'); render();
    }).catch(function (err) { toast(err.network ? '需要網路才能刪除' : err.message); if (!err.network) loadLedger(); });
  }

  function ledgerDayList(L0, lg) {
    var date = L0.date, ex = (lg.expenses || []).filter(function (e) { return e.date === date; });
    var day = (lg.meals || []).filter(function (r) { return r.date === date; })[0], ate = [];
    if (day) MEAL_NAMES.forEach(function (m) { mealEntries(day.meals[m]).forEach(function (x) { ate.push({ meal: m, x: x }); }); });
    var nodes = [h('h2', null, dateTitle(date) + ' 已記')];
    var spent = 0;
    ex.forEach(function (e) { if (e.type === '支出') spent += e.amount; });
    if (!ex.length && !ate.length) nodes.push(h('p', { class: 'muted' }, '這天還沒有用手機記錄。（直接打在 Excel 的不會出現在這裡）'));
    if (ex.length) {
      nodes.push(h('div', { class: 'card' },
        ex.map(function (e) {
          return h('div', { class: 'row', style: 'margin:6px 0' }, h('div', { class: 'grow' }, (e.type === '收入' ? '＋ ' : '') + (e.desc || e.category), h('div', { class: 'muted' }, e.category + (e.sub ? '・' + e.sub : '') + '・' + (e.account || e.method) + (e.note ? '・' + e.note : '') + ' ', savedChip(e.done))), h('b', null, String(e.amount)),
            !e.done && e.id ? deleteButton(e.id, (e.desc || e.category) + ' ' + e.amount, function () { lg.expenses = lg.expenses.filter(function (x) { return x.id !== e.id; }); }) : null);
        }),
        h('div', { class: 'muted' }, '支出合計 ' + spent)));
    }
    if (ex.some(function (e) { return !e.done; }) || ate.some(function (a) { return !a.x.done; })) {
      nodes.push(h('p', { class: 'muted' }, '「待寫入」會在電腦開著、收支表沒開啟時自動寫入，約 10 分鐘一次。'));
    }
    if (ate.length) {
      nodes.push(h('div', { class: 'card' }, ate.map(function (a) {
        var x = a.x, text = x.content === '0' ? '沒吃' : x.content || '—';
        return h('div', { class: 'row', style: 'margin:6px 0' }, h('b', null, a.meal), h('div', { class: 'grow' }, text, ' ', savedChip(x.done)), x.amount ? h('span', null, String(x.amount)) : null,
          !x.done && x.id ? deleteButton(x.id, a.meal + ' ' + text + (x.amount ? ' ' + x.amount : ''), function () {
            day.meals[a.meal] = mealView(mealEntries(day.meals[a.meal]).filter(function (y) { return y.id !== x.id; }));
          }) : null);
      })));
    }
    return nodes;
  }

  function renderLedger() {
    var L0 = ledgerState(), lg = state.data.ledger, nodes = [h('h1', null, '記錄')];
    if (!lg) {
      nodes.push(h('p', { class: 'muted' }, '載入中…'));
      if (!state.ledgerTried) { state.ledgerTried = true; loadLedger(); }
      return nodes;
    }
    if (!lg.enabled) {
      nodes.push(h('div', { class: 'card' }, h('div', { class: 'name' }, '還沒設定記帳資料庫'),
        h('div', { class: 'muted' }, (lg.error ? lg.error + '。' : '') + '到 Apps Script 編輯器執行 setupLedger（只要一次），再回來按「立即同步」。'),
        h('button', { class: 'btn small', style: 'margin-top:8px', onclick: function () { state.ledgerTried = false; state.data.ledger = null; goTab('ledger'); } }, '重新檢查')));
      return nodes;
    }
    nodes.push(h('div', { class: 'seg' }, [['expense', '記帳'], ['meal', '餐費'], ['diary', '日記'], ['budget', '預算']].map(function (p) {
      return h('button', { class: 'btn' + (L0.pane === p[0] ? ' on' : ''), 'aria-pressed': String(L0.pane === p[0]), onclick: function () { L0.pane = p[0]; render(); } }, p[1]);
    })));
    if (L0.pane === 'budget') {
      budgetPane().forEach(function (n) { nodes.push(n); });
      return nodes;
    }
    nodes.push(dayChips(L0));
    nodes.push(L0.pane === 'expense' ? expenseForm(L0, lg) : L0.pane === 'meal' ? mealForm(L0, lg) : diaryForm(L0, lg));
    if (L0.pane !== 'diary') ledgerDayList(L0, lg).forEach(function (n) { nodes.push(n); });
    return nodes;
  }

  // ---- 預算 (this month's spending against the monthly budget; the 80% / 100% alerts still come from the old project) ----

  function loadBudget(force) {
    if (!state.cfg || state.budgetLoading) return;
    state.budgetLoading = true; state.budgetError = '';
    api('budgetSummary', { force: !!force }).then(function (res) { state.budget = res.budget; })
      .catch(function (e) { state.budgetError = e.network ? '需要網路才能看預算' : e.message; })
      .then(function () { state.budgetLoading = false; if (state.tab === 'ledger') render(); });
  }

  function money(n) { return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }

  function budgetPane() {
    var nodes = [];
    if (!state.budget) {
      if (!state.budgetLoading && !state.budgetError) loadBudget(false);
      nodes.push(h('p', { class: 'muted' }, state.budgetError || '讀取中…（第一次要幾秒）'));
      if (state.budgetError) nodes.push(h('button', { class: 'btn small', onclick: function () { state.budgetError = ''; render(); } }, '重試'));
      return nodes;
    }
    var b = state.budget;
    nodes.push(h('h2', null, b.ym + ' 預算'));
    (b.warnings || []).forEach(function (w) { nodes.push(h('div', { class: 'alert' }, w)); });
    if (!b.usage.length && !(b.warnings || []).length) nodes.push(h('p', { class: 'muted' }, '目前沒有可監控的類別。'));
    b.usage.forEach(function (u) {
      nodes.push(h('div', { class: 'card' },
        h('div', { class: 'row' }, h('b', { class: 'grow' }, u.cat), h('span', null, money(u.spent) + ' / ' + money(u.budget) + '　' + u.pct + '%')),
        h('div', { class: 'bar', style: 'margin-top:6px' }, h('i', { class: u.pct >= 100 ? 'over' : u.pct >= 80 ? 'warn' : '', style: 'width:' + Math.min(u.pct, 100) + '%' })),
        h('div', { class: 'muted' }, '預算' + u.source)));
    });
    nodes.push(h('div', { class: 'muted' }, (b.source && b.source.mirrored ? '鏡像更新 ' + b.source.mirrored + '，另含收件匣 ' + b.source.inboxCount + ' 筆' : '') + (b.at ? '・' + b.at + ' 讀取' : '')));
    nodes.push(h('button', { class: 'btn small', style: 'margin-top:8px', onclick: function () { state.budget = null; loadBudget(true); render(); } }, '重新整理'));
    return nodes;
  }

  // ---- 訓練頁: the merged plan ----

  function weekLoadCard(plan) {
    var l = plan.load;
    function hm(min) { return min >= 60 ? Math.floor(min / 60) + ' 小時' + (min % 60 ? ' ' + (min % 60) + ' 分' : '') : min + ' 分'; }
    function part(done, min, std, all, unit) {
      return Math.round(done * 10) / 10 + unit + (min === std ? '／目標 ' + min + unit : '／最低 ' + min + unit + '・標準 ' + std + unit) + (all > std ? '・全做 ' + all + unit : '');
    }
    return h('div', { class: 'card' },
      h('div', { class: 'name' }, '這週做到哪'),
      h('div', null, '有氧 ', part(l.cardio.done, l.cardio.min, l.cardio.std, l.cardio.all, ' 分')),
      h('div', null, '力量 ', part(l.strength.done, l.strength.min, l.strength.std, l.strength.all, ' 次')),
      h('div', { class: 'muted' }, '只是讓你知道這週還差多少' + (plan.cycle ? '' : '，忙的週做到最低就夠') + '。選「疲勞」，卡片會給輕鬆版。'));
  }

  function homeStrengthNodes(item, date, st) {
    var moves = placeMoves(item.day), sw = placeSwitch();
    var logged = dget('strength').filter(function (r) { return r.date === date; });
    var done = dget('strengthMoves').some(function (m) { return m.active && m.day === item.day && logged.some(function (r) { return r.move === m.name; }); });
    var variant = trainVariant(item, st), future = date > today(), gymTick = trainOn(item.id, date);
    var nodes = [h('div', { class: 'card item train' + (done || gymTick ? ' done' : '') },
      h('div', { class: 'name' }, h('span', { class: 'ico', 'aria-hidden': 'true' }, item.icon), item.title),
      h('div', null, h('span', { class: 'chip on' }, '本週重點'), h('span', { class: 'chip' }, item.time), h('span', { class: 'muted' }, '約 ' + item.minutes + ' 分'),
        done ? h('span', { class: 'chip on' }, '✓ 已記錄') : item.status === 'done' ? h('span', { class: 'chip on' }, '✓ 已抵') : null),
      item.status === 'done' && item.credit ? h('div', { class: 'muted credit' }, item.credit) : null,
      movedNote(item),
      variant ? h('div', { class: 'variant' }, h('b', null, variant.label + '：'), variant.text) : null,
      h('ul', null, item.detail.map(function (x) { return h('li', null, x); })),
      future ? null : h('div', { class: 'row', style: 'margin-top:8px' },
        gymTick ? h('span', { class: 'chip on grow' }, '✓ 已記一次' + (gymTick.minutes ? ' ' + gymTick.minutes + ' 分' : '')) : null,
        h('button', { class: 'btn small' + (gymTick || done ? '' : ' primary'), type: 'button', onclick: function () {
          state.modal = { type: 'train', task: Object.assign({}, item, { title: item.title.replace('（健身房／居家）', '（在健身房）'), minutes: 60, planned: 60, gym: true }), date: date }; renderModal();
        } }, gymTick ? '編輯紀錄' : '在健身房做了')))];
    if (sw) nodes.push(sw);
    if (!moves.length) {
      nodes.push(h('div', { class: 'card muted' }, '還沒有動作清單。到 Apps Script 執行 migrateV10，或在試算表「力量動作」填寫。'));
      return nodes;
    }
    if (future) return nodes;
    var past = dget('strength').filter(function (r) { return r.date < date; });
    moves.forEach(function (m) { nodes.push(strengthRow(m, date, past)); });
    var others = placeMoves(item.day === 'A' ? 'B' : 'A');
    if (others.length) {
      var box = h('details', { class: 'card', open: !!state.otherMovesOpen || others.some(function (m) { return logged.some(function (r) { return r.move === m.name; }); }) },
        h('summary', null, '今天也做了別的動作（' + (item.day === 'A' ? 'B' : 'A') + ' 日清單）'), others.map(function (m) { return strengthRow(m, date, past); }));
      box.addEventListener('toggle', function () { state.otherMovesOpen = box.open; });
      nodes.push(box);
    }
    return nodes;
  }

  // Any day can take one more strength session: a collapsed card with the A / B switch.
  function extraStrengthCard(date) {
    state.strengthDay = state.strengthDay || {};
    var moves = dget('strengthMoves').filter(function (m) { return m.active && (m.place || '居家') === strengthPlace(); });
    if (!moves.length) return null;
    var day = state.strengthDay[date] || strengthDayOn(date), past = dget('strength').filter(function (r) { return r.date < date; });
    var box = h('details', { class: 'card', open: !!state.extraStrengthOpen },
      h('summary', null, '多練一次力量（選填）'),
      h('div', { class: 'seg' }, ['A', 'B'].map(function (d) {
        return h('button', { class: 'btn' + (day === d ? ' on' : ''), type: 'button', 'aria-pressed': String(day === d), onclick: function () { state.strengthDay[date] = d; state.extraStrengthOpen = true; render(); } }, d + ' 日');
      })),
      moves.filter(function (m) { return m.day === day; }).map(function (m) { return strengthRow(m, date, past); }));
    box.addEventListener('toggle', function () { state.extraStrengthOpen = box.open; });
    return box;
  }

  function trainNodes(item, date, st) {
    return item.kind === 'strength-home' ? homeStrengthNodes(item, date, st) : [trainCard(item, date, st)];
  }

  // ---- 成就 tab ----

  function redeemModal() {
    var g = game(), rewards = dget('rewards').filter(function (r) { return r.active && r.cost > 0; });
    var list = rewards.length ? rewards.map(function (r) {
      var can = g.coins.balance >= r.cost;
      return h('div', { class: 'row', style: 'margin:8px 0' },
        h('div', { class: 'grow' }, h('div', { class: 'name' }, (r.type === '免責券' ? '🎫 ' : '') + r.name), h('div', { class: 'muted' }, '⭐ ' + r.cost + (r.note ? '・' + r.note : ''))),
        h('button', { class: 'btn small' + (can ? ' primary' : ''), disabled: !can, onclick: function () {
          if (!confirm('用 ' + r.cost + ' 星幣兌換「' + r.name + '」？')) return;
          api('redeem', { rewardId: r.id }).then(function (res) { toast(res.result.type === '免責券' ? '已兌換免責券，到「今日」頁用掉' : '已兌換「' + res.result.name + '」，犒賞自己吧'); closeModal(); return refresh(); })
            .catch(function (e) { toast(e.network ? '兌換需要網路' : e.message); });
        } }, can ? '兌換' : '星幣不夠'));
    }) : [h('p', { class: 'muted' }, '還沒有可兌換的獎勵。到試算表「獎勵」分頁填寫名稱和星幣數，並把「啟用」改成 TRUE。')];
    return modalShell('兌換獎勵（⭐ ' + coinText(g.coins.balance) + '）', h('div', null,
      h('p', { class: 'muted' }, '獎勵是額外的犒賞，不是許可證：玩樂（電影、遊戲、出去玩）隨時可以做，不需要兌換。'), list, h('div', { class: 'row', style: 'margin-top:12px' }, h('button', { class: 'btn grow', onclick: closeModal }, '關閉'))));
  }

  function monthCalendar(g) {
    var c = ctx(), t0 = today(), first = monthKey(t0) + '-01', lead = weekdayOf(first) - 1, n = g.month.days, cells = [];
    for (var i = 0; i < lead; i++) cells.push(h('i', { class: 'empty' }));
    for (var d = 1; d <= n; d++) {
      var date = monthKey(t0) + '-' + pad2_(d), st = dayStats(c.tasks, date, c.idx, c.leave), cls = 'day';
      var q = !st.leave && st.due > 0 && st.rate >= OVERALL_THRESHOLD;
      if (date > t0) cls += ' future'; else if (st.leave) cls += ' leave'; else if (q) cls += ' stamp'; else if (st.due > 0 && date < t0) cls += ' miss';
      if (date === t0) cls += ' now';
      cells.push(h('i', { class: cls, title: date }, q ? '✓' : String(d)));
    }
    var heads = WEEKDAY_NAMES.map(function (w) { return h('b', null, w); });
    var qd = g.month.qualified;
    function ms(target, coins, label) { return h('div', { class: 'muted' }, (qd >= target ? '✅ ' : '▫️ ') + label + '：' + (qd >= target ? '已達成' : '還差 ' + (target - qd) + ' 天') + '（+' + coins + ' 星幣）'); }
    return h('div', { class: 'card' },
      h('div', { class: 'cal' }, heads, cells),
      h('div', { class: 'bar', style: 'margin:10px 0' }, h('i', { style: 'width:' + Math.min(100, Math.round(qd / g.month.days * 100)) + '%' })),
      h('div', null, '本月達標 ', h('b', null, qd), ' 天（請假 ' + g.month.leave + ' 天）'),
      ms(10, 10, '10 天'), ms(20, 20 + 5, '20 天'), h('div', { class: 'muted' }, '整月每天都達標（請假日除外）：+50 星幣'));
  }

  // One small calendar per fixed habit for this month: which days were done, which were missed, plus the milestone it has reached.
  function habitMonthCards() {
    var c = ctx(), t0 = today(), ym = monthKey(t0), first = ym + '-01', lead = weekdayOf(first) - 1, n = daysInMonth_(ym);
    var tasks = c.tasks.filter(function (t) { return t.active && !isAccumFreq(t.freq); });
    if (!tasks.length) return [h('p', { class: 'muted' }, '還沒有固定習慣。')];
    return tasks.map(function (t) {
      var cells = [], done = 0, due = 0, i, d;
      for (i = 0; i < lead; i++) cells.push(h('i', { class: 'empty' }));
      for (d = 1; d <= n; d++) {
        var date = ym + '-' + pad2_(d), ok = isDone(t, date, c.idx), sch = isScheduled(t, date) && !c.leave[date], cls = '';
        if (ok) { cls = 'stamp'; done++; due++; }
        else if (date > t0) cls = 'future';
        else if (c.leave[date]) cls = 'leave';
        else if (sch) { cls = 'miss'; due++; }
        else cls = 'rest';
        if (date === t0) cls += ' now';
        cells.push(h('i', { class: cls, title: date }, ok ? '✓' : String(d)));
      }
      var total = doneCountOf(t), ms = milestoneOf(total);
      state.habitOpen = state.habitOpen || {};
      var card = h('details', { class: 'card habit ' + dimCls(t.dim), open: !!state.habitOpen[t.id] },
        h('summary', { class: 'row' }, h('div', { class: 'grow' }, nameLine(t)), h('span', { class: 'muted' }, (ms.got ? ms.got + ' ' : '') + (due ? Math.round(done / due * 100) + '%・' + done + '/' + due : '—'))),
        h('div', { class: 'cal mini' }, cells),
        h('div', { class: 'muted' }, '累計 ' + total + ' 次' + (ms.next ? '・再 ' + (ms.next - total) + ' 次到 ' + ms.next : '・已到 100 次')));
      card.addEventListener('toggle', function () { state.habitOpen[t.id] = card.open; });
      return card;
    });
  }

  function skillCard(s, g) {
    var k = g.skills[s], span = k.nextAt - k.levelStart, done = k.sp - k.levelStart;
    return h('div', { class: 'card skill frame-' + (k.frame || 'none') },
      h('div', { class: 'row' },
        h('div', { class: 'grow' }, h('div', { class: 'name' }, s + '　Lv' + k.level), h('div', { class: 'muted' }, k.tier + '・' + k.title)),
        k.gain > 0 ? h('span', { class: 'chip on' }, '今天 +' + fmtPts(k.gain)) : null),
      h('div', { class: 'bar', style: 'margin-top:8px' }, h('i', { style: 'width:' + Math.round(Math.min(1, done / span) * 100) + '%' })),
      h('div', { class: 'muted' }, '再 ' + fmtPts(Math.round(k.toNext * 10) / 10) + ' 點升 Lv' + (k.level + 1) + '（累積 ' + fmtPts(k.sp) + ' 點）'));
  }

  function badgeWall(g) {
    var cats = [], by = {};
    g.achievements.forEach(function (a) { if (!by[a.cat]) { by[a.cat] = []; cats.push(a.cat); } by[a.cat].push(a); });
    var got = g.achievements.filter(function (a) { return a.unlocked; }).length;
    var nodes = [h('h2', null, '成就（' + got + '/' + g.achievements.length + '）')];
    cats.forEach(function (cat) {
      nodes.push(h('div', { class: 'muted', style: 'margin:8px 0 4px' }, cat));
      nodes.push(h('div', { class: 'badges' }, by[cat].map(function (a) {
        var hide = a.hidden && !a.unlocked;
        return h('div', { class: 'badge' + (a.unlocked ? ' on' : '') },
          h('div', { class: 'bname' }, a.unlocked ? '🏅 ' + a.name : hide ? '？？？' : '🔒 ' + a.name),
          h('div', { class: 'muted' }, hide ? '隱藏成就' : a.desc),
          a.unlocked ? h('div', { class: 'muted' }, a.date.slice(5) + (a.coins ? '・+' + a.coins + '⭐' : '')) : null);
      })));
    });
    return nodes;
  }

  function renderGame() {
    var g = game(), t0 = today();
    var nodes = [
      h('h1', null, '成就'),
      h('div', { class: 'card coinbox' },
        h('div', { class: 'muted' }, '總等級 ' + g.totalLevel + '／100「' + g.totalTitle + '」・目前連續 ' + g.streak.current + ' 天（最長 ' + g.streak.best + '）・完美日 ' + g.perfectCount + ' 次'),
        h('div', { class: 'muted', style: 'margin-top:6px' }, '星幣、免責券與兌換在「更多 → 星幣與兌換」。'))
    ];
    nodes.push(h('h2', null, '技能'));
    SKILLS.forEach(function (s) { nodes.push(skillCard(s, g)); });
    nodes.push(h('h2', null, '本月打卡'));
    nodes.push(monthCalendar(g));
    var habitSec = h('details', { class: 'habitsec', open: !!state.habitSecOpen },
      h('summary', null, '各習慣本月（點開看每個習慣的小日曆）'),
      habitMonthCards());
    habitSec.addEventListener('toggle', function () { state.habitSecOpen = habitSec.open; });
    nodes.push(habitSec);
    if (g.clean.length) {
      nodes.push(h('h2', null, '乾淨天數'));
      nodes.push(h('div', { class: 'card' }, g.clean.map(function (c) {
        var next = c.streak < 7 ? 7 : c.streak < 14 ? 14 : c.streak < 30 ? 30 : 0;
        return h('div', { style: 'margin:6px 0' }, h('span', { class: 'ico', 'aria-hidden': 'true' }, c.icon || '•'), c.name + '　連續 ', h('b', null, c.streak), ' 天（最長 ' + c.best + '）',
          next ? h('span', { class: 'muted' }, '・再 ' + (next - c.streak) + ' 天到 ' + next + ' 天') : null);
      }), h('div', { class: 'muted' }, '依飲食紀錄計算：當天至少記兩餐、而且都沒有這項，才算乾淨的一天；熬夜看就寢打勾（1 點前入睡）。沒記錄的日子不算、也不會中斷。')));
    }
    badgeWall(g).forEach(function (n) { nodes.push(n); });
    return nodes;
  }

  // 星幣與兌換 (moved here from 成就 on 2026-11-16: nothing had been redeemed in four weeks, so it no longer takes room on the 成就 page)
  // ---- 冒險地圖 ----

  var ROADMAP_GOALS = { '體能': '山頂', '健康': '泉水', '財商': '城門', '學習': '塔頂', '關係': '湖心' };
  var ROADMAP_GOALS2 = { '體能': '熔岩核心', '健康': '發光泉眼', '財商': '王宮金庫', '學習': '巨大星盤', '關係': '集會大廳' };

  function loadMapCfg() {
    if (state.mapLoading || state.mapLoaded) return;
    state.mapLoading = true;
    RoadmapView.load().then(function (cfg) {
      state.mapCfg = cfg; state.mapLoaded = true; state.mapLoading = false;
      if (state.tab === 'map') render();
    });
  }

  function skillPos(sk, ch) { return { pos: roadmapPosCh(sk, ch), prev: roadmapPrevPosCh(sk, ch) }; }

  function renderMap() {
    var g = game();
    loadMapCfg();
    var cfg = state.mapCfg;
    var nodes = [h('h1', null, '冒險地圖・總等級 ' + g.totalLevel)];
    var s = state.mapRegion;
    // 預覽：假裝所有技能都到某等級，只看地圖長怎樣；只存在這一次開啟 App 的記憶體，不寫進任何資料
    var pvLv = state.mapPreview || 0, skills = g.skills;
    if (pvLv) {
      skills = {};
      SKILLS.forEach(function (n) {
        var pv = roadmapPreviewSkill(g.skills[n], pvLv);
        pv.title = skillTitle(n, pvLv); pv.toNext = pv.nextAt - pv.sp;
        skills[n] = pv;
      });
      nodes.push(h('div', { class: 'card' }, h('div', { class: 'muted' }, '🔍 預覽模式：假裝所有技能都是 Lv' + pvLv + '，只是看效果，不影響你的真實等級與紀錄。重新開啟 App 也會自動回到正常。'),
        h('button', { class: 'btn small', style: 'margin-top:8px', onclick: function () { state.mapPreview = 0; render(); } }, '關閉預覽')));
    }
    if (!s || !skills[s]) {
      var box = h('div');
      box.innerHTML = RoadmapView.worldHtml(cfg, skills);
      Array.prototype.forEach.call(box.querySelectorAll('.rm-entry'), function (b) {
        b.addEventListener('click', function () { state.mapRegion = b.getAttribute('data-skill'); render(); window.scrollTo(0, 0); });
      });
      nodes.push(box, h('p', { class: 'muted' }, '點一個區域，看你在路上走到哪。每天打卡的技能點會讓旅人往前一小段。'));
      nodes.push(h('div', { class: 'row', style: 'flex-wrap:wrap' }, h('span', { class: 'muted' }, '🔍 預覽到頂之後的樣子：'),
        [25, 40, 45].map(function (n) { return h('button', { class: 'btn small' + (pvLv === n ? ' primary' : ''), type: 'button', onclick: function () { state.mapPreview = n; render(); } }, 'Lv' + n); })));
      return nodes;
    }
    var sk = skills[s], hasCh2 = !!(cfg && cfg[s] && cfg[s].ch2);
    // 縮放、彈窗狀態跨重畫保存；換區域就重來。chapter 沒選過就依等級（Lv20 以上看第二章，且第二章的圖要已經有）
    if (!state.mapView || state.mapView.skill !== s) state.mapView = { skill: s, zoom: 1, tip: null, chapter: 0 };
    var ch = hasCh2 ? (state.mapView.chapter || roadmapDefaultChapter(sk)) : 1, p = skillPos(sk, ch);
    nodes.push(h('button', { class: 'btn small', onclick: function () { navBack('map', ''); } }, '‹ 世界地圖'));
    if (hasCh2) {
      nodes.push(h('div', { class: 'seg' }, [1, 2].map(function (n) {
        var locked = n === 2 && sk.level < 20;
        return h('button', { class: 'btn' + (ch === n ? ' on' : ''), type: 'button', 'aria-pressed': String(ch === n), disabled: locked,
          onclick: function () { state.mapView = { skill: s, zoom: 1, tip: null, chapter: n }; render(); } }, (locked ? '🔒 ' : '') + (n === 1 ? '第一章' : '第二章'));
      })));
    }
    var left = fmtPts(sk.toNext) + ' 點', today_ = fmtPts(sk.gain), line;
    if (ch === 2) line = sk.level < 20 ? '第二章到 Lv20 解鎖' : sk.level < 40 ? '還差 ' + left + '升級・今天 +' + today_ : '第二章已通關，霧全散了。' + (sk.level > 40 ? '精通 ★' + (sk.level - 40) + '，' : '') + '還差 ' + left + '再升一級・今天 +' + today_;
    else line = sk.level >= 20 ? '第一章已通關，霧全散了。' : '還差 ' + left + '升級・今天 +' + today_;
    nodes.push(h('div', { class: 'card' }, h('div', { class: 'name' }, s + ' Lv' + sk.level + '「' + sk.title + '」'), h('div', { class: 'muted' }, line)));
    var seenKey = ch === 2 ? s + '|2' : s;
    var seenAll = LS.get('habit.mapSeen', {}) || {}, seen = seenAll[seenKey] || null;
    var svgBox = h('div');
    if (state.mapMount) state.mapMount.destroy();
    state.mapMount = RoadmapView.mountRegion(svgBox, {
      cfg: cfg, skill: s, chapter: ch, sk: sk, pos: p.pos, prev: p.prev, view: state.mapView, seen: pvLv ? null : seen, anim: PREFS.anim, debug: /mapdebug/.test(location.search),
      onSeen: pvLv ? null : function () { seenAll[seenKey] = { pos: p.pos, level: sk.level }; LS.set('habit.mapSeen', seenAll); }
    });
    nodes.push(svgBox);
    return nodes;
  }

  // 今日頁底部的小卡：今天增加最多的技能往前走了一小段；沒有進度就不出現
  function roadmapTodayCard() {
    if (!state.data || !state.cfg || state.date !== today()) return null;
    var pick = roadmapPickToday(game().skills);
    if (!pick) return null;
    var goal = (pick.ch === 2 && ROADMAP_GOALS2[pick.skill]) || ROADMAP_GOALS[pick.skill] || '前方';
    return h('button', { class: 'card rm-card', onclick: function () { state.mapRegion = pick.skill; state.mapView = null; goTab('map'); } },
      h('div', { class: 'name' }, '🗺 ' + roadmapCaption(pick.skill, fmtPts(pick.gain), goal)),
      h('div', { class: 'rm-bar' }, h('u', { style: 'width:' + Math.round(pick.pos / pick.max * 100) + '%' })));
  }

  function renderRewards() {
    var g = game(), t0 = today();
    var nodes = [
      h('h1', null, '星幣與兌換'),
      h('div', { class: 'card coinbox' },
        h('div', { class: 'row' },
          h('div', { class: 'grow' }, h('div', { class: 'big' }, '⭐ ', h('b', null, coinText(g.coins.balance))), h('div', { class: 'muted' }, '累計賺到 ' + g.coins.earned + '，已兌換 ' + g.coins.spent + (g.coins.drinks ? '，含糖飲料 ' + g.coins.drinks : ''))),
          h('button', { class: 'btn primary', onclick: function () { state.modal = { type: 'redeem', task: { id: 'redeem' }, date: t0 }; renderModal(); } }, '兌換獎勵')),
        h('div', { class: 'muted', style: 'margin-top:8px' }, '🎫 免責券 ' + g.tickets + ' 張（到「今日」頁，在要抵免的必做任務旁按 🎫）'))
    ];
    nodes.push(playCard(g));
    var reds = dget('redemptions').slice().reverse();
    nodes.push(h('h2', null, '兌換紀錄'));
    if (!reds.length) nodes.push(h('p', { class: 'muted' }, '還沒有兌換過。'));
    reds.slice(0, 10).forEach(function (r) {
      nodes.push(h('div', { class: 'card row' }, h('div', { class: 'grow' }, h('div', { class: 'name' }, (r.type === '免責券' ? '🎫 ' : '') + r.name), h('div', { class: 'muted' }, r.date + '・⭐ ' + r.cost)),
        r.date === t0 ? h('button', { class: 'btn small danger', onclick: function () {
          if (!confirm('撤銷這筆兌換？')) return;
          api('undoRedeem', { ts: r.ts }).then(refresh).catch(function (e) { toast(e.network ? '需要網路' : e.message); });
        } }, '撤銷') : null));
    });
    return nodes;
  }

  // ---- 夢想: read-only view of the 「50夢想」 sheet; statuses are edited in the sheet ----

  function loadDreams() {
    if (!state.cfg || state.dreamsLoading) return;
    state.dreamsLoading = true; state.dreamsError = '';
    api('dreams').then(function (res) {
      state.dreams = res.dreams;
      LS.set('habit.dreams', res.dreams);
    }).catch(function (e) {
      if (!e.network) state.dreamsError = e.message;
    }).then(function () { state.dreamsLoading = false; if (state.tab === 'dreams') render(); });
  }

  function dreamRow(it) {
    var done = it.status === '已達成';
    var chip = done ? h('span', { class: 'chip on' }, '✓ 已達成' + (it.doneYear ? ' ' + it.doneYear : ''))
      : it.status === '已排定' ? h('span', { class: 'chip' }, '預計 ' + (it.targetYear || '已排定'))
      : it.status === '進行中' ? h('span', { class: 'chip on' }, '進行中') : null;
    var pct = it.progress == null ? null : Math.round(it.progress * 100);
    return h('div', { class: 'dream' + (done ? ' done' : ''), style: 'margin:8px 0' },
      h('div', null, h('span', { class: 'muted' }, it.id + '　'), it.name, chip ? h('span', null, ' ', chip) : null),
      pct != null && !done ? h('div', { class: 'row', style: 'align-items:center;gap:8px' }, h('div', { class: 'bar thin grow' }, h('i', { style: 'width:' + pct + '%' })), h('span', { class: 'muted' }, pct + '%')) : null,
      it.next ? h('div', { class: 'muted' }, '下一步：' + it.next) : null);
  }

  function renderDreams() {
    var D = state.dreams;
    var nodes = [h('h1', null, '夢想')];
    if (!D) {
      nodes.push(h('p', { class: 'muted' }, state.dreamsError ? '讀不到夢想清單：' + state.dreamsError : '載入中…（第一次需要網路）'));
      return nodes;
    }
    var pctAll = D.total ? Math.round(D.done / D.total * 100) : 0;
    nodes.push(h('div', { class: 'card' },
      h('div', { class: 'big' }, h('b', null, D.done), ' / ' + D.total + ' 已達成'),
      h('div', { class: 'bar', style: 'margin:8px 0' }, h('i', { style: 'width:' + pctAll + '%' })),
      D.coverage != null ? h('div', { class: 'muted' }, '被動收入覆蓋率 ' + Math.round(D.coverage * 100) + '%（近 13 個月被動收入 ÷ 支出，100% 表示能支應支出）') : null));
    D.axes.forEach(function (a) {
      nodes.push(h('h2', null, a.name + '　' + a.done + '/' + a.total));
      nodes.push(h('div', { class: 'card' }, D.items.filter(function (it) { return it.axis === a.name; }).map(dreamRow)));
    });
    nodes.push(h('div', { class: 'row' }, h('p', { class: 'muted grow' }, '狀態、年份、下一步要到「50夢想」試算表改，這裡只讀。更新於 ' + (D.updated || '')),
      h('button', { class: 'btn small', disabled: !!state.dreamsLoading, onclick: loadDreams }, state.dreamsLoading ? '更新中…' : '重新整理')));
    return nodes;
  }

  // ---- tasks ----

  function blankTask() {
    return { id: '', name: '', icon: '', skill: '', dim: '健康', freq: 'daily', param: '', slot: '不限', remind: true, active: true, link: '', cls: '必做', tierUp: '', tierDown: '', options: [] };
  }

  function saveTaskForm(form, original) {
    var f = form.elements;
    var freq = f.freq.value, param = '';
    if (freq === 'weekdays') param = Array.prototype.filter.call(form.querySelectorAll('input[name=wd]'), function (x) { return x.checked; }).map(function (x) { return x.value; }).join(',');
    if (isAccumFreq(freq)) param = f.n.value;
    var task = {
      id: original.id, name: f.name.value, icon: f.icon.value.trim(), skill: f.skill.value, dim: f.dim.value, cls: f.cls.value, freq: freq, param: param, slot: f.slot.value,
      remind: f.remind.checked, active: f.active.checked, link: f.link.value,
      tierUp: isAccumFreq(freq) ? '' : f.tierUp.value, tierDown: isAccumFreq(freq) ? '' : f.tierDown.value,
      options: isAccumFreq(freq) ? '' : f.options.value
    };
    var coreNow = coreIdsFrom(state.data.settings), wantCore = !!(original.id && f.core && f.core.checked), isCore = coreNow.indexOf(original.id) >= 0;
    var cues = cuesOf(), oldCue = cues[original.id] || '', newCue = original.id && f.cue ? f.cue.value.trim().slice(0, 20) : '';
    state.busy = true; render();
    api('saveTask', { task: task }).then(function () {
      if (original.id && wantCore !== isCore) {
        var next = wantCore ? coreNow.concat([original.id]) : coreNow.filter(function (x) { return x !== original.id; });
        return api('setSetting', { key: 'coreTasks', value: next.join(',') });
      }
    }).then(function () {
      var vacNow = vacIdsFrom(state.data.settings), wantVac = !!(original.id && f.vcore && f.vcore.checked), isVac = vacNow.indexOf(original.id) >= 0;
      if (original.id && wantVac !== isVac) {
        var nextVac = wantVac ? vacNow.concat([original.id]) : vacNow.filter(function (x) { return x !== original.id; });
        return api('setSetting', { key: 'vacTasks', value: nextVac.join(',') });
      }
    }).then(function () {
      if (original.id && newCue !== oldCue) {
        if (newCue) cues[original.id] = newCue; else delete cues[original.id];
        return api('setSetting', { key: 'taskCues', value: JSON.stringify(cues) });
      }
    }).then(function () { state.editing = null; toast('已儲存'); }).catch(function (e) { toast(e.network ? '需要網路才能修改任務' : e.message); })
      .then(function () { state.busy = false; return refresh(); });
  }

  function renderTaskForm(t) {
    var wds = String(t.param).split(',');
    var form = h('form', { class: 'card', onsubmit: function (ev) { ev.preventDefault(); saveTaskForm(form, t); } },
      h('label', { class: 'f', for: 'f-name' }, '名稱'),
      h('input', { type: 'text', id: 'f-name', name: 'name', value: t.name, required: true, maxlength: '80' }),
      h('label', { class: 'f', for: 'f-icon' }, '圖示（一個表情符號，留空會依名稱自動挑）'),
      h('div', { class: 'row' },
        h('input', { type: 'text', id: 'f-icon', name: 'icon', value: t.icon || '', maxlength: '8', style: 'width:90px;font-size:1.4rem;text-align:center' }),
        h('div', { class: 'icons grow' }, ICON_CHOICES.map(function (ic) {
          return h('button', { class: 'ibtn', type: 'button', 'aria-label': '選用圖示 ' + ic, onclick: function () { form.elements.icon.value = ic; } }, ic);
        }))),
      h('label', { class: 'f', for: 'f-cls' }, '類別（必做計入完成率與連續；加分只記錄）'),
      h('select', { id: 'f-cls', name: 'cls' }, ['必做', '加分'].map(function (k) { return h('option', { value: k, selected: k === t.cls }, k); })),
      h('label', { class: 'f', for: 'f-skill' }, '技能（做這個任務會讓哪個技能成長）'),
      h('select', { id: 'f-skill', name: 'skill' }, [['', '自動（依名稱與維度判斷）']].concat(SKILLS.map(function (k) { return [k, k]; })).concat([['無', '無（不加技能點）']]).map(function (o) {
        return h('option', { value: o[0], selected: o[0] === (t.skill || '') }, o[1]);
      })),
      h('label', { class: 'f', for: 'f-dim' }, '維度'),
      h('select', { id: 'f-dim', name: 'dim' }, DIMS.map(function (d) { return h('option', { value: d, selected: d === t.dim }, d); })),
      h('label', { class: 'f', for: 'f-freq' }, '頻率'),
      h('select', { id: 'f-freq', name: 'freq', onchange: function (ev) { sync(ev.target.value); } },
        Object.keys(FREQ_LABEL).map(function (k) { return h('option', { value: k, selected: k === t.freq }, FREQ_LABEL[k]); })),
      h('div', { id: 'f-days', class: 'days' }, WEEKDAY_NAMES.map(function (n, i) {
        return h('label', null, h('input', { type: 'checkbox', name: 'wd', value: String(i + 1), checked: wds.indexOf(String(i + 1)) >= 0 }), h('span', null, n));
      })),
      h('div', { id: 'f-n' }, h('label', { class: 'f', for: 'f-nn', id: 'f-nl' }, '次數'), h('input', { type: 'number', id: 'f-nn', name: 'n', min: '1', value: isAccumFreq(t.freq) ? t.param : '3' })),
      h('label', { class: 'f', for: 'f-slot' }, '時段（影響午間提醒）'),
      h('select', { id: 'f-slot', name: 'slot' }, SLOT_ORDER.map(function (s) { return h('option', { value: s, selected: s === t.slot }, s); })),
      h('div', { id: 'f-fixed' },
        h('label', { class: 'f', for: 'f-opts' }, '選項（選填，一行一個；有選項時，點勾選會跳出清單讓你勾做了什麼）'),
        h('textarea', { id: 'f-opts', name: 'options', rows: '4' }, (t.options || []).join('\n')),
        h('label', { class: 'f', for: 'f-up' }, '進階版內容（選填，身體好時）'),
        h('input', { type: 'text', id: 'f-up', name: 'tierUp', value: t.tierUp, maxlength: '60' }),
        h('label', { class: 'f', for: 'f-down' }, '最低版內容（選填，不舒服時；做到這樣也不斷）'),
        h('input', { type: 'text', id: 'f-down', name: 'tierDown', value: t.tierDown, maxlength: '60' }),
        h('p', { class: 'muted' }, '選項和進階／最低二選一。')),
      t.id ? h('label', { class: 'f', for: 'f-cue' }, '情境提示（選填，例如「上班路上」「飯後」；會顯示在今日這項下面）') : null,
      t.id ? h('input', { type: 'text', id: 'f-cue', name: 'cue', maxlength: '20', value: cuesOf()[t.id] || '' }) : null,
      h('label', { class: 'f', for: 'f-link' }, '連結（選填，https://）'),
      h('input', { type: 'url', id: 'f-link', name: 'link', value: t.link }),
      t.id ? h('label', { class: 'row f' }, h('input', { type: 'checkbox', name: 'core', checked: coreIdsFrom(state.data.settings).indexOf(t.id) >= 0 }), ' 低能量日（低潮）仍要做（核心任務）') : null,
      t.id ? h('label', { class: 'row f' }, h('input', { type: 'checkbox', name: 'vcore', checked: vacIdsFrom(state.data.settings).indexOf(t.id) >= 0 }), ' 休假日仍要做') : null,
      h('label', { class: 'row f' }, h('input', { type: 'checkbox', name: 'remind', checked: t.remind }), ' 用 Telegram 提醒（只提醒必做）'),
      h('label', { class: 'row f' }, h('input', { type: 'checkbox', name: 'active', checked: t.active }), ' 啟用（取消勾選＝暫停）'),
      h('div', { class: 'row', style: 'margin-top:12px' },
        h('button', { class: 'btn primary grow', type: 'submit', disabled: state.busy }, '儲存'),
        h('button', { class: 'btn', type: 'button', onclick: function () { state.editing = null; render(); } }, '取消')));
    function sync(freq) {
      form.querySelector('#f-days').style.display = freq === 'weekdays' ? '' : 'none';
      form.querySelector('#f-n').style.display = isAccumFreq(freq) ? '' : 'none';
      form.querySelector('#f-nl').textContent = isMinFreq(freq) ? '每' + UNIT[freq] + '目標（分鐘）' : '次數';
      form.querySelector('#f-fixed').style.display = isAccumFreq(freq) ? 'none' : '';
    }
    sync(t.freq);
    return form;
  }

  function freqText(t) {
    if (t.freq === 'weekdays') return '每週' + String(t.param).split(',').map(function (n) { return WEEKDAY_NAMES[n - 1]; }).join('、');
    if (isMinFreq(t.freq)) return '每' + UNIT[t.freq] + ' ' + t.param + ' 分鐘';
    if (isCountFreq(t.freq)) return '每' + UNIT[t.freq] + ' ' + t.param + ' 次';
    return '每天';
  }

  // Reorder on screen at once, then send it through the same queue as check-ins (so it survives a slow or missing connection).
  // The old way waited for the server (moveTask, then a full bootstrap) before anything changed, which on a phone looked like "nothing happens".
  // The list is shown by time slot like the today page (早, 午, 晚, 全天), so ▲▼ move a task past the next task of the SAME slot.
  // Underneath that is the one global 排序 order, so the server is asked to move it one place at a time, as many times as needed.
  function moveTaskLocal(t, dir) {
    var list = state.data.tasks, i = list.indexOf(t), step = dir < 0 ? -1 : 1, j = i + step;
    if (i < 0) return;
    while (j >= 0 && j < list.length && (list[j].slot || '不限') !== (t.slot || '不限')) j += step;
    if (j < 0 || j >= list.length) return;
    list.splice(i, 1);
    list.splice(j, 0, t);
    list.forEach(function (x, k) { x.order = k + 1; });
    for (var n = Math.abs(j - i); n > 0; n--) enqueue('moveTask', { id: t.id, dir: step });
  }

  function renderTasks() {
    if (state.editing) return [h('h1', null, state.editing.id ? '編輯任務' : '新增任務'), renderTaskForm(state.editing)];
    var nodes = [h('div', { class: 'row' }, h('h1', { class: 'grow' }, '任務'), h('button', { class: 'btn primary', onclick: function () { state.editing = blankTask(); render(); } }, '＋ 新增'))];
    SLOT_ORDER.forEach(function (slot) {
      var inSlot = state.data.tasks.filter(function (x) { return (x.slot || '不限') === slot; });
      if (!inSlot.length) return;
      nodes.push(h('h2', null, slot === '不限' ? '全天' : slot));
      inSlot.forEach(function (t, i, all) { nodes.push(taskCard(t, i, all)); });
    });
    if (!state.data.tasks.length) nodes.push(h('p', { class: 'muted' }, '還沒有任務。'));
    nodes.push(h('h2', null, '模板（一鍵加入一組）'));
    nodes.push(h('p', { class: 'muted' }, '加進來的都是「加分」，不會動到必做完成率和連續天數；之後在上面「編輯」可以改成必做。同名的任務不會重複加。'));
    TEMPLATES.forEach(function (tp) { nodes.push(templateCard(tp)); });
    return nodes;
  }

  function taskCard(t, i, all) {
    {
      var extras = (hasOptions(t) ? '・' + (t.options.length - (isCounterTask(t) ? 1 : 0)) + ' 個選項' : '') + (t.tierUp || t.tierDown ? '・有進階/最低' : '');
      function move(dir) { moveTaskLocal(t, dir); }
      return (h('div', { class: 'card item ' + dimCls(t.dim) + clsName(t) + (t.active ? '' : ' inactive') },
        h('div', null, nameLine(t),
          h('div', null, clsChip(t), h('span', { class: 'chip dc' }, t.dim), skillOf(t) ? h('span', { class: 'chip' }, '技能 ' + skillOf(t)) : null,
            h('span', { class: 'muted' }, freqText(t) + (t.slot !== '不限' ? '・' + t.slot : '') + (t.remind ? '・提醒' : '') + extras + (t.active ? '' : '・已暫停')))),
        h('div', { class: 'row', style: 'margin-top:8px' },
          h('button', { class: 'btn small', 'aria-label': t.name + ' 往前移', disabled: i === 0, onclick: function () { move(-1); } }, '▲'),
          h('button', { class: 'btn small', 'aria-label': t.name + ' 往後移', disabled: i === all.length - 1, onclick: function () { move(1); } }, '▼'),
          h('span', { class: 'grow' }),
          h('button', { class: 'btn small', onclick: function () { state.editing = JSON.parse(JSON.stringify(t)); render(); } }, '編輯'),
          h('button', { class: 'btn small danger', onclick: function () {
            if (!confirm('刪除「' + t.name + '」？打卡紀錄會保留。')) return;
            api('deleteTask', { id: t.id }).then(refresh).catch(function (e) { toast(e.network ? '需要網路才能刪除' : e.message); });
          } }, '刪除'))));
    }
  }

  // Starter groups, all 加分 so adding one cannot change the streak math. Edit them here to match your own routines.
  var TEMPLATES = [
    { name: '🌅 早晨例行', items: [['起床後 3 分鐘伸展', '健康', '早', '🧘'], ['喝一杯水', '健康', '早', '💧'], ['吃早餐', '健康', '早', '🍳']] },
    { name: '🌙 睡前例行', items: [['睡前不滑手機', '情緒', '晚', '📵'], ['寫短短幾句日記', '情緒', '晚', '📝'], ['拉上窗簾準備睡覺', '健康', '晚', '🌙']] },
    { name: '🍂 狀態欠佳最低版', items: [['喝杯水', '健康', '不限', '💧'], ['洗熱水澡', '健康', '晚', '🛁'], ['輕鬆散步 10 分鐘', '健康', '不限', '🚶']] }
  ];

  function templateCard(tp) {
    var have = {};
    state.data.tasks.forEach(function (t) { have[t.name] = true; });
    var todo = tp.items.filter(function (it) { return !have[it[0]]; });
    return h('div', { class: 'card' },
      h('div', { class: 'name' }, tp.name),
      h('div', { class: 'muted' }, tp.items.map(function (it) { return it[3] + ' ' + it[0] + (have[it[0]] ? '（已有）' : ''); }).join('、')),
      h('button', { class: 'btn small primary', style: 'margin-top:8px', disabled: !todo.length || state.busy, onclick: function () {
        state.busy = true; render();
        todo.reduce(function (p, it) {
          return p.then(function () { return api('saveTask', { task: Object.assign(blankTask(), { name: it[0], dim: it[1], slot: it[2], icon: it[3], cls: '加分' }) }); });
        }, Promise.resolve()).then(function () { toast('已加入 ' + todo.length + ' 項'); })
          .catch(function (e) { toast(e.network ? '需要網路才能新增任務' : e.message); })
          .then(function () { state.busy = false; return refresh(); });
      } }, todo.length ? '加入 ' + todo.length + ' 項' : '都已加入'));
  }

  // ---- month / quarter ----

  function bar(label, right, rate, dim) {
    return h('div', { class: dim ? dimCls(dim) : '', style: 'margin:8px 0' },
      h('div', { class: 'row' }, h('span', { class: 'grow' }, label), h('span', { class: 'muted' }, right)),
      h('div', { class: 'bar' }, h('i', { style: 'width:' + Math.round(Math.min(1, rate || 0) * 100) + '%' })));
  }

  function renderGoals(key) {
    var mine = state.data.goals.filter(function (g) { return g.period === key; });
    var nodes = [h('h2', null, '一次性事項（' + key + '）')];
    mine.forEach(function (g) {
      nodes.push(h('div', { class: 'card item row ' + dimCls(g.dim) + (g.done ? ' done' : '') },
        h('button', { class: 'check', 'aria-pressed': String(g.done), 'aria-label': g.name, onclick: function () {
          g.done = !g.done;
          api('toggleGoal', { id: g.id, done: g.done }).then(refresh).catch(function (e) { g.done = !g.done; toast(e.network ? '需要網路' : e.message); render(); });
          render();
        } }, '✓'),
        h('div', { class: 'grow' }, h('div', { class: 'name' }, g.name), h('span', { class: 'chip dc' }, g.dim)),
        h('button', { class: 'btn small danger', onclick: function () {
          if (confirm('刪除「' + g.name + '」？')) api('deleteGoal', { id: g.id }).then(refresh).catch(function (e) { toast(e.network ? '需要網路' : e.message); });
        } }, '刪')));
    });
    var form = h('form', { class: 'row', onsubmit: function (ev) {
      ev.preventDefault();
      var f = form.elements;
      api('saveGoal', { goal: { period: key, name: f.name.value, dim: f.dim.value } }).then(refresh).catch(function (e) { toast(e.network ? '需要網路' : e.message); });
    } },
      h('input', { type: 'text', name: 'name', placeholder: '新增事項', required: true, maxlength: '80', 'aria-label': '事項名稱', class: 'grow' }),
      h('select', { name: 'dim', 'aria-label': '維度', style: 'width:auto' }, DIMS.map(function (d) { return h('option', { value: d }, d); })),
      h('button', { class: 'btn primary', type: 'submit' }, '加'));
    nodes.push(form);
    return nodes;
  }

  function renderHistory() {
    var rows = historyWithAuto(state.data.history || [], state.data, today());
    if (!rows.length) return [];
    var months = [], items = [], cell = {}, auto = {};
    rows.forEach(function (r) {
      if (months.indexOf(r.month) < 0) months.push(r.month);
      if (items.indexOf(r.item) < 0) items.push(r.item);
      cell[r.month + '|' + r.item] = r.count;
      if (r.auto) auto[r.month + '|' + r.item] = true;
    });
    months.sort();
    var ORDER = ['有氧', '重訓', '瑜珈', '飲酒', '閱讀', '閱讀（天）', '❤️', '練車', '炸物', '飲食分'];
    items.sort(function (a, b) { var x = ORDER.indexOf(a), y = ORDER.indexOf(b); return (x < 0 ? 99 : x) - (y < 0 ? 99 : y); });
    return [h('h2', null, '歷史對照（' + HISTORY_FROM.slice(5) + ' 月起由 App 自動計算）'),
      h('div', { class: 'card scroll' }, h('table', null,
        h('thead', null, h('tr', null, [h('th', null, '')].concat(months.map(function (m) { return h('th', null, m.slice(5) + '月'); })))),
        h('tbody', null, items.map(function (it) {
          return h('tr', null, [h('td', null, it)].concat(months.map(function (m) { var v = cell[m + '|' + it]; return h('td', { class: auto[m + '|' + it] ? 'auto' : '' }, v === undefined ? '' : v); })));
        }))))];
  }

  function periodKind(freq) { return freq.indexOf('weekly') === 0 ? 'week' : freq.indexOf('monthly') === 0 ? 'month' : 'quarter'; }

  function renderPlan() {
    var c = ctx(), t0 = today(), mode = state.planMode;
    var range = periodRange(mode === 'month' ? 'monthly_n' : 'quarterly_n', t0);
    var key = mode === 'month' ? monthKey(t0) : quarterKey(t0);
    var nodes = [
      h('h1', null, '月/季規劃'),
      h('div', { class: 'seg' },
        h('button', { class: 'btn' + (mode === 'month' ? ' on' : ''), onclick: function () { state.planMode = 'month'; render(); } }, '本月'),
        h('button', { class: 'btn' + (mode === 'quarter' ? ' on' : ''), onclick: function () { state.planMode = 'quarter'; render(); } }, '本季')),
      h('p', { class: 'muted' }, range.start + ' ～ ' + range.end)
    ];
    goalCard().forEach(function (n) { nodes.push(n); });
    if (mode === 'month') reviewCard().forEach(function (n) { nodes.push(n); });
    var rates = dimensionRates(c.tasks, range.start, range.end, t0, c.idx, c.leave);
    nodes.push(h('h2', null, '四維度完成率（必做的固定任務）'));
    var any = false;
    DIMS.forEach(function (d) {
      if (!rates[d]) return;
      any = true;
      nodes.push(bar(d, pct(rates[d].rate) + '（' + rates[d].done + '/' + rates[d].due + '）', rates[d].rate, d));
    });
    if (!any) nodes.push(h('p', { class: 'muted' }, '還沒有資料，從今天開始打卡。'));
    var accum = c.tasks.filter(function (t) {
      if (!t.active || !isAccumFreq(t.freq)) return false;
      var k = periodKind(t.freq);
      return mode === 'month' ? k !== 'quarter' : k !== 'week';
    });
    if (accum.length) {
      nodes.push(h('h2', null, '累計目標'));
      accum.forEach(function (t) {
        var p = progress(t, t0, c.idx);
        nodes.push(bar(iconOf(t) + ' ' + t.name + '（每' + UNIT[t.freq] + '）', p.done + '/' + p.target + (isMinFreq(t.freq) ? ' 分' : ' 次'), p.done / p.target, t.dim));
      });
    }
    var x = periodExtras(c.tasks, c.logs, range.start, range.end);
    nodes.push(h('h2', null, '進階、加分與動作統計'));
    var names = Object.keys(x.options).sort(function (a, b) { return x.options[b] - x.options[a]; });
    nodes.push(h('div', { class: 'card' },
      h('div', null, '進階 ', h('b', null, x.advanced), ' 次・加分 ', h('b', null, x.bonus), ' 次'),
      names.length ? h('div', { style: 'margin-top:8px' }, names.map(function (n) { return h('span', { class: 'chip on' }, n + ' ' + x.options[n] + ' 天' + (x.reps[n] ? '・共 ' + x.reps[n] : '')); })) : h('div', { class: 'muted' }, '飯後運動等有選項的任務，勾選的動作會在這裡累計。')));
    var dp = dietPeriod(c.tasks, c.logs, range.start, range.end < t0 ? range.end : t0);
    if (c.tasks.some(function (t) { return dietMealOf(t); })) {
      nodes.push(h('h2', null, '飲食狀態'));
      nodes.push(h('div', { class: 'card' }, dp.days
        ? [h('div', null, '有記錄 ', h('b', null, dp.days), ' 天・飲食分 ', h('b', null, dp.score100), '（日均 ', dp.avgDaily, ' / 16）'),
           h('div', { style: 'margin-top:8px' }, DIET_NEG.concat(DIET_POS, DIET_INFO).map(function (e) { return h('span', { class: 'chip' + (dp.totals[e] ? ' on' : '') }, e + ' ' + dp.totals[e] + ' 次・' + dp.dayCounts[e] + ' 天'); }))]
        : h('div', { class: 'muted' }, '在今日頁點「早餐飲食」等任務記錄每餐狀況，這裡會匯整飲食分與各項次數。')));
    }
    var trend = dailyRates(c.tasks, range.start, range.end < t0 ? range.end : t0, c.idx, c.leave);
    nodes.push(h('h2', null, '每日必做完成率趨勢'));
    nodes.push(h('div', { class: 'card' }, h('div', { class: 'trend', role: 'img', 'aria-label': '每日完成率趨勢' }, trend.map(function (r) {
      return h('i', { class: r.rate === null ? 'none' : '', style: 'height:' + (r.rate === null ? 3 : Math.max(4, Math.round(r.rate * 100))) + '%', title: r.date + ' ' + pct(r.rate) });
    }))));
    renderGoals(key).forEach(function (n) { nodes.push(n); });
    if (mode === 'quarter') renderGoals(monthKey(t0)).forEach(function (n) { nodes.push(n); });
    renderHistory().forEach(function (n) { nodes.push(n); });
    return nodes;
  }

  // ---- settings ----

  // ---- 頁面使用次數：只存在這支手機（habit.usage），不上傳；設定頁最底下可看與清除 ----
  var USAGE_LABELS = { today: '今日', train: '訓練', effort: '努力', health: '健康', more: '更多', ledger: '記錄', game: '成就', rewards: '星幣與兌換', events: '活動', dreams: '夢想', map: '冒險地圖', tasks: '任務', plan: '月/季', settings: '設定' };
  var usageLastTab = null;
  function usageTouch(tab) {
    if (tab === usageLastTab) return;
    usageLastTab = tab;
    try { LS.set('habit.usage', usageBump(LS.get('habit.usage', {}), today(), tab, 30)); } catch (e) { /* 量測失敗不影響使用 */ }
  }
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') usageLastTab = null; });   // 重新打開 App 算再開一次
  function usageCard() {
    var rows = usageSummary(LS.get('habit.usage', {}), today(), 30);
    var list = rows.length ? rows.map(function (r) {
      return h('div', { class: 'ef-line' }, h('span', { class: 'grow' }, USAGE_LABELS[r.key] || r.key), h('span', { class: 'muted' }, r.opens + ' 次・' + r.days + ' 天'));
    }) : [h('div', { class: 'muted' }, '還沒有紀錄。')];
    return h('div', { class: 'card' }, h('div', { class: 'name' }, '📊 頁面使用次數（近 30 天）'),
      h('div', { class: 'muted' }, '只存在這支手機，不會上傳。用來看哪些頁面你其實很少打開。'), list,
      h('button', { class: 'btn small danger', type: 'button', style: 'margin-top:8px', onclick: function () { if (!confirm('清除頁面使用次數？')) return; LS.set('habit.usage', {}); render(); } }, '清除'));
  }

  // Changes that kept failing (see sendVerdict): nothing leaves this list unless you say so.
  function parkedCard() {
    var names = {};
    ((state.data && state.data.tasks) || []).forEach(function (t) { names[t.id] = t.name; });
    function save() { LS.set('habit.parked', state.parked); LS.set('habit.queue', state.queue); }
    function retry(ops) {   // same id as before, so the backend skips one that did get through
      ops.forEach(function (op) { state.queue.push({ action: op.action, payload: op.payload, id: op.id, t: Date.now() }); });
      state.parked = state.parked.filter(function (op) { return ops.indexOf(op) < 0; });
      state.mutations++; save(); toast('重送中…'); render(); refresh();
    }
    return h('div', { class: 'card', id: 'parked' },
      h('b', null, '沒送出的紀錄（' + state.parked.length + ' 筆）'),
      h('div', { class: 'muted' }, '試了很多次都沒成功，所以雲端還沒有這些紀錄。可以重送，或確定不要再刪除。'),
      state.parked.map(function (op) {
        return h('div', { style: 'margin-top:10px' }, h('div', null, opText(op, names[(op.payload || {}).taskId] || '')), h('div', { class: 'muted' }, op.err || ''),
          h('div', { class: 'row' }, h('button', { class: 'btn small primary', type: 'button', onclick: function () { retry([op]); } }, '重送'),
            h('button', { class: 'btn small', type: 'button', onclick: function () {
              if (!confirm('刪除這筆沒送出的紀錄？刪了就找不回來。')) return;
              state.parked = state.parked.filter(function (x) { return x !== op; }); save(); render();
            } }, '刪除')));
      }),
      state.parked.length > 1 ? h('button', { class: 'btn small', type: 'button', style: 'margin-top:10px', onclick: function () { retry(state.parked.slice()); } }, '全部重送') : null);
  }

  function renderSettings() {
    var cfg = state.cfg || { url: '', secret: '' };
    var form = h('form', { class: 'card', onsubmit: function (ev) {
      ev.preventDefault();
      state.cfg = { url: form.elements.url.value.trim(), secret: form.elements.secret.value };
      LS.set('habit.cfg', state.cfg);
      state.tab = 'today';
      refresh();
    } },
      h('label', { class: 'f', for: 's-url' }, 'API 網址（Apps Script 網頁應用程式，結尾 /exec）'),
      h('input', { type: 'url', id: 's-url', name: 'url', value: cfg.url, required: true, placeholder: 'https://script.google.com/macros/s/…/exec' }),
      h('label', { class: 'f', for: 's-secret' }, '暗號（APP_SECRET，只存在這支手機）'),
      h('input', { type: 'password', id: 's-secret', name: 'secret', value: cfg.secret, required: true, autocomplete: 'off' }),
      h('button', { class: 'btn primary', type: 'submit', style: 'margin-top:12px;width:100%' }, '儲存並同步'));
    var nodes = [h('h1', null, state.cfg ? '設定' : '第一次使用：連接你的資料庫'), state.parked.length ? parkedCard() : null, form].filter(Boolean);
    if (state.cfg) {
      var sw = function (key, label, hint) {
        return h('label', { class: 'row f' }, h('input', { type: 'checkbox', checked: !!PREFS[key], onchange: function (ev) { PREFS[key] = ev.target.checked; savePrefs(); } }), h('span', null, ' ' + label, h('span', { class: 'muted' }, hint ? '　' + hint : '')));
      };
      nodes.push(h('h2', null, '回饋'));
      nodes.push(h('div', { class: 'card' }, sw('anim', '完成動畫', '不受系統「減少動態效果」影響'), sw('vibrate', '震動'), sw('sound', '提示音'), sw('eventPop', '活動自動跳出', '關掉後活動還在，只是不會自己跳出來'), sw('eventDock', '活動小圖示', '顯示在下方分頁的上面')));
      if (/Android/i.test(navigator.userAgent)) nodes.push(h('h2', null, '同步'), h('div', { class: 'card' }, sw('phoneSync', '↻ 同時叫手機上傳手錶資料', '要先安裝「健康同步」1.9 版再打開'), phoneSyncInfo ? h('div', { class: 'muted' }, phoneSyncText(phoneSyncInfo)) : null));
    }
    nodes.push(h('p', { class: 'muted' }, '程式版本：' + VERSION));
    nodes.push(usageCard());
    var ls = loadStatus(loadInfo ? loadInfo.rows : undefined, loadInfo ? loadInfo.ms : undefined);
    nodes.push(h('p', { class: 'muted', style: ls.warn ? 'color:#E8830C;font-weight:600' : '' }, ls.text + (loadInfo ? (loadInfo.srv >= 0 ? '（後端 ' + loadInfo.srv + '，' + (loadInfo.batch ? '一次讀取' : '逐頁讀取') + '）' : '') + '・上次重抓 ' + hhmm(loadInfo.at) : '')));
    nodes.push(h('p', { class: 'muted' }, '後端 API 級別：' + (sync.apiSeen ? (sync.apiLevel >= 0 ? 'L' + sync.apiLevel : '沒有回報') : '還沒連線') + '（前端需要 L' + API_LEVEL + '）・上次同步成功：' + (sync.lastOk ? hhmm(sync.lastOk) : '沒有紀錄')));
    if (state.cfg) {
      nodes.push(h('p', { class: 'muted' }, '尚未送出的打卡：' + state.queue.length + ' 筆'));
      nodes.push(h('div', { class: 'row' },
        h('button', { class: 'btn', onclick: function () { toast('同步中…'); refresh(false, true); } }, '立即同步'),
        h('button', { class: 'btn danger', onclick: function () {
          var unsent = state.queue.length + state.parked.length;
          if (!confirm('清除這支手機上的設定與暫存？雲端資料不會被刪除。' + (unsent ? '\n⚠ 還有 ' + unsent + ' 筆沒送出的紀錄會一起消失。' : ''))) return;
          ['habit.cfg', 'habit.data', 'habit.queue', 'habit.parked'].forEach(function (k) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } });
          location.reload();
        } }, '清除本機資料')));
    }
    return nodes;
  }

  // ---- 努力 (weekly effort overview; facts only, see shared/effort.js) ----

  function effortData() { return { tasks: state.data.tasks, logs: state.data.logs, train: dget('train'), challenges: dget('challenges'), workouts: dget('workouts') }; }
  function effortMonday(offset) { var t = today(); return addDays(addDays(t, -(weekdayOf(t) - 1)), -7 * offset); }
  function minText(m) { return m >= 60 ? Math.floor(m / 60) + ' 小時' + (m % 60 ? ' ' + (m % 60) + ' 分' : '') : m + ' 分'; }
  function md(s) { return Number(s.slice(5, 7)) + '/' + Number(s.slice(8, 10)); }

  function effortDelta(now, prev, unit) {
    var d = now - prev;
    return h('span', { class: 'ef-delta' }, d === 0 ? '和上週一樣' : (d > 0 ? '比上週多 ' : '比上週少 ') + (unit === 'min' ? minText(Math.abs(d)) : Math.abs(d)));
  }

  // Each block can be folded; the choice is remembered on this phone only.
  var effortFold = LS.get('habit.effortFold', {});
  function foldCard(key, nameNodes, tag, body) {
    return h('details', { class: 'card ef-fold', open: !effortFold[key], ontoggle: function (ev) {
      if (ev.target.open) delete effortFold[key]; else effortFold[key] = 1;
      LS.set('habit.effortFold', effortFold);
    } }, h('summary', null, h('span', { class: 'name' }, nameNodes), tag ? h('span', { class: 'ef-tag' }, tag) : null), body);
  }
  function ico(c) { return h('span', { class: 'ico', 'aria-hidden': 'true' }, c); }

  function renderEffort() {
    var off = state.effortWeek || 0, mon = effortMonday(off), isNow = off === 0;
    var start = trainStart();
    var ez = zoneForPlan() || ZONE2_HR_, w = effortWeek(effortData(), mon, start, ez), pv = effortWeek(effortData(), addDays(mon, -7), start, ez), t = w.totals, pt = pv.totals;
    var sel = state.effortDay && state.effortDay >= w.start && state.effortDay <= w.end ? state.effortDay : null;
    var nodes = [
      h('div', { class: 'sticky' }, h('div', { class: 'row' },
        h('button', { class: 'btn small', 'aria-label': '前一週', onclick: function () { state.effortWeek = off + 1; state.effortDay = null; render(); } }, '‹'),
        h('h1', { class: 'grow' }, md(w.start) + ' – ' + md(w.end), h('span', { class: 'muted' }, isNow ? '　本週' : off === 1 ? '　上週' : '　' + off + ' 週前')),
        h('button', { class: 'btn small', 'aria-label': '後一週', disabled: isNow, onclick: function () { state.effortWeek = Math.max(0, off - 1); state.effortDay = null; render(); } }, '›')))
    ];

    function big(n, unit, label, delta) { return h('div', { class: 'ef-bigcell' }, h('div', { class: 'ef-num' }, String(n), h('small', null, unit)), h('div', { class: 'ef-lab' }, label), delta); }
    nodes.push(h('div', { class: 'card ef-hero' },
      h('div', { class: 'ef-bigs' },
        big(t.items, ' 項', '完成的運動', effortDelta(t.items, pt.items)),
        big(t.uniqueMin, ' 分', '運動時間', effortDelta(t.uniqueMin, pt.uniqueMin, 'min')),
        big(t.activeDays, ' / 7 天', '有動的日子', effortDelta(t.activeDays, pt.activeDays))),
      h('div', { class: 'muted' }, '完成的運動＝飯前後 ' + t.mealDone + ' ＋ 訓練 ' + t.trainSessions + ' ＋ 挑戰成功 ' + t.chOk + '。' +
        (t.sameN ? '運動時間裡，有 ' + t.sameN + ' 次訓練打勾和手錶紀錄是同一次，只算一次。' : '運動時間以手錶為準，沒有手錶的訓練打勾用你填的分鐘。') + '深蹲與腹肌只算進「有動的日子」，不算進完成的運動項數。只是記錄，沒有目標。')));

    // Week strip: the bars are watch minutes, the three rows below count what else was done that day.
    var maxMin = Math.max(60, Math.max.apply(null, w.days.map(function (d) { return d.watchMin; })));
    var strip = h('div', { class: 'ef-week', role: 'group', 'aria-label': '這週每天' });
    w.days.forEach(function (d, i) {
      var future = d.date > today(), isSel = sel === d.date;
      function cell(cls, n) { return h('span', { class: 'ef-cell ' + cls + (n ? ' on' : '') }, n ? String(n) : ''); }
      strip.appendChild(h('button', { type: 'button', class: 'ef-col' + (isSel ? ' sel' : '') + (d.date === today() ? ' now' : '') + (future ? ' future' : ''), 'aria-pressed': String(isSel),
        'aria-label': '週' + WEEKDAY_NAMES[i] + ' ' + md(d.date) + '：手錶 ' + d.watchMin + ' 分、飯前後 ' + d.meal + '、訓練 ' + d.trainN + '、挑戰 ' + d.chOk + '、深蹲 ' + d.squat + ' 下',
        onclick: function () { state.effortDay = isSel ? null : d.date; render(); } },
        h('span', { class: 'ef-min' }, d.watchMin ? String(d.watchMin) : ''),
        h('span', { class: 'ef-barbox' }, h('i', { class: 'ef-bar', style: 'height:' + (d.watchMin ? Math.max(6, Math.round(d.watchMin / maxMin * 100)) : 0) + '%' })),
        h('span', { class: 'ef-wd' }, WEEKDAY_NAMES[i]),
        cell('ef-meal', d.meal), cell('ef-train', d.trainN), cell('ef-ch', d.chOk), h('span', { class: 'ef-cell ef-sq' + (d.squat ? ' on' : '') }, d.squat ? (d.squat >= 1000 ? (d.squat / 1000).toFixed(1) + 'k' : String(d.squat)) : '')));
    });
    nodes.push(foldCard('strip', '週軌跡', '', [
      h('div', { class: 'ef-strip' },
        h('div', { class: 'ef-legend' }, h('span', { class: 'ef-watch' }, '手錶長條（分）'), h('span', { class: 'ef-meal' }, '飯前後'), h('span', { class: 'ef-train' }, '訓練'), h('span', { class: 'ef-ch' }, '挑戰'), h('span', { class: 'ef-sq' }, '深蹲（下）')),
        strip),
      h('div', { class: 'muted' }, '長條是手錶記到的運動分鐘；下面三排是當天完成的項數，最後一排是深蹲下數（本週 ' + t.squatReps + ' 下、' + t.squatDays + ' 天）。點一天看明細。')]));

    if (sel) nodes.push(effortDayCard(sel, w));

    // 飯前後
    var meal = [];
    if (!w.mealRows.length) meal.push(h('div', { class: 'muted' }, '任務頁沒有名稱含「飯前」「飯後」的任務。'));
    var grid = h('div', { class: 'ef-mgrid' });
    grid.appendChild(h('span', null, ''));
    WEEKDAY_NAMES.forEach(function (n, i) { grid.appendChild(h('span', { class: 'ef-mh' + (w.days[i].date === today() ? ' now' : '') }, n)); });
    grid.appendChild(h('span', null, ''));
    w.mealRows.forEach(function (r) {
      grid.appendChild(h('span', { class: 'ef-mname' }, r.name));
      r.done.forEach(function (on, i) { grid.appendChild(h('span', { class: 'ef-dot' + (on ? ' on' : '') + (w.days[i].date > today() ? ' future' : ''), 'aria-label': on ? '有做' : '沒記錄' }, on ? '✓' : '')); });
      grid.appendChild(h('span', { class: 'ef-mcount' }, r.count + '/7'));
    });
    if (w.mealRows.length) meal.push(grid);
    if (w.reps.length) {
      meal.push(h('div', { class: 'ef-chips' }, w.reps.map(function (r) {
        return h('span', { class: 'chip on' }, r.move + ' ' + r.times + ' 次' + (r.reps ? '・約 ' + r.reps + ' 下' : ''));
      })));
      meal.push(h('div', { class: 'muted' }, '「約」是把你勾選的動作量加總，不是實際計次。'));
    }
    nodes.push(foldCard('meal', [ico('🤸'), '早中晚的飯前後運動'], t.mealDone + ' 次', meal));

    // 挑戰
    var ch = [];
    if (!w.challenges.length) ch.push(h('div', { class: 'muted' }, '這週還沒抽過挑戰。'));
    w.challenges.forEach(function (c) {
      ch.push(h('div', { class: 'ef-line' }, h('span', { class: 'muted' }, md(c.date)), h('span', { class: 'grow' }, c.move + ' ' + c.amount + (c.level ? '（' + c.level + '）' : '')), h('b', { class: c.ok ? 'ef-okmark' : 'muted' }, c.ok ? '成功' : (c.result || '—'))));
    });
    nodes.push(foldCard('ch', [ico('⏱'), '限時挑戰'], t.chOk + ' 成功 / 抽 ' + t.chTry + ' 次', ch));

    // 訓練: a tick that matches a watch session of the same day says so, so one run is never read as two
    var tr = [];
    if (!w.trainRows.length) tr.push(h('div', { class: 'muted' }, '這週還沒有訓練紀錄。'));
    w.trainRows.slice().sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; }).forEach(function (r) {
      tr.push(h('div', { class: 'ef-line' }, h('span', { class: 'muted' }, md(r.date)), h('span', { class: 'grow' }, r.title,
        r.watch ? h('span', { class: 'ef-same' }, '⌚ 同一次（手錶 ' + r.watch.type + ' ' + r.watch.minutes + ' 分）') : null),
        h('span', { class: 'muted' }, r.watch ? minText(r.watch.minutes) : (r.minutes ? minText(r.minutes) : ''))));
    });
    nodes.push(foldCard('train', [ico('🏋️'), '訓練'], t.trainSessions + ' 項', tr));

    // 手錶
    var wk = [];
    if (!w.watch.length) wk.push(h('div', { class: 'muted' }, '這週沒有手錶紀錄（要手機的「健康同步」App 傳上來）。'));
    var wmax = w.watch.length ? w.watch[0].minutes : 1;
    w.watch.forEach(function (r) {
      wk.push(h('div', { class: 'ef-wrow' }, h('div', { class: 'ef-line' }, h('span', { class: 'grow' }, r.type, r.linked ? h('span', { class: 'ef-same' }, '其中 ' + r.linked + ' 次也在訓練打勾') : null), h('span', { class: 'muted' }, r.n + ' 次・' + minText(r.minutes))),
        h('div', { class: 'bar thin' }, h('i', { style: 'width:' + Math.round(r.minutes / wmax * 100) + '%' }))));
    });
    nodes.push(foldCard('watch', [ico('⌚'), '手錶運動'], t.watchN + ' 次・' + minText(t.watchMin), wk));
    // 日常走路：不到 Zone 2 標準（單次 10 分以上、平均心率 ' + ez + '）的走路，多半是手錶自動偵測的。也是活動，單獨記下，不進運動時間、有氧與完成項數。
    if (t.walkOtherN) {
      var wo = [h('div', { class: 'muted' }, '單次不到 10 分或平均心率不在 Zone 2（' + ez[0] + '～' + ez[1] + '）的走路，多半是手錶自動偵測的日常走動。算你的活動量，但不計入上面的運動時間、有氧與完成項數。')];
      w.days.forEach(function (d) {
        var list = w.walkOther.filter(function (x) { return x.date === d.date; });
        if (!list.length) return;
        var sum = list.reduce(function (a, x) { return a + x.minutes; }, 0);
        wo.push(h('div', { class: 'ef-line' }, h('span', { class: 'muted' }, md(d.date)), h('span', { class: 'grow' }, list.length + ' 次' + (list.some(function (x) { return x.method === '自動'; }) ? '（含自動偵測）' : '')), h('b', null, minText(sum))));
      });
      nodes.push(foldCard('walk', [ico('🚶'), '日常走路'], t.walkOtherN + ' 次・' + minText(t.walkOtherMin), wo));
    }
    return nodes;
  }

  function effortDayCard(date, w) {
    var box = h('div', { class: 'card ef-day' }, h('div', { class: 'name' }, dateTitle(date))), any = false, di = weekdayOf(date) - 1;
    function line(cls, text, right) { any = true; box.appendChild(h('div', { class: 'ef-line' }, h('i', { class: 'ef-pip ' + cls, 'aria-hidden': 'true' }), h('span', { class: 'grow' }, text), right ? h('span', { class: 'muted' }, right) : null)); }
    w.mealRows.forEach(function (r) {
      if (!r.done[di]) return;
      var lg = state.data.logs.filter(function (l) { return l.date === date && l.taskId === r.id; })[0];
      line('ef-meal', r.name, lg && lg.note ? lg.note : '');
    });
    w.trainRows.filter(function (r) { return r.date === date; }).forEach(function (r) {
      line('ef-train', r.title + (r.watch ? '（手錶 ' + r.watch.type + '，同一次）' : ''), r.watch ? minText(r.watch.minutes) : (r.minutes ? minText(r.minutes) : ''));
    });
    w.challenges.filter(function (r) { return r.date === date; }).forEach(function (r) { line('ef-ch', r.move + ' ' + r.amount, r.result); });
    w.watchRows.filter(function (r) { return r.date === date && !r.trainItem; }).forEach(function (r) { line('ef-watch', r.type, minText(r.minutes)); });
    w.walkOther.filter(function (r) { return r.date === date; }).forEach(function (r) { line('ef-watch', '日常走路' + (r.method === '自動' ? '（自動偵測）' : ''), minText(r.minutes) + (r.hr ? '・' + r.hr + ' bpm' : '')); });
    w.squatRows.filter(function (r) { return r.date === date; }).forEach(function (r) { if (r.reps) line('ef-sq', '深蹲', r.reps + ' 下'); if (r.abs) line('ef-sq', '腹肌', r.abs + ' 下'); });
    if (!any) box.appendChild(h('div', { class: 'muted' }, '這天沒有運動紀錄。'));
    return box;
  }

  // ---- shell ----

  // ---- 手機返回鍵：頁面與彈窗各對應一筆瀏覽器歷史（動作判斷在 shared/nav.js 的 navStep） ----
  var navPrev = null, navIgnore = 0;
  function navCur() {
    var tab = state.cfg ? state.tab : 'settings';
    return { page: tab + '|' + (tab === 'map' && state.mapRegion ? state.mapRegion : ''), layer: state.modal ? 'modal' : state.editing ? 'edit' : '' };
  }
  function navEntry(cur, under, layer) { var parts = cur.page.split('|'); return { tab: parts[0], region: parts[1] || '', under: under || '', layer: layer || '' }; }
  function navSync() {
    var cur = navCur();
    if (!window.history || !history.pushState) return;
    if (!navPrev) { navPrev = cur; history.replaceState(navEntry(cur, '', ''), ''); return; }
    var under = navPrev.page, h0 = history.state || {};
    navStep(navPrev, cur).forEach(function (op) {
      if (op === 'pushPage') history.pushState(navEntry(cur, under, ''), '');
      else if (op === 'replacePage') history.replaceState(navEntry(cur, h0.under || '', ''), '');
      else if (op === 'pushLayer') history.pushState(navEntry(cur, h0.under || '', cur.layer), '');
      else if (op === 'replaceLayer') history.replaceState(navEntry(cur, h0.under || '', cur.layer), '');
      else if (op === 'back') { navIgnore++; history.back(); }
    });
    navPrev = cur;
  }
  // App 內的「‹ 返回」：上一筆歷史就是目標頁時直接退回去（和手機返回鍵一樣），否則照一般換頁
  function navBack(tab, region) {
    var target = tab + '|' + (region || ''), hs = history.state || {};
    if (hs.under === target && !hs.layer) { history.back(); return; }
    state.tab = tab; state.mapRegion = region || null; state.editing = null; state.modal = null;
    if (tab === 'ledger') loadLedger();
    render(); window.scrollTo(0, 0);
  }
  window.addEventListener('popstate', function (e) {
    if (navIgnore > 0) { navIgnore--; return; }
    var s = e.state;
    if (!s || !s.tab) return;
    state.tab = s.tab; state.mapRegion = s.region || null; state.editing = null; state.modal = null;
    navPrev = { page: s.tab + '|' + (s.region || ''), layer: '' };
    if (s.tab === 'ledger') loadLedger();
    if (s.tab === 'dreams') loadDreams();
    render(); window.scrollTo(0, 0);
  });

  function render() {
    var view = document.getElementById('view');
    var tab = state.cfg ? state.tab : 'settings';
    usageTouch(tab);
    var nodes;
    if (tab !== 'settings' && !state.data) nodes = [h('p', { class: 'muted' }, '載入中…（第一次需要網路）')];
    else nodes = withBack(tab, tab === 'today' ? renderToday() : tab === 'ledger' ? renderLedger() : tab === 'train' ? renderTrain() : tab === 'effort' ? renderEffort() : tab === 'health' ? renderHealth() : tab === 'more' ? renderMore() : tab === 'game' ? renderGame() : tab === 'rewards' ? renderRewards() : tab === 'events' ? renderEvents() : tab === 'dreams' ? renderDreams() : tab === 'map' ? renderMap() : tab === 'tasks' ? renderTasks() : tab === 'plan' ? renderPlan() : renderSettings());
    var focusId = document.activeElement && document.activeElement.id;
    var keepY = window.scrollY;
    view.textContent = '';
    nodes.forEach(function (n) { view.appendChild(n); });
    if (focusId && !state.modal) { var again = document.getElementById(focusId); if (again) again.focus(); }
    window.scrollTo(0, keepY);
    renderNav(tab);
    renderDock(tab);
    document.getElementById('syncbtn').hidden = !state.cfg || !!state.editing;   // editing a task: a redraw would lose what was typed
    renderModal();
    navSync();
    if (state.pop) { if (state.pop.confetti) confetti(); if (PREFS.anim) buzz(); beep(); state.pop = null; }
  }

  document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape' && state.modal) closeModal(); });
  window.addEventListener('online', function () { refresh(); });
  setInterval(function () { kickFlush(); updateSyncBanner(); }, 10000);
  setInterval(function () { evPopup(); renderDock(state.cfg ? state.tab : 'settings'); }, 30000);   // the app may be open when a new one starts   // retry the queue on its own; also lets the banner appear once an entry has waited past the grace period
  // A tab that stays open and visible (desktop browser) never gets a visibilitychange, so changes made on the phone would not show up:
  // pull again when the window regains focus and once a minute, but only when nothing is being typed or shown over the page.
  window.addEventListener('focus', function () { kickFlush(); if (shouldRefresh('focus', Date.now(), loadInfo && loadInfo.at)) refresh(true); });
  setInterval(function () {
    var el = document.activeElement, typing = el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
    if (document.hidden || !state.cfg || !state.data || state.modal || state.challenge || typing || state.queue.length || flushing) return;
    if (!shouldRefresh('tick', Date.now(), loadInfo && loadInfo.at)) return;
    refresh(true);
  }, 60000);
  var hiddenAt = 0;
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) { hiddenAt = Date.now(); if (newVersion) switchVersion(); return; }
    if (swReg && Date.now() - hiddenAt > 10 * 60 * 1000) swReg.update().catch(function () { /* offline: next time */ });
    kickFlush();   // a request that was running when the page went to sleep is usually dead: send the queue again at once
    if (state.openedOn !== today()) { state.openedOn = today(); state.date = today(); state.trainDate = today(); }
    state.date = state.date > today() ? today() : state.date;
    if (shouldRefresh('focus', Date.now(), loadInfo && loadInfo.at)) refresh(); else render();
  });
  // ---- new version ----
  // The page opens from the phone's own copy (sw.js), so a new version is fetched behind it. When it is ready: switch over at once if
  // nothing was touched yet, otherwise offer it and switch when the app goes to the background. Nothing typed or queued is lost.
  var swReg = null, newVersion = false, touched = false;
  document.addEventListener('pointerdown', function () { touched = true; }, true);
  document.addEventListener('keydown', function () { touched = true; }, true);
  function switchVersion() {
    if (newVersion && !state.modal && !state.challenge && !flushing && !document.querySelector('input:focus,textarea:focus')) location.reload();
  }
  if ('serviceWorker' in navigator && /^https?:/.test(location.protocol)) {
    var hadWorker = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener('controllerchange', function () {
      if (!hadWorker) { hadWorker = true; return; }   // the very first install is not an update
      newVersion = true;
      if (!touched) switchVersion(); else toast('有新版本', { label: '更新', fn: switchVersion });
    });
    navigator.serviceWorker.register('sw.js').then(function (r) { swReg = r; }).catch(function () { /* offline shell is optional */ });
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(qDiary || '') && qDiary <= today()) { var Ld = ledgerState(); Ld.pane = 'diary'; Ld.date = qDiary; state.tab = 'ledger'; if (state.cfg) loadLedger(); }
  render();
  if (location.hash === '#accum') setTimeout(function () { var el = document.getElementById('accum'); if (el) el.scrollIntoView(); }, 300);
  refresh();
}());
