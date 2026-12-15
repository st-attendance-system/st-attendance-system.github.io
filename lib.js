// دوال التواريخ والحالات – بدون Firebase عشان تنفحص لحالها
import { STATUSES, AUTO_STATUSES, WEEKEND, PROOF_WORKDAYS, ASSIGN_OPEN_DAYS, ASSIGN_LOCK_DAYS } from './defaults.js';

export const pad = (n) => String(n).padStart(2, '0');
export const toKey = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
export const fromKey = (k) => new Date(Date.UTC(+k.slice(0, 4), +k.slice(5, 7) - 1, +k.slice(8, 10)));
export const addDays = (k, n) => { const d = fromKey(k); d.setUTCDate(d.getUTCDate() + n); return toKey(d); };
export const dayOfWeek = (k) => fromKey(k).getUTCDay();
export const DAY_AR = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
export const MONTH_AR = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];

export function datesBetween(from, to) {
  const out = []; let k = from;
  while (k <= to) { out.push(k); k = addDays(k, 1); }
  return out;
}
export function monthDates(ym) {
  const y = +ym.slice(0, 4), m = +ym.slice(5, 7);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return datesBetween(`${ym}-01`, `${ym}-${pad(last)}`);
}
// اليوم بتوقيت الرياض
export function todayRiyadh(now = new Date()) {
  return toKey(new Date(now.getTime() + 3 * 3600 * 1000));
}

export function isWeekend(k) { return WEEKEND.includes(dayOfWeek(k)); }
export function isWorkday(k, holidaySet) { return !isWeekend(k) && !holidaySet.has(k); }

// آخر يوم في مهلة الإثبات: 3 أيام عمل تبدأ من اليوم التالي لأول يوم غياب
export function proofDeadlineKey(firstAbsence, holidaySet, n = PROOF_WORKDAYS) {
  let k = firstAbsence, count = 0;
  while (count < n) { k = addDays(k, 1); if (isWorkday(k, holidaySet)) count++; }
  return k;
}
// نهاية آخر يوم في المهلة (23:59:59 بتوقيت الرياض)
export function endOfDayRiyadh(k) {
  return new Date(fromKey(k).getTime() + (24 * 3600 - 1) * 1000 - 3 * 3600 * 1000);
}

export const statusInfo = (key) => STATUSES.find((s) => s.key === key) || AUTO_STATUSES.find((s) => s.key === key);

// الحالة الفعلية: Pending Proof بعد انتهاء المهلة بدون رقم = Unexcused تلقائياً
export function effective(rec, now = new Date()) {
  if (!rec) return null;
  if (rec.status === 'Pending Proof' && rec.proofDeadline) {
    const dl = rec.proofDeadline.toDate ? rec.proofDeadline.toDate() : new Date(rec.proofDeadline);
    if (now > dl) return { status: 'Unexcused', auto: true };
  }
  return { status: rec.status, auto: false };
}

// فحص الحقول المطلوبة قبل الحفظ (نفس شروط firestore.rules)
export function validate(status, f, isAdmin) {
  const errs = [];
  const timeRe = /^[0-2][0-9]:[0-5][0-9]$/;
  if (status === 'Unexcused' && !isAdmin) errs.push('حالة Unexcused تتحول تلقائياً بعد انتهاء المهلة، أو يضعها الأدمن.');
  if (['Vacation', 'Sick Leave'].includes(status)) {
    if (!/^[0-9]{4,10}$/.test((f.sahl || '').trim())) errs.push('رقم الإجازة في «سهل» إلزامي: أرقام بس، من 4 إلى 10 خانات. إذا ما فيه رقم اختر Pending Proof.');
    if (!/^20[0-9]{2}-[01][0-9]-[0-3][0-9]$/.test(f.sahlDate || '')) errs.push('تاريخ تقديم الإجازة في «سهل» إلزامي.');
    if ((f.leaveNote || '').trim().length > 140) errs.push('الملاحظات ما تتعدى 140 حرف.');
  }
  if (status === 'Excuse') {
    if (!timeRe.test(f.fromTime || '') || !timeRe.test(f.toTime || '')) errs.push('الاستئذان يحتاج وقت البداية والنهاية.');
    if (!(f.reason && f.reason.trim().length >= 3)) errs.push('الاستئذان يحتاج السبب.');
  }
  if (status === 'Task') {
    if (!timeRe.test(f.fromTime || '') || !timeRe.test(f.toTime || '')) errs.push('المهمة تحتاج الوقت (من – إلى).');
    if (!(f.taskRequest && f.taskRequest.trim().length >= 3)) errs.push('المهمة تحتاج الطلب.');
  }
  return errs;
}

export function periodFor(k, periods) { return periods.find((p) => k >= p.from && k <= p.to) || null; }

// رصيد الإجازات بالأيام التقويمية: من أول يوم إجازة لآخر يوم، والجمعة والسبت والعطل اللي بينها تنحسب.
// days: قائمة { date, status, sahl } لخانات الموظف المسجلة (بالحالة الفعلية). holidaySet: العطل.
// Vacation تنخصم، و Pending Proof محجوز، و Unexcused (بعد المهلة) ما ينحسب.
export function leaveUsage(days, holidaySet, year) {
  const y = String(year), byDate = new Map();
  for (const d of days) if (d.date.slice(0, 4) === y) byDate.set(d.date, d);
  const keep = [...byDate.values()].filter((d) => d.status === 'Vacation' || d.status === 'Pending Proof').sort((a, b) => (a.date < b.date ? -1 : 1));
  const runs = [];
  for (const d of keep) {
    const last = runs[runs.length - 1];
    let joins = false;
    if (last && last.status === d.status) {
      joins = true;
      for (let k = addDays(last.to, 1); k < d.date; k = addDays(k, 1)) {
        if (isWorkday(k, holidaySet) || (byDate.has(k) && byDate.get(k).status !== d.status)) { joins = false; break; }
      }
    }
    if (joins) { last.to = d.date; if (d.sahl && !last.sahls.includes(d.sahl)) last.sahls.push(d.sahl); }
    else runs.push({ status: d.status, from: d.date, to: d.date, sahls: d.sahl ? [d.sahl] : [] });
  }
  let used = 0, reserved = 0;
  for (const r of runs) { r.days = datesBetween(r.from, r.to).length; if (r.status === 'Vacation') used += r.days; else reserved += r.days; }
  return { used, reserved, runs };
}

// ---------------- المناسبات (العطل ورمضان) ----------------
const DATE_RE = /^20[0-9]{2}-[01][0-9]-[0-3][0-9]$/;
// قائمة العطل يوم بيوم (للحسابات القديمة: أيام العمل، مهلة الإثبات، القفل)
export function eventsToHolidays(events) {
  const out = [];
  for (const ev of events || []) {
    if (ev.kind !== 'holiday' || !ev.from || !ev.to) continue;
    for (const k of datesBetween(ev.from, ev.to)) out.push({ date: k, name: ev.name + (ev.expected ? ' (متوقع)' : '') });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}
// نافذة التكليف لكل عطلة: تفتح قبلها بأسبوعين وتنقفل قبلها بثلاثة أيام. days = عدد أيام العطلة
export function assignWindows(events) {
  const w = {};
  for (const ev of events || []) {
    if (ev.kind !== 'holiday' || !ev.from || !ev.to) continue;
    w[ev.id] = { open: addDays(ev.from, -ASSIGN_OPEN_DAYS), lock: addDays(ev.from, -ASSIGN_LOCK_DAYS), days: datesBetween(ev.from, ev.to).length };
  }
  return w;
}
// المناسبة اللي فيها اليوم + رقم اليوم فيها (1، 2، ...)
export function eventAt(k, events, kind = 'holiday') {
  const ev = (events || []).find((e) => e.kind === kind && e.from <= k && k <= e.to);
  return ev ? { ev, n: datesBetween(ev.from, k).length } : null;
}
// العطل القديمة (قائمة أيام) → مناسبات: الأيام المتتالية بنفس الاسم تصير عطلة وحدة
export function holidaysToEvents(holidays) {
  const out = [];
  for (const h of [...(holidays || [])].sort((a, b) => a.date.localeCompare(b.date))) {
    const expected = /\(متوقع\)/.test(h.name || ''), name = String(h.name || 'عطلة').replace(/\s*\(متوقع\)\s*/, '').trim();
    const last = out[out.length - 1];
    if (last && last.name === name && addDays(last.to, 1) === h.date) { last.to = h.date; continue; }
    out.push({ id: `h-${h.date}`, name, kind: 'holiday', from: h.date, to: h.date, expected });
  }
  return out;
}
// فحص المناسبات قبل الحفظ
export function validateEvents(events) {
  const errs = [], ids = new Set(), hol = [];
  for (const ev of events) {
    const nm = ev.name || '(بدون اسم)';
    if (!String(ev.name || '').trim()) errs.push('كل مناسبة تحتاج اسم.');
    if (!['holiday', 'ramadan'].includes(ev.kind)) errs.push(`نوع «${nm}» غير معروف.`);
    if (!DATE_RE.test(ev.from || '') || !DATE_RE.test(ev.to || '')) { errs.push(`«${nm}»: حدد من وإلى.`); continue; }
    if (ev.to < ev.from) errs.push(`«${nm}»: آخر يوم قبل أول يوم.`);
    if (datesBetween(ev.from, ev.to).length > (ev.kind === 'ramadan' ? 31 : 20)) errs.push(`«${nm}»: المدة طويلة.`);
    if (ids.has(ev.id)) errs.push(`«${nm}» مكررة.`); ids.add(ev.id);
    if (ev.kind === 'holiday') hol.push(ev);
  }
  hol.sort((a, b) => a.from.localeCompare(b.from));
  for (let i = 1; i < hol.length; i++) if (hol[i].from <= hol[i - 1].to) errs.push(`«${hol[i - 1].name}» و«${hol[i].name}» متداخلة.`);
  return errs;
}
// تقديم أو تأخير مناسبة يوم بعد الرؤية. العيد اللي بعد رمضان مباشرة: آخر يوم رمضان يمشي معه.
// رمضان: يتحرك أول يوم بس (آخره يحدده العيد)
export function shiftEvent(events, id, delta) {
  const list = events.map((e) => ({ ...e })), ev = list.find((e) => e.id === id);
  if (!ev) return list;
  if (ev.kind === 'ramadan') { ev.from = addDays(ev.from, delta); return list; }
  const ram = list.find((e) => e.kind === 'ramadan' && addDays(e.to, 1) === ev.from);
  ev.from = addDays(ev.from, delta); ev.to = addDays(ev.to, delta);
  if (ram) ram.to = addDays(ram.to, delta);
  return list;
}
