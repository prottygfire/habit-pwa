// GENERATED from shared/logic.js, game.js, insights.js, ledger.js, budget.js, dreams.js, diet.js, diary_habit.js, history.js, effort.js, trainplan.js, roadmap.js, nav.js, squat.js, quickstart.js, events.js, sync.js and usage.js by build.py. Edit the sources, not this copy.
// Pure habit logic. Single source of truth: build.py copies this to gas/Logic.gs and web/logic.js.
// Runs in Apps Script (V8), browsers and tests. No Date.now / time zones: callers pass 'YYYY-MM-DD' and 'HH:MM'.
//
// Task: {id, name, dim, freq, param, slot, remind, active, link, since, cls ('必做'|'加分'), tierUp, tierDown, options[]}
// Log:  {date, taskId, tier, minutes, note}

var COUNT_FREQS = ['weekly_n', 'monthly_n', 'quarterly_n'];
var MIN_FREQS = ['weekly_min', 'monthly_min'];
var OVERALL_THRESHOLD = 0.8;
var GRACE_DAYS = 2;   // a day left unfinished is only "missed" once it is more than this many days old: late entries are fine
var LOOKBACK_DAYS = 400;
var LOOKBACK_PERIODS = 60;

var SLOTS = [
  { key: 'morning', at: '07:30', until: '12:00' },
  { key: 'noon', at: '12:00', until: '21:00' },
  { key: 'evening', at: '21:00', until: '22:30' },
  { key: 'followup', at: '22:30', until: '24:00' }
];

function pad2_(n) { return (n < 10 ? '0' : '') + n; }

function toDate_(s) {
  var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s));
  if (!m) throw new Error('日期不正確：' + s);
  var d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) throw new Error('日期不正確：' + s);
  return d;
}

function fmtDate_(d) {
  return d.getUTCFullYear() + '-' + pad2_(d.getUTCMonth() + 1) + '-' + pad2_(d.getUTCDate());
}

function addDays(s, n) {
  var d = toDate_(s);
  d.setUTCDate(d.getUTCDate() + n);
  return fmtDate_(d);
}

// 1 = Monday ... 7 = Sunday
function weekdayOf(s) {
  var w = toDate_(s).getUTCDay();
  return w === 0 ? 7 : w;
}

function daysBetween(a, b) {
  return Math.round((toDate_(b) - toDate_(a)) / 86400000);
}

function monthKey(s) { return String(s).slice(0, 7); }

function quarterKey(s) {
  var d = toDate_(s);
  return d.getUTCFullYear() + '-Q' + (Math.floor(d.getUTCMonth() / 3) + 1);
}

function isLastDayOfMonth(s) {
  return toDate_(addDays(s, 1)).getUTCDate() === 1;
}

function isQuarterStart(s) {
  var d = toDate_(s);
  return d.getUTCDate() === 1 && d.getUTCMonth() % 3 === 0;
}

function isCountFreq(freq) { return COUNT_FREQS.indexOf(freq) >= 0; }
function isMinFreq(freq) { return MIN_FREQS.indexOf(freq) >= 0; }
// Accumulating tasks (N times or N minutes per period) live in their own list, not the daily checklist.
function isAccumFreq(freq) { return isCountFreq(freq) || isMinFreq(freq); }
// The class counts from the day it was changed: task.was = [[date, class before that date], ...] (oldest first), so moving a task between
// 必做 and 加分 never rewrites the coins, levels and streaks of the past. Without a date: the class it has now.
function clsOn(task, date) {
  var was = task.was || [];
  if (date) for (var i = 0; i < was.length; i++) if (date < was[i][0]) return was[i][1];
  return task.cls;
}
function isBonus(task, date) { return clsOn(task, date) === '加分'; }

// What to remember when a task goes from class `before` to `after` on `date`. A second change on the same day keeps the first note.
function clsChange(was, before, after, date) {
  var out = (was || []).filter(function (x) { return x[0] < date; }), same = (was || []).filter(function (x) { return x[0] === date; })[0];
  var old = same ? same[1] : before;
  if (old !== after) out.push([date, old]);
  return out;
}

var DIM_ICONS = { '健康': '💪', '財商': '💰', '學習': '📖', '情緒': '💭', '工作': '💼', '娛樂': '🎮' };
var ICON_RULES = [
  [/跑/, '🏃'], [/飯後|散步/, '🚶'], [/飯前/, '🤸'], [/步/, '👟'], [/水/, '💧'], [/睡|就寢/, '😴'], [/保養/, '🧴'],
  [/拉筋|伸展/, '🙆'], [/瑜珈/, '🧘'], [/死蟲|臀/, '🏋️'], [/push|ab roll|伏地|重訓|蹲/i, '💪'],
  [/記帳|帳/, '💰'], [/日記|寫/, '✍️'], [/讀|書/, '📖']
];

// Emoji shown for a task: the one it was given, else a guess from its name, else its dimension's.
function iconOf(task) {
  if (task.icon) return task.icon;
  for (var i = 0; i < ICON_RULES.length; i++) if (ICON_RULES[i][0].test(task.name || '')) return ICON_RULES[i][1];
  return DIM_ICONS[task.dim] || '✅';
}

// The period [start, end] an accumulating task is measured over, around date s.
function periodRange(freq, s) {
  var d = toDate_(s), y = d.getUTCFullYear(), m = d.getUTCMonth();
  var base = { weekly_min: 'weekly_n', monthly_min: 'monthly_n' }[freq] || freq;
  if (base === 'weekly_n') {
    var start = addDays(s, -(weekdayOf(s) - 1));
    return { start: start, end: addDays(start, 6) };
  }
  if (base === 'monthly_n') {
    return { start: fmtDate_(new Date(Date.UTC(y, m, 1))), end: fmtDate_(new Date(Date.UTC(y, m + 1, 0))) };
  }
  if (base === 'quarterly_n') {
    var q = Math.floor(m / 3) * 3;
    return { start: fmtDate_(new Date(Date.UTC(y, q, 1))), end: fmtDate_(new Date(Date.UTC(y, q + 3, 0))) };
  }
  throw new Error('不是累計型頻率：' + freq);
}

// logs -> lookup. 'date|id' = checked, 'm|date|id' = minutes, 't|…' = tier, 'n|…' = note. leave -> lookup set.
// exempts: [{date, taskId}] days on which a 免責券 waived that task; they are looked up as 'x|date|id'.
// extras: {low: [dates marked 低能量日], core: [task ids that still count on a low-energy day]}; looked up as 'low|date' and 'core|id'.
function indexLogs(logs, exempts, extras) {
  var idx = {};
  for (var x = 0; x < (exempts || []).length; x++) idx['x|' + exempts[x].date + '|' + exempts[x].taskId] = true;
  var ex = extras || {}, j;
  for (j = 0; j < (ex.low || []).length; j++) idx['low|' + ex.low[j]] = true;
  for (j = 0; j < (ex.core || []).length; j++) idx['core|' + ex.core[j]] = true;
  for (j = 0; j < (ex.vac || []).length; j++) idx['vac|' + ex.vac[j]] = true;
  for (j = 0; j < (ex.vcore || []).length; j++) idx['vcore|' + ex.vcore[j]] = true;
  for (var i = 0; i < logs.length; i++) {
    var l = logs[i], k = l.date + '|' + l.taskId;
    idx[k] = true;
    idx['m|' + k] = Number(l.minutes) || 0;
    idx['t|' + k] = l.tier || '標準';
    idx['n|' + k] = l.note || '';
  }
  return idx;
}

function indexLeave(days) {
  var set = {};
  for (var i = 0; i < days.length; i++) set[days[i]] = true;
  return set;
}

function isDone(task, date, idx) { return idx[date + '|' + task.id] === true; }
// Waived by a 免責券: the task is not required that day (no miss, no point, the streak just passes over it).
function isExempt(task, date, idx) { return idx['x|' + date + '|' + task.id] === true; }

// 低能量日 (the 疲勞 state of the day): only the 核心 tasks are still required, the other fixed 必做 tasks are let go
// for that day. With no 核心 task chosen nothing is let go, so the feature does nothing until it is set up.
function isLowDay(date, idx) { return idx['low|' + date] === true; }
function hasCore_(idx) {
  for (var k in idx) if (k.indexOf('core|') === 0) return true;
  return false;
}
// 休假日 (mode 休假, stored as the pseudo item '_mode'): the same idea with its own list, the tasks flagged 休假日仍要做 (settings.vacTasks).
function isVacDay(date, idx) { return idx['vac|' + date] === true; }
function hasVcore_(idx) {
  for (var k in idx) if (k.indexOf('vcore|') === 0) return true;
  return false;
}
function isRelieved(task, date, idx) {
  if (!isFixedMust_(task, date)) return false;
  return (isLowDay(date, idx) && idx['core|' + task.id] !== true && hasCore_(idx)) ||
    (isVacDay(date, idx) && idx['vcore|' + task.id] !== true && hasVcore_(idx));
}
// Not required that day: waived by a 免責券, or let go on a low-energy day.
function isWaived(task, date, idx) { return isExempt(task, date, idx) || isRelieved(task, date, idx); }

// Dates the day's state was set to 疲勞 (train rows with the pseudo item '_state'), and the ids listed in settings.coreTasks.
function lowDaysFrom(train) {
  return (train || []).filter(function (r) { return r.item === '_state' && r.version === '疲勞'; }).map(function (r) { return r.date; });
}
function coreIdsFrom(settings) {
  return String((settings && settings.coreTasks) || '').split(/[,、\s]+/).filter(function (x) { return x; });
}
function vacDaysFrom(train) {
  return (train || []).filter(function (r) { return r.item === '_mode' && r.version === '休假'; }).map(function (r) { return r.date; });
}
function vacIdsFrom(settings) {
  return String((settings && settings.vacTasks) || '').split(/[,、\s]+/).filter(function (x) { return x; });
}
function extrasFrom(train, settings) { return { low: lowDaysFrom(train), core: coreIdsFrom(settings), vac: vacDaysFrom(train), vcore: vacIdsFrom(settings) }; }
function minutesOn(task, date, idx) { return idx['m|' + date + '|' + task.id] || 0; }
function tierOn(task, date, idx) { return isDone(task, date, idx) ? idx['t|' + date + '|' + task.id] : ''; }
function noteOn(task, date, idx) { return idx['n|' + date + '|' + task.id] || ''; }

function weekdaysOf_(task) {
  return String(task.param).split(',').map(function (x) { return parseInt(x, 10); });
}

function targetOf(task) {
  var n = parseInt(task.param, 10);
  return n > 0 ? n : 1;
}

// Is a fixed task on the calendar for this day? Accumulating tasks are flexible, so always "scheduled".
function isScheduled(task, date) {
  if (!task.active) return false;
  if (task.since && date < task.since) return false;
  if (task.freq === 'daily') return true;
  if (task.freq === 'weekdays') return weekdaysOf_(task).indexOf(weekdayOf(date)) >= 0;
  return isAccumFreq(task.freq);
}

// Days checked (count tasks) or minutes logged (minute tasks) inside [start, end].
function periodTotal(task, idx, start, end) {
  var n = 0;
  for (var d = start; d <= end; d = addDays(d, 1)) {
    if (!isDone(task, d, idx)) continue;
    n += isMinFreq(task.freq) ? minutesOn(task, d, idx) : 1;
  }
  return n;
}

function progress(task, date, idx) {
  var r = periodRange(task.freq, date);
  return { done: periodTotal(task, idx, r.start, r.end), target: targetOf(task), start: r.start, end: r.end };
}

// Daily-checklist membership: fixed tasks scheduled today.
function isDue(task, date, idx) {
  if (!isScheduled(task, date)) return false;
  if (!isAccumFreq(task.freq)) return true;
  if (isDone(task, date, idx)) return true;
  var p = progress(task, date, idx);
  return p.done < p.target;
}

// Nag only for 必做 tasks: fixed ones always; accumulating ones once the remaining days are too few.
function needsReminder(task, date, idx) {
  if (isBonus(task, date) || !task.remind || isWaived(task, date, idx) || !isDue(task, date, idx)) return false;
  if (!isAccumFreq(task.freq)) return !isDone(task, date, idx);
  var p = progress(task, date, idx);
  var left = p.target - p.done, daysLeft = daysBetween(date, p.end) + 1;
  if (left <= 0) return false;
  if (isMinFreq(task.freq)) return daysLeft <= 2 && !isDone(task, date, idx);
  return left >= daysLeft && !isDone(task, date, idx);
}

function isFixedMust_(t, date) { return !isAccumFreq(t.freq) && !isBonus(t, date); }

// Completion rate of 必做 fixed tasks for one day. Leave days and days with nothing scheduled have rate null.
function dayStats(tasks, date, idx, leave) {
  if (leave[date]) return { leave: true, due: 0, done: 0, rate: null };
  var due = 0, done = 0;
  for (var i = 0; i < tasks.length; i++) {
    var t = tasks[i];
    if (!isFixedMust_(t, date) || !isScheduled(t, date) || isWaived(t, date, idx)) continue;
    due++;
    if (isDone(t, date, idx)) done++;
  }
  return { leave: false, due: due, done: done, rate: due ? done / due : null };
}

function bonusStats(tasks, date, idx) {
  var due = 0, done = 0;
  for (var i = 0; i < tasks.length; i++) {
    var t = tasks[i];
    if (!isBonus(t, date) || isCounterTask(t) || isFreeBonus(t) || isAccumFreq(t.freq) || !isScheduled(t, date)) continue;
    due++;
    if (isDone(t, date, idx)) done++;
  }
  return { due: due, done: done };
}

function taskStreak(task, date, idx, leave) {
  var n = 0, i;
  if (isAccumFreq(task.freq)) {
    var cur = date;
    for (i = 0; i < LOOKBACK_PERIODS; i++) {
      var r = periodRange(task.freq, cur);
      var met = periodTotal(task, idx, r.start, r.end) >= targetOf(task);
      if (met) n++;
      else if (i > 0) break;
      cur = addDays(r.start, -1);
    }
    return n;
  }
  var d = date;
  for (i = 0; i < LOOKBACK_DAYS; i++, d = addDays(d, -1)) {
    if (leave[d] || !isScheduled(task, d) || isWaived(task, d, idx)) continue;
    if (isDone(task, d, idx)) n++;
    else if (daysBetween(d, date) > GRACE_DAYS) break;
  }
  return n;
}

function overallStreak(tasks, date, idx, leave) {
  var n = 0, d = date;
  for (var i = 0; i < LOOKBACK_DAYS; i++, d = addDays(d, -1)) {
    var s = dayStats(tasks, d, idx, leave);
    if (s.rate === null) continue;
    if (s.rate >= OVERALL_THRESHOLD) n++;
    else if (daysBetween(d, date) > GRACE_DAYS) break;
  }
  return n;
}

// What the phone's home-screen widget shows: numbers only, no task names. week = Monday..Sunday, each
// ok (same bar as the streak) | leave | none (nothing required) | miss | open (today, not there yet) | future.
function widgetSummary(tasks, date, idx, leave) {
  var monday = addDays(date, -(weekdayOf(date) - 1)), week = [], today = dayStats(tasks, date, idx, leave);
  for (var i = 0; i < 7; i++) {
    var d = addDays(monday, i), s = dayStats(tasks, d, idx, leave);
    week.push(d > date ? 'future' : s.leave ? 'leave' : s.rate === null ? 'none' : s.rate >= OVERALL_THRESHOLD ? 'ok' : d === date ? 'open' : 'miss');
  }
  return { date: date, due: today.due, done: today.done, streak: overallStreak(tasks, date, idx, leave), leave: today.leave, week: week };
}

// 補登卡: the 必做 tasks still open on the last GRACE_DAYS days (newest first is not needed: oldest first), [{date, left}].
function backfillPending(tasks, today, idx, leave) {
  var out = [];
  for (var i = GRACE_DAYS; i >= 1; i--) {
    var d = addDays(today, -i), s = dayStats(tasks, d, idx, leave);
    if (!s.leave && s.due > s.done) out.push({ date: d, left: s.due - s.done });
  }
  return out;
}

// 一次補登: for today and the last GRACE_DAYS days (oldest first) the tasks still open that day, [{date, items: [{task, simple}]}].
// simple = ticks with one tap; tasks with options, the diet counters and the 記帳／餐費／日記 forms need their own screen.
function catchupDays(tasks, today, idx, leave) {
  var out = [];
  for (var i = GRACE_DAYS; i >= 0; i--) {
    var d = addDays(today, -i), items = [];
    if (leave && leave[d]) continue;
    for (var k = 0; k < tasks.length; k++) {
      var t = tasks[k];
      if (!t.active || isAccumFreq(t.freq) || !isScheduled(t, d) || isDone(t, d, idx) || isWaived(t, d, idx)) continue;
      items.push({ task: t, simple: !(t.options && t.options.length) && !/記帳|餐費|日記/.test(t.name || '') });
    }
    if (items.length) out.push({ date: d, items: items });
  }
  return out;
}

// Per-dimension completion of 必做 fixed tasks over [start, min(end, today)].
function dimensionRates(tasks, start, end, today, idx, leave) {
  var out = {}, last = end < today ? end : today;
  for (var d = start; d <= last; d = addDays(d, 1)) {
    if (leave[d]) continue;
    for (var i = 0; i < tasks.length; i++) {
      var t = tasks[i];
      if (!isFixedMust_(t, d) || !isScheduled(t, d) || isWaived(t, d, idx)) continue;
      var o = out[t.dim] || (out[t.dim] = { due: 0, done: 0, rate: null });
      o.due++;
      if (isDone(t, d, idx)) o.done++;
    }
  }
  for (var k in out) out[k].rate = out[k].due ? out[k].done / out[k].due : null;
  return out;
}

function dailyRates(tasks, start, end, idx, leave) {
  var out = [];
  for (var d = start; d <= end; d = addDays(d, 1)) out.push({ date: d, rate: dayStats(tasks, d, idx, leave).rate });
  return out;
}

// Extras for a period: how many 進階 days, how many 加分 check-ins, and how often each picked option was done.
// Option labels can carry a default amount ('深蹲*30'); a log note stores what was really done ('深蹲*25').
function parseOption(label) {
  var m = /^(.*?)\s*[*×]\s*(\d+)$/.exec(String(label).trim());
  return m ? { base: m[1].trim(), count: parseInt(m[2], 10) } : { base: String(label).trim(), count: 0 };
}

function noteItem(base, count) { return count > 0 ? base + '*' + count : base; }

function parseNote(note) {
  return String(note || '').split('、').filter(function (x) { return x; }).map(parseOption);
}

// Extras for a period: 進階 days, 加分 check-ins, per-option days (options) and summed amounts (reps), grouped by option name.
function periodExtras(tasks, logs, start, end) {
  var byId = {}, i;
  for (i = 0; i < tasks.length; i++) byId[tasks[i].id] = tasks[i];
  var out = { advanced: 0, bonus: 0, options: {}, reps: {} };
  for (i = 0; i < logs.length; i++) {
    var l = logs[i], t = byId[l.taskId];
    if (l.date < start || l.date > end || !t || isCounterTask(t)) continue;  // 飲食狀態 has its own summary (dietPeriod)
    if (l.tier === '進階') out.advanced++;
    if (isBonus(t, l.date) && !isAccumFreq(t.freq)) out.bonus++;
    if (moodOf(l.note)) continue;   // 今天心情 is not a move or an option
    parseNote(l.note).forEach(function (p) {
      out.options[p.base] = (out.options[p.base] || 0) + 1;
      if (p.count > 0) out.reps[p.base] = (out.reps[p.base] || 0) + p.count;
    });
  }
  return out;
}

// ---- Telegram reminders ----

// sent: {morning: true, ...} for today. Returns {send: slotKey|null, tasks: [...], bonus: n}.
function decideReminder(date, hhmm, sent, tasks, idx, leave) {
  if (leave[date]) return { send: null, tasks: [], bonus: 0 };
  var pending = tasks.filter(function (t) { return needsReminder(t, date, idx); });
  var bonusLeft = bonusStats(tasks, date, idx);
  for (var i = 0; i < SLOTS.length; i++) {
    var s = SLOTS[i];
    if (hhmm < s.at || hhmm >= s.until || sent[s.key]) continue;
    var list = pending;
    if (s.key === 'noon') list = pending.filter(function (t) { return t.slot === '早' || t.slot === '午'; });
    if (!list.length) return { send: null, tasks: [], bonus: 0 };
    return { send: s.key, tasks: list, bonus: s.key === 'evening' ? bonusLeft.due - bonusLeft.done : 0 };
  }
  return { send: null, tasks: [], bonus: 0 };
}

var SLOT_TITLES = {
  morning: '☀️ 今日必做',
  noon: '🌤 午間提醒，還沒做',
  evening: '🌙 今晚還沒做',
  followup: '⏰ 補提醒，還沒做'
};

function buildReminderText(slot, tasks, appUrl, bonus) {
  var lines = [SLOT_TITLES[slot] + '（' + tasks.length + '）'];
  for (var i = 0; i < tasks.length; i++) {
    var t = tasks[i];
    lines.push('• ' + (t.icon ? t.icon + ' ' : '') + t.name + (t.slot && t.slot !== '不限' ? '（' + t.slot + '）' : ''));
  }
  if (bonus > 0) lines.push('還有 ' + bonus + ' 項加分');
  if (appUrl) lines.push(appUrl);
  return lines.join('\n');
}

// Inline buttons: a plain task can be ticked from Telegram; tasks that need choices open the app instead.
function buildReminderKeyboard(tasks, date, appUrl) {
  var rows = [];
  for (var i = 0; i < tasks.length; i++) {
    var t = tasks[i], plain = !isAccumFreq(t.freq) && !(t.options && t.options.length);
    var label = (t.icon ? t.icon + ' ' : '') + t.name;
    if (plain) rows.push([{ text: '✓ ' + label, callback_data: 'c|' + t.id + '|' + date }]);
    else if (appUrl) rows.push([{ text: label + ' →', url: appUrl }]);
  }
  return rows;
}

// One periodic message per tick: quarter start (also covers month plan) > month plan > month report.
function decidePeriodic(date, hhmm, sent) {
  if (isQuarterStart(date) && hhmm >= '08:05' && !sent[date + '|quarterPlan']) return 'quarterPlan';
  if (toDate_(date).getUTCDate() === 1 && !isQuarterStart(date) && hhmm >= '08:00' && !sent[date + '|monthPlan']) return 'monthPlan';
  if (isLastDayOfMonth(date) && hhmm >= '20:00' && !sent[date + '|monthReport']) return 'monthReport';
  return null;
}

function buildMonthReport(tasks, date, idx, leave, logs) {
  var start = monthKey(date) + '-01';
  var rates = dimensionRates(tasks, start, date, date, idx, leave);
  var lines = ['📊 ' + monthKey(date) + ' 月統計（必做）'];
  for (var k in rates) lines.push(k + '：' + Math.round(rates[k].rate * 100) + '%（' + rates[k].done + '/' + rates[k].due + '）');
  tasks.forEach(function (t) {
    if (t.active && (t.freq === 'monthly_n' || t.freq === 'monthly_min')) {
      var p = progress(t, date, idx);
      lines.push(t.name + '：' + p.done + '/' + p.target + (isMinFreq(t.freq) ? ' 分' : ''));
    }
  });
  if (logs) {
    var x = periodExtras(tasks, logs, start, date);
    lines.push('進階 ' + x.advanced + ' 次・加分 ' + x.bonus + ' 次');
  }
  return lines.join('\n');
}

function buildPlanText(kind, date, goals) {
  var title = kind === 'quarterPlan' ? '🗓 新的一季開始，做季規劃：' + quarterKey(date) : '📅 新的一月開始，做月規劃：' + monthKey(date);
  var lines = [title];
  var key = kind === 'quarterPlan' ? quarterKey(date) : monthKey(date);
  (goals || []).forEach(function (g) { if (g.period === key && !g.done) lines.push('• ' + g.name); });
  return lines.join('\n');
}

// ---- Training menu (the 「訓練」 tab): what you CAN do today. Never a to-do: nothing here affects 必做 rates or streaks. ----
// One merged plan (10/26): home strength A/B (kettlebell + band), Zone 2, your fixed yoga classes
// and the Saturday gym session, plus at most one 5-minute mobility / pelvic-floor item a day. The old Samsung run plan is retired.
// Week 1 starts on `start` (a Monday). Weekday numbers: 1 = Monday ... 7 = Sunday.
//
// Every item has a tier so the week can be sized to the time you really have:
//   'min' = the core of the week (what to keep when busy), 'std' = the full plan, 'opt' = only if you feel like it.
//   fixed items (your classes, the gym) are counted on their own.

var TRAIN_WEEKS = 12;
var CYCLE_FROM = '2027-01-11';   // a Monday: from here on the same week repeats (每週循環), whatever trainStart says; the 12-week plan ends the day before
var TRAIN_STATES = ['精神好', '普通', '疲勞'];

// Zone 2 minutes by week: Tuesday, and the long Sunday one, plus a short Thursday one. 11/16: scaled up 1.5x to fit a weekly goal of 150 minutes
// (walks inside the Zone 2 heart-rate band count too, see trainplan.js); the weekly tiers shown in the week card are 150 / 200 / 250.
var Z2_TUE = [60, 60, 60, 60, 60, 68, 68, 68, 68, 68, 68, 60];
var Z2_SUN = [75, 75, 83, 83, 90, 90, 90, 98, 98, 98, 105, 83];
var Z2_THU = 38;

var STRENGTH_LOWER = ['腿推或深蹲　4 × 6–10', '羅馬尼亞硬舉　3 × 8–12', '保加利亞分腿蹲　3 × 每側 8–12（先在無痛範圍）', '臀推　3 × 10–15', '腿彎舉　3 × 12–15', '小腿提踵　3 × 15–20（小腿不適就減量）', '靠牆靜蹲　2 × 45–90 秒'];
var STRENGTH_UPPER = ['臥推或伏地挺身　3 × 8–12', '坐姿划船　3 × 10–15', '高位下拉　3 × 10–15', '肩推　3 × 8–12', '臀橋　3 × 15–20（頂端停 1–2 秒）', 'Pallof press　3 × 每側 12', 'Dead bug　3 × 每側 10', '臀橋等長　2 × 30–45 秒'];
var PELVIC_MOVES = ['慢收縮：輕到中等力收縮 5 秒、完全放鬆 5 秒，共 8 次（正常呼吸，不憋氣）', '快速收縮：收 1 秒、放 1 秒，共 10 次', '腹式呼吸與放鬆 1–2 分鐘', '若有疼痛、排尿不適或會陰緊繃，先不要加量，請專業人員評估'];
var HIP_MOVES = ['髖屈肌伸展（弓箭步）　每側 30–45 秒', '4 字（鴿式）伸展　每側 30–45 秒', '90/90 髖轉換　8 次', '全程不痛、不彈震，呼吸放鬆'];


function trainItem_(id, kind, title, icon, minutes, detail, easy, up, extra) {
  var o = { id: id, kind: kind, title: title, icon: icon, minutes: minutes, detail: detail, easy: easy, up: up || '', fixed: false, tier: 'opt', time: '白天' };
  for (var k in (extra || {})) o[k] = extra[k];
  return o;
}

// 力量 A／B 日（11/23）：實際上多半去健身房，所以這兩天改成「健身房優先、在家也行」，兩種都抵同一格（力量每週最低 2 次、標準 3 次，不分地點）。
// A＝下肢、B＝上肢＋臀髖（和週六健身房的兩套同一份清單）；id 與 kind 不變（home-a／home-b、strength-home），歷史紀錄與配額邏輯照舊。
function homeStrengthItem_(day) {
  return trainItem_(day === 'A' ? 'home-a' : 'home-b', 'strength-home', '力量 ' + day + ' 日（健身房／居家）', '🦾', 45,
    ['🏋️ 健身房版（' + (day === 'A' ? '下肢' : '上肢＋臀髖') + '）：器材清單在下面，勾選這次做了哪些、記幾組幾下幾公斤；RPE 7–8，保留 2–3 次餘力',
      '🏠 居家版：切到「居家」，壺鈴＋彈力帶清單，核心動作已經包含在內',
      '兩種都算這一格，也可以換天做'],
    '每個動作做 2 組，或只做前 3 個動作', '主要動作各多做 1 組，下放放慢到 4 秒', { day: day, tier: 'min', time: '白天或晚上' });
}

function zone2Item_(id, title, minutes, tier) {
  return trainItem_(id, 'run', title, '🏃', minutes, ['輕鬆配速（RPE 3–4／10），能完整說完一句話', '下雨：健身房跑步機、或公寓樓梯快走'],
    '縮短到 25–30 分，或改快走', '', { planned: minutes, isRun: true, tier: tier });
}

// The home interval left the plan on 2026-12-29 (v58). Old rows, 'kb-interval' included, still count as an interval session.
function trainCanonItem_(id) { return id === 'kb-interval' ? 'home-interval' : id; }

function gymItem_(week) {
  var lower = week % 2 === 1;
  return trainItem_(lower ? 'strength-lower' : 'strength-upper', 'strength', '重訓（健身房）：' + (lower ? '下肢' : '上肢＋臀髖'), '🏋️', 60,
    (lower ? STRENGTH_LOWER : STRENGTH_UPPER).concat(['RPE 7–8，保留 2–3 次餘力；髖緊就縮小動作幅度']),
    '每個動作減成 2 組，或只做伸展與活動度', '主要動作各多做 1 組，仍保留 2–3 次餘力', { fixed: true, tier: 'std', time: '晚上' });
}

function yogaItem_() {
  return trainItem_('yoga', 'yoga', '瑜珈課', '🧘', 60, ['固定課程'], '', '', { fixed: true, tier: 'std', time: '晚上' });
}

function pelvicItem_() { return trainItem_('pelvic', 'pelvic', '骨盆底控制與呼吸', '🫁', 5, PELVIC_MOVES, '只做腹式呼吸放鬆', ''); }
function hipItem_() { return trainItem_('hip', 'mobility', '髖部放鬆 5 分', '🤸', 5, HIP_MOVES, '', ''); }

// 每週循環: strength twice (下肢 and 上肢, Tuesday and Saturday, swapped every other week), Zone 2 on Monday and a long one on Sunday, yoga on
// Wednesday and Thursday, Friday off. The Thursday run and the Saturday walk are extras.
function cycleItems_(wd, n) {
  var tueLower = n % 2 === 1;
  function lift(day) { return Object.assign(homeStrengthItem_(day), { title: '重訓 ' + day + '：' + (day === 'A' ? '下肢' : '上肢＋臀髖') + '（健身房／居家）' }); }
  if (wd === 1) return [zone2Item_('run-z2', 'Zone 2 60 分', 60, 'std'), pelvicItem_()];
  if (wd === 2) return [lift(tueLower ? 'A' : 'B'), hipItem_()];
  if (wd === 3) return [yogaItem_()];
  if (wd === 4) return [yogaItem_(), zone2Item_('run-short', 'Zone 2 短 ' + Z2_THU + ' 分（走路或慢跑，可選）', Z2_THU, 'opt')];
  if (wd === 5) return [pelvicItem_()];
  if (wd === 6) return [lift(tueLower ? 'B' : 'A'), Object.assign(zone2Item_('run-walk', '戶外走路 30 分（可選）', 30, 'opt'),
    { icon: '🚶', easy: '隨意走走，不管心率', detail: ['走快一點、還能說話的速度；心率進 Zone 2 才會抵有氧', '下雨就跳過'] })];
  return [zone2Item_('run-long', '長 Zone 2 80 分', 80, 'min'), pelvicItem_()];
}

// -> {week, started, cycle, items:[...]} for one date. start: 'YYYY-MM-DD' of week 1's Monday. cycle: the repeating week; week then counts from CYCLE_FROM.
function trainingMenu(date, start) {
  var diff = daysBetween(start, date);
  if (diff < 0) return { week: 0, started: false, cycle: false, items: [] };
  if (date >= CYCLE_FROM) {
    var n = Math.floor(daysBetween(CYCLE_FROM, date) / 7) + 1;
    return { week: n, started: true, cycle: true, items: cycleItems_(weekdayOf(date), n) };
  }
  var week = Math.min(Math.floor(diff / 7) + 1, TRAIN_WEEKS), wd = weekdayOf(date), items = [];
  if (wd === 1) items = [homeStrengthItem_('A'), pelvicItem_()];
  else if (wd === 2) items = [zone2Item_('run-z2', 'Zone 2 ' + Z2_TUE[week - 1] + ' 分', Z2_TUE[week - 1], 'std'), hipItem_()];
  else if (wd === 3) items = [yogaItem_()];
  else if (wd === 4) items = [yogaItem_(), zone2Item_('run-short', 'Zone 2 短 ' + Z2_THU + ' 分（走路或慢跑）', Z2_THU, 'opt'), hipItem_()];
  else if (wd === 5) items = [homeStrengthItem_('B'), pelvicItem_()];
  else if (wd === 6) items = [gymItem_(week)];
  else items = [zone2Item_('run-long', '長 Zone 2 ' + Z2_SUN[week - 1] + ' 分', Z2_SUN[week - 1], 'min'), pelvicItem_()];
  return { week: week, started: true, cycle: false, items: items };
}

// The week that contains `date`, sized three ways: the core you keep when busy (min), the full plan (std), and the extras (opt).
// Your fixed classes and the gym session are counted apart. -> {min, std, opt, fixed}, all in minutes.
function trainingWeekLoad(date, start) {
  var monday = addDays(date, -(weekdayOf(date) - 1)), out = { min: 0, std: 0, opt: 0, fixed: 0 };
  for (var i = 0; i < 7; i++) {
    var m = trainingMenu(addDays(monday, i), start);
    m.items.forEach(function (it) {
      if (it.fixed) { out.fixed += it.minutes; return; }
      if (it.tier === 'min') { out.min += it.minutes; out.std += it.minutes; }
      else if (it.tier === 'std') out.std += it.minutes;
      else out.opt += it.minutes;
    });
  }
  return out;
}

// 開機提醒: today's suggested training items that are still open, from the rolling week plan (see trainplan.js), without the pelvic-floor one
// ([] before the plan starts or once everything is done). workouts: the watch rows (optional).
function trainingReminder(date, start, trainLogs, workouts, zone) {
  var plan = trainingWeekPlan(date, start, trainLogs || [], workouts || [], date, zone);
  if (!plan.started) return [];
  var day = plan.days.filter(function (d) { return d.date === date; })[0];
  // the pelvic-floor item stays off a screen others may see (same rule as Telegram)
  return day ? day.items.filter(function (it) { return it.status === 'planned' && it.id !== 'pelvic'; }) : [];
}

// What to show for an item given today's state (精神好 / 普通 / 疲勞).
function trainVariant(item, state) {
  if (state === '疲勞' && item.easy) return { label: '輕鬆版', text: item.easy };
  if (state === '精神好' && item.up) return { label: '進階版', text: item.up };
  return null;
}

// Plain facts for the week containing `date`: sessions done and minutes. trainLogs: [{date, item, minutes}].
function trainingSummary(date, trainLogs) {
  var start = addDays(date, -(weekdayOf(date) - 1)), end = addDays(start, 6), sessions = 0, minutes = 0;
  for (var i = 0; i < trainLogs.length; i++) {
    var l = trainLogs[i];
    if (String(l.item).charAt(0) === '_' || l.date < start || l.date > end) continue;
    sessions++;
    minutes += Number(l.minutes) || 0;
  }
  return { sessions: sessions, minutes: minutes, start: start, end: end };
}

// One line for the morning Telegram message. Pelvic-floor items never go to Telegram.
// With `train` / `workouts` (this week's rows) the line follows the rolling week plan and lists only what is still suggested today;
// without them it is the plain menu of the day, as before.
function buildTrainingLine(date, start, train, workouts, zone) {
  var items;
  if (train === undefined && workouts === undefined) items = trainingMenu(date, start).items;
  else {
    var plan = trainingWeekPlan(date, start, train || [], workouts || [], date, zone);
    var day = plan.started ? plan.days.filter(function (d) { return d.date === date; })[0] : null;
    items = day ? day.items.filter(function (it) { return it.status === 'planned'; }) : [];
  }
  var titles = items.filter(function (t) { return t.kind !== 'pelvic'; }).map(function (t) { return t.title; });
  return titles.length ? '🏃 今天可以練（不強制）：' + titles.join('、') : '';
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    trainCanonItem_: trainCanonItem_, addDays: addDays, weekdayOf: weekdayOf, daysBetween: daysBetween, monthKey: monthKey, quarterKey: quarterKey,
    isLastDayOfMonth: isLastDayOfMonth, isQuarterStart: isQuarterStart, periodRange: periodRange, indexLogs: indexLogs,
    indexLeave: indexLeave, isScheduled: isScheduled, isDue: isDue, progress: progress, needsReminder: needsReminder,
    dayStats: dayStats, bonusStats: bonusStats, taskStreak: taskStreak, overallStreak: overallStreak,
    dimensionRates: dimensionRates, dailyRates: dailyRates, periodExtras: periodExtras, decideReminder: decideReminder,
    buildReminderText: buildReminderText, buildReminderKeyboard: buildReminderKeyboard, decidePeriodic: decidePeriodic,
    buildMonthReport: buildMonthReport, buildPlanText: buildPlanText, minutesOn: minutesOn, tierOn: tierOn, parseOption: parseOption, noteItem: noteItem, parseNote: parseNote, iconOf: iconOf, SLOTS: SLOTS,
    trainingMenu: trainingMenu, trainingWeekLoad: trainingWeekLoad, trainVariant: trainVariant, trainingSummary: trainingSummary,
    buildTrainingLine: buildTrainingLine, TRAIN_STATES: TRAIN_STATES
  };
}

// Gamification: skills, levels, star coins, achievements, clean days, limited-time challenges.
// Everything is derived from the same logs the rest of the app uses (nothing extra is stored), so old check-ins count too.
// Concatenated after logic.js by build.py; it uses logic.js functions (dayStats, isScheduled, indexLogs, ...) directly.
//
// data = {tasks, logs, leave, train, slips, slipItems, redemptions, challenges, settings}
//   logs:        {date, taskId, tier, minutes, note, ts}
//   train:       {date, item, minutes, ...}
//   slips:       {date, item}            item = 扣分項 id
//   slipItems:   {id, name, icon, active}
//   redemptions: {date, rewardId, name, cost}
//   challenges:  {date, move, level, result ('成功'|'失敗'|'放棄')}
//   events:      see events.js

var SKILLS = ['體能', '健康', '財商', '學習', '關係'];

var SKILL_TITLES = {
  '體能': ['動起來的人', '晨動者', '規律運動者', '穩定跑者', '體能新星', '肌耐力玩家', '耐力戰士', '鐵人預備軍', '精實身形', '體能大師',
    '耐力玩家', '間歇掌控者', '力量鍛造師', '全能運動家', '體能宗師', '不倦的行者', '鋼鐵意志', '耐力傳奇', '巔峰身形', '體能傳說'],
  '健康': ['養生新手', '早睡嘗試者', '補水達人', '規律生活者', '血糖守護者', '睡眠管理師', '身心平衡者', '健康職人', '養生達人', '健康大師',
    '作息建築師', '飲食設計師', '恢復力專家', '身心守護者', '健康宗師', '長壽習慣家', '能量管理者', '自癒力達人', '養生傳奇', '健康傳說'],
  '財商': ['記帳新手', '帳目小幫手', '收支觀察者', '預算管理者', '資產園丁', '現金流掌舵手', '理財策略家', '複利信徒', '財務自由路上人', '財商大師',
    '現金流守門人', '資產配置家', '風險管理者', '長期主義者', '財商宗師', '複利建築師', '被動收入築夢者', '財務自由先行者', '財富智者', '財商傳說'],
  '學習': ['好奇寶寶', '閱讀者', '筆記常客', '知識探險家', '持續進修者', '深度思考者', '學習職人', '跨域整合者', '知識建築師', '學習大師',
    '持續閱讀者', '筆記系統家', '概念連結者', '終身學習者', '學習宗師', '知識整合家', '思想實驗家', '洞察獵人', '智慧傳承者', '學習傳說'],
  '關係': ['打招呼的人', '傾聽者', '暖心聯絡人', '關係經營者', '可靠夥伴', '自我覺察者', '溫暖支柱', '情感智者', '人際橋梁', '關係大師',
    '默契培養者', '陪伴專家', '衝突調解者', '信任建構者', '關係宗師', '溫度傳遞者', '家人的避風港', '友誼園丁', '深度連結者', '關係傳說']
};

// Extra star coins when a skill reaches one of these levels (on top of the +5 every level gives).
var TIER_PROMO = { 4: 10, 7: 20, 10: 40, 15: 80, 20: 150 };
var STREAK_COINS = { 7: 10, 14: 20, 30: 40, 60: 80, 100: 150 };
var WEEKEND_EARLY_HOUR = 12;    // 假日早鳥: weekend morning workout before this hour
var WEEKEND_EARLY_COINS = 4;    // on top of the usual 2 for a qualified day
var TOTAL_TITLES = ['新手', '起步者', '穩定者', '前進者', '實踐者', '行動家', '磨練者', '達人', '名家', '宗師', '圓滿'];
var GAME_LOOKBACK_DAYS = 800;
var CHALLENGE_DRAWS_PER_DAY = 3;
var CHALLENGE_REWARDED_PER_DAY = 2;

// Cumulative skill points needed to be at level L: each level costs 10 + 3 * (L - 1) more than the one before.
function levelCum(L) { return L <= 1 ? 0 : 10 * (L - 1) + 3 * (L - 1) * (L - 2) / 2; }

function levelOf(sp) {
  var L = 1;
  while (levelCum(L + 1) <= sp) L++;
  return L;
}

function skillTitle(skill, level) {
  var t = SKILL_TITLES[skill];
  if (!t) return '';
  return level <= 20 ? t[level - 1] : t[19] + ' Lv.' + level;
}

function tierName(level) {
  if (level >= 20) return '傳說';
  if (level >= 15) return '宗師';
  if (level >= 10) return '大師';
  if (level >= 7) return '高階';
  if (level >= 4) return '進階';
  return '初階';
}

function levelFrame(level) { return level >= 20 ? 'rainbow' : level >= 15 ? 'gold' : level >= 10 ? 'silver' : ''; }

function totalTitle(total) { return TOTAL_TITLES[Math.min(10, Math.floor(total / 10))]; }

// The skill a task trains: its own 技能 field, else a guess from its dimension and name. '' = none (娛樂, 工作).
function skillOf(task) {
  if (task.skill === '無') return '';
  if (SKILLS.indexOf(task.skill) >= 0) return task.skill;
  var d = task.dim, n = task.name || '';
  if (d === '財商') return '財商';
  if (d === '學習') return '學習';
  if (d === '情緒') return '關係';
  if (d === '健康') return /睡|水|保養|血糖|拉筋|就寢|喝|吃|菜|醋/.test(n) ? '健康' : '體能';
  return '';
}

function groupBy_(rows, key) {
  var out = {};
  for (var i = 0; i < rows.length; i++) (out[rows[i][key]] || (out[rows[i][key]] = [])).push(rows[i]);
  return out;
}

function daysInMonth_(ym) {
  return new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7), 0)).getUTCDate();
}

// Achievement catalogue. test(S) looks at the running state S after each day; the first day it is true is the unlock date.
var ACHIEVEMENTS = [
  { id: 's3', cat: '連續', name: '起步', desc: '連續 3 天達標', coins: 0, test: function (S) { return S.streak >= 3; } },
  { id: 's7', cat: '連續', name: '一週不間斷', desc: '連續 7 天達標', coins: 0, test: function (S) { return S.streak >= 7; } },
  { id: 's14', cat: '連續', name: '兩週堅持', desc: '連續 14 天達標', coins: 0, test: function (S) { return S.streak >= 14; } },
  { id: 's21', cat: '連續', name: '習慣養成', desc: '連續 21 天達標', coins: 0, test: function (S) { return S.streak >= 21; } },
  { id: 's30', cat: '連續', name: '滿月', desc: '連續 30 天達標', coins: 0, test: function (S) { return S.streak >= 30; } },
  { id: 's60', cat: '連續', name: '兩個月', desc: '連續 60 天達標', coins: 0, test: function (S) { return S.streak >= 60; } },
  { id: 's100', cat: '連續', name: '百日', desc: '連續 100 天達標', coins: 0, test: function (S) { return S.streak >= 100; } },
  { id: 'p1', cat: '完美日', name: '第一次完美', desc: '第一次必做 100% 完成', coins: 3, test: function (S) { return S.perfectCount >= 1; } },
  { id: 'p3', cat: '完美日', name: '三連完美', desc: '連續 3 個完美日', coins: 5, test: function (S) { return S.perfectStreak >= 3; } },
  { id: 'p10', cat: '完美日', name: '十全十美', desc: '累計 10 個完美日', coins: 5, test: function (S) { return S.perfectCount >= 10; } },
  { id: 'p30', cat: '完美日', name: '完美收藏家', desc: '累計 30 個完美日', coins: 10, test: function (S) { return S.perfectCount >= 30; } },
  { id: 'p100', cat: '完美日', name: '百分百', desc: '累計 100 個完美日', coins: 20, test: function (S) { return S.perfectCount >= 100; } },
  { id: 'w1', cat: '每週', name: '一週五天', desc: '一週內達標 5 天', coins: 3, test: function (S) { return S.weekQual >= 5 || S.weekRun >= 1; } },
  { id: 'w4', cat: '每週', name: '四週穩定', desc: '連續 4 週，每週都達標 5 天', coins: 10, test: function (S) { return S.weekRunNow >= 4; } },
  { id: 'k3', cat: '技能', name: '新手畢業', desc: '任一技能到 Lv3', coins: 5, test: function (S) { return S.maxLevel >= 3; } },
  { id: 'k5', cat: '技能', name: '漸入佳境', desc: '任一技能到 Lv5', coins: 5, test: function (S) { return S.maxLevel >= 5; } },
  { id: 'k10', cat: '技能', name: '大師誕生', desc: '任一技能到 Lv10', coins: 15, test: function (S) { return S.maxLevel >= 10; } },
  { id: 'k15', cat: '技能', name: '宗師之路', desc: '任一技能到 Lv15', coins: 20, test: function (S) { return S.maxLevel >= 15; } },
  { id: 'k20', cat: '技能', name: '傳說誕生', desc: '任一技能到 Lv20', coins: 20, test: function (S) { return S.maxLevel >= 20; } },
  { id: 'a3', cat: '技能', name: '均衡發展', desc: '五個技能都到 Lv3', coins: 10, test: function (S) { return S.minLevel >= 3; } },
  { id: 'a5', cat: '技能', name: '全面進化', desc: '五個技能都到 Lv5', coins: 15, test: function (S) { return S.minLevel >= 5; } },
  { id: 'a10', cat: '技能', name: '五星全能', desc: '五個技能都到 Lv10', coins: 20, test: function (S) { return S.minLevel >= 10; } },
  { id: 'a20', cat: '技能', name: '圓滿', desc: '五個技能都到 Lv20', coins: 20, test: function (S) { return S.minLevel >= 20; } },
  { id: 't1', cat: '體能', name: '第一次訓練', desc: '在訓練頁完成第一次訓練', coins: 3, test: function (S) { return S.trainTotal >= 1; } },
  { id: 'tw4', cat: '體能', name: '一週四練', desc: '一週內完成 4 次訓練', coins: 5, test: function (S) { return S.weekTrain >= 4; } },
  { id: 'r600', cat: '體能', name: '跑滿 10 小時', desc: '累計跑步 600 分鐘', coins: 5, test: function (S) { return S.runTotal >= 600; } },
  { id: 'r1200', cat: '體能', name: '跑滿 20 小時', desc: '累計跑步 1200 分鐘', coins: 10, test: function (S) { return S.runTotal >= 1200; } },
  { id: 'r3000', cat: '體能', name: '跑滿 50 小時', desc: '累計跑步 3000 分鐘', coins: 20, test: function (S) { return S.runTotal >= 3000; } },
  { id: 'rw4', cat: '體能', name: '跑步四週達標', desc: '連續 4 週達到每週跑步目標', coins: 10, test: function (S) { return S.runWeekNow >= 4; } },
  { id: 'rw8', cat: '體能', name: '跑步八週達標', desc: '連續 8 週達到每週跑步目標', coins: 15, test: function (S) { return S.runWeekNow >= 8; } },
  { id: 'k10k', cat: '體能', name: '10 公里完成', desc: '完成三星練跑教練的 10 公里等級測試', coins: 15, test: function (S) { return S.test10k; } },
  { id: 'p12', cat: '體能', name: '走完 12 週計畫', desc: '訓練計畫走到第 12 週', coins: 20, test: function (S) { return S.plan12; } },
  { id: 'lr60', cat: '夢想', name: '長跑一小時', desc: '單次跑步滿 60 分鐘', coins: 3, test: function (S) { return S.runLongest >= 60; } },
  { id: 'lr90', cat: '夢想', name: '長跑九十分', desc: '單次跑步滿 90 分鐘', coins: 5, test: function (S) { return S.runLongest >= 90; } },
  { id: 'lr120', cat: '夢想', name: '長跑兩小時', desc: '單次跑步滿 120 分鐘，半馬等級的耐力', coins: 10, test: function (S) { return S.runLongest >= 120; } },
  { id: 'y10', cat: '夢想', name: '瑜珈入門', desc: '手錶記到瑜伽累計 10 次', coins: 3, test: function (S) { return S.yogaTotal >= 10; } },
  { id: 'y30', cat: '夢想', name: '瑜珈常客', desc: '手錶記到瑜伽累計 30 次', coins: 8, test: function (S) { return S.yogaTotal >= 30; } },
  { id: 'y60', cat: '夢想', name: '瑜珈達人', desc: '手錶記到瑜伽累計 60 次', coins: 15, test: function (S) { return S.yogaTotal >= 60; } },
  { id: 'lf20', cat: '夢想', name: '重訓起步', desc: '重量訓練累計打卡 20 次', coins: 5, test: function (S) { return S.liftTotal >= 20; } },
  { id: 'lf50', cat: '夢想', name: '重訓老手', desc: '重量訓練累計打卡 50 次', coins: 10, test: function (S) { return S.liftTotal >= 50; } },
  { id: 'lf100', cat: '夢想', name: '重訓百次', desc: '重量訓練累計打卡 100 次', coins: 20, test: function (S) { return S.liftTotal >= 100; } },
  { id: 'cv50', cat: '夢想', name: '被動收入過半', desc: '被動收入覆蓋率達 50%（近 13 個月被動收入除以支出）', coins: 10, test: function (S) { return S.cov50; } },
  { id: 'cv100', cat: '夢想', name: '被動收入打平', desc: '被動收入覆蓋率達 100%，被動收入已能支應支出', coins: 25, test: function (S) { return S.cov100; } },
  { id: 'cv150', cat: '夢想', name: '被動收入有餘', desc: '被動收入覆蓋率達 150%', coins: 30, test: function (S) { return S.cov150; } },
  { id: 'c1', cat: '限時挑戰', name: '第一次挑戰成功', desc: '限時挑戰第一次成功', coins: 3, test: function (S) { return S.chTotal >= 1; } },
  { id: 'c10', cat: '限時挑戰', name: '挑戰十次', desc: '限時挑戰累計成功 10 次', coins: 8, test: function (S) { return S.chTotal >= 10; } },
  { id: 'c30', cat: '限時挑戰', name: '挑戰三十次', desc: '限時挑戰累計成功 30 次', coins: 15, test: function (S) { return S.chTotal >= 30; } },
  { id: 'c2', cat: '限時挑戰', name: '一天雙殺', desc: '同一天挑戰成功 2 次', coins: 5, test: function (S) { return S.chDay >= 2; } },
  { id: 'cl7', cat: '清爽', name: '清爽一週', desc: '任一扣分項連續乾淨 7 天', coins: 5, test: function (S) { return S.cleanMax >= 7; } },
  { id: 'cl14', cat: '清爽', name: '清爽兩週', desc: '任一扣分項連續乾淨 14 天', coins: 8, test: function (S) { return S.cleanMax >= 14; } },
  { id: 'cl30', cat: '清爽', name: '清爽一個月', desc: '任一扣分項連續乾淨 30 天', coins: 15, test: function (S) { return S.cleanMax >= 30; } },
  { id: 'cl2', cat: '清爽', name: '雙清爽兩週', desc: '炸物和飲酒同時連續乾淨 14 天', coins: 10, test: function (S) { return S.cleanCombo >= 14; } },
  { id: 'h30', cat: '習慣養成', name: '三十次達人', desc: '同一個任務累計完成 30 次', coins: 5, test: function (S) { return S.doneMax >= 30; } },
  { id: 'h100', cat: '習慣養成', name: '百次達人', desc: '同一個任務累計完成 100 次', coins: 15, test: function (S) { return S.doneMax >= 100; } },
  { id: 'low10', cat: '習慣養成', name: '再累也有做', desc: '用「最低版」守住習慣累計 10 次', coins: 8, test: function (S) { return S.low >= 10; } },
  { id: 'glu30', cat: '習慣養成', name: '血糖守護', desc: '血糖措施累計完成 30 次', coins: 8, test: function (S) { return S.glucose >= 30; } },
  { id: 'r1', cat: '犒賞', name: '犒賞自己', desc: '第一次兌換獎勵', coins: 3, test: function (S) { return S.redCount >= 1; } },
  { id: 'we2', cat: '假日', name: '假日早起', desc: '連續 2 個假日早上 12 點前完成晨間鍛鍊', coins: 5, test: function (S) { return S.weekendRun >= 2; } },
  { id: 'we4', cat: '假日', name: '假日不賴床', desc: '連續 4 個假日早上 12 點前完成晨間鍛鍊', coins: 10, test: function (S) { return S.weekendRun >= 4; } },
  { id: 'we8', cat: '假日', name: '假日戰士', desc: '連續 8 個假日早上 12 點前完成晨間鍛鍊', coins: 20, test: function (S) { return S.weekendRun >= 8; } },
  { id: 'ev1', cat: '活動', name: '第一次加入', desc: '完成第一個快閃', coins: 3, test: function (S) { return S.evFlash >= 1; } },
  { id: 'ev20', cat: '活動', name: '閃電俠', desc: '快閃累計完成 20 個', coins: 8, test: function (S) { return S.evFlash >= 20; } },
  { id: 'ev60', cat: '活動', hidden: true, name: '雷神', desc: '快閃累計完成 60 個', coins: 15, test: function (S) { return S.evFlash >= 60; } },
  { id: 'evline', cat: '活動', name: '連成一線', desc: '九宮格第一次連成一線', coins: 5, test: function (S) { return S.evLines >= 1; } },
  { id: 'evalbum', cat: '活動', hidden: true, name: '收藏家', desc: '收集冊第一次全部翻開', coins: 10, test: function (S) { return S.evAlbums >= 1; } },
  { id: 'hid1', cat: '隱藏', hidden: true, name: '早鳥', desc: '早上 6 點前完成晨間鍛鍊', coins: 5, test: function (S) { return S.early; } },
  { id: 'hid2', cat: '隱藏', hidden: true, name: '滿分一天', desc: '一天內必做和加分全部完成', coins: 8, test: function (S) { return S.fullDay; } },
  { id: 'hid3', cat: '隱藏', hidden: true, name: '七天全勤', desc: '連續 7 天達標，而且沒用請假日', coins: 8, test: function (S) { return S.noLeave7; } }
];

// 免責券 owned = redeemed rewards of type 免責券 minus the waivers already used.
// extra: tickets won in 活動 (events.js).
function ticketsLeft(redemptions, exempts, extra) {
  var bought = extra || 0;
  (redemptions || []).forEach(function (r) { if (r.type === '免責券') bought++; });
  return Math.max(0, bought - (exempts || []).length);
}

function emptyGame_(today) {
  var skills = {};
  SKILLS.forEach(function (s) {
    skills[s] = { sp: 0, level: 1, title: skillTitle(s, 1), tier: tierName(1), frame: '', levelStart: 0, nextAt: levelCum(2), toNext: levelCum(2), gain: 0 };
  });
  return {
    today: today, skills: skills, totalLevel: 5, totalTitle: totalTitle(5), coins: { earned: 0, spent: 0, balance: 0, drinks: 0, gain: 0 }, events: [],
    achievements: ACHIEVEMENTS.map(function (a) { return { id: a.id, cat: a.cat, name: a.name, desc: a.desc, coins: a.coins, hidden: !!a.hidden, unlocked: false, date: '' }; }),
    streak: { current: 0, best: 0 }, perfectCount: 0, qualifiedTotal: 0, tickets: 0,
    month: { key: monthKey(today), qualified: 0, leave: 0, days: daysInMonth_(monthKey(today)) }, clean: []
  };
}

// ---- 乾淨天數 ----
// The 扣分紀錄 tab got its last row on 2026-11-01: from the next day the meal tasks record the same things, so the days are read from there
// (before this, no new rows meant every day looked clean). 熬夜 follows the 就寢 task, which the watch ticks from the time you fell asleep.
var CLEAN_FROM_DIET = '2026-11-02';
var CLEAN_FOOD_ = { '炸物': '🍟', '飲酒': '🍷', '含糖飲料': '🥤', '甜點': '🍩' };
var CLEAN_MIN_MEALS = 2;

// -> 'slip' | 'clean' | '' (unknown: the day neither counts nor breaks the streak). dayLogs: the logs of day d.
function cleanDayOf_(name, tasks, dayLogs, d, today, idx) {
  if (CLEAN_FOOD_[name]) {
    var day = dietDay(tasks, dayLogs, d);
    if (!day) return '';
    if (day.counts[CLEAN_FOOD_[name]] > 0) return 'slip';
    return day.logged.length >= CLEAN_MIN_MEALS && d !== today ? 'clean' : '';   // today is not over yet
  }
  if (name === '熬夜') {
    var bed = tasks.filter(function (t) { return t.active && /就寢/.test(t.name || ''); })[0];
    if (!bed || !dayLogs.length) return '';
    if (isDone(bed, d, idx)) return 'clean';
    return daysBetween(d, today) > GRACE_DAYS ? 'slip' : '';   // the watch data for last night may still be on its way
  }
  return '';
}

function computeGame(data, today) {
  var tasks = data.tasks || [], logs = data.logs || [], train = data.train || [], leaveArr = data.leave || [];
  var slips = data.slips || [], items = data.slipItems || [], reds = data.redemptions || [], chs = (data.challenges || []).concat(evMoves(data));
  var settings = data.settings || {};
  var idx = indexLogs(logs, data.exempts || [], extrasFrom(train, data.settings)), leave = indexLeave(leaveArr);
  var byId = {};
  tasks.forEach(function (t) { byId[t.id] = t; });
  var logsBy = groupBy_(logs, 'date'), trainBy = groupBy_(train, 'date'), slipsBy = groupBy_(slips, 'date');
  var chBy = groupBy_(chs, 'date'), redBy = groupBy_(reds, 'date');
  var workBy = groupBy_(data.workouts || [], 'date');
  var covHits = parseDreamCovHits(settings.dreamCov);
  var moved = moveDays(data), wins = eventWins(data, today), drinks = drinkSpend(data, today);

  var first = '';
  function lower_(d) { if (d && (!first || d < first)) first = d; }
  logs.forEach(function (l) { lower_(l.date); });
  train.forEach(function (r) { lower_(r.date); });
  tasks.forEach(function (t) { lower_(t.since); });
  if (!first) { var none = emptyGame_(today); none.drink = drinks; none.tickets = wins.tickets; return none; }
  var floor = addDays(today, -GAME_LOOKBACK_DAYS);
  var start = first < floor ? floor : first;

  var runIds = {}, runTarget = 0;
  tasks.forEach(function (t) {
    if (t.freq === 'weekly_min' && /跑/.test(t.name || '')) { runIds[t.id] = true; if (!runTarget) runTarget = targetOf(t); }
  });
  var trainStart = settings.trainStart || '2026-10-19';
  var slipStart = settings.slipStart || '';
  var activeItems = items.filter(function (i) { return i.active !== false; });
  var itemByName = {};
  activeItems.forEach(function (i) { itemByName[i.name] = i.id; });

  var sp = {}, level = {}, cleanStreak = {}, cleanBest = {};
  SKILLS.forEach(function (s) { sp[s] = 0; level[s] = 1; });
  activeItems.forEach(function (i) { cleanStreak[i.id] = 0; cleanBest[i.id] = 0; });

  var events = [], earned = 0, coinsByDate = {}, spGainToday = {};
  function addCoins(d, n, type, text) {
    if (!n) return;
    earned += n;
    coinsByDate[d] = (coinsByDate[d] || 0) + n;
    if (type) events.push({ date: d, type: type, coins: n, text: text });
  }

  var S = {
    streak: 0, perfectCount: 0, perfectStreak: 0, weekQual: 0, weekRun: 0, weekRunNow: 0, maxLevel: 1, minLevel: 1,
    trainTotal: 0, weekTrain: 0, runTotal: 0, runWeekNow: 0, test10k: false, plan12: false, chTotal: 0, chDay: 0,
    cleanMax: 0, cleanCombo: 0, doneMax: 0, low: 0, glucose: 0, redCount: 0, early: false, fullDay: false, noLeave7: false,
    runLongest: 0, yogaTotal: 0, liftTotal: 0, cov50: false, cov100: false, cov150: false, weekendRun: 0, evFlash: 0, evLines: 0, evAlbums: 0
  };
  var best = 0, qualifiedTotal = 0;
  var doneCount = {}, unlocked = {};
  var wk = '', weekQual = 0, weekRunMin = 0, runWeekRun = 0, weekTrain = 0;
  var mk = '', monthQual = 0, monthLeave = 0, spent = 0;

  function finalizeMonth(key, lastDate) {
    if (!key) return;
    var n = daysInMonth_(key);
    if (monthQual + monthLeave === n && monthQual > 0) addCoins(lastDate, 50, 'month', key + ' 整月達標');
  }

  for (var d = start; d <= today; d = addDays(d, 1)) {
    var isToday = d === today;
    var onLeave = !!leave[d];

    // ---- calendar rollovers ----
    var w = addDays(d, -(weekdayOf(d) - 1));
    if (w !== wk) {
      if (wk) {
        S.weekRun = weekQual >= 5 ? S.weekRun + 1 : 0;
        if (runTarget) runWeekRun = weekRunMin >= runTarget ? runWeekRun + 1 : 0;
      }
      wk = w; weekQual = 0; weekRunMin = 0; weekTrain = 0;
    }
    var m = monthKey(d);
    if (m !== mk) {
      finalizeMonth(mk, addDays(d, -1));
      mk = m; monthQual = 0; monthLeave = 0;
    }
    if (onLeave) monthLeave++;

    // ---- day result ----
    var st = dayStats(tasks, d, idx, leave);
    var qualified = !onLeave && st.due > 0 && st.rate >= OVERALL_THRESHOLD;
    var perfect = qualified && st.done === st.due;
    if (qualified) {
      qualifiedTotal++; weekQual++; monthQual++;
      addCoins(d, 2, '', '');
      if (perfect) addCoins(d, 2, '', '');
      S.streak++;
      if (S.streak > best) best = S.streak;
      if (STREAK_COINS[S.streak]) addCoins(d, STREAK_COINS[S.streak], 'streak', '連續 ' + S.streak + ' 天達標');
      if (weekQual === 5) addCoins(d, 5, 'week', '這週已達標 5 天');
      if (monthQual === 10) addCoins(d, 10, 'month', monthKey(d) + ' 達標滿 10 天');
      if (monthQual === 20) addCoins(d, 25, 'month', monthKey(d) + ' 達標滿 20 天');
    } else if (!onLeave && st.due > 0 && daysBetween(d, today) > GRACE_DAYS) {
      S.streak = 0;
    }
    if (perfect) { S.perfectCount++; S.perfectStreak++; }
    else if (!onLeave && st.due > 0 && daysBetween(d, today) > GRACE_DAYS) S.perfectStreak = 0;

    // ---- skill points ----
    var sk = {};
    SKILLS.forEach(function (s) { sk[s] = { due: 0, done: 0, extra: 0 }; });
    tasks.forEach(function (t) {
      if (!isFixedMust_(t, d) || !isScheduled(t, d) || isWaived(t, d, idx)) return;
      var s = skillOf(t);
      if (!s) return;
      sk[s].due++;
      if (isDone(t, d, idx)) sk[s].done++;
    });
    var dayLogs = logsBy[d] || [], dayTrain = (trainBy[d] || []).filter(function (r) { return r.item !== '_state'; });
    var dayCh = chBy[d] || [];
    var chOk = dayCh.filter(function (c) { return c.result === '成功'; }).length;
    dayLogs.forEach(function (l) {
      var t = byId[l.taskId];
      if (!t || isCounterTask(t)) return;
      doneCount[t.id] = (doneCount[t.id] || 0) + 1;
      if (l.tier === '最低') S.low++;
      if (/血糖/.test(t.name || '')) S.glucose++;
      if (/重量訓練/.test(t.name || '')) S.liftTotal++;
      if (runIds[t.id]) { var mins = Number(l.minutes) || 0; S.runTotal += mins; weekRunMin += mins; }
      if (/晨間/.test(t.name || '') && l.ts && parseInt(String(l.ts).slice(11, 13), 10) < 6) S.early = true;
      var s = skillOf(t);
      if (s && (isAccumFreq(t.freq) || isBonus(t, d) || l.tier === '進階')) sk[s].extra++;
    });
    dayTrain.forEach(function (r) {
      sk['體能'].extra++;
      S.trainTotal++; weekTrain++;
      if (r.item === 'test10k') S.test10k = true;
      if (daysBetween(trainStart, r.date) >= 77) S.plan12 = true;
    });
    sk['體能'].extra += Math.min(chOk, CHALLENGE_REWARDED_PER_DAY);
    // Workouts the phone synced from the watch (see Health.gs). Same 20-minute floor as the auto-ticks.
    (workBy[d] || []).forEach(function (wo) {
      var mins = Number(wo.minutes) || 0;
      if (mins < 20) return;
      if (wo.type === '瑜伽') S.yogaTotal++;
      if ((wo.type === '跑步' || wo.type === '跑步機') && mins > S.runLongest) S.runLongest = mins;
    });
    DREAM_COV_STEPS.forEach(function (st) { if (covHits[String(st)] && d >= covHits[String(st)]) S['cov' + st] = true; });
    S.chTotal += chOk;
    S.chDay = chOk;
    if (chOk) addCoins(d, 2 * Math.min(chOk, CHALLENGE_REWARDED_PER_DAY), '', '');
    S.weekTrain = weekTrain;
    var doneMax = 0;
    for (var k in doneCount) if (doneCount[k] > doneMax) doneMax = doneCount[k];
    S.doneMax = doneMax;

    SKILLS.forEach(function (s) {
      var base = sk[s].due > 0 && sk[s].done / sk[s].due >= OVERALL_THRESHOLD ? 1 : 0;
      var gain = onLeave ? 0 : base + Math.min(sk[s].extra * 0.5, 1);
      if (!gain) return;
      var before = levelOf(sp[s]);
      sp[s] += gain;
      var after = levelOf(sp[s]);
      if (isToday) spGainToday[s] = gain;
      for (var L = before + 1; L <= after; L++) {
        addCoins(d, 5 + (TIER_PROMO[L] || 0), 'level', s + ' 升到 Lv' + L + '「' + skillTitle(s, L) + '」');
      }
      level[s] = after;
    });
    var lv = SKILLS.map(function (s) { return level[s]; });
    S.maxLevel = Math.max.apply(null, lv);
    S.minLevel = Math.min.apply(null, lv);

    // ---- weeks, running ----
    S.weekQual = weekQual;
    S.weekRunNow = S.weekRun + (weekQual >= 5 ? 1 : 0);
    S.runWeekNow = runTarget ? runWeekRun + (weekRunMin >= runTarget ? 1 : 0) : 0;

    // ---- clean days ----
    if (slipStart && d >= slipStart && activeItems.length) {
      var active = dayLogs.length > 0 || (trainBy[d] || []).length > 0 || dayCh.length > 0 || (slipsBy[d] || []).length > 0;
      var slipIds = {};
      (slipsBy[d] || []).forEach(function (r) { slipIds[r.item] = true; });
      activeItems.forEach(function (i) {
        var day = d < CLEAN_FROM_DIET ? (active ? 'clean' : '') : cleanDayOf_(i.name, tasks, dayLogs, d, today, idx);
        if (slipIds[i.id] || day === 'slip') cleanStreak[i.id] = 0;
        else if (day === 'clean') { cleanStreak[i.id]++; if (cleanStreak[i.id] > cleanBest[i.id]) cleanBest[i.id] = cleanStreak[i.id]; }
      });
      var mx = 0;
      activeItems.forEach(function (i) { if (cleanStreak[i.id] > mx) mx = cleanStreak[i.id]; });
      S.cleanMax = mx;
      var fry = itemByName['炸物'], booze = itemByName['飲酒'];
      S.cleanCombo = fry && booze ? Math.min(cleanStreak[fry], cleanStreak[booze]) : 0;
    }

    // ---- 假日早鳥: a weekend morning workout logged on that same day before noon (a late backfill is fine, it just earns no bonus) ----
    if (weekdayOf(d) >= 6 && !onLeave) {
      var weekendEarly = dayLogs.some(function (l) {
        var t = byId[l.taskId];
        return t && /晨間/.test(t.name || '') && l.ts && String(l.ts).slice(0, 10) === d && parseInt(String(l.ts).slice(11, 13), 10) < WEEKEND_EARLY_HOUR;
      });
      if (weekendEarly) { S.weekendRun++; addCoins(d, WEEKEND_EARLY_COINS, 'weekend', '假日早鳥：' + WEEKEND_EARLY_HOUR + ' 點前完成晨間鍛鍊'); }
      else if (d !== today) S.weekendRun = 0;
    }

    // ---- 回歸獎勵: the first day of exercise after a break (see quickstart.js). Nothing is ever taken away for the break itself. ----
    var back = returnBonus(moved, d);
    if (back) addCoins(d, back, 'back', '歡迎回來：停了 ' + moveGap(moved, d) + ' 天後又動起來');

    // ---- 活動 (events.js) ----
    (wins.byDate[d] || []).forEach(function (w) { if (w.coins) addCoins(d, w.coins, 'event', w.text); else events.push({ date: d, type: 'event', coins: 0, text: w.text }); });
    S.evFlash += wins.flash[d] || 0;
    S.evLines += wins.lines[d] || 0;
    if (wins.albums[d]) S.evAlbums++;

    // ---- redemptions and hidden conditions ----
    var dayReds = redBy[d] || [];
    dayReds.forEach(function (r) { S.redCount++; spent += Number(r.cost) || 0; });
    if (perfect) {
      var bonusDue = 0, bonusDone = 0;
      tasks.forEach(function (t) {
        if (!isBonus(t, d) || isCounterTask(t) || isFreeBonus(t) || isAccumFreq(t.freq) || !isScheduled(t, d)) return;
        bonusDue++;
        if (isDone(t, d, idx)) bonusDone++;
      });
      if (bonusDue > 0 && bonusDue === bonusDone) S.fullDay = true;
    }
    if (S.streak >= 7 && qualified) {
      var gap = false;
      for (var q = 0; q < 7; q++) if (leave[addDays(d, -q)]) gap = true;
      if (!gap) S.noLeave7 = true;
    }

    // ---- achievements ----
    ACHIEVEMENTS.forEach(function (a) {
      if (unlocked[a.id] || !a.test(S)) return;
      unlocked[a.id] = d;
      addCoins(d, a.coins, 'ach', '成就「' + a.name + '」');
      if (!a.coins) events.push({ date: d, type: 'ach', coins: 0, text: '成就「' + a.name + '」' });
    });
  }
  if (isLastDayOfMonth(today)) finalizeMonth(mk, today);

  var out = emptyGame_(today);
  var totalLevel = 0;
  SKILLS.forEach(function (s) {
    var L = level[s];
    out.skills[s] = {
      sp: sp[s], level: L, title: skillTitle(s, L), tier: tierName(L), frame: levelFrame(L),
      levelStart: levelCum(L), nextAt: levelCum(L + 1), toNext: levelCum(L + 1) - sp[s], gain: spGainToday[s] || 0
    };
    totalLevel += L;
  });
  out.totalLevel = totalLevel;
  out.totalTitle = totalTitle(totalLevel);
  out.coins = { earned: earned, spent: spent, balance: Math.max(0, earned - spent) - drinks.total, drinks: drinks.total, gain: coinsByDate[today] || 0 };
  out.events = events;
  out.achievements = ACHIEVEMENTS.map(function (a) {
    return { id: a.id, cat: a.cat, name: a.name, desc: a.desc, coins: a.coins, hidden: !!a.hidden, unlocked: !!unlocked[a.id], date: unlocked[a.id] || '' };
  });
  out.streak = { current: S.streak, best: best };
  out.drink = drinks;
  out.tickets = ticketsLeft(reds, data.exempts || [], wins.tickets);
  out.perfectCount = S.perfectCount;
  out.qualifiedTotal = qualifiedTotal;
  out.month = { key: monthKey(today), qualified: monthQual, leave: monthLeave, days: daysInMonth_(monthKey(today)) };
  out.clean = activeItems.map(function (i) { return { id: i.id, name: i.name, icon: i.icon, streak: cleanStreak[i.id], best: cleanBest[i.id] }; });
  return out;
}

// ---- limited-time challenges ----

// Draws one move from the 運動動作庫. rand in [0, 1). state: today's 精神好 / 普通 / 疲勞.
// place: '在家' draws from every active move; '在外面' only from moves whose 地點 is 辦公室.
// exclude（選填）: a move name to leave out — 「換一個」 passes the move that was just drawn, so you never get the same one again; null when nothing else is left.
// library rows: {move, kind, unit, easy, standard, hard, minutes, active, place, howto, links, images}
function drawChallenge(library, state, rand, place, exclude) {
  var outside = place === '在外面';
  var pool = library.filter(function (r) {
    return r.active !== false && Number(r.minutes) > 0 && (Number(r.standard) > 0 || Number(r.easy) > 0 || Number(r.hard) > 0) &&
      (!outside || r.place === '辦公室') && (!exclude || r.move !== exclude);
  });
  if (!pool.length) return null;
  var r = pool[Math.min(pool.length - 1, Math.floor(rand * pool.length))];
  var level = state === '疲勞' ? '簡單' : state === '精神好' ? '挑戰' : '標準';
  var amount = Number(level === '簡單' ? r.easy : level === '挑戰' ? r.hard : r.standard) || Number(r.standard) || Number(r.easy) || Number(r.hard);
  return {
    move: r.move, kind: r.kind || '', unit: r.unit || '次', amount: amount, level: level, minutes: Number(r.minutes),
    place: outside ? '在外面' : '在家', howto: r.howto || '', links: r.links || [], images: r.images || []
  };
}

// Draws used on a date: resolved rows plus a challenge still running on this phone.
function challengeDrawsLeft(date, challenges, pending) {
  var used = challenges.filter(function (c) { return c.date === date; }).length + (pending ? 1 : 0);
  return Math.max(0, CHALLENGE_DRAWS_PER_DAY - used);
}

function challengeText(c) {
  return c.minutes + ' 分鐘內完成 ' + c.move + ' ' + c.amount + ' ' + c.unit;
}

// Insights from the health sheet, the daily self check-in, the strength log and the habit logs. Pure functions: no clock, no DOM.
// Concatenated after game.js by build.py; it uses logic.js functions (addDays, indexLogs, dayStats, ...) directly.
//
// health row:      {date (wake-up day), bed 'YYYY-MM-DD HH:MM', wake, sleepMin, deepMin, steps, rhr, weight, bodyFat}
// check-in:        {date, energy, mood, stress, sore (1-5), flags: [names], extra: {name: 1-5}}
// strength move:   {id, name, day 'A'|'B', sets, repsLow, repsHigh, unit '次'|'秒', weighted, progress, active, order}
// strength row:    {date, move (name), reps: [n, ...], weight (kg, 0 = bodyweight), note}
// goal map:        [{taskId, goal '1'|'2'|'3'}]

var GOALS = [
  { id: '1', name: '外貌體態', icon: '💪' },
  { id: '2', name: '健康長壽', icon: '🌿' },
  { id: '3', name: '耐力', icon: '🔥' }
];

function timeMin_(s) {
  var m = /(\d{2}):(\d{2})$/.exec(String(s || ''));
  return m ? +m[1] * 60 + +m[2] : null;
}

// Bedtime on a line that runs past midnight: 23:40 -> 1420, 00:30 -> 1470 (hours before noon belong to the night before).
function bedLine_(s) {
  var m = timeMin_(s);
  if (m === null) return null;
  return m < 720 ? m + 1440 : m;
}

function fmtClock_(m) {
  m = ((Math.round(m) % 1440) + 1440) % 1440;
  return pad2_(Math.floor(m / 60)) + ':' + pad2_(m % 60);
}

function mean_(a) {
  if (!a.length) return null;
  var s = 0;
  for (var i = 0; i < a.length; i++) s += a[i];
  return s / a.length;
}

function stdev_(a) {
  if (a.length < 2) return null;
  var m = mean_(a), v = 0;
  for (var i = 0; i < a.length; i++) v += (a[i] - m) * (a[i] - m);
  return Math.sqrt(v / a.length);
}

function rowsBetween_(rows, start, end) {
  return (rows || []).filter(function (r) { return r.date >= start && r.date <= end; });
}

function notNull_(x) { return x !== null && x !== undefined && !isNaN(x); }
function hasSleep_(r) { return Number(r.sleepMin) > 0 && bedLine_(r.bed) !== null; }
function byDateAsc_(a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; }

// Last 7 days against the 14 days before: how long, how late, how regular, and whether bedtime is drifting later.
function sleepSummary(health, today) {
  var all = health || [];
  var w = rowsBetween_(all, addDays(today, -6), today).filter(hasSleep_).sort(byDateAsc_);
  var prior = rowsBetween_(all, addDays(today, -20), addDays(today, -7)).filter(hasSleep_);
  var bed = w.map(function (r) { return bedLine_(r.bed); }).filter(notNull_);
  var wake = w.map(function (r) { return timeMin_(r.wake); }).filter(notNull_);
  var priorBed = prior.map(function (r) { return bedLine_(r.bed); }).filter(notNull_);
  var dur = w.map(function (r) { return Number(r.sleepMin); });
  var deep = w.map(function (r) { return Number(r.deepMin); }).filter(function (x) { return x > 0; });
  var out = {
    n: w.length, sleepMin: mean_(dur), deepMin: mean_(deep), bed: mean_(bed), wake: mean_(wake), bedSd: stdev_(bed),
    priorBed: mean_(priorBed), drift: null, alert: false, last: w.length ? w[w.length - 1] : null
  };
  if (out.bed !== null && out.priorBed !== null) out.drift = out.bed - out.priorBed;
  out.alert = out.drift !== null && out.drift >= 30 && out.n >= 3;
  return out;
}

// [{date, value}] for a numeric field over the last `days` days, skipping days without data.
function healthSeries(health, today, days, field) {
  var start = addDays(today, -(days - 1)), out = [];
  rowsBetween_(health, start, today).sort(byDateAsc_).forEach(function (r) {
    var v = field === 'bedLine' ? bedLine_(r.bed) : Number(r[field]);
    if (notNull_(v) && v > 0) out.push({ date: r.date, value: v });
  });
  return out;
}

// ---- strength log ----

// What to do next time for one move, from the history of that move.
function strengthAdvice(move, rows) {
  var mine = (rows || []).filter(function (r) { return r.move === move.name; }).sort(byDateAsc_).reverse();
  var last = mine[0] || null;
  var target = move.sets + ' 組 × ' + move.repsLow + (move.repsHigh > move.repsLow ? '–' + move.repsHigh : '') + ' ' + move.unit;
  if (!last) return { last: null, target: target, ready: false, best: 0, text: '第一次：先用輕鬆的重量，把動作做標準' };
  var reps = last.reps || [];
  var hit = reps.length >= move.sets && reps.slice(0, move.sets).every(function (n) { return n >= move.repsHigh; });
  var best = 0;
  mine.forEach(function (r) { if (Number(r.weight) > best) best = Number(r.weight); });
  return {
    last: last, target: target, ready: hit, best: best,
    text: hit ? '上次每組都做到 ' + move.repsHigh + ' ' + move.unit + '，這次加一階：' + (move.progress || '加重或放慢') : '目標是每組做到 ' + move.repsHigh + ' ' + move.unit + '，再練一次'
  };
}

// A and B days take turns: the day after the one logged last.
function nextStrengthDay(moves, rows) {
  var byName = {}, lastDate = '';
  (moves || []).forEach(function (m) { byName[m.name] = m; });
  (rows || []).forEach(function (r) { if (byName[r.move] && r.date > lastDate) lastDate = r.date; });
  if (!lastDate) return 'A';
  var count = { A: 0, B: 0 };
  rows.forEach(function (r) { if (r.date === lastDate && byName[r.move]) count[byName[r.move].day] = (count[byName[r.move].day] || 0) + 1; });
  return count.A >= count.B ? 'B' : 'A';
}

function repsText(reps) { return (reps || []).join('、'); }

// "12,12,10" -> [12, 12, 10]; anything that is not a positive whole number is dropped.
function parseReps(s) {
  return String(s === undefined || s === null ? '' : s).split(/[,、\s]+/).map(function (x) { return parseInt(x, 10); }).filter(function (n) { return n > 0 && n < 1000; });
}

// ---- goals 1 / 2 / 3: how the tasks mapped to each goal did this week against last week ----

function goalRate_(tasks, ids, idx, leave, endDate) {
  var due = 0, done = 0;
  var start = addDays(endDate, -6);
  tasks.forEach(function (t) {
    if (!t.active || ids.indexOf(t.id) < 0) return;
    if (isAccumFreq(t.freq)) {
      if (t.freq.indexOf('weekly') !== 0) return;
      var p = progress(t, endDate, idx);
      due += 1; done += Math.min(1, p.done / p.target);
      return;
    }
    for (var d = start; d <= endDate; d = addDays(d, 1)) {
      if (leave[d] || !isScheduled(t, d) || isWaived(t, d, idx)) continue;
      due++;
      if (isDone(t, d, idx)) done++;
    }
  });
  return due ? done / due : null;
}

function goalProgress(tasks, goalMap, idx, leave, today) {
  return GOALS.map(function (g) {
    var ids = (goalMap || []).filter(function (m) { return m.goal === g.id; }).map(function (m) { return m.taskId; });
    var rate = goalRate_(tasks, ids, idx, leave, today), prev = goalRate_(tasks, ids, idx, leave, addDays(today, -7));
    return { id: g.id, name: g.name, icon: g.icon, tasks: ids.length, rate: rate, prev: prev, delta: rate !== null && prev !== null ? rate - prev : null };
  });
}

// ---- monthly review ----

function monthWindow_(month, today) {
  var y = +month.slice(0, 4), m = +month.slice(5, 7);
  var last = fmtDate_(new Date(Date.UTC(y, m, 0)));
  return { start: month + '-01', end: last < today ? last : today };
}

function reviewOf_(data, month, today) {
  var w = monthWindow_(month, today), out = { month: month, start: w.start, end: w.end };
  if (w.end < w.start) return out;
  var idx = indexLogs(data.logs || [], data.exempts || [], data.extras), leave = indexLeave(data.leave || []);
  var due = 0, done = 0, qualified = 0, days = 0;
  for (var d = w.start; d <= w.end; d = addDays(d, 1)) {
    var st = dayStats(data.tasks || [], d, idx, leave);
    if (st.rate === null) continue;
    days++; due += st.due; done += st.done;
    if (st.rate >= OVERALL_THRESHOLD) qualified++;
  }
  out.days = days; out.rate = due ? done / due : null; out.qualified = qualified;
  var hs = rowsBetween_(data.health || [], w.start, w.end).sort(byDateAsc_);
  var sleepRows = hs.filter(hasSleep_);
  out.sleepMin = mean_(sleepRows.map(function (r) { return Number(r.sleepMin); }));
  out.bed = mean_(sleepRows.map(function (r) { return bedLine_(r.bed); }).filter(notNull_));
  out.steps = mean_(hs.map(function (r) { return Number(r.steps); }).filter(function (x) { return x > 0; }));
  out.rhr = mean_(hs.map(function (r) { return Number(r.rhr); }).filter(function (x) { return x > 0; }));
  var ws = hs.filter(function (r) { return Number(r.weight) > 0; }), fs = hs.filter(function (r) { return Number(r.bodyFat) > 0; });
  out.weightFirst = ws.length ? Number(ws[0].weight) : null; out.weightLast = ws.length ? Number(ws[ws.length - 1].weight) : null;
  out.fatFirst = fs.length ? Number(fs[0].bodyFat) : null; out.fatLast = fs.length ? Number(fs[fs.length - 1].bodyFat) : null;
  var zone = 0, strengthDays = {};
  var byId = {};
  (data.tasks || []).forEach(function (t) { byId[t.id] = t; });
  (data.logs || []).forEach(function (l) {
    if (l.date < w.start || l.date > w.end) return;
    var t = byId[l.taskId];
    if (!t) return;
    if (t.freq === 'weekly_min' && /跑|Zone/.test(t.name)) zone += Number(l.minutes) || 0;
    if (/重量/.test(t.name)) strengthDays[l.date] = true;
  });
  (data.strength || []).forEach(function (r) { if (r.date >= w.start && r.date <= w.end) strengthDays[r.date] = true; });
  out.zone2Min = zone; out.strengthDays = Object.keys(strengthDays).length;
  return out;
}

function monthReview(data, month, today) {
  var prev = addDays(month + '-01', -1).slice(0, 7);
  return { cur: reviewOf_(data, month, today), prev: reviewOf_(data, prev, today) };
}

// Plain-text summary: easy to paste into a chat for a proper review.
function monthReviewText(rev) {
  var c = rev.cur, p = rev.prev, L = [];
  function pctOf(r) { return r === null || r === undefined ? '—' : Math.round(r * 100) + '%'; }
  function hrs(m) { return notNull_(m) ? (Math.round(m / 6) / 10) + ' 小時' : '—'; }
  L.push(c.month + ' 月回顧（' + c.start + ' ～ ' + c.end + '）');
  L.push('必做完成率 ' + pctOf(c.rate) + (p.rate !== null && p.rate !== undefined ? '（上月 ' + pctOf(p.rate) + '）' : '') + '，達標 ' + c.qualified + ' 天');
  L.push('睡眠 平均 ' + hrs(c.sleepMin) + (notNull_(p.sleepMin) ? '（上月 ' + hrs(p.sleepMin) + '）' : '') + '，平均入睡 ' + (notNull_(c.bed) ? fmtClock_(c.bed) : '—') + (notNull_(p.bed) ? '（上月 ' + fmtClock_(p.bed) + '）' : ''));
  L.push('步數 平均 ' + (notNull_(c.steps) ? Math.round(c.steps) : '—') + (notNull_(p.steps) ? '（上月 ' + Math.round(p.steps) + '）' : '') + '，最低心率平均 ' + (notNull_(c.rhr) ? Math.round(c.rhr) : '—'));
  if (notNull_(c.weightFirst)) L.push('體重 ' + c.weightFirst + ' → ' + c.weightLast + ' kg' + (notNull_(c.fatFirst) ? '，體脂 ' + c.fatFirst + ' → ' + c.fatLast + '%' : ''));
  L.push('重量訓練 ' + c.strengthDays + ' 天（上月 ' + (p.strengthDays || 0) + '），Zone 2 共 ' + c.zone2Min + ' 分鐘（上月 ' + (p.zone2Min || 0) + '）');
  return L.join('\n');
}

// ---- 健康頁的區塊：順序與顯示 ----

// saved: {order: [key], hidden: {key: 1}} from this phone. Blocks added by a later version (not in the saved order) appear at their default place.
function healthLayout(saved, keys) {
  saved = saved || {};
  var hidden = saved.hidden || {}, order = (saved.order || []).filter(function (k, i, a) { return keys.indexOf(k) >= 0 && a.indexOf(k) === i; });
  keys.forEach(function (k, i) {
    if (order.indexOf(k) >= 0) return;
    var prev = i ? order.indexOf(keys[i - 1]) : -1;
    order.splice(prev + 1, 0, k);
  });
  return order.map(function (k) { return { key: k, show: !hidden[k] }; });
}

function moveInList(list, key, step) {
  var a = list.slice(), i = a.indexOf(key), j = i + step;
  if (i < 0 || j < 0 || j >= a.length) return a;
  a[i] = a[j]; a[j] = key;
  return a;
}

// ---- 今日健康小語: fixed rules, no AI and no randomness. The same data on the same day always gives the same lines ----

var NOTE_HR_DAYS_ = 28, NOTE_HR_MIN_N_ = 7;
var NOTE_DIET_TIP_ = { '🥤': '今天先把一杯飲料換成無糖茶或氣泡水', '🍟': '下一餐改選烤、滷或蒸的', '🍷': '今晚讓身體休息，不喝酒', '🍩': '想吃甜的時候，先拿一份水果' };
var NOTE_SLEEP_TIPS_ = ['今晚比平常早 30 分鐘放下手機', '今晚把上床時間往前挪 20 分鐘', '下午之後不喝咖啡，今晚會比較好睡'];
var NOTE_MOVE_NAME_ = { strength: '重訓', yoga: '瑜伽', interval: '間歇訓練' };   // cardio keeps the watch's own name (跑步, 走路, ...)
var NOTE_CHEERS_ = ['慢慢來，照顧身體看的是長期，不是一天的分數。', '今天只要做好一件小事，就是往前走。', '你有持續記錄，這本身就是很好的習慣。', '狀態有高有低很正常，穩定比完美重要。'];

// The night's lowest heart rate against your own last 28 days. (Not rhr: that field is the resting rate on some days and the lowest on others.)
// -> {value, avg, diff, high, low} or null while there is too little to compare.
function heartCheck(health, today) {
  var rows = (health || []).filter(function (r) { return Number(r.hrMin) > 0 && r.date <= today; }).sort(byDateAsc_), last = rows[rows.length - 1];
  if (!last || last.date < addDays(today, -1)) return null;
  var past = rows.filter(function (r) { return r.date < last.date && r.date >= addDays(last.date, -NOTE_HR_DAYS_); }).map(function (r) { return Number(r.hrMin); });
  if (past.length < NOTE_HR_MIN_N_) return null;
  var avg = mean_(past), sd = stdev_(past), diff = Number(last.hrMin) - avg;
  return { date: last.date, value: Number(last.hrMin), avg: avg, diff: diff, high: diff >= Math.max(4, 1.3 * sd), low: -diff >= Math.max(3, sd) };
}

// data: {health, workouts, train, tasks, logs, zone}. -> [{kind: 'praise'|'advice'|'cheer', topic, icon, text}], at most four lines, [] without any data.
function healthNote(data, today) {
  var yes = addDays(today, -1), good = [], bad = [], up = [], dayNo = Math.abs(daysBetween('2026-01-01', today));
  function pick(list) { return list[dayNo % list.length]; }
  function hrs(m) { m = Math.round(m); return Math.floor(m / 60) + ' 小時' + (m % 60 ? ' ' + m % 60 + ' 分' : ''); }
  function add(list, score, topic, icon, text) { list.push({ score: score, topic: topic, icon: icon, text: text }); }

  // 睡眠
  var sl = sleepSummary(data.health, today), night = sl.last && sl.last.date === today ? sl.last : null, slept = night ? Number(night.sleepMin) : 0;
  if (night) {
    if (slept >= 420) add(good, 3, 'sleep', '😴', '昨晚睡了 ' + hrs(slept) + '，睡得很足。');
    else if (slept >= 360 && sl.sleepMin && slept >= sl.sleepMin + 30) add(good, 2, 'sleep', '😴', '昨晚睡了 ' + hrs(slept) + '，比近 7 天平均多。');
    if (slept < 180) add(bad, 2, 'sleep', '😴', '手錶昨晚只記到 ' + hrs(slept) + '的睡眠，可能分段睡或沒戴好。覺得累的話，今天放慢一點、早點休息。');
    else if (slept < 300) add(bad, 4, 'sleep', '😴', '昨晚只睡 ' + hrs(slept) + '，明顯不夠。' + pick(NOTE_SLEEP_TIPS_) + '。');
    else if (slept < 360) add(bad, 2, 'sleep', '😴', '昨晚睡 ' + hrs(slept) + '，不到 6 小時。' + pick(NOTE_SLEEP_TIPS_) + '。');
  }
  if (sl.alert) add(bad, 3, 'sleep', '😴', '這週入睡比前兩週晚了約 ' + Math.round(sl.drift) + ' 分鐘，今晚試著提早 15 分鐘上床。');
  else if (sl.drift !== null && sl.n >= 3 && sl.drift <= -20) add(good, 2, 'sleep', '😴', '這週比前兩週早睡了約 ' + Math.round(-sl.drift) + ' 分鐘，作息在往前調。');

  // 心率
  var hr = heartCheck(data.health, today);
  if (hr && hr.high) add(bad, 3, 'heart', '❤️', '最低心率 ' + hr.value + '，比你平常高 ' + Math.round(hr.diff) + ' 下，可能是累積疲勞。今天多喝水、強度放輕。');
  if (hr && hr.low) add(good, 2, 'heart', '❤️', '最低心率 ' + hr.value + '，比你平常低 ' + Math.round(-hr.diff) + ' 下，恢復得不錯。');

  var yRow = rowsBetween_(data.health, yes, yes)[0], steps = yRow ? Number(yRow.steps) || 0 : 0;

  // 運動: the same list the training plan counts (a tick and its watch session are one workout, an everyday stroll is not one)
  var acts = [], from14 = addDays(today, -13), d;
  for (d = today; d > addDays(today, -21); d = addDays(d, -7)) acts = acts.concat(trainingActivities(d, data.train || [], data.workouts || [], data.zone));
  acts = acts.filter(function (a) { return !a.off && a.date <= today && a.date >= from14; });
  var week = acts.filter(function (a) { return a.date > addDays(today, -7); }), before = acts.filter(function (a) { return a.date <= addDays(today, -7); });
  function cardio(list) { return list.reduce(function (s, a) { return s + (a.kind === 'cardio' ? a.minutes : 0); }, 0); }
  function doneOn(day) {
    var l = acts.filter(function (a) { return a.date === day; }).sort(function (a, b) { return b.minutes - a.minutes; })[0];
    return l ? (NOTE_MOVE_NAME_[l.kind] || l.type || '訓練') + (l.minutes ? ' ' + l.minutes + ' 分鐘' : '') : '';
  }
  var cNow = cardio(week), cPrev = cardio(before), strength = week.filter(function (a) { return a.kind === 'strength'; }).length;
  var tDone = doneOn(today), yDone = doneOn(yes), lastAct = acts.reduce(function (m, a) { return a.date > m ? a.date : m; }, '');
  var streak = 0;
  for (d = tDone ? today : yes; acts.some(function (a) { return a.date === d; }); d = addDays(d, -1)) streak++;
  if (tDone) add(good, 4, 'move', '🏃', '今天已經完成' + tDone + '，很棒！');
  else if (yDone) add(good, 3, 'move', '🏃', '昨天完成了' + yDone + '，做得好！');
  else if (cNow >= 150) add(good, 2, 'move', '🏃', '近 7 天有氧 ' + cNow + ' 分鐘，超過 150 分鐘了。');
  if ((data.train || []).length || (data.workouts || []).length) {
    var gap = lastAct ? daysBetween(lastAct, today) : 14;
    if (streak >= 6) add(bad, 2, 'move', '🏃', '已經連續練了 ' + streak + ' 天，今天安排伸展或散步，讓肌肉恢復。');
    else if (gap >= 3 && steps >= 10000) add(bad, 1, 'move', '🏃', '走路量很夠，不過' + (lastAct ? '已經 ' + gap + ' 天' : '近兩週') + '沒有正式訓練，有空排一次 20 分鐘的重訓就好。');
    else if (gap >= 3) add(bad, 3, 'move', '🏃', (lastAct ? '已經 ' + gap + ' 天' : '近兩週') + '沒有運動紀錄，今天先散步或快走 20 分鐘就好。');
    else if (!strength) add(bad, 1, 'move', '🏃', '近 7 天還沒有重訓，找一天做 20 分鐘，維持肌肉量。');
    else if (cNow < 75) add(bad, 1, 'move', '🏃', '近 7 天有氧 ' + cNow + ' 分鐘，離 150 還有一段，今天可以快走 20 分鐘。');
  }
  if (steps >= 10000) add(good, 1, 'step', '👟', '昨天走了 ' + Math.round(steps) + ' 步，活動量很夠。');
  else if (steps > 0 && steps < 4000) add(bad, 1, 'step', '👟', '昨天只走了 ' + Math.round(steps) + ' 步，今天每坐一小時起來走一走。');

  // 飲食
  function eat(a, b) { return dietWithMoves(data.tasks || [], data.logs || [], a, b); }
  var yd = eat(yes, yes), dw = eat(addDays(today, -7), yes), dp = eat(addDays(today, -14), addDays(today, -8));
  function net(p) { return dietSum_(p.totals, DIET_PLUS) - dietSum_(p.totals, DIET_NEG); }
  function worst(p) { return DIET_NEG.slice().sort(function (a, b) { return p.totals[b] - p.totals[a]; })[0]; }
  if (yd.days) {
    var n = net(yd), w = worst(yd);
    if (n >= 1) add(good, n >= 3 ? 3 : 1, 'diet', '🍽️', '昨天飲食' + (yd.totals[DIET_MOVE] ? '加飯前後運動，' : '') + '加分比扣分多 ' + n + ' 次，' + (n >= 3 ? '做得很好。' : '不錯。'));
    else if (n <= -2) add(bad, n <= -4 ? 3 : 2, 'diet', '🍽️', '昨天飲食扣分比加分多 ' + -n + ' 次，主要是' + DIET_NAME[w] + '。' + NOTE_DIET_TIP_[w] + '。');
  }
  if (dw.days >= 4) {
    var ww = DIET_NEG.slice().sort(function (a, b) { return dw.dayCounts[b] - dw.dayCounts[a]; })[0];
    if (dw.dayCounts[ww] >= 4) add(bad, 1, 'diet', '🍽️', '近 7 天有 ' + dw.dayCounts[ww] + ' 天出現' + DIET_NAME[ww] + '。' + NOTE_DIET_TIP_[ww] + '。');
    if (dw.dayCounts['🥬'] >= 5) add(good, 1, 'diet', '🍽️', '近 7 天有 ' + dw.dayCounts['🥬'] + ' 天吃到足量蔬菜，繼續保持。');
  }

  // 綜合: two signals together say more than each alone, so they replace the single lines
  function drop(list, topics) { return list.filter(function (x) { return topics.indexOf(x.topic) < 0; }); }
  if (hr && hr.high && slept >= 180 && slept < 360) {
    bad = drop(bad, ['heart', 'sleep', 'move', 'step']);
    add(bad, 6, 'recover', '🛌', '昨晚只睡 ' + hrs(slept) + '，最低心率又比平常高 ' + Math.round(hr.diff) + ' 下，身體還在恢復。' + (tDone ? '今天練過就夠了，早點休息。' : '今天改成散步或伸展，重訓往後挪一天。'));
  } else if (hr && hr.high && yd.totals['🍷'] > 0) {
    bad = drop(bad, ['heart', 'move']);
    add(bad, 5, 'recover', '🛌', '昨天有喝酒，最低心率比平常高 ' + Math.round(hr.diff) + ' 下。今天多喝水、不再喝酒，運動放輕鬆。');
  }

  // 鼓勵: what improved against the week before
  if (slept >= 420 && !(hr && hr.high) && !tDone && streak < 6) add(up, 4, 'cheer', '✨', '睡得夠、心率也沒有異常，今天很適合好好練一次。');
  if (dw.days >= 4 && dp.days >= 4 && net(dw) - net(dp) >= 3) add(up, 3, 'cheer', '📈', '近 7 天飲食比前一週好，加減分差進步了 ' + (net(dw) - net(dp)) + ' 次，照這個方向走。');
  if (cNow - cPrev >= 30) add(up, 2, 'cheer', '📈', '近 7 天有氧比前一週多 ' + (cNow - cPrev) + ' 分鐘，體能正在累積。');
  var stepRows = rowsBetween_(data.health, addDays(today, -7), yes).filter(function (r) { return Number(r.steps) > 0; }), stepAvg = mean_(stepRows.map(function (r) { return Number(r.steps); }));
  var oldSleep = mean_(rowsBetween_(data.health, addDays(today, -20), addDays(today, -7)).filter(hasSleep_).map(function (r) { return Number(r.sleepMin); }));
  if (sl.n >= 4 && oldSleep && sl.sleepMin - oldSleep >= 20) add(up, 3, 'cheer', '📈', '近 7 天平均比前兩週多睡 ' + Math.round(sl.sleepMin - oldSleep) + ' 分鐘，身體會感謝你。');
  if (stepRows.length >= 5 && stepAvg >= 10000) add(up, 1, 'cheer', '👟', '近 7 天平均每天走 ' + Math.round(stepAvg) + ' 步，底子打得很穩。');
  if (dw.days === 7 && dayNo % 2) add(up, 0, 'cheer', '📝', '飲食已經連續 7 天都有記，看得見才改得動，繼續保持。');
  if (strength >= 2) add(up, 1, 'cheer', '💪', '近 7 天重訓 ' + strength + ' 次，肌肉有持續收到訊號，很穩。');

  if (!good.length && !bad.length && !up.length) return [];
  function top(list) { return list.slice().sort(function (a, b) { return b.score - a.score; }); }   // stable: earlier topics win a tie
  var out = [], g = top(good)[0], b = top(bad), cheer = top(up)[0];
  function put(kind, x) { out.push({ kind: kind, topic: x.topic, icon: x.icon, text: x.text }); }
  if (g) put('praise', g);
  if (b[0]) put('advice', b[0]);
  var second = b.filter(function (x) { return x.topic !== b[0].topic && x.score >= 2; })[0];
  if (second) put('advice', second);
  put('cheer', cheer || { topic: 'cheer', icon: '🌤️', text: pick(NOTE_CHEERS_) });
  return out;
}

// Daily ledger helpers: expenses (記帳), meals (餐費) and the diary (日記). Ported from the old 手機記錄 project (mobile_reminders/src/Logic.gs),
// so the rows written here have exactly the shape the rest of that system (budget alerts, pasting into the workbook) expects.
// Concatenated after insights.js by build.py; it uses logic.js functions (toDate_, ...) directly.

// Sheet YAAG: one sheet per year; the diary column is 2 * month (1-based); the row is day + 1.
function yaagCell(dateStr) {
  var d = toDate_(dateStr);
  return { sheetName: String(d.getUTCFullYear()), row: d.getUTCDate() + 1, col: 2 * (d.getUTCMonth() + 1) };
}

function appendDiary(existing, addition) {
  var add = String(addition).trim();
  if (!add) return existing;
  var old = String(existing).replace(/\s+$/, '');
  return old ? old + '\n' + add : add;
}

// A cell that starts with = + - @ would be read as a formula; a leading apostrophe keeps it text.
function safeSheetText(s) {
  s = String(s);
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

function fullwidthDigits_(raw) {
  return String(raw).replace(/[０-９]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xFEE0); }).replace(/[,，\s]/g, '');
}

function parseAmount(raw) {
  if (raw === null || raw === undefined) throw new Error('金額不正確，請輸入大於 0 的數字');
  var s = fullwidthDigits_(raw);
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error('金額不正確，請輸入大於 0 的數字');
  var n = Math.round(parseFloat(s));
  if (!(n > 0)) throw new Error('金額不正確，請輸入大於 0 的數字');
  return n;
}

// -> [日期, 年月, 收支類型, 大類, 子類, 項目描述, 現金金額, 刷卡金額, 總金額, 備註, 帳戶]
function expenseRow(input) {
  toDate_(input.date);
  if (input.type !== '支出' && input.type !== '收入') throw new Error('收支類型不正確');
  if (input.method !== '現金' && input.method !== '刷卡') throw new Error('付款方式不正確');
  if (!String(input.category || '').trim()) throw new Error('請選擇大類');
  var amt = parseAmount(input.amount);
  var cash = input.method === '現金';
  return [input.date, input.date.slice(0, 7), input.type,
    safeSheetText(input.category), safeSheetText(input.sub || ''), safeSheetText(input.desc || ''),
    cash ? amt : 0, cash ? '' : amt, amt, safeSheetText(input.note || ''), input.account === LEDGER_POCKET ? '' : safeSheetText(input.account || '')];
}

// ---- 直接寫入收支表：電腦每 10 分鐘來拿「還沒寫」的，寫好後回報 ----
var LEDGER_DONE = '已寫入';
var LEDGER_POCKET = '身上現金';   // 收支表的帳戶欄留空 = 身上的現金

// Income needs an account (the workbook's bank balances rely on it). '' = fine, otherwise the message to show.
function accountProblem(input) {
  return input.type === '收入' && !String(input.account || '').trim() ? '收入要選存到哪個帳戶（收現金就選「' + LEDGER_POCKET + '」）' : '';
}

// Text typed as "69超商 50綠茶" -> 119. Same rule as the workbook check (card_statement/ledger_check.py priced()):
// a price is two or more digits with a letter right after it.
function mealTotal(text) {
  var m = fullwidthDigitsOnly_(text).match(/\d{2,}(?=\p{L})/gu) || [];
  return m.reduce(function (s, x) { return s + Number(x); }, 0);
}
function fullwidthDigitsOnly_(raw) {
  return String(raw || '').replace(/[０-９]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xFEE0); });
}

// Two entries of the same meal on one line; '0' means 沒吃 and gives way to real content.
function joinMeal(a, b) {
  a = String(a).trim(); b = String(b).trim();
  if (!a || (a === '0' && b)) return b;
  return !b || b === '0' ? a : a + ' ' + b;
}

// One meal of one day from its entries [{id, content, amount, done}]: done only when every entry is in the workbook.
function mealView(entries) {
  return {
    content: entries.reduce(function (s, e) { return joinMeal(s, e.content); }, ''),
    amount: entries.reduce(function (s, e) { return s + e.amount; }, 0),
    done: entries.every(function (e) { return e.done; }),
    entries: entries
  };
}

// Undo safeSheetText for the computer (it writes plain text cells, no formula risk).
function plainText_(v) { return String(v === null || v === undefined ? '' : v).replace(/^'(?=[=+\-@])/, ''); }

// Budget: does this inbox row still have to be added to the mirror's numbers? A written row counts until the mirror has read
// the workbook as it was saved after the write. o = {狀態, 存檔時間}, sourceModified = 'yyyy-MM-dd HH:mm'.
function notInMirrorYet(o, sourceModified) {
  return o['狀態'] !== LEDGER_DONE || String(o['存檔時間'] || '') > String(sourceModified || '');
}

// ---- 餐費 (mirrors sheet 3_每日餐費 columns A..O: 日期 年月 星期, then 內容/分數/金額 x 4 meals) ----
var MEAL_COLS_ = { '早餐': 4, '午餐': 7, '晚餐': 10, '消夜': 13 };
var MEAL_NAMES = ['早餐', '午餐', '晚餐', '消夜'];

function mealColumns(meal) {
  if (!MEAL_COLS_.hasOwnProperty(meal)) throw new Error('餐別不正確');
  return { content: MEAL_COLS_[meal], amount: MEAL_COLS_[meal] + 2 };
}

// Blank means "no amount"; zero is allowed (a free meal); negatives and text are rejected.
function parseMealAmount(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return 0;
  var s = fullwidthDigits_(raw);
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error('金額不正確，請輸入 0 或正數');
  return Math.round(parseFloat(s));
}

// existing: the 15-element row of that date (or null). Returns a NEW 15-element row.
// The same meal twice: contents joined by a space, amounts added. The 分數 columns stay blank (sheet formulas own them).
function mergeMeal(existing, input) {
  var d = toDate_(input.date);
  var c = mealColumns(input.meal);
  var content = String(input.content || '').trim();
  var amount = parseMealAmount(input.amount);
  if (!content && amount === 0) throw new Error('請填寫內容或金額');
  var row = existing ? existing.slice() : [];
  for (var i = 0; i < 15; i++) if (row[i] === undefined || row[i] === null) row[i] = '';
  row[0] = input.date;
  row[1] = input.date.slice(0, 7);
  row[2] = '日一二三四五六'.charAt(d.getUTCDay());
  var old = String(row[c.content - 1]);
  row[c.content - 1] = old && content ? old + ' ' + content : (old || content);
  var prev = row[c.amount - 1] === '' ? 0 : Number(row[c.amount - 1]);
  var total = prev + amount;
  row[c.amount - 1] = (total > 0 || row[c.amount - 1] !== '') ? total : '';
  return row;
}

// Meal to preselect for a clock hour (0-23).
function defaultMeal(hour) { return hour < 10 ? '早餐' : hour < 15 ? '午餐' : hour < 21 ? '晚餐' : '消夜'; }

// Budget view, ported from the old 手機記錄 project (mobile_reminders/src/BudgetLogic.gs).
// Concatenated after ledger.js by build.py.

// ---- Budget (read-only view of the old budget alerts). Budget = mean monthly spend over the last 12 months x BUDGET_BUFFER, unless overridden. ----

var BUDGET_BUFFER = 1.2;
var BUDGET_MIN_MONTHS = 9;
var BUDGET_MEAL_CAT = '餐費';
var BUDGET_EXCLUDED = ['房租', '保險', '醫療', '債', '旅遊', '禮金', '報稅', '器材', '其他支出', '其他未列支出', '按摩', '文書'];
var BUDGET_MEAL_COLS = ['早餐金額', '午餐金額', '晚餐金額', '消夜金額'];
var MIRROR_MEAL_HEADER = ['年月', '總額'];  // not 日期: that cell (A4) was once overwritten and the budget stopped for six weeks

function isNum_(v) { return typeof v === 'number' && isFinite(v); }

// First row that contains every header name, or -1.
function findHeaderRow(values, names) {
  for (var i = 0; i < values.length; i++) {
    var row = values[i].map(String);
    if (names.every(function (n) { return row.indexOf(n) >= 0; })) return i;
  }
  return -1;
}

// 總金額 when it is a number, otherwise 現金 + 刷卡 (anything non-numeric counts as 0).
function rowAmount(r) {
  if (isNum_(r.total)) return r.total;
  return (isNum_(r.cash) ? r.cash : 0) + (isNum_(r.card) ? r.card : 0);
}

// The n months before ym ('YYYY-MM'), newest first.
function lastMonths(ym, n) {
  var y = Number(ym.slice(0, 4)), m = Number(ym.slice(5, 7)), out = [];
  for (var i = 0; i < n; i++) {
    m--;
    if (m === 0) { m = 12; y--; }
    out.push(y + '-' + (m < 10 ? '0' : '') + m);
  }
  return out;
}

// rows: [{ym, cat, amount}] -> {cat: {ym: sum}}
function aggregateSpend(rows) {
  var out = {};
  rows.forEach(function (r) {
    if (!isNum_(r.amount)) return;
    out[r.cat] = out[r.cat] || {};
    out[r.cat][r.ym] = (out[r.cat][r.ym] || 0) + r.amount;
  });
  return out;
}

// settings: [{cat, budget: number|null, monitor: '自動'|'是'|'否'}]. Returns the monitored categories with a budget.
function buildPlan(hist, months, settings) {
  var byCat = {}, cats = {}, out = [];
  (settings || []).forEach(function (s) { byCat[s.cat] = s; cats[s.cat] = true; });
  Object.keys(hist).forEach(function (c) { cats[c] = true; });
  Object.keys(cats).sort().forEach(function (cat) {
    var s = byCat[cat] || {}, monitor = s.monitor || '自動';
    if (monitor === '否') return;
    var h = hist[cat] || {}, sum = 0, active = 0;
    months.forEach(function (m) { var v = h[m] || 0; sum += v; if (v > 0) active++; });
    var auto = Math.round(sum / months.length * BUDGET_BUFFER);
    var eligible = monitor === '是' || (active >= BUDGET_MIN_MONTHS && BUDGET_EXCLUDED.indexOf(cat) < 0);
    if (!eligible) return;
    if (isNum_(s.budget) && s.budget > 0) out.push({ cat: cat, budget: s.budget, source: '覆寫' });
    else if (auto > 0) out.push({ cat: cat, budget: auto, source: '自動' });
  });
  return out;
}

// The workbook tab 「11_預算」 (via the ledger mirror) is the budget source for its 年度. Returns [{cat, budget, monitor}] for the month of
// ym, or null when the tab is missing, unreadable or for another year (the caller then uses the old 預算設定 sheet).
function parseBudgetTab(values, ym) {
  if (!values) return null;
  var y = values.filter(function (r) { return String(r[0]).trim() === '年度'; })[0];
  if (!y || Number(y[1]) !== Number(ym.slice(0, 4))) return null;
  var month = Number(ym.slice(5, 7)) + '月', h = findHeaderRow(values, ['大類', 'App提醒', month]);
  if (h < 0) return null;
  var head = values[h].map(function (c) { return String(c).trim(); });
  var iCat = head.indexOf('大類'), iMon = head.indexOf('App提醒'), iAmt = head.indexOf(month);
  var out = values.slice(h + 1).map(function (r) {
    return { cat: String(r[iCat]).trim(), budget: isNum_(r[iAmt]) ? r[iAmt] : null, monitor: String(r[iMon]).trim() };
  }).filter(function (s) { return s.cat !== '' && (s.monitor === '是' || s.monitor === '否'); });
  return out.length ? out : null;
}

// That tab has one food budget, so the meal log (餐費) counts together with 伙食費.
function mealsIntoFood(rows) {
  return rows.map(function (r) { return r.cat === BUDGET_MEAL_CAT ? { ym: r.ym, cat: '伙食費', amount: r.amount } : r; });
}

function mergeSpent(mirror, inbox) {
  var out = {};
  [mirror, inbox].forEach(function (src) { Object.keys(src).forEach(function (c) { out[c] = (out[c] || 0) + src[c]; }); });
  return out;
}

function buildUsage(plan, spent) {
  return plan.map(function (p) {
    var s = spent[p.cat] || 0;
    return { cat: p.cat, spent: s, budget: p.budget, pct: Math.round(s / p.budget * 100), source: p.source };
  }).sort(function (a, b) { return b.pct - a.pct; });
}

function dayNumber_(s) {
  var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s));
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86400000 : NaN;
}

// info: {sourceModified, mirrored, result} as displayed on the mirror's 更新資訊 sheet.
function mirrorUsable(info, today) {
  if (info.result !== '成功') return { ok: false, reason: '鏡像更新結果：' + (info.result || '空白') };
  var age = dayNumber_(today) - dayNumber_(info.mirrored);
  if (isNaN(age)) return { ok: false, reason: '讀不到鏡像更新時間' };
  if (age > 2) return { ok: false, reason: '鏡像已 ' + age + ' 天沒更新（最後 ' + info.mirrored + '）' };
  return { ok: true, reason: '' };
}

function excelNewerThanMirror(info) {
  if (!info.sourceModified || !info.mirrored) return false;
  return String(info.sourceModified) > String(info.mirrored);
}

// Sheet values -> objects keyed by the header row found via `required`; blank rows dropped.
function tableToObjects(values, required) {
  var h = findHeaderRow(values, required);
  if (h < 0) throw new Error('找不到表頭：' + required.join('、'));
  var head = values[h].map(String), out = [];
  values.slice(h + 1).forEach(function (row) {
    if (row.every(function (c) { return c === '' || c === null; })) return;
    var o = {};
    head.forEach(function (name, i) { if (name) o[name] = row[i]; });
    out.push(o);
  });
  return out;
}

// Phone 餐費收件匣: one 金額 column per meal.
function mealAmount(o) {
  return BUDGET_MEAL_COLS.reduce(function (s, c) { return s + (isNum_(o[c]) ? o[c] : 0); }, 0);
}

// The mirror's 3_每日餐費 has a two-row header whose four meal columns are all just 金額; 總額 is their sum.
function mirrorMealAmount(o) { return isNum_(o['總額']) ? o['總額'] : 0; }

// That sheet -> objects. Column A is always the date, whatever its header cell says.
function mealObjects(values) {
  var h = findHeaderRow(values, MIRROR_MEAL_HEADER);
  if (h < 0) throw new Error('3_每日餐費 找不到表頭：' + MIRROR_MEAL_HEADER.join('、'));
  return tableToObjects([['日期'].concat(values[h].slice(1))].concat(values.slice(h + 1)), MIRROR_MEAL_HEADER);
}

// Notice for the n-th failed nightly budget check in a row: on the 2nd (one failure can be a passing glitch), then once a week; '' = stay quiet.
function budgetFailText(n, reason) {
  if (n < 2 || (n - 2) % 7 !== 0) return '';
  return '預算檢查連續 ' + n + ' 次讀取失敗，這段期間不會有超支提醒。\n原因：' + reason;
}

// Pure helpers for the 夢想 page and the passive-income achievements. The data lives in the 「50夢想」 Google sheet
// (tab 夢想清單: 編號, 主軸, 夢想, 狀態, 目標年份, 達成年份, 對應系統, 下一步, 自動進度); nothing here touches Sheets.

var DREAM_STATUSES = ['未開始', '進行中', '已排定', '已達成'];
var DREAM_COV_STEPS = [50, 100, 150];

// rows: the sheet values including the header row. Blank rows and rows without a dream name are dropped.
// progress is a fraction 0..1 or null when the sheet has no automatic figure for that dream.
function parseDreams(rows) {
  var items = [];
  (rows || []).slice(1).forEach(function (r) {
    var name = String(r[2] == null ? '' : r[2]).trim();
    if (!name) return;
    var status = String(r[3] == null ? '' : r[3]).trim();
    if (DREAM_STATUSES.indexOf(status) < 0) status = '未開始';
    var p = r[8] === '' || r[8] == null ? null : Number(r[8]);
    items.push({
      id: String(r[0] == null ? '' : r[0]).trim(), axis: String(r[1] == null ? '' : r[1]).trim() || '其他', name: name, status: status,
      targetYear: String(r[4] == null ? '' : r[4]).trim(), doneYear: String(r[5] == null ? '' : r[5]).trim(),
      source: String(r[6] == null ? '' : r[6]).trim(), next: String(r[7] == null ? '' : r[7]).trim(),
      progress: p == null || !isFinite(p) ? null : Math.max(0, Math.min(1, p))
    });
  });
  var axes = [], byAxis = {};
  items.forEach(function (it) {
    var a = byAxis[it.axis];
    if (!a) { a = byAxis[it.axis] = { name: it.axis, total: 0, done: 0, planned: 0, doing: 0 }; axes.push(a); }
    a.total++;
    if (it.status === '已達成') a.done++;
    else if (it.status === '已排定') a.planned++;
    else if (it.status === '進行中') a.doing++;
  });
  var done = items.filter(function (it) { return it.status === '已達成'; }).length;
  return { items: items, axes: axes, total: items.length, done: done };
}

// rows: the A:B values of the 進度 tab. Returns the 被動收入覆蓋率 as a fraction (1.131 = 113.1%), or null if the label is missing.
function parseDreamCoverage(rows) {
  for (var i = 0; i < (rows || []).length; i++) {
    if (String(rows[i][0] || '').trim() === '被動收入覆蓋率') {
      var n = Number(rows[i][1]);
      return isFinite(n) && rows[i][1] !== '' ? n : null;
    }
  }
  return null;
}

// Stored as "50:2026-11-02,100:2026-11-02": the first day each coverage step was seen reached. Never removed, so an
// achievement stays unlocked if the coverage later dips.
function parseDreamCovHits(text) {
  var hits = {};
  String(text || '').split(',').forEach(function (p) {
    var m = /^(\d+):(\d{4}-\d{2}-\d{2})$/.exec(p.trim());
    if (m) hits[m[1]] = m[2];
  });
  return hits;
}

function dreamCovHits(text, coverage, today) {
  var hits = parseDreamCovHits(text), changed = false;
  if (coverage != null) {
    DREAM_COV_STEPS.forEach(function (s) {
      if (coverage * 100 >= s && !hits[String(s)]) { hits[String(s)] = today; changed = true; }
    });
  }
  var value = DREAM_COV_STEPS.filter(function (s) { return hits[String(s)]; }).map(function (s) { return s + ':' + hits[String(s)]; }).join(',');
  return { value: value, changed: changed };
}

// 飲食狀態: four tap-counter tasks (早餐飲食 .. 消夜飲食) record what each meal contained. The score rules are the ones the old sheet
// 3_每日餐費 used (formulas E/H/K/N), minus 🏋 (exercise is logged on its own). Pure helpers; concatenated after dreams.js by build.py.

var DIET_MEALS = ['早餐', '午餐', '晚餐', '消夜'];
var DIET_NEG = ['🥤', '🍟', '🍷', '🍩'];
var DIET_POS = ['🥗', '🥬', '🍎'];
var DIET_INFO = ['🍖'];   // recorded and counted, but not scored (so months stay comparable with the old 飲食分)
var DIET_PROTEIN = '🍖足量蛋白';
var DIET_PLAIN = '普通（沒有特別狀況）';
var DIET_MARK = '#計數';   // first option line: this task uses the tap-counter window instead of the number inputs
var DIET_OPTIONS = [DIET_MARK, '🥤含糖飲料', '🍟炸物', '🍷酒', '🍩甜點', '🥗健康餐', '🥬足量蔬菜', '🍎水果', DIET_PROTEIN, DIET_PLAIN];

// Existing meal tasks were created before 🍖 existed: show it anyway (just before 普通) so no sheet migration is needed.
function counterLabels(t) {
  var labels = t.options.slice(1);
  if (!labels.some(function (o) { return String(o).indexOf(DIET_INFO[0]) === 0; })) {
    var at = labels.indexOf(DIET_PLAIN);
    labels.splice(at < 0 ? labels.length : at, 0, DIET_PROTEIN);
  }
  return labels;
}

function isCounterTask(t) { return !!(t && t.options && t.options.length && t.options[0] === DIET_MARK); }

// '午餐飲食' -> '午餐'; any other task -> null.
function dietMealOf(t) {
  var name = t && t.name ? String(t.name) : '';
  for (var i = 0; i < DIET_MEALS.length; i++) if (name === DIET_MEALS[i] + '飲食') return DIET_MEALS[i];
  return null;
}

// Note like '🥤含糖飲料*2、🍟炸物' -> {'🥤': 2, '🍟': 1, ...}; an item without *N counts once.
function dietCounts(note) {
  var out = {};
  DIET_NEG.concat(DIET_POS, DIET_INFO).forEach(function (e) { out[e] = 0; });
  parseNote(note).forEach(function (p) {
    DIET_NEG.concat(DIET_POS, DIET_INFO).forEach(function (e) {
      if (p.base.indexOf(e) === 0) out[e] += p.count > 0 ? p.count : 1;
    });
  });
  return out;
}

function dietClamp_(lo, hi, x) { return Math.max(lo, Math.min(hi, x)); }

// 早/午/晚: 3 - bad + good, 0..5. 消夜: 1 - bad + good, -2..2 (an unlogged 消夜 is "didn't eat", worth +1: see dietDay).
function dietMealScore(meal, note) {
  var c = dietCounts(note), delta = 0;
  DIET_NEG.forEach(function (e) { delta -= c[e]; });
  DIET_POS.forEach(function (e) { delta += c[e]; });
  return meal === '消夜' ? dietClamp_(-2, 2, 1 + delta) : dietClamp_(0, 5, 3 + delta);
}

// Logged meals of one day, or null when none of the four was logged.
function dietDay(tasks, logs, date) {
  var mealOf = {}, i;
  for (i = 0; i < tasks.length; i++) { var m = dietMealOf(tasks[i]); if (m) mealOf[tasks[i].id] = m; }
  var notes = {};
  for (i = 0; i < logs.length; i++) {
    var l = logs[i];
    if (l.date === date && mealOf[l.taskId] && String(l.note || '').trim()) notes[mealOf[l.taskId]] = l.note;
  }
  var logged = DIET_MEALS.filter(function (x) { return notes[x] !== undefined; });
  if (!logged.length) return null;
  var total = 0, counts = dietCounts('');
  DIET_MEALS.forEach(function (x) {
    if (notes[x] !== undefined) {
      total += dietMealScore(x, notes[x]);
      var c = dietCounts(notes[x]);
      Object.keys(c).forEach(function (e) { counts[e] += c[e]; });
    } else if (x === '消夜') total += 1;
  });
  return { date: date, logged: logged, total: total, counts: counts };
}

// Month/quarter numbers. avgDaily: mean day total; score100: the same on a 0..100 scale (16 is the best possible day), which is the figure the old OneNote 飲食分 held.
function dietPeriod(tasks, logs, start, end) {
  var out = { days: 0, avgDaily: null, score100: null, totals: dietCounts(''), dayCounts: dietCounts('') }, sum = 0;
  for (var d = start; d <= end; d = addDays(d, 1)) {
    var day = dietDay(tasks, logs, d);
    if (!day) continue;
    out.days++; sum += day.total;
    Object.keys(day.counts).forEach(function (e) {
      out.totals[e] += day.counts[e];
      if (day.counts[e] > 0) out.dayCounts[e]++;
    });
  }
  if (out.days) {
    out.avgDaily = Math.round(sum / out.days * 100) / 100;
    out.score100 = Math.round(sum / out.days / 16 * 1000) / 10;
  }
  return out;
}

// ---- 本月飲食回顧（健康頁）: positives, negatives and plain-language advice for one month ----
var DIET_NAME = { '🥤': '含糖飲料', '🍟': '炸物', '🍷': '酒', '🍩': '甜點', '🥗': '健康餐', '🥬': '足量蔬菜', '🍎': '水果', '🍖': '足量蛋白' };
var DIET_MIN_DAYS = 7;   // below this many logged days a "rate" says little, so advice only asks for more logging

function pct0_(x) { return Math.round(x * 100); }

// Month 'YYYY-MM' up to today (a running month is judged only on the days that have passed). prev = the whole previous month.
function dietReview(tasks, logs, month, today) {
  var last = month + '-' + (daysInMonth_(month) < 10 ? '0' : '') + daysInMonth_(month);
  var end = last < today ? last : today;
  var pm = addDays(month + '-01', -1);
  var cur = dietPeriod(tasks, logs, month + '-01', end);
  var prev = dietPeriod(tasks, logs, monthKey(pm) + '-01', pm);
  var out = { month: month, cur: cur, prev: prev, items: [], advice: [] };
  function item(e, good) {
    var rate = cur.days ? cur.dayCounts[e] / cur.days : 0;
    var prevRate = prev.days ? prev.dayCounts[e] / prev.days : null;
    return { emoji: e, name: DIET_NAME[e], good: good, total: cur.totals[e], days: cur.dayCounts[e], rate: rate, prevRate: prevRate };
  }
  DIET_POS.concat(DIET_INFO).forEach(function (e) { out.items.push(item(e, true)); });
  DIET_NEG.forEach(function (e) { out.items.push(item(e, false)); });
  if (!cur.days) { out.advice.push('本月還沒有飲食記錄。在今日頁點「早餐飲食」等任務記錄每餐，這裡就會統計並給建議。'); return out; }
  if (cur.days < DIET_MIN_DAYS) { out.advice.push('本月只記了 ' + cur.days + ' 天，樣本還少，先記滿 ' + DIET_MIN_DAYS + ' 天以上，比例和建議才有參考價值。'); }
  var by = {};
  out.items.forEach(function (it) { by[it.emoji] = it; });
  function tag(it) { return it.name + '出現在 ' + it.days + ' 天（' + pct0_(it.rate) + '%）'; }
  var enough = cur.days >= DIET_MIN_DAYS;
  if (enough) {
    if (by['🥤'].rate >= 0.4) out.advice.push('🥤 ' + tag(by['🥤']) + '。飲料是最容易砍的熱量：先改成無糖茶、氣泡水，每週至少 3 天完全不喝含糖飲料。');
    else if (by['🥤'].days) out.advice.push('🥤 含糖飲料 ' + by['🥤'].days + ' 天，頻率還好，維持「想喝才喝」，不要變成每餐配飲料。');
    if (by['🍟'].rate >= 0.3) out.advice.push('🍟 ' + tag(by['🍟']) + '。炸物偏多，試著固定「一週最多 2 次」，其餘改成烤、滷、蒸，或只點小份。');
    if (by['🍷'].rate >= 0.2) out.advice.push('🍷 ' + tag(by['🍷']) + '。酒會拖累睡眠與恢復，也容易帶出消夜；先訂「每週至少 4 天不喝」。');
    if (by['🍩'].rate >= 0.3) out.advice.push('🍩 ' + tag(by['🍩']) + '。甜點可以留給固定的一天，平日用水果代替。');
    if (by['🥬'].rate < 0.5) out.advice.push('🥬 足量蔬菜只有 ' + pct0_(by['🥬'].rate) + '% 的天數達標。每天先確定午或晚餐有一個拳頭大的蔬菜，是最划算的改善。');
    if (by['🍖'].rate < 0.6) out.advice.push('🍖 足量蛋白只有 ' + pct0_(by['🍖'].rate) + '% 的天數。有重訓的人蛋白不足會影響恢復，早餐加蛋、豆漿或無糖優格最容易補。');
    if (by['🍎'].rate < 0.4) out.advice.push('🍎 水果只有 ' + pct0_(by['🍎'].rate) + '% 的天數。放一份在飯後或下午點心，順便取代甜點。');
  }
  var negDays = DIET_NEG.reduce(function (s, e) { return s + cur.dayCounts[e]; }, 0);
  if (enough && negDays === 0) out.advice.push('這個月沒有任何負向項目，飲食很乾淨，維持就好。');
  if (prev.days >= DIET_MIN_DAYS && cur.days >= DIET_MIN_DAYS) {
    var d = Math.round((cur.score100 - prev.score100) * 10) / 10;
    if (d >= 3) out.advice.push('📈 飲食分 ' + cur.score100 + '，比上月（' + prev.score100 + '）進步 ' + d + ' 分。');
    else if (d <= -3) out.advice.push('📉 飲食分 ' + cur.score100 + '，比上月（' + prev.score100 + '）退步 ' + (-d) + ' 分，看看下面哪個負向項目變多。');
    var worst = null;
    DIET_NEG.forEach(function (e) {
      var it = by[e], diff = it.prevRate === null ? 0 : it.rate - it.prevRate;
      if (diff >= 0.15 && (!worst || diff > worst.diff)) worst = { it: it, diff: diff };
    });
    if (worst) out.advice.push('⚠️ ' + worst.it.emoji + worst.it.name + '的天數比例比上月多了 ' + pct0_(worst.diff) + ' 個百分點，是本月最該先處理的一項。');
  }
  return out;
}

// ---- 飲食花園與拔河（健康頁）: how many good and bad ticks, per day and per month. Not capped, unlike the 飲食分 ----

// 飯前／飯後運動 also counts as good here: +1 per meal at most, whether one or both were done, and only on days with a meal record. The 飲食分 (dietDay, dietPeriod) stays food only,
// so the months keep comparing with each other.
var DIET_MOVE = '🤸';
var DIET_PLUS = DIET_POS.concat(DIET_MOVE);

// '午餐飯前運動' -> {meal: '午餐', when: '飯前'}; a name without a meal gets meal '運動'; any other task -> null.
function dietMoveOf(t) {
  var name = String(t && t.name || ''), m = /飯前|飯後/.exec(name);
  if (!m || isCounterTask(t)) return null;
  return { meal: DIET_MEALS.filter(function (x) { return name.indexOf(x) >= 0; })[0] || '運動', when: m[0] };
}

// dietPeriod with the meal exercise added to totals.
function dietWithMoves(tasks, logs, start, end) {
  var out = dietPeriod(tasks, logs, start, end), food = {}, move = {}, seen = {};
  tasks.forEach(function (t) { if (dietMealOf(t)) food[t.id] = true; else { var m = dietMoveOf(t); if (m) move[t.id] = m; } });
  out.totals[DIET_MOVE] = 0;
  var ate = {};
  logs.forEach(function (l) { if (food[l.taskId] && String(l.note || '').trim()) ate[l.date] = true; });
  logs.forEach(function (l) {
    var m = move[l.taskId], k = m && l.date + '|' + m.meal;
    if (!m || seen[k] || !ate[l.date] || l.date < start || l.date > end) return;
    seen[k] = true; out.totals[DIET_MOVE]++;
  });
  return out;
}

function dietSum_(counts, list) { return list.reduce(function (s, e) { return s + (counts[e] || 0); }, 0); }

// net = good ticks (food and meal exercise) − bad ticks of a day -> the plant that grows on it. level: 2 best .. -2 worst.
// Meal exercise adds up to 2 a day, so the top step asks for 3.
function dietPlant(net) {
  if (net >= 3) return { level: 2, emoji: '🌳', name: '大樹' };
  if (net >= 1) return { level: 1, emoji: '🌿', name: '長葉' };
  if (net === 0) return { level: 0, emoji: '🌱', name: '小苗' };
  if (net === -1) return { level: -1, emoji: '🍂', name: '落葉' };
  return { level: -2, emoji: '🥀', name: '枯萎' };
}

// Every day of month 'YYYY-MM': {date, future, logged, good, bad, net, plant, meals: [{meal, items: [{emoji, name, n, sign}]}]}. logged false = bare soil.
function dietGarden(tasks, logs, month, today) {
  var mealOf = {}, moveOf = {}, by = {}, moves = {}, out = [], n = daysInMonth_(month);
  tasks.forEach(function (t) { var m = dietMealOf(t), v = m ? null : dietMoveOf(t); if (m) mealOf[t.id] = m; if (v) moveOf[t.id] = v; });
  logs.forEach(function (l) {
    if (l.date.slice(0, 7) !== month) return;
    if (moveOf[l.taskId]) { (moves[l.date] = moves[l.date] || {})[l.taskId] = moveOf[l.taskId]; return; }
    if (!mealOf[l.taskId] || !String(l.note || '').trim()) return;
    (by[l.date] = by[l.date] || {})[mealOf[l.taskId]] = l.note;
  });
  for (var i = 1; i <= n; i++) {
    var d = month + '-' + (i < 10 ? '0' : '') + i, notes = by[d];
    var day = { date: d, future: d > today, logged: !!notes, good: 0, bad: 0, net: 0, plant: null, meals: [] };
    if (notes) {
      var mv = moves[d] || {}, mvList = Object.keys(mv).map(function (id) { return mv[id]; });
      DIET_MEALS.concat('運動').forEach(function (meal) {
        var mine = mvList.filter(function (v) { return v.meal === meal; });
        if (notes[meal] === undefined && !mine.length) return;
        var c = dietCounts(notes[meal]), items = [];
        DIET_POS.concat(DIET_INFO, DIET_NEG).forEach(function (e) {
          if (c[e]) items.push({ emoji: e, name: DIET_NAME[e], n: c[e], sign: DIET_POS.indexOf(e) >= 0 ? 1 : DIET_NEG.indexOf(e) >= 0 ? -1 : 0 });
        });
        function did(when) { return mine.some(function (v) { return v.when === when; }); }
        if (mine.length) items.push({ emoji: DIET_MOVE, name: did('飯前') && did('飯後') ? '飯前後運動' : mine[0].when + '運動', n: 1, sign: 1 });
        day.good += dietSum_(c, DIET_POS) + (mine.length ? 1 : 0); day.bad += dietSum_(c, DIET_NEG);
        day.meals.push({ meal: meal, items: items });
      });
      day.net = day.good - day.bad;
      day.plant = dietPlant(day.net);
    }
    out.push(day);
  }
  return out;
}

// The rope: both teams (largest first) and where the flag stands. flag 0 = the bad side won outright, 50 = even, 100 = the good side.
// A lead of half of all ticks already pulls it to the end, so an ordinary month still shows a clear lean.
function dietTug(totals) {
  function team(list) {
    return list.map(function (e) { return { emoji: e, name: DIET_NAME[e] || '飯前後運動', n: totals[e] || 0 }; }).filter(function (x) { return x.n > 0; })
      .sort(function (a, b) { return b.n - a.n; });
  }
  var good = dietSum_(totals, DIET_PLUS), bad = dietSum_(totals, DIET_NEG), all = good + bad;
  return { good: good, bad: bad, lead: good - bad, goodTeam: team(DIET_PLUS), badTeam: team(DIET_NEG), flag: all ? Math.round(dietClamp_(0, 100, 50 + (good - bad) / all * 100)) : 50 };
}

// The first month that has a meal record, so the arrows know where to stop ('' = none yet).
function dietFirstMonth(tasks, logs) {
  var ids = {}, first = '';
  tasks.forEach(function (t) { if (dietMealOf(t)) ids[t.id] = true; });
  logs.forEach(function (l) { if (ids[l.taskId] && String(l.note || '').trim() && (!first || l.date < first)) first = l.date; });
  return first.slice(0, 7);
}

// 日記習慣: how many days the 寫日記 task was missed or only filled in late, a minimum length for an entry, and the "you already
// missed a day" nudge used by both the app and the Telegram reminders. Pure helpers; concatenated after diet.js by build.py.

var DIARY_MIN_CHARS = 10;       // an entry counts once it has this many characters (spaces and line breaks do not count)
var DIARY_NIGHT_END = '04:00';  // an entry written before 04:00 the next morning still counts as written "that night"
var DIARY_WINDOW = 28;

function diaryTaskOf(tasks) {
  for (var i = 0; i < tasks.length; i++) if (tasks[i].active && /日記/.test(tasks[i].name) && !isAccumFreq(tasks[i].freq)) return tasks[i];
  return null;
}

// 今天心情 (optional, one tap in the diary form): kept as '心情 4' in the note of that day's 寫日記 check-in, and as a line at the end of the entry.
var MOODS = [[5, '😄', '很好'], [4, '🙂', '不錯'], [3, '😐', '普通'], [2, '😕', '低落'], [1, '😞', '很差']];
function moodOf(note) { var m = /^心情 ([1-5])$/.exec(String(note || '')); return m ? Number(m[1]) : 0; }
function moodNote(n) { return n ? '心情 ' + n : ''; }
function moodLabel(n) { var m = MOODS.filter(function (x) { return x[0] === n; })[0]; return m ? m[1] + ' ' + m[2] : ''; }
// Moods over the `days` days up to today -> {days: [{date, mood (0 = not noted)}], n, avg (null without notes)}
function moodStats(task, logs, today, days) {
  var by = {}, out = { days: [], n: 0, avg: null }, sum = 0;
  if (task) logs.forEach(function (l) { if (l.taskId === task.id) by[l.date] = moodOf(l.note); });
  for (var i = days - 1; i >= 0; i--) {
    var d = addDays(today, -i), m = by[d] || 0;
    out.days.push({ date: d, mood: m });
    if (m) { out.n++; sum += m; }
  }
  if (out.n) out.avg = Math.round(sum / out.n * 10) / 10;
  return out;
}

function diaryChars(text) { return Array.from(String(text || '').replace(/\s+/g, '')).length; }

// date -> timestamp of the (first) check-in of the diary task.
function diaryLogMap_(task, logs) {
  var map = {};
  for (var i = 0; i < logs.length; i++) {
    var l = logs[i];
    if (l.taskId === task.id && map[l.date] === undefined) map[l.date] = String(l.ts || '');
  }
  return map;
}

// One past day -> {date, status: 'same' | 'late' | 'missed' | 'leave' | 'waived', lag}, or null when the task was not scheduled.
// same = written that day (or that night before 04:00); late = filled in afterwards, lag = days later.
function diaryDay(task, date, map, idx, leave) {
  if (leave[date]) return { date: date, status: 'leave', lag: null };
  if (isWaived(task, date, idx)) return { date: date, status: 'waived', lag: null };
  if (!isScheduled(task, date)) return null;
  if (!isDone(task, date, idx)) return { date: date, status: 'missed', lag: null };
  var ts = map[date] || '', tsDate = ts.slice(0, 10), tsTime = ts.slice(11, 16);
  if (!tsDate || tsDate <= date) return { date: date, status: 'same', lag: 0 };
  if (tsDate === addDays(date, 1) && tsTime < DIARY_NIGHT_END) return { date: date, status: 'same', lag: 0 };
  return { date: date, status: 'late', lag: daysBetween(date, tsDate) };
}

// Stats over the last `windowDays` days before today (today is still open, so it only feeds the streak).
function diaryStats(tasks, logs, today, idx, leave, windowDays) {
  var task = diaryTaskOf(tasks);
  if (!task) return null;
  var map = diaryLogMap_(task, logs), n = windowDays || DIARY_WINDOW;
  var start = addDays(today, -n);
  if (task.since && task.since > start) start = task.since;
  var days = [], d;
  for (d = start; d < today; d = addDays(d, 1)) {
    var r = diaryDay(task, d, map, idx, leave);
    if (r) days.push(r);
  }
  var out = { taskId: task.id, from: start, days: days, same: 0, late: 0, missed: 0, avgLag: null, longestMissRun: 0, missRun: 0, streak: 0, missedDates: [], doneToday: isDone(task, today, idx) };
  var lagSum = 0, run = 0, i;
  for (i = 0; i < days.length; i++) {
    var s = days[i].status;
    if (s === 'same') { out.same++; run = 0; }
    else if (s === 'late') { out.late++; lagSum += days[i].lag; run = 0; }
    else if (s === 'missed') { out.missed++; run++; if (run > out.longestMissRun) out.longestMissRun = run; out.missedDates.push(days[i].date); }
  }
  out.missedDates.reverse();
  if (out.late) out.avgLag = Math.round(lagSum / out.late * 10) / 10;
  // trailing runs, newest day first (leave / waived days neither break nor extend a run)
  var missOpen = true, sameOpen = true;
  if (out.doneToday) { var tr = diaryDay(task, today, map, idx, leave); if (tr && tr.status === 'same') out.streak++; else sameOpen = false; }
  for (i = days.length - 1; i >= 0; i--) {
    var st = days[i].status;
    if (st === 'leave' || st === 'waived') continue;
    if (missOpen && st === 'missed') out.missRun++; else missOpen = false;
    if (sameOpen && st === 'same') out.streak++; else sameOpen = false;
    if (!missOpen && !sameOpen) break;
  }
  return out;
}

// The "you already missed a day" nudge. null when yesterday (and earlier) is fine or the day is on leave.
// level 1 = one day missing, 2 = two or more in a row (the point where "skipping" starts to feel normal), 3 = 4+ in a row.
function diaryNudge(tasks, logs, date, idx, leave) {
  if (leave[date]) return null;
  var st = diaryStats(tasks, logs, date, idx, leave, 14);
  if (!st || st.missRun < 1) return null;
  var level = st.missRun >= 4 ? 3 : st.missRun >= 2 ? 2 : 1;
  var dates = [], d = date, guard = 0;
  while (dates.length < Math.min(st.missRun, 3) && guard++ < 20) {
    d = addDays(d, -1);
    if (!leave[d] && !isWaived({ id: st.taskId }, d, idx)) dates.push(d);   // newest first
  }
  return { level: level, run: st.missRun, dates: dates, yesterday: addDays(date, -1) };
}

// App banner / Telegram text. slot: 'app' | 'morning' | 'noon' | 'evening' | 'followup'.
function diaryNudgeText(n, slot) {
  if (!n) return '';
  var m = DIARY_MIN_CHARS, who = n.run >= 2 ? '已經連續 ' + n.run + ' 天沒寫日記' : '昨天沒寫日記';
  if (n.level === 1) {
    if (slot === 'evening' || slot === 'followup') return '📝 ' + who + '。今晚一起補上，昨天和今天各 ' + m + ' 個字就夠，兩分鐘。';
    return '📝 ' + who + '。只要一次就接回來：補昨天 ' + m + ' 個字，今天再寫 ' + m + ' 個字。';
  }
  if (slot === 'evening' || slot === 'followup') return '🚨 ' + who + '。現在不寫，「不寫也沒關係」會開始變成預設。' + m + ' 個字就好，先寫最近的一天。';
  return '🚨 ' + who + '。第二次中斷是最容易放掉的關口，今天一定接上：先用 ' + m + ' 個字補最近的一天，今晚再補今天。';
}

// 歷史對照: months before HISTORY_FROM are the hand-written numbers of the 「歷史月統計」 tab; from HISTORY_FROM on, the same kind of
// numbers are worked out from the app's own records (training tab, task check-ins, 小失誤, 飲食狀態). Pure helpers; concatenated by build.py.

var HISTORY_FROM = '2026-11';

// Training-menu item id -> the history row it counts toward; warm-up style items (core, pelvic, hip, walk) count for nothing.
function trainKindOf(item) {
  item = trainCanonItem_(String(item || ''));
  if (item === 'x-cardio') return '有氧';
  if (item === 'x-strength' || item === 'x-interval') return '重訓';
  if (item === 'x-yoga') return '瑜珈';
  if (item.indexOf('run') === 0 || item === 'test10k') return '有氧';
  if (item.indexOf('strength') === 0 || item.indexOf('home-') === 0) return '重訓';
  if (item === 'yoga') return '瑜珈';
  return null;
}

function addDates_(set, date) { set[date] = true; }
function size_(set) { return Object.keys(set).length; }

// data: {tasks, logs, train, slips, slipItems}. Days in `ym` per row, or null when the app has nothing for that month.
function monthAutoStats(data, ym) {
  var tasks = data.tasks || [], logs = data.logs || [], train = data.train || [], slips = data.slips || [], slipItems = data.slipItems || [];
  var inMonth = function (r) { return monthKey(r.date) === ym; };
  var any = logs.some(inMonth) || train.some(inMonth) || slips.some(inMonth);
  if (!any) return null;
  var days = { '有氧': {}, '重訓': {}, '瑜珈': {}, '飲酒': {}, '閱讀（天）': {} }, byId = {};
  tasks.forEach(function (t) { byId[t.id] = t; });
  train.filter(inMonth).forEach(function (r) { var k = trainKindOf(r.item); if (k) addDates_(days[k], r.date); });
  logs.filter(inMonth).forEach(function (l) {
    var t = byId[l.taskId];
    if (!t) return;
    var name = t.name || '';
    if (dietMealOf(t) && dietCounts(l.note)['🍷'] > 0) addDates_(days['飲酒'], l.date);   // the 扣分紀錄 tab stopped on 2026-11-01
    if (t.freq === 'weekly_min' && /跑|Zone 2/.test(name)) addDates_(days['有氧'], l.date);
    if (/重量訓練/.test(name)) addDates_(days['重訓'], l.date);
    if (name === '閱讀') addDates_(days['閱讀（天）'], l.date);
  });
  var boozeIds = {};
  slipItems.forEach(function (i) { if (i.name === '飲酒') boozeIds[i.id] = true; });
  slips.filter(inMonth).forEach(function (s) { if (boozeIds[s.item]) addDates_(days['飲酒'], s.date); });
  var out = {};
  Object.keys(days).forEach(function (k) { out[k] = size_(days[k]); });
  var dp = dietPeriod(tasks, logs, ym + '-01', ym + '-' + (daysInMonth_(ym) < 10 ? '0' : '') + daysInMonth_(ym));
  if (dp.days) { out['炸物'] = dp.totals['🍟']; out['飲食分'] = dp.score100; }
  return out;
}

// oldRows: [{month, item, count}] from the tab. Adds one row per item for every month from HISTORY_FROM up to today's month that has app data.
function historyWithAuto(oldRows, data, today) {
  var rows = (oldRows || []).slice(), last = monthKey(today);
  for (var ym = HISTORY_FROM; ym <= last; ym = monthKey(addDays(ym + '-28', 4))) {
    var m = monthAutoStats(data, ym);
    if (!m) continue;
    Object.keys(m).forEach(function (item) { rows.push({ month: ym, item: item, count: m[item], auto: true }); });
  }
  return rows;
}

// 努力一覽 (weekly effort overview): facts only, no targets and no score.
// Pulls one Monday–Sunday week out of data the app already loads: 飯前／飯後運動 ticks, 訓練 rows, 限時挑戰, 手錶運動.
// Data: {tasks, logs, train, challenges, workouts}; trainStart: 'YYYY-MM-DD' of training week 1 (for item titles). Depends on logic.js / diet.js / trainplan.js (the pairing of ticks with watch sessions is trainplan.js matchWatchSession_).

function isMealMoveTask_(t) {
  return !!t && !isCounterTask(t) && /飯前|飯後/.test(t.name || '');
}

// items that are not in the week's menu: what you typed in yourself, and the home interval that left the plan
var EFFORT_MANUAL_TITLES_ = { 'quick5': '先動 5 分鐘', 'home-interval': '居家徒手間歇', 'x-cardio': '手動：有氧', 'x-strength': '手動：力量', 'x-yoga': '手動：瑜珈', 'x-interval': '手動：間歇', 'x-other': '手動：其他' };

function effortDayList_(start) {
  var out = [];
  for (var i = 0; i < 7; i++) out.push(addDays(start, i));
  return out;
}

// -> {start, end, days[7], mealRows, reps, train, watch, challenges, totals}
// zone: [lo, hi] heart-rate band. A watch 走路 only counts when it is >= WALK_MIN_WATCH_ minutes AND inside the band (same rule as the training plan); the rest are
// the watch's automatic walk detection (Samsung Health records them as 「走路」 sessions on its own), listed apart as walkOther and left out of every total.
function effortWeek(data, anyDateInWeek, trainStart, zone) {
  var start = addDays(anyDateInWeek, -(weekdayOf(anyDateInWeek) - 1)), end = addDays(start, 6);
  var dates = effortDayList_(start), at = {};
  var days = dates.map(function (d, i) {
    at[d] = i;
    return { date: d, meal: 0, squat: 0, abs: 0, trainN: 0, trainMin: 0, watchMin: 0, watchN: 0, chOk: 0, chTry: 0, any: false };
  });
  function inWeek(d) { return d >= start && d <= end; }

  // 飯前／飯後: one row per task, a dot per day. Notes like 「開合跳*30、深蹲*30」 add up to rough rep totals.
  var mealTasks = (data.tasks || []).filter(isMealMoveTask_), byId = {};
  var mealRows = mealTasks.map(function (t) {
    var r = { id: t.id, name: t.name, slot: t.slot || '', icon: iconOf(t), active: t.active !== false, done: [false, false, false, false, false, false, false], count: 0 };
    byId[t.id] = r;
    return r;
  });
  var repMap = {}, repOrder = [];
  (data.logs || []).forEach(function (l) {
    if (!inWeek(l.date) || !byId[l.taskId]) return;
    var i = at[l.date], row = byId[l.taskId];
    if (row.done[i]) return;
    row.done[i] = true; row.count++; days[i].meal++; days[i].any = true;
    parseNote(l.note).forEach(function (p) {
      if (!repMap[p.base]) { repMap[p.base] = { move: p.base, times: 0, reps: 0 }; repOrder.push(p.base); }
      repMap[p.base].times++; repMap[p.base].reps += p.count;
    });
  });
  mealRows = mealRows.filter(function (r) { return r.count > 0 || r.active !== false; });

  // 深蹲（常駐加分任務，次數記在打卡備註）：每天的下數進週軌跡，有記就算那天有動；不算進「完成的運動」項數
  var squatRows = [];
  (data.logs || []).forEach(function (l) {
    if (!inWeek(l.date) || l.taskId !== SQUAT_TASK_ID) return;
    var reps = squatTotal(l.note), abs = absTotal(l.note);
    if (reps <= 0 && abs <= 0) return;
    days[at[l.date]].squat += reps; days[at[l.date]].abs += abs; days[at[l.date]].any = true;
    squatRows.push({ date: l.date, reps: reps, abs: abs });
  });
  squatRows.sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });

  // 手錶運動 (sheet 運動) first, so a 訓練 tick can claim the watch session it came from.
  var watchRows = [], walkOther = [];
  (data.workouts || []).forEach(function (w) {
    if (!inWeek(w.date)) return;
    var i = at[w.date], m = Number(w.minutes) || 0;
    if (zone && w.type === '走路' && !(m >= WALK_MIN_WATCH_ && Number(w.hr) >= zone[0] && Number(w.hr) <= zone[1])) { walkOther.push({ date: w.date, start: w.start || '', minutes: m, hr: Number(w.hr) || 0, method: w.method || '' }); if (m >= WALK_MIN_WATCH_) days[i].any = true; return; }   // an everyday walk of 10+ minutes makes it an active day, but adds to no total
    days[i].watchMin += m; days[i].watchN++; days[i].any = true;
    watchRows.push({ date: w.date, type: w.type, minutes: m, trainItem: '', kind: watchKindOf_(w.type) });
  });

  // 訓練: titles come from the menu of that day (the item ids are the same all weeks).
  // A tick and a watch session on the same day with a compatible type count as ONE workout (the watch's minutes win).
  var titles = {};
  dates.forEach(function (d) { trainingMenu(d, trainStart).items.forEach(function (it) { titles[it.id] = it.title; }); });
  var trainMap = {}, trainOrder = [], trainRows = [], sameMin = 0, trainOnlyMin = 0;
  (data.train || []).forEach(function (r) {
    if (!inWeek(r.date) || !r.item || r.item.charAt(0) === '_') return;
    var i = at[r.date], m = Number(r.minutes) || 0, title = titles[trainCanonItem_(r.item)] || EFFORT_MANUAL_TITLES_[trainCanonItem_(r.item)] || r.item;
    days[i].trainN++; days[i].trainMin += m; days[i].any = true;
    var best = matchWatchSession_(watchRows, r.date, trainItemKind_(r.item), m, /^x-/.test(r.item));   // the same pairing rule as the training plan (trainplan.js)
    if (best) { best.claimed = true; best.trainItem = r.item; best.trainTitle = title; sameMin += m; } else trainOnlyMin += m;
    trainRows.push({ date: r.date, item: r.item, title: title, minutes: m, watch: best ? { type: best.type, minutes: best.minutes } : null });
    if (!trainMap[r.item]) { trainMap[r.item] = { item: r.item, title: title, sessions: 0, minutes: 0, withWatch: 0 }; trainOrder.push(r.item); }
    trainMap[r.item].sessions++; trainMap[r.item].minutes += m; if (best) trainMap[r.item].withWatch++;
  });

  var watchMap = {}, watchOrder = [];
  watchRows.forEach(function (w) {
    if (!watchMap[w.type]) { watchMap[w.type] = { type: w.type, minutes: 0, n: 0, linked: 0 }; watchOrder.push(w.type); }
    watchMap[w.type].minutes += w.minutes; watchMap[w.type].n++; if (w.trainItem) watchMap[w.type].linked++;
  });

  // 限時挑戰: every draw is listed, only 成功 counts as done.
  var chList = [];
  (data.challenges || []).forEach(function (c) {
    if (!inWeek(c.date)) return;
    var i = at[c.date], ok = c.result === '成功';
    days[i].chTry++;
    if (ok) { days[i].chOk++; days[i].any = true; }
    chList.push({ date: c.date, move: c.move, amount: c.amount, level: c.level, result: c.result, ok: ok });
  });

  var t = { squatReps: 0, squatDays: 0, absReps: 0, walkOtherN: 0, walkOtherMin: 0, mealDone: 0, trainSessions: 0, trainMin: 0, watchMin: 0, watchN: 0, chOk: 0, chTry: 0, activeDays: 0, sameN: 0, uniqueMin: 0 };
  days.forEach(function (d) {
    t.mealDone += d.meal; t.trainSessions += d.trainN; t.trainMin += d.trainMin; t.watchMin += d.watchMin; t.watchN += d.watchN;
    t.chOk += d.chOk; t.chTry += d.chTry; if (d.any) t.activeDays++;
    t.squatReps += d.squat; t.absReps += d.abs; if (d.squat) t.squatDays++;
  });
  walkOther.forEach(function (x) { t.walkOtherN++; t.walkOtherMin += x.minutes; });
  t.sameN = watchRows.filter(function (w) { return w.trainItem; }).length;
  t.uniqueMin = t.watchMin + trainOnlyMin;   // one workout is counted once: watch minutes, plus ticks that have no watch session
  t.items = t.mealDone + t.trainSessions + t.chOk;   // 手錶 sessions are left out: they are often the same workout as a 訓練 tick

  return {
    start: start, end: end, days: days, mealRows: mealRows,
    reps: repOrder.map(function (k) { return repMap[k]; }),
    train: trainOrder.map(function (k) { return trainMap[k]; }),
    watch: watchOrder.map(function (k) { return watchMap[k]; }).sort(function (a, b) { return b.minutes - a.minutes; }),
    trainRows: trainRows, watchRows: watchRows, challenges: chList, squatRows: squatRows, walkOther: walkOther, totals: t
  };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { effortWeek: effortWeek };
}

// 訓練週計畫（滾動式菜單）: activities done in the Mon–Sun week -> quotas filled -> the rest of the week re-planned.
// Pure helpers, concatenated by build.py after effort.js. Depends on logic.js (addDays, weekdayOf, trainingMenu, trainCanonItem_).
// Training is something you CAN do, never a to-do: nothing here touches 必做 rates, streaks or reminders.

var TRAIN_KIND_NAMES_ = { cardio: '有氧', strength: '力量', yoga: '瑜珈', hip: '髖部放鬆', interval: '間歇', other: '其他' };
var TRAIN_DAY_NAMES_ = ['一', '二', '三', '四', '五', '六', '日'];
var WATCH_CARDIO_ = ['跑步', '跑步機', '走路', '健行', '登階', '爬樓梯機', '橢圓機', '室內單車'];
var WATCH_STRENGTH_ = ['肌力訓練', '重量訓練', '徒手訓練'];
var WORKOUT_FIX_TYPES = ['重量訓練', '瑜伽', 'HIIT', '跑步', '跑步機', '走路', '健行', '登階', '橢圓機', '室內單車', '伸展'];   // what a wrongly recorded watch session can be changed to
var CARDIO_MIN_WATCH_ = 10;       // a watch cardio session shorter than this is not counted
var WALK_MIN_WATCH_ = 10;         // a watch 走路 needs this long (11/16: lowered from 20 to 10; same floor as Health.gs), and its heart rate must be in the Zone 2 band
var STRENGTH_HALF_BELOW_ = 20;    // strength with minutes filled in and under this counts as half a session (11/17: 30 -> 20, your sessions are at least 20 minutes)
var HOME_SESSION_MIN_MOVES_ = 2;   // moves logged in one day before the strength table counts as a home session
var SAME_SESSION_RATIO_ = 0.3;    // a manual entry within 30% of a same-day, same-kind watch session is that session, not a second one
var NO_CREDIT_KINDS_ = ['cardio', 'strength', 'yoga', 'interval'];
var ZONE2_HR_ = [113, 132];        // a watch walk counts only when its average heart rate is inside this band (same default as Health.gs)
var CARDIO_WEEK_TIERS_ = { min: 150, std: 200, all: 250 };   // weekly Zone 2 minutes, walks in the band included
var CYCLE_LOAD_ = { cardio: { min: 150, std: 150, all: 208 }, strength: { min: 2, std: 2, all: 2 } };   // 每週循環: one target each; all = both optional walks too

// Training item id -> quota kind. Warm-up style items (pelvic) and state rows count for nothing (null).
function trainItemKind_(item) {
  item = trainCanonItem_(String(item || ''));
  if (item === 'home-interval' || item === 'x-interval') return 'interval';
  if (/^run/.test(item) || item === 'test10k' || item === 'x-cardio') return 'cardio';
  if (item === 'home-a' || item === 'home-b' || /^(strength|extra)/.test(item) || item === 'x-strength') return 'strength';
  if (item === 'yoga' || item === 'x-yoga') return 'yoga';
  if (item === 'hip') return 'hip';
  if (item === 'x-other' || item === QUICK_ITEM) return 'other';   // 先動 5 分鐘 is listed, it fills no slot of the plan
  return null;
}

function watchKindOf_(type) {
  if (WATCH_CARDIO_.indexOf(type) >= 0) return 'cardio';
  if (WATCH_STRENGTH_.indexOf(type) >= 0) return 'strength';
  if (type === '瑜伽') return 'yoga';
  if (type === 'HIIT') return 'interval';
  return null;
}

function trainNum_(x) { var n = Number(x); return isFinite(n) && n > 0 ? n : 0; }

function activityLabel_(a, type) {
  var src = a.source === 'watch' ? '手錶' : a.source === 'manual' ? '手動' : a.fromLog ? '動作記錄' : '打勾';
  if (a.item === QUICK_ITEM) return '週' + TRAIN_DAY_NAMES_[weekdayOf(a.date) - 1] + ' 先動 ' + a.minutes + ' 分鐘';
  var what = a.source === 'watch' ? (type || TRAIN_KIND_NAMES_[a.kind]) : TRAIN_KIND_NAMES_[a.kind];
  if (a.also) src += '＋' + a.also;
  return '週' + TRAIN_DAY_NAMES_[weekdayOf(a.date) - 1] + ' ' + (a.minutes ? a.minutes + ' 分 ' : '') + what + '（' + src + '）';
}

// This week's watch sessions of a type the plan does not know (e.g. 運動(代碼0), the watch's 「其他」): not counted until their type is corrected.
function uncountedWorkouts(date, workouts) {
  var start = addDays(date, -(weekdayOf(date) - 1)), end = addDays(start, 6);
  return (workouts || []).filter(function (w) { return w.start && w.date >= start && w.date <= end && !watchKindOf_(w.type) && trainNum_(w.minutes) >= CARDIO_MIN_WATCH_; });
}

// How many set boxes the form shows: what was logged (now, else last time) when that is more than the target.
function strengthSetCount(move, cur, last) {
  var r = cur || last;
  return Math.min(12, Math.max(move.sets, r && r.reps ? r.reps.length : 0));
}

// Everything done in the Mon–Sun week that holds `date`, one entry per real workout:
// {date, kind, minutes, source: 'tick'|'watch'|'manual', item, label, off}. A tick and a watch session of the same day and kind are ONE workout
// (the watch's minutes win, the tick's item is kept). A 「_no-<kind>」 row turns that day's watch sessions of that kind off (still listed).
function trainingActivities(date, train, workouts, zone) {
  zone = zone || ZONE2_HR_;
  var start = addDays(date, -(weekdayOf(date) - 1)), end = addDays(start, 6), out = [], noCredit = {};
  function inWeek(d) { return d >= start && d <= end; }
  (train || []).forEach(function (r) {
    var m = /^_no-(.+)$/.exec(String(r.item || ''));
    if (m && inWeek(r.date) && NO_CREDIT_KINDS_.indexOf(m[1]) >= 0) noCredit[r.date + '|' + m[1]] = true;
  });
  var watch = [];
  (workouts || []).forEach(function (w) {
    var kind = watchKindOf_(w.type), min = trainNum_(w.minutes);
    if (!kind || !inWeek(w.date)) return;
    if (kind === 'cardio' && min < (w.type === '走路' ? WALK_MIN_WATCH_ : CARDIO_MIN_WATCH_)) return;
    if (w.type === '走路' && !(Number(w.hr) >= zone[0] && Number(w.hr) <= zone[1])) return;   // a relaxed walk is not Zone 2 training
    var a = { date: w.date, kind: kind, minutes: Math.round(min), source: 'watch', item: '', label: '', off: !!noCredit[w.date + '|' + kind], type: w.type, start: w.start || '', rawType: w.rawType || w.type };
    watch.push(a); out.push(a);
  });
  // a tick the app wrote itself from the watch (note 「自動：…」) never counts on top of a session you already claimed with your own tick
  // order: your own ticks, then manual entries, then the app's automatic ticks
  function isAuto(r) { return /^自動/.test(String(r.note || '')); }
  function isManualRow(r) { return /^x-/.test(String(r.item || '')); }
  var all = train || [];
  var ticks = all.filter(function (r) { return !isAuto(r) && !isManualRow(r); }).concat(all.filter(function (r) { return !isAuto(r) && isManualRow(r); })).concat(all.filter(isAuto));
  ticks.forEach(function (r) {
    var item = String(r.item || ''), kind = trainItemKind_(item);
    if (!kind || !inWeek(r.date)) return;
    var manual = /^x-/.test(item), min = Math.round(trainNum_(r.minutes));
    if (!manual && kind !== 'hip' && kind !== 'other') {
      var best = matchWatchSession_(watch, r.date, kind, min, false);
      if (best) { best.claimed = true; best.item = trainCanonItem_(item); best.minutes = Math.max(best.minutes, min); if (!/^自動/.test(String(r.note || ''))) best.also = r.synthetic ? '動作記錄' : '打勾'; return; }   // the larger one wins: a short auto-detected walk must not shrink the run you typed in
    }
    if (manual && kind !== 'other') {
      var mate = matchWatchSession_(watch, r.date, kind, min, true);
      if (mate) { mate.claimed = true; mate.minutes = Math.max(mate.minutes, min); mate.also = '手動'; mate.manualItem = item; return; }
    }
    if (!manual && /^自動/.test(String(r.note || '')) && watch.some(function (w) { return w.date === r.date && w.kind === kind; })) return;
    out.push({ date: r.date, kind: kind, minutes: min, source: manual ? 'manual' : 'tick', item: trainCanonItem_(item), label: '', off: false, fromLog: !!r.synthetic });
  });
  out.forEach(function (a) { a.label = activityLabel_(a, a.type); delete a.claimed; });
  return out.sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
}

// The watch session of the same day and kind that a tick or a manual entry stands for (the closest in minutes), or null. Sessions already claimed or
// switched off never match, and a manual entry only matches a session of similar length. One rule for the plan AND the 努力 page (effort.js).
function matchWatchSession_(sessions, date, kind, min, manual) {
  var best = null;
  sessions.forEach(function (w) {
    if (w.date !== date || w.kind !== kind || w.claimed || w.off) return;
    if (manual && Math.abs(w.minutes - min) > SAME_SESSION_RATIO_ * Math.max(w.minutes, min)) return;
    if (!best || Math.abs(w.minutes - min) < Math.abs(best.minutes - min)) best = w;
  });
  return best;
}

function strengthUnits_(a) { return a.minutes > 0 && a.minutes < STRENGTH_HALF_BELOW_ ? 0.5 : 1; }
// Only a 「strength-*」 tick (the gym machines you time yourself) is the gym session; a watch strength session counts as home training on any day.
function isGymAct_(a) { return /^strength/.test(a.item); }

// The session logged in the strength table (逐動作記錄) has no 「做了」 tick of its own: turn each such day into a home-a / home-b tick row,
// unless that day already has a home-* row. -> [{date, item, minutes: 0, version: '', synthetic: true}]
function homeStrengthTrainRows(train, strength, moves) {
  var dayOf = {}, have = {}, byDate = {}, order = [], out = [];
  (moves || []).forEach(function (m) { dayOf[m.name] = m.day; });
  (train || []).forEach(function (r) { if (r.item === 'home-a' || r.item === 'home-b') have[r.date] = true; });
  (strength || []).forEach(function (r) {
    if (!r.reps || !r.reps.length || have[r.date]) return;
    if (!byDate[r.date]) { byDate[r.date] = { moves: {}, n: 0, day: dayOf[r.move] === 'B' ? 'home-b' : 'home-a' }; order.push(r.date); }
    if (!byDate[r.date].moves[r.move]) { byDate[r.date].moves[r.move] = true; byDate[r.date].n++; }
  });
  order.forEach(function (d) {
    // a single move (say, only the core exercise) is not a strength session
    if (byDate[d].n >= HOME_SESSION_MIN_MOVES_) out.push({ date: d, item: byDate[d].day, minutes: 0, version: '', synthetic: true });
  });
  return out;
}

// -> {cardioMin, strength, gym, home, yoga, hip, interval}. Off activities and 「其他」 count for nothing.
function trainingCredits(activities) {
  var c = { cardioMin: 0, strength: 0, gym: 0, home: 0, yoga: 0, hip: 0, interval: 0 };
  (activities || []).forEach(function (a) {
    if (a.off) return;
    if (a.kind === 'cardio') c.cardioMin += a.minutes;
    else if (a.kind === 'strength') {
      var units = strengthUnits_(a);
      if (isGymAct_(a)) c.gym += units; else c.home += units;
      c.strength += units;
    } else if (a.kind === 'yoga') c.yoga++;
    else if (a.kind === 'hip') c.hip++;
    else if (a.kind === 'interval') c.interval++;
  });
  return c;
}

// ---- 週計畫: fill the week's pool from what was done, then re-plan the rest ----
var CARDIO_DONE_RATIO_ = 0.8;                         // a run slot filled this much counts as done
var CARDIO_ORDER_ = ['run-long', 'run-z2', 'run-short', 'run-walk'];   // minutes fill the core of the week first
var TIER_RANK_ = { min: 0, std: 1, opt: 2 };

function copyPlanItem_(it, date) {
  var o = {};
  for (var k in it) o[k] = it[k];
  o.status = 'planned'; o.movedFrom = ''; o.credit = ''; o.remainingMin = 0; o.date = date; o.placed = date;
  return o;
}

function isHeavyKind_(kind) { return kind === 'strength' || kind === 'interval'; }

// -> {started, cycle, week, weekStart, days: [{date, rest, items}], credits, activities, load}
// items = trainingMenu items + {status: 'done'|'planned'|'missed', movedFrom, credit, remainingMin}.
// `today` decides what is already behind you: only today and later days get suggestions. The week is Mon–Sun and nothing carries over.
function trainingWeekPlan(date, start, train, workouts, today, zone) {
  train = train || []; workouts = workouts || [];
  var menu = trainingMenu(date, start), weekStart = addDays(date, -(weekdayOf(date) - 1));
  if (!menu.started) return { started: false, cycle: false, week: 0, weekStart: weekStart, days: [], credits: trainingCredits([]), activities: [], load: null };
  var acts = trainingActivities(date, train, workouts, zone), cr = trainingCredits(acts);
  var dates = [], pool = [], rest = {}, i;
  for (i = 0; i < 7; i++) dates.push(addDays(weekStart, i));
  dates.forEach(function (d) {
    rest[d] = train.some(function (r) { return r.date === d && r.item === '_mode' && r.version === '休假'; });
    trainingMenu(d, start).items.forEach(function (it) { pool.push(copyPlanItem_(it, d)); });
  });
  function byId(id) { return pool.filter(function (p) { return p.id === id; })[0]; }
  function creditText(kind, date2) {
    var l = acts.filter(function (a) { return !a.off && a.kind === kind && (!date2 || a.date === date2); }).map(function (a) { return a.label; });
    return l.length ? '抵自 ' + l.join('、') : '';
  }
  function markDone(p, text) { p.status = 'done'; p.credit = text; }

  // 1a. a tick of this very item fills it first and uses up its own share of the quota (so it can never also pay for another item)
  var ownBy = {}, cardioLeft = cr.cardioMin, gymLeft = cr.gym, homeLeft = cr.home;
  acts.forEach(function (a) { if (!a.off && a.item) (ownBy[a.item] = ownBy[a.item] || []).push(a); });
  pool.forEach(function (p) {
    var own = ownBy[p.id], kind = trainItemKind_(p.id);
    if (!own || (kind !== 'cardio' && kind !== 'strength')) return;
    markDone(p, '抵自 ' + own.map(function (a) { return a.label; }).join('、'));
    p.placed = own[0].date;   // it shows where you did it
    var minutes = 0, units = 0;
    own.forEach(function (a) { minutes += a.minutes; units += strengthUnits_(a); });
    if (kind === 'cardio') cardioLeft = Math.max(0, cardioLeft - Math.min(p.minutes, minutes));
    else if (/^strength/.test(p.id)) gymLeft = Math.max(0, gymLeft - units);
    else homeLeft = Math.max(0, homeLeft - units);
  });
  // 1b. the rest of the cardio minutes, long run first
  CARDIO_ORDER_.forEach(function (id) {
    var p = byId(id);
    if (!p || p.status === 'done') return;
    var filled = Math.min(cardioLeft, p.minutes);
    cardioLeft -= filled;
    p._q = filled;
    if (filled >= p.minutes * CARDIO_DONE_RATIO_) markDone(p, creditText('cardio'));
    else p.remainingMin = p.minutes - filled;
  });
  // 1c. strength: the gym slot takes gym sessions, home sessions fill the unfilled home slot nearest to where they were done, leftovers spill over
  var gymP = pool.filter(function (p) { return /^strength/.test(p.id); })[0];
  var gymFill = 0;
  if (gymP && gymP.status !== 'done') { gymFill = Math.min(1, gymLeft); homeLeft += gymLeft - gymFill; } else homeLeft += gymLeft;
  var ref = null;
  acts.forEach(function (a) { if (!a.off && a.kind === 'strength' && a.item !== 'home-a' && a.item !== 'home-b' && !isGymAct_(a) && (ref === null || a.date < ref)) ref = a.date; });
  var homeSlots = [byId('home-a'), byId('home-b')].filter(function (p) { return p && p.status !== 'done'; });
  if (ref !== null) homeSlots.sort(function (x, y) { return Math.abs(daysBetween(ref, x.date)) - Math.abs(daysBetween(ref, y.date)); });
  homeSlots.forEach(function (p) {
    var f = Math.min(1, homeLeft);
    homeLeft -= f;
    if (f >= 1) { markDone(p, creditText('strength')); p._byQuota = true; }
  });
  if (gymP && gymP.status !== 'done') { gymFill += Math.min(1 - gymFill, homeLeft); if (gymFill >= 1) { markDone(gymP, creditText('strength')); gymP._byQuota = true; } }
  pool.forEach(function (p) {
    if (p.id === 'yoga') { if (acts.some(function (a) { return !a.off && a.kind === 'yoga' && a.date === p.date; })) markDone(p, creditText('yoga', p.date)); }
    else if (p.id === 'hip') {
      if (acts.some(function (a) { return !a.off && (a.kind === 'hip' || a.kind === 'yoga') && a.date === p.date; })) markDone(p, creditText('yoga', p.date) || creditText('hip', p.date));
    } else if (p.id === 'pelvic') { if (train.some(function (r) { return r.date === p.date && r.item === 'pelvic'; })) markDone(p, ''); }
  });

  attributeActivities_(acts, pool);

  // 2. what stays, what needs a new day
  var first = today > weekStart ? today : weekStart, moving = [];
  // what you did on the day before this week also counts for spacing (a Sunday session keeps Monday's strength from landing right after it)
  var prevDay = addDays(weekStart, -1);
  var ctxActs = acts.concat(trainingActivities(prevDay, train, workouts, zone).filter(function (x) { return x.date === prevDay; }));
  function strengthDoneNear(day) {
    return [-1, 0, 1].some(function (o) { return ctxActs.some(function (x) { return !x.off && x.kind === 'strength' && x.date === addDays(day, o); }); });
  }
  pool.forEach(function (p) {
    if (p.status === 'done') return;
    var kind = trainItemKind_(p.id), movable = !p.fixed && (kind === 'cardio' || kind === 'strength') && !(menu.cycle && p.tier === 'opt');   // 每週循環: a skipped extra is simply skipped, Friday stays a day off
    if (rest[p.date]) { if (movable && p.date >= weekStart) moving.push(p); else p.placed = null; return; }
    if (p.date === today && movable && isHeavyKind_(kind) && acts.some(function (x) { return !x.off && x.date === today && isHeavyKind_(x.kind); })) { moving.push(p); return; }   // today already has its heavy session
    if (p.date >= today && movable && kind === 'strength' && strengthDoneNear(p.date)) { moving.push(p); return; }   // strength was just done: do not stack another one next to it
    if (p.date >= today) return;
    if (movable) moving.push(p); else p.status = 'missed';
  });
  moving.sort(function (a, b) { return TIER_RANK_[a.tier] - TIER_RANK_[b.tier] || (a.date < b.date ? -1 : a.date > b.date ? 1 : 0); });
  moving.forEach(function (p) { p.placed = null; p.status = 'planned'; });

  function load(day, test) {
    var n = 0;
    pool.forEach(function (p) { if (p.status === 'planned' && p.placed === day && test(trainItemKind_(p.id))) n++; });
    ctxActs.forEach(function (a) { if (!a.off && a.date === day && test(a.kind)) n++; });
    return n;
  }
  function fits(p, day) {
    var kind = trainItemKind_(p.id);
    if (rest[day] || day < first) return false;
    if (load(day, function (k) { return k === 'cardio' || k === 'strength' || k === 'interval'; }) >= 2) return false;
    if (isHeavyKind_(kind) && load(day, isHeavyKind_) >= 1) return false;
    if (kind === 'strength') {
      var isStrength = function (k) { return k === 'strength'; };
      if (load(addDays(day, -1), isStrength) > 0 || load(addDays(day, 1), isStrength) > 0) return false;
    }
    return true;
  }
  moving.forEach(function (p) {
    var orig = p.date, d, placed = null;
    for (i = 0; i < 7 && !placed; i++) { d = dates[i]; if (fits(p, d)) placed = d; }
    if (!placed && p.tier === 'min') {
      for (i = 6; i >= 0 && !placed; i--) { if (!rest[dates[i]] && dates[i] >= first) placed = dates[i]; }
    }
    if (placed) { p.placed = placed; p.movedFrom = orig; }
    else if (rest[orig]) p.placed = null;
    else { p.placed = orig; p.status = 'missed'; }
  });

  // 3. the days
  var days = dates.map(function (d) {
    var items = rest[d] ? [] : pool.filter(function (p) { return p.placed === d; });
    items.forEach(function (p) { delete p.placed; delete p.date; delete p._q; delete p._byQuota; });
    return { date: d, rest: !!rest[d], items: items };
  });
  var tiers = menu.cycle ? CYCLE_LOAD_ : { cardio: CARDIO_WEEK_TIERS_, strength: { min: 2, std: 3, all: 3 } };
  return {
    started: true, cycle: menu.cycle, week: menu.week, weekStart: weekStart, days: days, credits: cr, activities: acts,
    load: { cardio: Object.assign({ done: cr.cardioMin }, tiers.cardio), strength: Object.assign({ done: cr.strength }, tiers.strength) }
  };
}

// For the 「這週算進來的運動」 list: say what each activity paid for. Sets a.offsets = [{id, title, minutes | units}] and a.extra (cardio minutes
// that went to no item, they still count toward the week's total). Follows the same order the pool was filled in.
function attributeActivities_(acts, pool) {
  var live = [];
  acts.forEach(function (a) { a.offsets = []; a.extra = 0; if (!a.off) live.push(a); });
  function add(a, p, key, amount) { var o = { id: p.id, title: p.title }; o[key] = amount; a.offsets.push(o); }
  function item(id) { return pool.filter(function (p) { return p.id === id; })[0]; }
  // cardio: own ticks pay their own item first, then the rest fills long run -> Tuesday -> Thursday
  var cardio = live.filter(function (a) { return a.kind === 'cardio'; }), rem = cardio.map(function (a) { return a.minutes; });
  pool.forEach(function (p) {
    if (trainItemKind_(p.id) !== 'cardio') return;
    var need = p.minutes;
    cardio.forEach(function (a, i) {
      if (a.item !== p.id || need <= 0 || rem[i] <= 0) return;
      var use = Math.min(need, rem[i]);
      add(a, p, 'minutes', use); rem[i] -= use; need -= use;
    });
  });
  CARDIO_ORDER_.forEach(function (id) {
    var p = item(id), need = p && p._q ? p._q : 0;
    cardio.forEach(function (a, i) {
      if (need <= 0 || rem[i] <= 0) return;
      var use = Math.min(need, rem[i]);
      add(a, p, 'minutes', use); rem[i] -= use; need -= use;
    });
  });
  cardio.forEach(function (a, i) { a.extra = rem[i]; });
  // strength: own ticks pay their own item; other sessions go to the quota-filled slot nearest to the day they were done (gym sessions prefer the gym slot)
  var slotNeed = {}, strength = live.filter(function (a) { return a.kind === 'strength'; });
  pool.forEach(function (p) { if (trainItemKind_(p.id) === 'strength' && p._byQuota) slotNeed[p.id] = 1; });
  strength.forEach(function (a) {
    var own = a.item ? item(a.item) : null;
    if (own && trainItemKind_(own.id) === 'strength' && own.status === 'done') { add(a, own, 'units', strengthUnits_(a)); return; }
    var left = strengthUnits_(a);
    while (left > 0) {
      var best = null;
      pool.forEach(function (p) {
        if (!(slotNeed[p.id] > 0)) return;
        var gymWanted = isGymAct_(a), isGym = /^strength/.test(p.id);
        var score = (gymWanted === isGym ? 0 : 100) + Math.abs(daysBetween(a.date, p.date));
        if (!best || score < best.score) best = { p: p, score: score };
      });
      if (!best) break;
      var take = Math.min(left, slotNeed[best.p.id]);
      add(a, best.p, 'units', take); slotNeed[best.p.id] -= take; left -= take;
    }
  });
  // yoga (a class also pays that day's hip item), hip
  live.forEach(function (a) {
    if (a.kind === 'yoga') {
      pool.forEach(function (p) { if ((p.id === 'yoga' || p.id === 'hip') && p.date === a.date && p.status === 'done') add(a, p, 'units', 1); });
    } else if (a.kind === 'hip') {
      var yogaToo = live.some(function (b) { return b.kind === 'yoga' && b.date === a.date; });
      pool.forEach(function (p) { if (p.id === 'hip' && p.date === a.date && p.status === 'done' && !yogaToo) add(a, p, 'units', 1); });
    }
  });
}

// 冒險地圖：把技能點換成地圖上的位置。第一章 0～19 對應 Lv1～Lv20 的 20 個路標；
// 第二章 0～20：位置 0＝入口（剛好 Lv20），位置 k＝Lv(20+k)，Lv40＝位置 20（共 21 個點）。
// 純函式，不碰 window／document；會被併進 Apps Script，所以函式名一律以 roadmap 開頭。
// 依賴 game.js 的 levelOf、levelCum、SKILLS。

var ROADMAP_MAX_POS = 19;

// sk = computeGame().skills[技能] 的 {sp, level, levelStart, nextAt, gain}
function roadmapPos(sk) {
  if (sk.level >= 20) return ROADMAP_MAX_POS;
  var span = sk.nextAt - sk.levelStart;
  if (span <= 0) return sk.level - 1;
  return (sk.level - 1) + Math.max(0, Math.min(1, (sk.sp - sk.levelStart) / span));
}

// 今天之前的位置：把今天賺的技能點扣回去再算一次（可能跨級）
function roadmapPrevPos(sk) {
  var gain = sk.gain || 0;
  if (gain <= 0) return roadmapPos(sk);
  var p = sk.sp - gain;
  var lv = levelOf(p);
  if (lv >= 20) return ROADMAP_MAX_POS;
  var start = levelCum(lv), span = levelCum(lv + 1) - start;
  return (lv - 1) + (span > 0 ? (p - start) / span : 0);
}

// waypoints 為 20 個 {x,y}（0–1 比例）；段內線性內插，超界夾住
function roadmapPoint(waypoints, pos) {
  var last = waypoints.length - 1;
  var p = Math.max(0, Math.min(last, pos));
  var i = Math.floor(p);
  if (i >= last) return { x: waypoints[last].x, y: waypoints[last].y };
  var t = p - i, a = waypoints[i], b = waypoints[i + 1];
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

// 從 from 到 to 等分取 steps+1 個點（畫路線、揭霧用）
function roadmapTrail(waypoints, from, to, steps) {
  var out = [];
  for (var i = 0; i <= steps; i++) out.push(roadmapPoint(waypoints, from + (to - from) * (i / steps)));
  return out;
}

function roadmapMax(ch) { return ch === 2 ? 20 : ROADMAP_MAX_POS; }

// 目前該看哪一章：到 Lv20 就換成第二章（第一章已走完）
function roadmapDefaultChapter(sk) { return sk.level >= 20 ? 2 : 1; }

// 第 n 個路標（1 起算）代表的等級：第一章 n＝Lv n；第二章 n＝1 是入口（Lv20），n＝21 是 Lv40
function roadmapDotLevel(ch, n) { return ch === 2 ? n + 19 : n; }

function roadmapCh2At_(level, sp, start, next) {
  if (level < 20) return 0;
  if (level >= 40) return 20;
  var span = next - start;
  return (level - 20) + (span > 0 ? Math.max(0, Math.min(1, (sp - start) / span)) : 0);
}

// ch 章的位置（ch 不是 2 一律當第一章）
function roadmapPosCh(sk, ch) {
  if (ch !== 2) return roadmapPos(sk);
  return roadmapCh2At_(sk.level, sk.sp, sk.levelStart, sk.nextAt);
}

function roadmapPrevPosCh(sk, ch) {
  if (ch !== 2) return roadmapPrevPos(sk);
  var gain = sk.gain || 0;
  if (gain <= 0) return roadmapPosCh(sk, 2);
  var p = sk.sp - gain, lv = levelOf(p);
  return roadmapCh2At_(lv, p, levelCum(lv), levelCum(lv + 1));
}

// skills = game().skills；回傳今天增加最多的技能（含所在章節 ch 與該章最大位置 max），全 0 回 null；同分取 SKILLS 順序
function roadmapPickToday(skills) {
  var best = null;
  SKILLS.forEach(function (s) {
    var sk = skills[s];
    if (!sk || !(sk.gain > 0)) return;
    if (!best || sk.gain > best.gain) {
      var ch = roadmapDefaultChapter(sk);
      best = { skill: s, gain: sk.gain, ch: ch, max: roadmapMax(ch), pos: roadmapPosCh(sk, ch), prev: roadmapPrevPosCh(sk, ch) };
    }
  });
  return best;
}

function roadmapCaption(skill, gain, goal) {
  return skill + ' +' + gain + '，往' + goal + '走了一小段';
}

function roadmapFmt(x) { return x % 1 ? x.toFixed(1) : String(x); }

// 點標記（kind 'marker'）或點第 n 個路標（kind 'dot'，n 從 1 起算）的說明文字；ch 是正在看的章節（預設第一章）
function roadmapTipText(skill, sk, kind, n, ch) {
  ch = ch === 2 ? 2 : 1;
  if (kind === 'dot') {
    var lv = roadmapDotLevel(ch, n), title = 'Lv' + lv + '「' + skillTitle(skill, lv) + '」';
    if (ch === 2 && n === 1) return title + '・第二章入口';
    return lv <= sk.level ? title + '・已到達' : title + '・還差 ' + roadmapFmt(levelCum(lv) - sk.sp) + ' 點';
  }
  var head = skill + ' Lv' + sk.level + '「' + skillTitle(skill, sk.level) + '」';
  var gain = '今天 +' + roadmapFmt(sk.gain || 0), left = roadmapFmt(sk.nextAt - sk.sp);
  if (ch === 2) {
    if (sk.level < 20) return '第二章到 Lv20 解鎖';
    if (sk.level < 40) return head + '・還差 ' + left + ' 點升級・' + gain;
    var stars = roadmapStars(sk);
    return head + '・已到頂' + (stars ? '・精通 +' + stars + ' 級' : '') + '・還差 ' + left + ' 點再升一級・' + gain;
  }
  if (sk.level < 20) return head + '・還差 ' + left + ' 點升級・' + gain;
  return head + '・第一章已通關・' + gain;
}

// 第二章通關（Lv40）之後每多一級就多一顆精通星
function roadmapStars(sk) { return Math.max(0, sk.level - 40); }

// 從 from 走到 to 之間越過的路標編號（整數，不含起點、含終點）；升級動畫逐站停一下用
function roadmapStops(from, to) {
  var out = [];
  for (var k = Math.floor(from) + 1; k <= Math.floor(to); k++) out.push(k);
  return out;
}

function roadmapZoomClamp(z) { return z >= 1 ? Math.min(4, z) : 1; }

// 預覽用：把一個技能「假裝」成 level 等級（位置、星星、說明都跟著算），回傳新物件，原本的不動；level 不合理就原樣回傳
function roadmapPreviewSkill(sk, level) {
  level = parseInt(level, 10);
  if (!(level >= 1 && level <= 99)) return sk;
  var start = levelCum(level), next = levelCum(level + 1);
  var out = {};
  for (var k in sk) out[k] = sk[k];
  out.level = level; out.levelStart = start; out.nextAt = next; out.sp = start + (next - start) * 0.4; out.gain = 0;
  return out;
}

// 手機返回鍵：App 內每個「頁」和「彈窗層」對應一筆瀏覽器歷史紀錄。純函式，不碰 window／document。
// prev／cur ＝ {page: 'tab|region', layer: ''|'modal'|'edit'}；回傳要對歷史紀錄做的動作（依序）：
//   pushPage 換頁並新增一筆；replacePage 換頁但取代目前那筆（彈窗開著時換頁，不留彈窗那一層）；
//   pushLayer 開彈窗／編輯畫面時新增一筆；replaceLayer 彈窗換成編輯畫面；back 關閉彈窗時退回上一筆。
function navStep(prev, cur) {
  if (prev.page === cur.page) {
    if (prev.layer === cur.layer) return [];
    if (!prev.layer) return ['pushLayer'];
    return cur.layer ? ['replaceLayer'] : ['back'];
  }
  var ops = [prev.layer ? 'replacePage' : 'pushPage'];
  if (cur.layer) ops.push('pushLayer');
  return ops;
}

// 常駐的「深蹲」加分任務：隨時記次數，不強迫。次數存在打卡紀錄的備註，格式「深蹲*60」（和飯前飯後的深蹲選項同格式，月／季頁的動作統計會一起加總）。
// 它是一個一般的加分任務（試算表「任務」分頁一列，類別＝加分、技能＝體能），所以有記錄就給技能點；
// 但每天都有、不是目標，所以不算進「還有 N 項加分」與加分完成數（isFreeBonus）。
// 腹肌（11/23）：同一個任務、同一則備註的另一個項目，例如「深蹲*60、腹肌*30」，不用新增任務列也不用換後端；
// 只記腹肌的那天也算有記錄（給技能點、算有動的日子）。

var SQUAT_TASK_ID = 'tsq5a0001';
var SQUAT_NAME = '深蹲';
var ABS_NAME = '腹肌';

function isFreeBonus(task) { return !!task && task.id === SQUAT_TASK_ID; }

// 備註裡某個動作的總次數（備註可能還有別的項目，只算指定的那個）
function moveTotal(note, name) {
  var sum = 0;
  parseNote(note).forEach(function (p) { if (p.base === name) sum += p.count; });
  return sum;
}

// 把備註裡某個動作改成 total 下（<=0 就拿掉那一項），其他項目原封不動；全空回空字串（呼叫端據此取消當天的打卡）
function moveNoteSet(note, name, total) {
  var items = [], placed = false;
  parseNote(note).forEach(function (p) {
    if (p.base === name) {
      if (!placed && total > 0) { items.push(noteItem(name, total)); placed = true; }
    } else items.push(noteItem(p.base, p.count));
  });
  if (!placed && total > 0) items.push(noteItem(name, total));
  return items.join('、');
}

// 備註裡深蹲的總次數
function squatTotal(note) { return moveTotal(note, SQUAT_NAME); }
function absTotal(note) { return moveTotal(note, ABS_NAME); }

function squatNote(total) { return total > 0 ? noteItem(SQUAT_NAME, total) : ''; }

// 在目前的備註上加（或扣）delta 下；扣到 0 以下回空字串（呼叫端據此取消當天的打卡）
function squatAdd(note, delta) { return squatNote(Math.max(0, squatTotal(note) + delta)); }

// date 那一週（週一到週日）某個動作所有紀錄的總次數
function moveWeekSum(logs, date, name) {
  var start = addDays(date, -(weekdayOf(date) - 1)), end = addDays(start, 6), sum = 0;
  logs.forEach(function (l) { if (l.taskId === SQUAT_TASK_ID && l.date >= start && l.date <= end) sum += moveTotal(l.note, name); });
  return sum;
}

// date 那一週（週一到週日）所有深蹲紀錄的總次數
function squatWeekSum(logs, date) { return moveWeekSum(logs, date, SQUAT_NAME); }

// 先動 5 分鐘 and 回歸獎勵 (v59): make starting easy when it is cold, and make coming back after a break pleasant. Pure helpers; concatenated by build.py.

var QUICK_ITEM = 'quick5';       // row in the 訓練紀錄 tab, one per day (the minutes add up)
var QUICK_SECS = 300;
var QUICK_MIN_SECS = 180;        // stopping early still counts from here
var QUICK_PARTS_ = [90, 120, 90];   // warm-up, main move, finish
// Indoor, no equipment, no jumping (quiet for the neighbours in the evening). [name, how, easier way]
var QUICK_MOVES_ = [
  [['原地踏步', '手臂一起擺，越踏越大步', '慢慢踏就好'], ['左右側步', '左一步、右一步，手臂往上帶', '小步就好'], ['原地抬膝', '膝蓋抬到舒服的高度', '腳跟點地就好']],
  [['深蹲', '慢慢蹲、站起來吐氣，累了就停幾秒', '扶椅子坐下再站起來'], ['扶牆伏地挺身', '身體打直，胸口靠近牆再推開', '站近一點'], ['臀橋', '躺著把臀部推高，頂端停 1 秒', '推一半高就好'], ['站姿提踵', '踮腳停 1 秒再放下', '扶著牆做']],
  [['貓牛式', '跟著呼吸拱背、凹背', '坐著做也可以'], ['弓箭步髖部伸展', '一邊 45 秒，換邊', '扶著椅子'], ['手臂繞圈＋擴胸', '往前往後各繞一輪', '幅度小一點']]
];

// Three moves for the seed (a different set every day; 換一組 adds 1). easy: 疲勞 day -> the easier way.
function quickMoves(seed, easy) {
  return QUICK_MOVES_.map(function (list, i) {
    var m = list[Math.floor(seed / (i ? i * 2 : 1)) % list.length];
    return { name: m[0], how: easy ? m[2] : m[1], secs: QUICK_PARTS_[i] };
  });
}

// Which move is on after `elapsed` seconds -> {i, left (seconds of this move)}; i = 3 once all are done.
function quickStep(elapsed) {
  var t = 0;
  for (var i = 0; i < QUICK_PARTS_.length; i++) {
    t += QUICK_PARTS_[i];
    if (elapsed < t) return { i: i, left: t - elapsed };
  }
  return { i: QUICK_PARTS_.length, left: 0 };
}

// Minutes to record after `secs` seconds; 0 = too short to count.
function quickMinutes(secs) { return secs < QUICK_MIN_SECS ? 0 : Math.min(QUICK_SECS / 60, Math.floor(secs / 60)); }

var RETURN_FROM = '2026-12-29';  // earlier coins stay as they were
var RETURN_GAP_DAYS = 3;         // this many days in a row without exercise you set out to do
var RETURN_COINS = 5;
var MOVE_TASK_RE_ = /晨間|重量訓練|核心運動|深蹲|間歇/;

// {date: true} for days with exercise you set out to do: training rows, 限時挑戰, watch sessions other than walking, and the exercise tasks.
// Walks and 飯前／飯後運動 are left out on purpose: they go on in winter while the rest stops, so they would hide the break.
function moveDays(data) {
  var out = {}, ids = {};
  (data.tasks || []).forEach(function (t) { if (MOVE_TASK_RE_.test(t.name || '')) ids[t.id] = true; });
  (data.logs || []).forEach(function (l) { if (ids[l.taskId]) out[l.date] = true; });
  (data.train || []).forEach(function (r) { if (r.item && String(r.item).charAt(0) !== '_') out[r.date] = true; });
  (data.challenges || []).forEach(function (c) { if (c.result === '成功') out[c.date] = true; });
  evMoves(data).forEach(function (c) { out[c.date] = true; });
  (data.workouts || []).forEach(function (w) { if (w.type !== '走路' && Number(w.minutes) >= 10) out[w.date] = true; });
  return out;
}

// Days without such exercise right before `date` (0 = you moved the day before, or never yet).
function moveGap(moved, date) {
  var last = '';
  for (var d in moved) if (d < date && d > last) last = d;
  return last ? daysBetween(last, date) - 1 : 0;
}

// Coins for `date` as the first day back: 0 or RETURN_COINS.
function returnBonus(moved, date) {
  return date >= RETURN_FROM && moved[date] && moveGap(moved, date) >= RETURN_GAP_DAYS ? RETURN_COINS : 0;
}

// ---- 冬季挑戰: every day with exercise you set out to do (moveDays) fills one square, gaps cost nothing. 10, 20 and 30 squares each unlock a
// reward you picked yourself; it is free, no coins are spent. ----
var WINTER_FROM = '2026-12-29', WINTER_TO = '2027-02-28', WINTER_CLAIM_TO = '2027-03-14';   // two more weeks to collect what was unlocked
var WINTER_STEPS = [10, 20, 30];

// 設定 key 'winter': {"names": [3 texts], "got": [3 dates or '']}. -> the cleaned object, or null when the text is not valid.
function winterSaved(text) {
  var o;
  try { o = text ? JSON.parse(text) : {}; } catch (e) { return null; }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  var names = o.names || ['', '', ''], got = o.got || ['', '', ''];
  if (!Array.isArray(names) || !Array.isArray(got) || names.length !== WINTER_STEPS.length || got.length !== WINTER_STEPS.length) return null;
  if (names.some(function (x) { return typeof x !== 'string' || x.length > 30; }) || got.some(function (x) { return typeof x !== 'string' || !/^(\d{4}-\d{2}-\d{2})?$/.test(x); })) return null;
  return { names: names.slice(), got: got.slice() };
}

// -> {show, over, n, dates (one per square), daysLeft (today included), next (squares to the next reward, 0 = all reached), steps: [{at, name, got, reached, date}]}
function winterState(moved, today, saved) {
  var dates = Object.keys(moved).filter(function (d) { return d >= WINTER_FROM && d <= WINTER_TO && d <= today; }).sort(), n = dates.length;
  var sv = winterSaved(saved) || winterSaved('');
  var steps = WINTER_STEPS.map(function (at, i) { return { at: at, name: sv.names[i], got: sv.got[i], reached: n >= at, date: n >= at ? dates[at - 1] : '' }; });
  var open = steps.filter(function (x) { return !x.reached; })[0];
  return { show: today >= WINTER_FROM && today <= WINTER_CLAIM_TO, over: today > WINTER_TO, n: n, dates: dates, daysLeft: Math.max(0, daysBetween(today, WINTER_TO) + 1), next: open ? open.at - n : 0, steps: steps };
}

// 活動（劇透警告）：快閃、幸運任務、週末、每週、每月九宮格、每季旅程、收集冊，以及含糖飲料扣星幣。純函式，不碰畫面。
// 原則：全部選擇加入；沒加入、沒完成都不留紀錄、不扣任何東西。進度一律從現有打卡算出來，不用另外記。
//
// data.events 的每一列 {date, ts, key, kind: 'join'|'done', tpl, info}。info 是 JSON 文字。key：
//   f:日期:a｜e 快閃（下午／晚上）、d:日期 幸運任務、w:週一 每週、e:週五 週末、m:YYYY-MM 九宮格、s:YYYY-Qn 旅程
// 加入當下就把目標寫進 info，所以之後補登舊紀錄或改任務都不會讓目標跑掉。

var EV_FROM = '2027-01-02';        // 第一天
var EV_KEY_RE = /^(f:\d{4}-\d{2}-\d{2}:[ae]|[dwe]:\d{4}-\d{2}-\d{2}|m:\d{4}-\d{2}|s:\d{4}-Q[1-4])$/;
var EV_WEEK_COINS = [3, 5, 8], EV_END_COINS = [3, 5], EV_LINE_COINS = 4, EV_BOARD_COINS = 15, EV_LUCKY_COINS = 2;
var EV_ALBUM = [[4, 4], [8, 6], [12, 8], [16, 12]];
// 每季旅程：到幾點、幾枚星幣；ticket ＝ 免責券；最後一站是自己填的真實獎勵
var EV_TRIP = [{ at: 20, coins: 8 }, { at: 50, coins: 10 }, { at: 90, ticket: 1 }, { at: 130, coins: 15 }, { at: 170, coins: 20 }, { at: 210, coins: 30, grand: true }];

// ---- 可以拿來當目標的項目。day(ix, d) → 那天算多少（大多是 0 或 1） ----
var EV_METRICS = [
  { id: 'move', icon: '🏃', name: '動起來', what: '有運動的日子', unit: '天', max: 6, day: function (ix, d) { return ix.moved[d] ? 1 : 0; } },
  { id: 'read', icon: '📖', name: '書頁沙沙響', what: '有閱讀的日子', unit: '天', max: 7, re: /閱讀/ },
  { id: 'care', icon: '🧴', name: '睡前小儀式', what: '做了睡前保養', unit: '天', max: 7, re: /睡前保養/ },
  { id: 'bed', icon: '😴', name: '月亮準時下班', what: '準時就寢', unit: '天', max: 6, re: /就寢/ },
  { id: 'phone', icon: '📵', name: '手機先睡了', what: '睡前放下手機', unit: '天', max: 6, re: /放下手機/ },
  { id: 'stretch', icon: '🙆', name: '把自己拉長一點', what: '拉筋', unit: '天', max: 7, re: /拉筋/ },
  { id: 'morning', icon: '🌅', name: '早晨暖機', what: '晨間鍛鍊', unit: '天', max: 6, re: /晨間/ },
  { id: 'water', icon: '💧', name: '補水站', what: '喝滿 2000cc', unit: '天', max: 7, re: /喝水/ },
  { id: 'study', icon: '📒', name: '情報員', what: '做了投資研究', unit: '天', max: 6, re: /投資研究/ },
  { id: 'after', icon: '🚶', name: '飯後散散步', what: '有飯後運動的日子', unit: '天', max: 7, re: /飯後/ },
  { id: 'before', icon: '🤸', name: '開飯前熱身', what: '有飯前運動的日子', unit: '天', max: 7, re: /飯前/ },
  { id: 'glucose', icon: '🥗', name: '吃飯有順序', what: '有血糖措施的日子', unit: '天', max: 7, re: /血糖/ },
  { id: 'lift', icon: '🦾', name: '鐵與汗', what: '重量訓練', unit: '次', max: 3, re: /重量訓練/ },
  { id: 'core', icon: '🧱', name: '核心地基', what: '核心運動', unit: '次', max: 4, re: /核心/ },
  { id: 'diary', icon: '✍️', name: '今日事今日寫', what: '寫了日記', unit: '天', max: 7, re: /日記/ },
  { id: 'green', icon: '🥬', name: '綠色補給', what: '吃到健康餐、蔬菜或水果的日子', unit: '天', max: 7, need: 'diet', day: function (ix, d) { var x = ix.diet(d); return x && DIET_POS.some(function (e) { return x.counts[e] > 0; }) ? 1 : 0; } },
  { id: 'nosugar', icon: '🫖', name: '無糖也很好', what: '沒喝含糖飲料的日子（至少記兩餐）', unit: '天', max: 7, need: 'diet', day: function (ix, d) { if (d >= ix.today) return 0; var x = ix.diet(d); return x && x.logged.length >= CLEAN_MIN_MEALS && !x.counts['🥤'] ? 1 : 0; } }
];
// 只出現在九宮格、不拿來當每週主題
var EV_FLASH_METRIC = { id: 'flash', icon: '⚡', name: '快閃', what: '完成快閃', unit: '次', max: 30, day: function (ix, d) { return ix.flash[d] || 0; } };
function evMetric(id) { return id === 'flash' ? EV_FLASH_METRIC : EV_METRICS.filter(function (m) { return m.id === id; })[0]; }

// ---- 固定的亂數：同一個 key 在手機和後端永遠一樣 ----
function evHash(s) {
  var x = 2166136261;
  for (var i = 0; i < s.length; i++) { x ^= s.charCodeAt(i); x = Math.imul(x, 16777619) >>> 0; }
  x ^= x >>> 15; x = Math.imul(x, 2246822507) >>> 0; x ^= x >>> 13; x = Math.imul(x, 3266489909) >>> 0;
  return (x ^ (x >>> 16)) >>> 0;
}
function evRnd(s) { return evHash(s) / 4294967296; }
function evPick(list, seed, weight) {
  if (!list.length) return null;
  var w = list.map(function (x) { return weight ? Math.max(0.01, weight(x)) : 1; }), sum = w.reduce(function (a, b) { return a + b; }, 0), r = evRnd(seed) * sum;
  for (var i = 0; i < list.length; i++) { r -= w[i]; if (r < 0) return list[i]; }
  return list[list.length - 1];
}

function evInfo(row) { try { var o = JSON.parse(row && row.info || '{}'); return o && typeof o === 'object' ? o : {}; } catch (e) { return {}; } }
function evMonday(d) { return addDays(d, -(weekdayOf(d) - 1)); }
function evQuarter(d) { return d.slice(0, 4) + '-Q' + (Math.floor((+d.slice(5, 7) - 1) / 3) + 1); }
// key → 起訖日
function evSpan(key) {
  var k = key.slice(2), t = key.charAt(0), m;
  if (t === 'w') return [k, addDays(k, 6)];
  if (t === 'e') return [k, addDays(k, 2)];
  if (t === 'm') return [k + '-01', k + '-' + pad2_(daysInMonth_(k))];
  if (t === 's') { m = (+k.slice(6) - 1) * 3 + 1; var last = k.slice(0, 5) + pad2_(m + 2); return [k.slice(0, 5) + pad2_(m) + '-01', last + '-' + pad2_(daysInMonth_(last))]; }
  return [k.slice(0, 10), k.slice(0, 10)];
}

// ---- 索引 ----
function evIndex(data, today) {
  var tasks = data.tasks || [], logs = data.logs || [], rows = data.events || [];
  var ix = { today: today, tasks: tasks, logs: logs, rows: rows, join: {}, done: {}, flash: {}, moved: moveDays(data), ids: {}, on: {}, by: {} };
  rows.forEach(function (r) { (r.kind === 'done' ? ix.done : ix.join)[r.key] = r; });
  rows.forEach(function (r) { if (r.kind === 'done' && ix.join[r.key]) ix.flash[r.key.slice(2, 12)] = (ix.flash[r.key.slice(2, 12)] || 0) + 1; });
  EV_METRICS.forEach(function (m) { if (m.re) { ix.ids[m.id] = {}; tasks.forEach(function (t) { if (m.re.test(t.name || '')) ix.ids[m.id][t.id] = t.active !== false; }); } });
  logs.forEach(function (l) { (ix.on[l.date] = ix.on[l.date] || {})[l.taskId] = true; (ix.by[l.date] = ix.by[l.date] || []).push(l); });
  var diets = {};
  ix.diet = function (d) { return d in diets ? diets[d] : (diets[d] = dietDay(tasks, ix.by[d] || [], d)); };
  ix.hasDiet = tasks.some(function (t) { return t.active !== false && dietMealOf(t); });
  ix.leave = indexLeave(data.leave || []);
  ix.idx = indexLogs(logs, data.exempts || [], extrasFrom(data.train || [], data.settings || {}));
  var quals = {};
  ix.qual = function (d) {
    if (d in quals) return quals[d];
    var st = dayStats(tasks, d, ix.idx, ix.leave);
    return (quals[d] = !ix.leave[d] && st.due > 0 && st.rate >= OVERALL_THRESHOLD);
  };
  return ix;
}
function evUsable(ix, m) {
  if (m.need === 'diet') return ix.hasDiet;
  if (!m.re) return true;
  return Object.keys(ix.ids[m.id]).some(function (id) { return ix.ids[m.id][id]; });
}
function evDay(ix, id, d) {
  if (d > ix.today) return 0;
  var m = evMetric(id);
  if (!m) return 0;
  if (m.day) return m.day(ix, d);
  var on = ix.on[d], ids = ix.ids[id];
  return on && Object.keys(ids).some(function (k) { return on[k]; }) ? 1 : 0;
}
function evCount(ix, id, a, b) { var n = 0; for (var d = a; d <= b && d <= ix.today; d = addDays(d, 1)) n += evDay(ix, id, d); return n; }
// 第幾天湊滿 goal；沒湊滿回空字串
function evReached(ix, id, a, b, goal) {
  var n = 0;
  for (var d = a; d <= b && d <= ix.today; d = addDays(d, 1)) { n += evDay(ix, id, d); if (n >= goal) return d; }
  return '';
}
function evWeekly(ix, id, before) { return evCount(ix, id, addDays(before, -28), addDays(before, -1)) / 4; }

// 依最近四週的平均定三段目標：第一段比平常輕鬆，第二段接近平常，第三段多一點點
function evGoals(avg, max) {
  var c = Math.min(max, Math.max(3, Math.round(avg * 1.25))), b = Math.min(c - 1, Math.max(2, Math.round(avg))), a = Math.min(b - 1, Math.max(1, Math.round(avg * 0.6)));
  return [a, b, c];
}

// ---- 要推出什麼 ----

// 每週主題：偏好「有在做、但還有空間」以及最近掉下來的項目；最近四週出現過的先不重複
function evWeekOffer(ix, monday) {
  var recent = {};
  ix.rows.forEach(function (r) { if (r.key.charAt(0) === 'w' && r.key.slice(2) >= addDays(monday, -28) && r.key.slice(2) < monday) recent[r.tpl] = true; });
  var pool = EV_METRICS.filter(function (m) { return evUsable(ix, m) && !recent[m.id]; });
  if (!pool.length) pool = EV_METRICS.filter(function (m) { return evUsable(ix, m); });
  var m = evPick(pool, 'w' + monday, function (x) {
    var now = evWeekly(ix, x.id, monday), old = evCount(ix, x.id, addDays(monday, -56), addDays(monday, -29)) / 4;
    return (now >= x.max - 0.5 ? 0.1 : 1) + (old > now ? Math.min(2, (old - now) / 1.5) : 0);
  });
  return { key: 'w:' + monday, tpl: m.id, info: { g: evGoals(evWeekly(ix, m.id, monday), m.max) } };
}

// 週末（五六日）：挑一件事做一天、兩天
function evEndOffer(ix, friday) {
  var week = ix.join['w:' + evMonday(friday)], pool = EV_METRICS.filter(function (m) { return ['move', 'read', 'stretch', 'after', 'green', 'morning', 'care'].indexOf(m.id) >= 0 && evUsable(ix, m) && (!week || week.tpl !== m.id); });
  if (!pool.length) return null;
  return { key: 'e:' + friday, tpl: evPick(pool, 'e' + friday).id, info: { g: [1, 2] } };
}

// 每月九宮格：中間是快閃，其餘八格各一個項目；目標約是平常一個月的八成，從月初開始算
function evBoardOffer(ix, ym) {
  var first = ym + '-01', days = daysInMonth_(ym), pool = EV_METRICS.filter(function (m) { return evUsable(ix, m); }), cells = [];
  while (pool.length && cells.length < 8) {
    var m = evPick(pool, 'm' + ym + cells.length);
    pool.splice(pool.indexOf(m), 1);
    cells.push([m.id, Math.max(2, Math.min(Math.round(days * 0.7), Math.round(evWeekly(ix, m.id, first) * days / 7 * 0.8)))]);
  }
  while (cells.length < 8) cells.push(['flash', 2 + cells.length]);
  cells.splice(4, 0, ['flash', 8]);
  return { key: 'm:' + ym, tpl: 'board', info: { c: cells } };
}

var EV_TRIPS = {
  Q1: { name: '雪國列車', icon: '🚂', stops: ['🏔️', '⛄', '♨️', '🦊', '🌌', '🌸'] },
  Q2: { name: '雨林河道', icon: '🛶', stops: ['🌧️', '🦜', '🐸', '🌴', '💦', '🌈'] },
  Q3: { name: '深海潛航', icon: '🤿', stops: ['🐚', '🐠', '🪸', '🐢', '🐋', '🏝️'] },
  Q4: { name: '星空熱氣球', icon: '🎈', stops: ['🍂', '🌙', '🪐', '☄️', '🌠', '🎆'] }
};
function evTripOf(key) { return EV_TRIPS[key.slice(7)]; }
function evTripOffer(d) { return { key: 's:' + evQuarter(d), tpl: 'trip', info: {} }; }

// 幸運任務：今天排到、還沒做的加分任務挑一個，越久沒做越容易被抽中
function evLuckyOffer(ix, date) {
  if (ix.leave[date]) return null;
  var pool = ix.tasks.filter(function (t) { return t.active !== false && !isAccumFreq(t.freq) && isBonus(t, date) && !isCounterTask(t) && !isFreeBonus(t) && isScheduled(t, date) && !isDone(t, date, ix.idx); });
  var t = evPick(pool, 'd' + date, function (x) {
    var n = 0;
    for (var k = 1; k <= 28; k++) { var on = ix.on[addDays(date, -k)]; if (on && on[x.id]) n++; }
    return 1 + (28 - n) / 10;
  });
  return t ? { key: 'd:' + date, tpl: t.id, info: {} } : null;
}

// ---- 快閃 ----
var EV_PARTS = { a: { from: 12 * 60, to: 18 * 60, name: '下午' }, e: { from: 18 * 60, to: 24 * 60, name: '晚上' } };
var EV_LATE = 22 * 60;
// [id, 圖示, 標題, 做法, 分鐘]
var EV_TAPS = {
  a: [
    ['tea', '🍵', '換一杯無糖的', '倒一杯水、茶或氣泡水，慢慢喝完。', 20], ['window', '🪟', '看遠方', '走到窗邊，看最遠的地方 2 分鐘，讓眼睛休息。', 15],
    ['stairs', '🪜', '爬一段樓梯', '找樓梯上下走 3 層，或原地踏步 3 分鐘。', 20], ['desk', '🧹', '桌面一角', '把桌上一個角落清空，只要一個角落。', 20],
    ['walk10', '👣', '出去繞一圈', '離開座位走 10 分鐘，走哪裡都可以。', 30], ['posture', '🧍', '重新站好', '靠牆站 2 分鐘：後腦、背、臀、腳跟都貼牆。', 15],
    ['inbox', '📥', '刪十封信', '刪掉或封存 10 封用不到的信、截圖或照片。', 20], ['song', '🎧', '一首歌的時間', '戴上耳機，只聽一首歌，不做別的事。', 15],
    ['neck', '🦒', '長頸鹿時間', '脖子左右側彎各 20 秒、肩膀往後轉 10 圈。', 15], ['notice', '🔎', '找三樣東西', '在身邊找三樣平常沒注意到的東西。', 15],
    ['fruit', '🍎', '原型點心', '點心改吃水果、堅果或優格。', 40], ['plan1', '🎯', '只選一件', '寫下今天剩下的時間最想完成的一件事。', 15]
  ],
  e: [
    ['dance', '🕺', '客廳演唱會', '放一首喜歡的歌，跟著動到歌結束。', 20], ['dish', '🍽️', '水槽歸零', '把水槽或餐桌收乾淨。', 30],
    ['tidy5', '🧺', '五分鐘收納', '計時 5 分鐘，能收多少算多少。', 20], ['walk15', '🌃', '夜間散步', '出門或在室內走 15 分鐘。', 40],
    ['page5', '📚', '五頁就好', '拿起手邊的書看 5 頁。', 30], ['bag', '🎒', '明天的包包', '把明天要帶的東西先放好。', 20],
    ['photo', '📷', '今天的一張', '從今天的照片挑一張最喜歡的，沒有就現在拍一張。', 20], ['nophone', '🔕', '離線二十分', '把手機放到另一個房間 20 分鐘，回來再按完成。', 60],
    ['balance', '🦩', '紅鶴站', '刷牙或等水滾時單腳站，左右各 1 分鐘。', 20], ['three', '✨', '三件好事', '想三件今天還不錯的小事，說出來或寫下來。', 20],
    ['roll', '🌀', '滾背時間', '用滾筒或在墊子上放鬆背和小腿 5 分鐘。', 30], ['water1', '🚰', '睡前最後一杯', '現在喝一杯水，之後就不用半夜起來找水。', 20]
  ],
  late: [
    ['breath', '🌬️', '4-6 呼吸', '吸氣 4 秒、吐氣 6 秒，做 10 次。', 20], ['dim', '💡', '把燈調暗', '關掉大燈，只留一盞小燈。', 20],
    ['legs', '🛏️', '腳抬高', '躺著把腳靠在牆上 3 分鐘。', 20], ['charge', '🔋', '手機去充電', '把手機放到床以外的地方充電。', 20],
    ['child', '🧎', '嬰兒式', '跪坐往前趴 1 分鐘，慢慢呼吸。', 20], ['wash', '🧼', '溫水洗臉', '洗把臉，擦上乳液，準備收工。', 20]
  ]
};
var EV_LATE_TASKS = /睡前保養|拉筋|閱讀|日記|放下手機/;
function evTap(id) { var out = null; Object.keys(EV_TAPS).forEach(function (k) { EV_TAPS[k].forEach(function (x) { if (x[0] === id) out = x; }); }); return out; }

// 現在在哪一段（分鐘數 0～1439）；不在時段內回空字串
function evPartNow(mins) { return mins >= EV_PARTS.a.from && mins < EV_PARTS.a.to ? 'a' : mins >= EV_PARTS.e.from ? 'e' : ''; }

// o: {mins 現在幾分, library, state 今天的狀態, shift 換一個按了幾次}。回傳還沒加入的快閃；shift 讓「換一個」換成別的
function evFlashOffer(ix, date, o) {
  var part = evPartNow(o.mins), key = 'f:' + date + ':' + part;
  if (!part || date < EV_FROM || ix.join[key]) return null;
  var late = o.mins >= EV_LATE, easy = o.state === '疲勞' || !!ix.leave[date], seed = key + (late ? 'L' : '') + (o.shift || 0), recent = {};
  ix.rows.forEach(function (r) { if (r.key.charAt(0) === 'f' && r.key.slice(2, 12) >= addDays(date, -7)) recent[r.tpl] = true; });
  var kind = evPick(late ? ['tap', 'task'] : part === 'a' ? ['mv', 'mv', 'mv', 'tap', 'tap', 'task'] : ['mv', 'mv', 'tap', 'tap', 'task', 'task'], seed + 'k');
  if (ix.leave[date]) kind = 'tap';
  if (kind === 'task') {
    var slots = part === 'a' ? ['午', '不限'] : ['晚', '不限'];
    var pool = ix.tasks.filter(function (t) {
      return t.active !== false && !isAccumFreq(t.freq) && !isCounterTask(t) && !isFreeBonus(t) && isScheduled(t, date) && !isDone(t, date, ix.idx) && slots.indexOf(t.slot || '不限') >= 0 &&
        !/就寢|步數/.test(t.name) && (late ? EV_LATE_TASKS.test(t.name) : !/睡前/.test(t.name));
    });
    var t = evPick(pool, seed + 't');
    if (t) return { key: key, tpl: 'task', info: { k: 'task', id: t.id, n: t.name, m: late ? 45 : 90 } };
    kind = 'tap';
  }
  if (kind === 'mv') {
    var office = part === 'a' && weekdayOf(date) <= 5, lib = (o.library || []).filter(function (r) { return !recent['mv-' + r.move]; });
    var c = drawChallenge(lib.length > 2 ? lib : o.library || [], easy ? '疲勞' : o.state, evRnd(seed + 'm'), office ? '在外面' : '在家');
    if (c) return { key: key, tpl: ('mv-' + c.move).slice(0, 40), info: { k: 'mv', n: c.move, a: c.amount, u: c.unit, l: c.level, m: 15 } };
    kind = 'tap';
  }
  var all = EV_TAPS[late ? 'late' : part], fresh = all.filter(function (x) { return !recent[x[0]]; }), x = evPick(fresh.length ? fresh : all, seed + 'p');
  return { key: key, tpl: x[0], info: { k: 'tap', id: x[0], m: x[4] } };
}
// 完成快閃拿多少：打開前不知道，六次約有一次特別多
function evFlashCoins(key) { var x = evHash('coin' + key); return x % 6 === 0 ? 6 : 2 + Math.floor(x / 7) % 3; }

// ---- 每月收集冊：每完成一次快閃、每達成一段每週或週末目標，翻開一格，不會重複 ----
var EV_ALBUMS = [
  ['冬日市集', '🧣🧤🍲🔥🧦🍠🎿⛸️🌨️🦌🐧🧊🍵🕯️🏮🎁'], ['燈火與年味', '🏮🧧🍊🥟🐉🎆🥢🍡🎋🧨🍚🐟🎎🪭🫖🎇'], ['春天出門', '🌷🐝🦋🌱🐰🌼🧺🪁🐞🍓🌸🐣🎀🌿🐌🌦️'], ['露營車', '⛺🔦🪵🥾🧭🍳☕🪓🎣🦉🌲🗺️🪨🎸🍢🌌'],
  ['雨天散步', '☔🐸🌧️🍃🐢🪷🌈🧋🥾🎐🐾🍄🪴🫧🚲🌂'], ['夏夜夜市', '🍧🎯🐙🌽🍉🏮🧃🦑🎪🍢🪀🎈🍍🥭🎠🍨'], ['海邊小屋', '🐚🦀🌊🏄🐬🩴🕶️🪸🐠⛱️🥥🐡🚤🪼🧜🌅'], ['星際旅行', '🚀🪐👽🛸🌌🔭☄️🌙👾🛰️🤖🌟🧑‍🚀🌍⭐🌠'],
  ['森林祕密', '🦊🦔🍄🌰🐿️🦌🦉🍂🐗🫐🪺🌲🐞🪵🦡🍁'], ['萬聖怪奇', '🎃👻🦇🕷️🍬🧙🐈‍⬛🕸️🧛💀🪄🧟🍭🌕🕯️🦴'], ['咖啡館', '☕🥐🍰📚🧁🎼🪴🍪🥨🧇🎨🖋️🕰️🍮🎻🧸'], ['歲末派對', '🎄🎅🎁⛄🔔🍪🦌❄️🧦🥧🎶🧑‍🎄🌟🕯️🥂🎉']
];
var EV_SEG_RE_ = /\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}\uFE0F?)*/gu;
function evAlbum(ym) {
  var a = EV_ALBUMS[(+ym.slice(5) - 1) % 12], list = a[1].match(EV_SEG_RE_), order = list.map(function (x, i) { return i; }).sort(function (p, q) { return evHash('al' + ym + p) - evHash('al' + ym + q); });
  return { name: a[0], items: list, order: order };
}

// ---- 進度 ----
// 每週／週末：{n, g, metric, hit: [達成日或 '']}
function evWeekState(ix, row) {
  var s = evSpan(row.key), g = (evInfo(row).g || []).map(Number).filter(function (x) { return x > 0; }), m = evMetric(row.tpl);
  if (!m) return null;
  return { key: row.key, metric: m, start: s[0], end: s[1], n: evCount(ix, m.id, s[0], s[1]), g: g, hit: g.map(function (x) { return evReached(ix, m.id, s[0], s[1], x); }) };
}
var EV_LINES = [[0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6]];
function evBoardState(ix, row) {
  var s = evSpan(row.key), cells = (evInfo(row).c || []).filter(function (c) { return Array.isArray(c) && evMetric(c[0]) && c[1] > 0; }).slice(0, 9);
  if (cells.length !== 9) return null;
  var out = cells.map(function (c) { var at = evReached(ix, c[0], s[0], s[1], c[1]); return { metric: evMetric(c[0]), goal: c[1], n: evCount(ix, c[0], s[0], s[1]), at: at }; });
  function last(list) { return list.some(function (i) { return !out[i].at; }) ? '' : list.map(function (i) { return out[i].at; }).sort().pop(); }
  return { key: row.key, start: s[0], end: s[1], cells: out, lines: EV_LINES.map(last), full: last([0, 1, 2, 3, 4, 5, 6, 7, 8]) };
}
function evAlbumState(ix, ym) {
  var s = evSpan('m:' + ym), got = [];
  for (var d = s[0]; d <= s[1] && d <= ix.today; d = addDays(d, 1)) for (var k = 0; k < (ix.flash[d] || 0); k++) got.push(d);
  Object.keys(ix.join).forEach(function (key) {
    if (!/^[we]:/.test(key)) return;
    var w = evWeekState(ix, ix.join[key]);
    if (w) w.hit.forEach(function (x) { if (x && x.slice(0, 7) === ym) got.push(x); });
  });
  got.sort();
  var a = evAlbum(ym);
  return { ym: ym, name: a.name, items: a.items, open: a.order.slice(0, got.length), dates: got, n: Math.min(a.items.length, got.length), steps: EV_ALBUM.map(function (x) { return { at: x[0], coins: x[1], date: got[x[0] - 1] || '' }; }) };
}
// 每季旅程的點數：達標 2、有運動 1、寫日記 1、快閃 1、每週與週末每段 2、九宮格每條線 3
function evTripState(ix, row) {
  var s = evSpan(row.key), pts = {}, total = 0;
  function add(d, n) { if (d && d >= s[0] && d <= s[1]) pts[d] = (pts[d] || 0) + n; }
  for (var d = s[0]; d <= s[1] && d <= ix.today; d = addDays(d, 1)) add(d, (ix.qual(d) ? 2 : 0) + (ix.moved[d] ? 1 : 0) + evDay(ix, 'diary', d) + (ix.flash[d] || 0));
  Object.keys(ix.join).forEach(function (key) {
    var r = ix.join[key], sp = evSpan(key);
    if (sp[1] < s[0] || sp[0] > s[1]) return;
    if (/^[we]:/.test(key)) { var w = evWeekState(ix, r); if (w) w.hit.forEach(function (x) { add(x, 2); }); }
    if (/^m:/.test(key)) { var b = evBoardState(ix, r); if (b) b.lines.forEach(function (x) { add(x, 3); }); }
  });
  var steps = EV_TRIP.map(function (x) { return { at: x.at, coins: x.coins || 0, ticket: x.ticket || 0, grand: !!x.grand, date: '' }; });
  Object.keys(pts).sort().forEach(function (d) { total += pts[d]; steps.forEach(function (x) { if (!x.date && total >= x.at) x.date = d; }); });
  return { key: row.key, trip: evTripOf(row.key), start: s[0], end: s[1], n: total, steps: steps };
}

// ---- 結算：{byDate: {日期: [{coins, text}]}, tickets, flashes, lines, albums} ----
function eventWins(data, today, index) {
  var out = { byDate: {}, tickets: 0, flash: {}, lines: {}, albums: {} };
  if (!(data.events || []).length) return out;
  var ix = index || evIndex(data, today), months = {};
  function win(d, coins, text) { (out.byDate[d] = out.byDate[d] || []).push({ coins: coins, text: text }); }
  Object.keys(ix.join).forEach(function (key) {
    var r = ix.join[key], t = key.charAt(0), s = evSpan(key);
    if (s[0] > today) return;
    if (t === 'f') { if (ix.done[key]) { win(s[0], evFlashCoins(key), '快閃完成'); out.flash[s[0]] = (out.flash[s[0]] || 0) + 1; months[s[0].slice(0, 7)] = true; } return; }
    if (t === 'd') { if ((ix.on[s[0]] || {})[r.tpl]) win(s[0], EV_LUCKY_COINS, '幸運任務'); return; }
    if (t === 'w' || t === 'e') {
      var w = evWeekState(ix, r), coins = t === 'w' ? EV_WEEK_COINS : EV_END_COINS;
      if (w) w.hit.forEach(function (d, i) { if (d) { win(d, coins[i] || 0, (t === 'w' ? w.metric.name : '週末活動') + ' 第 ' + (i + 1) + ' 段'); months[d.slice(0, 7)] = true; } });
      return;
    }
    if (t === 'm') {
      var b = evBoardState(ix, r);
      if (!b) return;
      b.lines.forEach(function (d) { if (d) { win(d, EV_LINE_COINS, '九宮格連成一線'); out.lines[d] = (out.lines[d] || 0) + 1; } });
      if (b.full) win(b.full, EV_BOARD_COINS, '九宮格全部點亮');
      return;
    }
    evTripState(ix, r).steps.forEach(function (x, i) {
      if (!x.date) return;
      win(x.date, x.coins, evTripOf(key).name + '到第 ' + (i + 1) + ' 站' + (x.ticket ? '，拿到免責券' : ''));
      out.tickets += x.ticket;
    });
  });
  Object.keys(months).forEach(function (ym) {
    var a = evAlbumState(ix, ym);
    a.steps.forEach(function (x) { if (x.date) win(x.date, x.coins, '收集冊「' + a.name + '」' + x.at + ' 格'); });
    if (a.n >= a.items.length) out.albums[a.dates[a.items.length - 1]] = true;
  });
  return out;
}
// 快閃抽到的動作，當成一次挑戰成功（給技能點、成就、冬季挑戰）
function evMoves(data) {
  var join = {};
  (data.events || []).forEach(function (r) { if (r.kind === 'join' && /^mv-/.test(r.tpl)) join[r.key] = r; });
  return (data.events || []).filter(function (r) { return r.kind === 'done' && join[r.key]; }).map(function (r) { return { date: r.key.slice(2, 12), move: join[r.key].tpl.slice(3), result: '成功' }; });
}

// ---- 設定 'play'：{caps: [[從哪個週一起, 幾杯]], wish: 獎勵id, grand: 旅程終點的獎勵} ----
var DRINK_FROM = '2027-01-04', DRINK_CAP = 2, DRINK_COST = 20;
function playSaved(text) {
  var o;
  try { o = text ? JSON.parse(text) : {}; } catch (e) { return null; }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  var caps = o.caps || [], wish = o.wish || '', grand = o.grand || '';
  if (!Array.isArray(caps) || caps.length > 200 || typeof wish !== 'string' || wish.length > 20 || typeof grand !== 'string' || grand.length > 30) return null;
  if (caps.some(function (c) { return !Array.isArray(c) || !/^\d{4}-\d{2}-\d{2}$/.test(c[0]) || !(Number.isInteger(c[1]) && c[1] >= 0 && c[1] <= 21); })) return null;
  return { caps: caps.slice().sort(function (a, b) { return a[0] < b[0] ? -1 : 1; }), wish: wish, grand: grand };
}
function drinkCapOn(play, monday) {
  var cap = DRINK_CAP;
  play.caps.forEach(function (c) { if (c[0] <= monday) cap = c[1]; });
  return cap;
}
// 改上限：這週還沒喝就馬上生效；已經喝過就從下週一算，這樣不會改到已經扣掉的
function drinkCapSet(play, today, n, cups) {
  var from = today < DRINK_FROM ? DRINK_FROM : evMonday(today);
  if (cups > 0 && today >= DRINK_FROM) from = addDays(from, 7);
  play.caps = play.caps.filter(function (c) { return c[0] < from; }).concat([[from, n]]);
  return from;
}
// 含糖飲料扣星幣：一杯 20，超過當週上限的每杯 40。依日期順序算
function drinkSpend(data, today) {
  var play = playSaved((data.settings || {}).play) || playSaved(''), meals = {}, perDay = {}, out = { total: 0, byDate: {}, week: 0, cap: 0, next: DRINK_COST, started: today >= DRINK_FROM };
  (data.tasks || []).forEach(function (t) { if (dietMealOf(t)) meals[t.id] = true; });
  (data.logs || []).forEach(function (l) { if (meals[l.taskId] && l.date >= DRINK_FROM && l.date <= today) { var n = dietCounts(l.note)['🥤']; if (n) perDay[l.date] = (perDay[l.date] || 0) + n; } });
  var wk = '', n = 0, cap = 0;
  Object.keys(perDay).sort().forEach(function (d) {
    var m = evMonday(d);
    if (m !== wk) { wk = m; n = 0; cap = drinkCapOn(play, m); }
    for (var k = 0; k < perDay[d]; k++) { n++; var c = n > cap ? DRINK_COST * 2 : DRINK_COST; out.total += c; out.byDate[d] = (out.byDate[d] || 0) + c; }
  });
  var now = evMonday(today);
  out.week = wk === now ? n : 0;
  out.cap = drinkCapOn(play, today < DRINK_FROM ? DRINK_FROM : now);
  out.next = out.week >= out.cap ? DRINK_COST * 2 : DRINK_COST;
  return out;
}

// 今日頁收起來的加分任務：最近 28 天排到的日子做不到四分之一（新任務滿四週才算）
function rareTask(t, date, idx) {
  if (!isBonus(t, date) || isFreeBonus(t) || isCounterTask(t) || isDone(t, date, idx) || (t.since && daysBetween(t.since, date) < 28)) return false;
  var due = 0, done = 0;
  for (var k = 1; k <= 28; k++) { var d = addDays(date, -k); if (isAccumFreq(t.freq) || isScheduled(t, d)) { due++; if (isDone(t, d, idx)) done++; } }
  return isAccumFreq(t.freq) ? done === 0 : due > 0 && done / due < 0.25;
}

// 前後端對照與同步狀態（純函式）。
// API_LEVEL：後端 API 新增或改變行為時加 1。前端和後端編進同一個數字；後端在 bootstrap 回應裡回報自己編進去的那個，
// 前端拿它跟自己的比，後端比較舊（或根本沒回報）就是「後端還沒更新到最新版」。

var API_LEVEL = 6;

function apiMismatch(backendLevel) { return !(backendLevel >= API_LEVEL); }

function apiMismatchText(backendLevel) {
  return '後端還沒更新到最新版（前端要求 L' + API_LEVEL + '，後端' + (backendLevel >= 0 ? ' L' + backendLevel : '沒有回報') + '）。打勾仍可用，請告訴 Claude 部署後端。';
}

// 今日頁頂端的同步橫幅文字；沒事（沒有未送出、也沒有同步失敗）回空字串，橫幅就不出現
// queued：待送筆數；lastOkLabel：上次成功的時間（例如 '14:05'，沒有就空字串）；err：目前的失敗原因（沒有就空字串）
// parked：重試多次仍失敗、移到「沒送出的紀錄」的筆數（到設定頁處理）
function syncBannerText(queued, lastOkLabel, err, parked) {
  if (parked > 0) return '⚠ ' + parked + ' 筆紀錄沒送出，點這裡處理' + (queued > 0 ? '（另有 ' + queued + ' 筆還在重試）' : '');
  if (!(queued > 0) && !err) return '';
  var ok = lastOkLabel ? '最後成功 ' + lastOkLabel : '還沒成功同步過';
  if (queued > 0) return '⚠ ' + queued + ' 筆還沒同步' + (err ? '（' + err + '）' : '') + '・' + ok;
  return '⚠ ' + err + '・顯示的是上次的資料（' + ok + '）';
}

// 同步按鈕按完的提示。手錶的運動要等手機「健康同步」App 上傳（每小時一次）才會進試算表，所以一併說資料到幾點。
// added = 這次多出來的運動筆數；watchAt = 後端記的最後上傳時間；now 同格式 'YYYY-MM-DD HH:mm'
var WATCH_LATE_MIN = 180;
function syncDoneText(added, watchAt, now) {
  if (added > 0) return '✓ 已同步，新增 ' + added + ' 筆手錶運動';
  var m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/;
  var a = m.exec(watchAt || ''), b = m.exec(now || '');
  if (!a || !b) return '✓ 已同步';
  function ms(x) { return Date.UTC(+x[1], x[2] - 1, +x[3], +x[4], +x[5]); }
  var label = (watchAt.slice(0, 10) === now.slice(0, 10) ? '' : +a[2] + '/' + +a[3] + ' ') + a[4] + ':' + a[5];
  if (ms(b) - ms(a) > WATCH_LATE_MIN * 60000) return '✓ 已同步，但手錶資料停在 ' + label + '。請開「健康同步」App 按「2. 立即同步一次」';
  return '✓ 已同步。手錶資料到 ' + label + '（每小時上傳一次）';
}

// 設定頁：上一次 ↻ 叫手機上傳花了多久、時間花在哪一段（毫秒）。手機＝全部扣掉後端與載入，含讀手錶資料與傳送。
function phoneSyncText(i) {
  function s(ms) { return Math.round(Math.max(0, ms) / 100) / 10 + ' 秒'; }
  return '上次 ' + s(i.total) + '：手機讀取與傳送 ' + s(i.total - i.load - i.save - i.auto) + '・寫入 ' + s(i.save) + '・自動打卡 ' + s(i.auto) + '・載入 ' + s(i.load);
}

// 背景重抓資料：取得焦點／回到畫面要距上次成功抓取至少 3 分鐘；畫面開著時每分鐘檢查一次，要至少 5 分鐘。
// lastOk（毫秒）沒有或是 0 ＝從沒成功過，馬上抓。自己打勾的改動是先在手機上生效的，不受這個限制。
var REFRESH_FOCUS_MS = 3 * 60000;
var REFRESH_TICK_MS = 5 * 60000;
function shouldRefresh(kind, now, lastOk) {
  return now - (lastOk || 0) >= (kind === 'tick' ? REFRESH_TICK_MS : REFRESH_FOCUS_MS);
}

// 設定頁的資料量監看：紀錄超過 5000 列或載入超過 3 秒就警示（只顯示，不推播）
function loadStatus(rows, loadMs) {
  if (rows === undefined || loadMs === undefined) return { warn: false, text: '還沒有載入紀錄' };
  var warn = rows > 5000 || loadMs > 3000;
  return { warn: warn, text: '紀錄 ' + rows + ' 列・上次載入 ' + loadMs + ' 毫秒' + (warn ? '・⚠ 資料偏多或偏慢，需要時請 Claude 做歷史封存' : '') };
}

// 佇列裡的紀錄：打勾先在手機生效、背景送出，正常幾秒內就送完。超過 SYNC_GRACE_MS 還沒送出才算「沒同步」，橫幅才該出現
// （剛打勾、正在送的那幾秒不要閃橫幅）。queue 每筆有 t（排入的毫秒）；沒有 t 的舊資料一律算已過寬限。
var SYNC_GRACE_MS = 20000;
function overdueOps(queue, now) {
  return (queue || []).filter(function (o) { return !o.t || now - o.t > SYNC_GRACE_MS; }).length;
}

// 送出動作卡住就放掉旗標：flushing 超過 maxMs 還沒結束，視為卡死（網路請求有逾時，正常不會到這裡，這是最後一道保險）
function flushStuck(flushing, since, now, maxMs) {
  return !!flushing && now - since > (maxMs || 90000);
}

// 送出失敗怎麼處理。以前認不得的錯誤訊息一律當成永久失敗、那筆紀錄直接丟掉；Google 的暫時故障有很多種寫法（中英文都有），
// 所以認不得的一律先留著重送。'auth'＝暗號不對；'retry'＝留在佇列；'park'＝試了夠多次也夠久，移到「沒送出的紀錄」由使用者決定，不讓它一直擋住後面的紀錄。
// err: {network, transient, unauthorized}；op: 佇列那一筆（tries＝認不得的錯誤次數、failedAt＝第一次失敗的毫秒）
var PARK_TRIES = 5;
var PARK_AFTER_MS = 5 * 60000;
function sendVerdict(err, op, now) {
  if (err.unauthorized) return 'auth';
  if (err.network || err.transient) return 'retry';
  return (op.tries || 0) >= PARK_TRIES && now - (op.failedAt || now) >= PARK_AFTER_MS ? 'park' : 'retry';
}

// 「沒送出的紀錄」清單裡一筆的說明。taskName：任務名稱（查不到就空字串）
var OP_NAMES_ = { toggle: '打勾', setMinutes: '分鐘數', setLeave: '請假', trainSet: '訓練', strength: '力量紀錄', challenge: '限時挑戰', event: '活動', checkin: '每日自評',
  exempt: '免責券', unexempt: '取消免責券', moveTask: '任務排序', workoutType: '運動類型更正' };
function opText(op, taskName) {
  var p = op.payload || {}, date = p.date || (p.entry && p.entry.date) || (p.challenge && p.challenge.date) || (p.checkin && p.checkin.date) || '';
  var name = op.action === 'toggle' && p.done === false ? '取消打勾' : OP_NAMES_[op.action] || op.action;
  var what = taskName || (p.entry && p.entry.move) || (p.challenge && p.challenge.move) || '';
  return (date ? date.slice(5).replace('-', '/') + ' ' : '') + name + (what ? '：' + what : '') + (op.action === 'setMinutes' ? ' ' + p.minutes + ' 分' : '');
}

// 新的一筆佇列紀錄用的唯一代號：後端用它擋掉「逾時後重送」造成的重複寫入
function newOpId(now, rnd) {
  return now.toString(36) + '-' + Math.floor(rnd * 1e9).toString(36);
}

// 頁面使用次數（只存在手機本機，不上傳）：{ '日期': { 頁面代號: 開了幾次 } }。純函式。

// 在 date 這天給 key 加一次；超過 keepDays 天的舊日期順便清掉。回傳新物件，不改原本的。
function usageBump(map, date, key, keepDays) {
  var out = {};
  Object.keys(map || {}).forEach(function (d) {
    if (daysBetween(d, date) > keepDays) return;
    out[d] = {};
    Object.keys(map[d]).forEach(function (k) { out[d][k] = map[d][k]; });
  });
  if (!out[date]) out[date] = {};
  out[date][key] = (out[date][key] || 0) + 1;
  return out;
}

// 近 days 天各頁的 {key, opens（開了幾次）, days（用了幾天）}，依次數由多到少
function usageSummary(map, today, days) {
  var acc = {};
  Object.keys(map || {}).forEach(function (d) {
    if (daysBetween(d, today) > days) return;
    Object.keys(map[d]).forEach(function (k) {
      if (!acc[k]) acc[k] = { key: k, opens: 0, days: 0 };
      acc[k].opens += map[d][k]; acc[k].days++;
    });
  });
  return Object.keys(acc).map(function (k) { return acc[k]; }).sort(function (a, b) { return b.opens - a.opens || (a.key < b.key ? -1 : 1); });
}
