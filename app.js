import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import {
  getAuth, initializeAuth, inMemoryPersistence, onAuthStateChanged, signInWithEmailAndPassword,
  createUserWithEmailAndPassword, signOut, updatePassword, reauthenticateWithCredential, EmailAuthProvider,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import {
  getFirestore, collection, doc, getDoc, getDocs, onSnapshot, query, where, orderBy, limit,
  writeBatch, serverTimestamp, Timestamp, FieldPath,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';
import { firebaseConfig, ALLOWED_EMAIL_DOMAIN } from './config.js';
const CHECKER_EMAIL = 'checker@st-attendance-sys.firebaseapp.com'; // حساب الفحص الأسبوعي (آلي، يقرأ بس)
import { STATUSES, AUTO_STATUSES, OFF_STATUSES, SHIFTS, PERIODS, HOLIDAYS, EVENTS, SECTION_ORDER, FIRST_MONTH, LAST_MONTH, LEAVE_YEAR, LEAVE_BASE, PROOF_WORKDAYS } from './defaults.js';
// الحالات اللي أوقفها الأدمن (ما يختارها القادة)
const offStatuses = () => S.calendar.offStatuses || [];
import {
  addDays, datesBetween, monthDates, todayRiyadh, isWeekend, isWorkday, proofDeadlineKey, endOfDayRiyadh,
  statusInfo, effective, validate, periodFor, DAY_AR, MONTH_AR, dayOfWeek, leaveUsage,
  eventsToHolidays, assignWindows, eventAt, holidaysToEvents, validateEvents, shiftEvent,
} from './lib.js?v=1215s';

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

// ---------------- الحالة العامة ----------------
const S = {
  me: null, user: null, employees: new Map(), recs: new Map(), locks: new Map(), shiftDocs: new Map(), assignDocs: new Map(),
  calendar: { holidays: HOLIDAYS, periods: PERIODS, shifts: SHIFTS, offStatuses: OFF_STATUSES }, sections: {},
  view: 'month', month: defaultMonth(), section: '', day: todayRiyadh(), unsub: [], viewUnsub: null,
  // التوزيع اليوم: الأصل حاضر (Active) بس، والفريق يغير الفلاتر
  dist: { day: todayRiyadh(), statuses: ['Active', 'Assigned'], section: '', team: '', role: '', q: '' },
  // رصيد الإجازات: config/leave { year, base, custom: { email: رقم أو null (بدون رصيد) } }، وخانات السنة كاملة
  leave: { year: LEAVE_YEAR, base: LEAVE_BASE, custom: {} }, yearDocs: new Map(), yearByEmp: new Map(), yearUnsub: null,
};
function defaultMonth() {
  const t = todayRiyadh().slice(0, 7);
  return t < FIRST_MONTH ? FIRST_MONTH : t > LAST_MONTH ? LAST_MONTH : t;
}
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const holidaySet = () => new Set(S.calendar.holidays.map((h) => h.date));
// الدوام المرن: موظفين هالأقسام شفتهم تلقائي (يبدأ 7:30 إلى 9:30 وينتهي 15:30 إلى 17:30)، والأدمن يغيّر الأقسام من الإعدادات
const FLEX_DEFAULT = ['Support', 'Performance', 'QA', 'CI'];
const FLEX_LABEL = 'مرن 7:30-9:30 / 15:30-17:30';
const FLEX_LABEL_RAMADAN = 'مرن رمضان 9:30-11:30 / 15:30-17:30';
const flexSections = () => (Array.isArray(S.calendar.flexSections) ? S.calendar.flexSections : FLEX_DEFAULT);
// فرق داخل الأقسام المرنة شغلها شفتات (مثل فريق التوزيع في الأداء). الأدمن يغيرها من الإعدادات
const FLEX_EXCEPT_DEFAULT = ['Performance|Distribution'];
const flexExceptTeams = () => (Array.isArray(S.calendar.flexExceptTeams) ? S.calendar.flexExceptTeams : FLEX_EXCEPT_DEFAULT);
const isFlex = (e) => !!e && flexSections().includes(e.sheet) && !flexExceptTeams().includes(`${e.group || e.sheet}|${e.team || ''}`);
// k (اختياري): اليوم. في رمضان: شفت عمود رمضان (المرنين دوام رمضان المرن)
function shiftOf(e, pk, k = '') {
  const ram = k ? ramadanAt(k) : ramadanPeriods().find((p) => p.key === pk);
  if (isFlex(e)) return ram ? FLEX_LABEL_RAMADAN : FLEX_LABEL;
  const as = k ? assignShift(e, k) : ''; if (as) return as;
  if (ram) return e.shifts?.[ram.key] || '';
  return (pk && e.shifts?.[pk]) || '';
}
const holidayName = (k) => (S.calendar.holidays.find((h) => h.date === k) || {}).name;
// ---------------- المناسبات: العطل الرسمية ورمضان والتكليف ----------------
// قبل ما يحفظ الأدمن المناسبات أول مرة: نبنيها من قائمة العطل القديمة + رمضان من القيم الافتراضية
function calEvents() {
  if (Array.isArray(S.calendar.events)) return S.calendar.events;
  const ev = holidaysToEvents(S.calendar.holidays);
  return [...ev, ...EVENTS.filter((e) => e.kind === 'ramadan')].sort((a, b) => a.from.localeCompare(b.from));
}
const inRamadan = (k) => !!eventAt(k, calEvents(), 'ramadan');
// رمضان كعمود شفت خاص: مفتاحه id المناسبة، والقائد يختار له من قائمة شفتات رمضان (الأدمن يحددها)
const ramadanPeriods = () => calEvents().filter((e) => e.kind === 'ramadan' && e.from && e.to).map((e) => ({ key: e.id, name: `${e.name}${e.expected ? ' (متوقع)' : ''}`, from: e.from, to: e.to, ramadan: true }));
const ramadanAt = (k) => ramadanPeriods().find((p) => p.from <= k && k <= p.to) || null;
const ramadanShifts = () => (Array.isArray(S.calendar.ramadanShifts) ? S.calendar.ramadanShifts : []);
const eidShifts = () => (Array.isArray(S.calendar.eidShifts) ? S.calendar.eidShifts : []);
const regShifts = () => (Array.isArray(S.calendar.shifts) ? S.calendar.shifts : SHIFTS);
// ---------------- قوائم الشفتات: خانات «من» و«إلى» (تنحفظ نص مثل 8 AM - 4 PM عشان الشفتات المحفوظة تبقى نفسها) ----------------
function tLabel(t) { const [h, m] = t.split(':').map(Number); return `${h % 12 || 12}${m ? ':' + String(m).padStart(2, '0') : ''} ${h < 12 ? 'AM' : 'PM'}`; }
function tParse(x) {
  const m = /^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)$/i.exec(String(x).trim()); if (!m || +m[1] < 1 || +m[1] > 12 || +(m[2] || 0) > 59) return '';
  return `${String((+m[1] % 12) + (/pm/i.test(m[3]) ? 12 : 0)).padStart(2, '0')}:${m[2] || '00'}`;
}
function shiftRange(lbl) { const p = String(lbl).split(/\s*-\s*/); if (p.length !== 2) return null; const a = tParse(p[0]), b = tParse(p[1]); return a && b ? [a, b] : null; }
const shRow = (from = '', to = '', raw = '') => `<div class="shrow"${raw ? ` data-raw="${esc(raw)}"` : ''}><label>من <input type="time" class="shf" value="${esc(from)}"></label><label>إلى <input type="time" class="sht" value="${esc(to)}"></label>${raw ? `<span class="muted">${esc(raw)}</span>` : ''}<button type="button" class="shx" title="حذف الشفت">×</button></div>`;
function shiftEditorHtml(id, list) {
  const rows = list.map((x) => { const r = shiftRange(x); return r ? shRow(r[0], r[1]) : shRow('', '', x); }).join('') || shRow();
  return `<div class="shed" id="${id}">${rows}</div><button type="button" class="shadd" data-ed="${id}">+ شفت</button>`;
}
function wireShiftEditor(id) {
  const box = $(id);
  box.parentElement.querySelector(`.shadd[data-ed="${id}"]`).onclick = () => { box.insertAdjacentHTML('beforeend', shRow()); box.lastElementChild.querySelector('.shf').focus(); };
  box.onclick = (ev) => { if (ev.target.classList.contains('shx')) ev.target.closest('.shrow').remove(); };
}
function readShiftEditor(id) {
  const out = [];
  for (const r of $(id).querySelectorAll('.shrow')) {
    const f = r.querySelector('.shf').value, t = r.querySelector('.sht').value;
    if (!f && !t) { if (r.dataset.raw) out.push(r.dataset.raw); continue; }
    if (!f || !t) return { err: 'كل شفت لازم له «من» و«إلى».' };
    if (f === t) return { err: 'بداية الشفت ونهايته نفس الوقت.' };
    out.push(`${tLabel(f)} - ${tLabel(t)}`);
  }
  const list = [...new Set(out)];
  if (list.some((x) => x.length > 40)) return { err: 'كل شفت ما يتعدى 40 حرف' };
  return { list };
}
const anyPeriod = (key) => S.calendar.periods.find((x) => x.key === key) || ramadanPeriods().find((x) => x.key === key) || null;
// أعمدة الشفت في الجدول: قبل أول يوم وقبل بداية كل فترة، وعمود رمضان قبل أول يوم رمضان (أو أول الشهر لو رمضان مكمل)
function shiftCols(dates) {
  const cols = [];
  dates.forEach((k, i) => {
    const p = periodFor(k, S.calendar.periods), r = ramadanAt(k);
    if (p && (i === 0 || p.from === k)) cols.push({ shift: p });
    if (r && (i === 0 || r.from === k)) cols.push({ shift: r });
    cols.push({ date: k });
  });
  return cols;
}
const holidayAt = (k) => eventAt(k, calEvents(), 'holiday');
// مفتاح التكليف: الإيميل|المناسبة|رقم اليوم
const assignKey = (email, evId, n) => `${email}|${evId}|${n}`;
// قيمة التكليف: false عطلة، true مكلّف (بدون شفت)، نص = مكلّف بهالشفت من شفتات الأعياد
const asgOn = (v) => v === true || (typeof v === 'string' && v !== '');
const asgVal = (v) => (asgOn(v) ? v : false);
function assignVal(e, k) {
  const h = holidayAt(k); if (!h) return false;
  return asgVal(S.assignDocs.get(e.sheet)?.[assignKey(e.email, h.ev.id, h.n)]);
}
const isAssigned = (e, k) => asgOn(assignVal(e, k));
function assignShift(e, k) { const v = assignVal(e, k); return typeof v === 'string' ? v : ''; }
// نافذة التكليف (محفوظة في الإعدادات عشان القواعد تقراها): تفتح قبل العطلة بأسبوعين وتنقفل قبلها بثلاثة أيام
const assignWin = (evId) => (S.calendar.assignWin || {})[evId] || null;
function assignState(e, evId) {
  const w = assignWin(evId), t = todayRiyadh();
  if (isAdmin()) return w ? 'open' : 'none';
  if (!w || !canEditEmp(e)) return canRequest(e) && w && t >= w.lock ? 'req' : 'none';
  if (t < w.open) return 'soon';
  if (t < w.lock) return 'open';
  return canRequest(e) ? 'req' : 'none';
}
// الأدوار: viewer اطلاع، editor مشرف (أقسامه)، head رئيس قسم (أقسامه)، manager حساب الإدارة (كل الأقسام)، admin أدمن
const ROLE_AR = { admin: 'Admin', manager: 'Management', head: 'Section Head', editor: 'Supervisor', leader: 'Leader', viewer: 'Viewer' };
const role = () => S.user?.role;
const isAdmin = () => role() === 'admin';
const seesAll = () => ['admin', 'manager'].includes(role());
const canEdit = (group) => seesAll() || (['editor', 'head'].includes(role()) && (S.user.groups || []).includes(group));
// الليدر: فرقه بس (teams = ['القسم|الفريق'])، فريقه + استثناءات الأدمن
const isLeader = () => role() === 'leader';
const teamKey = (e) => `${e.group || e.sheet}|${e.team || ''}`;
const leaderSees = (e) => !isLeader() || e.email === S.me || (S.user.teams || []).includes(teamKey(e));
const canEditEmp = (e) => canEdit(e.group) || (isLeader() && (S.user.teams || []).includes(teamKey(e)));
// كل الفرق (القسم|الفريق) من قائمة الموظفين، وفرق الليدر الأصلية: فريقه + «ALL» في قسمه لو موجود
const allTeamKeys = () => [...new Set([...S.employees.values()].filter((e) => e.active !== false).map(teamKey))].sort();
function leaderTeams(email) {
  const e = S.employees.get(email); if (!e) return [];
  const g = e.group || e.sheet, out = [teamKey(e)];
  if ([...S.employees.values()].some((x) => (x.group || x.sheet) === g && x.team === 'ALL' && x.active !== false)) out.push(`${g}|ALL`);
  return [...new Set(out)];
}
const groupsOfTeams = (teams) => [...new Set(teams.map((t) => t.split('|')[0]))];
const isLeaderEmp = (email) => /^leader$/i.test(String(S.employees.get(email)?.role || '').trim());
// المشرف ورئيس القسم يطلبون تعديل يوم مقفل على أقسامهم، والأدمن والإدارة يوافقون
const canRequest = (e) => ['editor', 'head'].includes(role()) && (S.user.groups || []).includes(e.group);
const isSup = () => ['editor', 'head', 'manager', 'admin'].includes(role());
// كل شخص يشوف قسمه: أقسامه في الصلاحية + قسمه هو في قائمة الموظفين (نفس الحساب في firestore.rules)
const myGroups = () => [...new Set([...(S.user?.groups || []), ...(S.employees.get(S.me)?.sheet ? [S.employees.get(S.me).sheet] : [])])];
const allSectionKeys = () => {
  const keys = new Set([...SECTION_ORDER, ...Object.keys(S.sections)]);
  for (const e of S.employees.values()) keys.add(e.sheet);
  return [...keys].filter((k) => [...S.employees.values()].some((e) => e.sheet === k) || S.sections[k]);
};
const sectionKeys = () => seesAll() ? allSectionKeys() : allSectionKeys().filter((k) => myGroups().includes(k));
function openDialog(html) { $('dlgForm').innerHTML = html; if (!$('dlg').open) $('dlg').showModal(); }
function toast(msg, ms = 3500) { const t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), ms); }
function friendlyError(e) {
  if (e?.code === 'permission-denied') return 'ما عندك صلاحية لهذا التعديل (قسم ثاني، أو يوم مقفل، أو مهلة الإثبات انتهت).';
  return 'صار خطأ: ' + (e?.message || e);
}

// ---------------- تسجيل الدخول (إيميل + كلمة مرور، بدون أي رسائل بريد) ----------------
$('signinForm').onsubmit = async (ev) => {
  ev.preventDefault();
  const email = $('email').value.trim().toLowerCase(), pw = $('password').value;
  if (!email.endsWith('@' + ALLOWED_EMAIL_DOMAIN)) { $('signinMsg').textContent = `استخدم إيميل @${ALLOWED_EMAIL_DOMAIN}`; return; }
  $('signinBtn').disabled = true; $('signinMsg').textContent = '';
  try { await signInWithEmailAndPassword(auth, email, pw); $('password').value = ''; }
  catch (e) {
    $('signinMsg').textContent = ['auth/invalid-credential', 'auth/wrong-password', 'auth/user-not-found', 'auth/invalid-email'].includes(e.code)
      ? 'الإيميل أو كلمة المرور غلط. إذا نسيتها كلّم الأدمن.'
      : e.code === 'auth/too-many-requests' ? 'محاولات كثيرة. انتظر شوي وجرب.' : friendlyError(e);
  }
  $('signinBtn').disabled = false;
};
// تغيير كلمة المرور لصاحب الحساب نفسه
$('changePw').onclick = () => {
  openDialog(`<h3>تغيير كلمة المرور</h3>
    <label>كلمة المرور الحالية <input type="password" id="pwOld" autocomplete="current-password"></label>
    <label>كلمة المرور الجديدة (8 خانات أو أكثر) <input type="password" id="pwNew" autocomplete="new-password"></label>
    <label>أعد كتابتها <input type="password" id="pwNew2" autocomplete="new-password"></label>
    <div class="bar"><button value="cancel">إلغاء</button><button id="pwGo" class="primary" value="">حفظ</button></div>`);
  $('pwGo').onclick = async (ev) => {
    ev.preventDefault();
    const o = $('pwOld').value, n = $('pwNew').value;
    if (n.length < 8) return toast('كلمة المرور الجديدة لازم 8 خانات أو أكثر');
    if (n !== $('pwNew2').value) return toast('كلمتين المرور مو متطابقة');
    try {
      await reauthenticateWithCredential(auth.currentUser, EmailAuthProvider.credential(auth.currentUser.email, o));
      await updatePassword(auth.currentUser, n);
      $('dlg').close(); toast('تغيّرت كلمة المرور');
    } catch (e) { toast(e.code === 'auth/invalid-credential' || e.code === 'auth/wrong-password' ? 'كلمة المرور الحالية غلط' : friendlyError(e)); }
  };
};
$('signOut').onclick = () => signOut(auth);
// شعار RER: نفس الشعار المستخدم في صفحة التقارير، ونحفظه في المتصفح بعد أول تحميل
(async () => {
  const show = (src) => { const i = $('rerLogo'); i.onload = () => { i.hidden = false; $('rerText').hidden = true; }; i.src = src; };
  try {
    const cached = localStorage.getItem('rerLogo');
    if (cached) return show(cached);
    const html = await fetch('https://st-performance-reports.github.io/', { cache: 'no-store' }).then((r) => r.text());
    const src = new DOMParser().parseFromString(html, 'text/html').querySelector('header .brand img')?.getAttribute('src') || '';
    if (src.startsWith('data:image/')) { localStorage.setItem('rerLogo', src); show(src); }
  } catch (e) { /* يبقى النص RER */ }
})();
// سطر التاريخ تحت العنوان (ميلادي · هجري) مثل صفحة التقارير
try {
  const now = new Date();
  $('todayLine').textContent = now.toLocaleDateString('ar-SA-u-ca-gregory-nu-latn', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Asia/Riyadh' })
    + ' · ' + now.toLocaleDateString('ar-SA-u-ca-islamic-umalqura-nu-latn', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Riyadh' });
} catch (e) { /* المتصفح ما يدعم التقويم الهجري */ }

onAuthStateChanged(auth, async (u) => {
  S.unsub.forEach((f) => f()); S.unsub = []; stopView();
  ['signin', 'noaccess', 'view'].forEach((id) => ($(id).hidden = true));
  $('tabs').hidden = true; $('signOut').hidden = !u; $('changePw').hidden = !u; $('whoName').textContent = '';
  if (!u) { $('signin').hidden = false; return; }
  S.me = u.email.toLowerCase();
  const ud = await getDoc(doc(db, 'users', S.me)).catch(() => null);
  if (!ud?.exists() || !ud.data().active || ud.data().uid !== u.uid) { $('noaccessEmail').textContent = S.me; $('noaccess').hidden = false; return; }
  S.user = ud.data();
  if (S.user.mustChange) { forceChange(); return; }
  $('whoName').textContent = `${S.user.name || S.employees.get(S.me)?.nameAr || S.me} · ${ROLE_AR[S.user.role] || S.user.role}`;
  document.querySelectorAll('#tabs [data-need]').forEach((b) => {
    b.hidden = b.dataset.need === 'admin' ? !isAdmin() : b.dataset.need === 'all' ? !seesAll()
      : b.dataset.need === 'sup' ? !isSup() : b.dataset.need === 'req' ? !(seesAll() || ['editor', 'head'].includes(role())) : role() === 'viewer';
  });
  $('tabs').hidden = false; $('view').hidden = false;
  if (!S.section && ['editor', 'head', 'leader'].includes(role()) && S.user.groups?.length) S.section = S.user.groups[0];
  startBaseListeners();
});

function startBaseListeners() {
  // قائمة الموظفين كلها في مستند واحد، والشفتات مستند لكل قسم (قراءات قليلة = الخطة المجانية تكفي)
  S.gkey = null;
  S.unsub.push(onSnapshot(doc(db, 'config', 'roster'), (d) => {
    S.employees = new Map(Object.entries(d.exists() ? d.data().emps || {} : {}));
    // أقسامي ممكن تتغير لو الأدمن نقلني قسم: نعيد الاشتراك في جداولها
    const gk = seesAll() ? '*' : myGroups().sort().join('|');
    if (gk !== S.gkey) { S.gkey = gk; subscribeShifts(); subscribeYear(); setView(S.view); return; }
    mergeShifts(); render();
  }));
  S.unsub.push(() => S.shiftsUnsub?.());
  S.unsub.push(() => S.yearUnsub?.());
  S.unsub.push(onSnapshot(doc(db, 'config', 'leave'), (d) => { S.leave = { year: LEAVE_YEAR, base: LEAVE_BASE, custom: {}, ...(d.exists() ? d.data() : {}) }; subscribeYear(); render(); }));
  S.unsub.push(onSnapshot(doc(db, 'config', 'calendar'), (d) => { if (d.exists()) S.calendar = { ...S.calendar, ...d.data() }; render(); }));
  S.unsub.push(onSnapshot(doc(db, 'config', 'sections'), (d) => { S.sections = d.exists() ? d.data().sections || {} : {}; render(); }));
  S.unsub.push(onSnapshot(doc(db, 'config', 'coverage'), (d) => { S.cov = d.exists() ? { sections: {}, teams: {}, ...d.data() } : { sections: {}, teams: {} }; render(); }));
  S.unsub.push(onSnapshot(doc(db, 'config', 'locks'), (d) => { S.locks = new Map(Object.entries(d.exists() ? d.data().days || {} : {})); render(); }));
  subscribeReqs();
  setView(S.view);
}

// طلبات التعديل بعد الإقفال: الأدمن والإدارة يشوفون اللي بانتظارهم، والمشرف ورئيس القسم طلبات أقسامهم
function subscribeReqs() {
  S.reqs = [];
  const done = (snap) => { S.reqs = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (b.at?.toMillis?.() || 0) - (a.at?.toMillis?.() || 0)); reqBadge(); if (S.view === 'reqs') render(); };
  const err = () => {};
  if (seesAll()) S.unsub.push(onSnapshot(query(collection(db, 'reqs'), where('state', '==', 'pending')), done, err));
  else if (['editor', 'head'].includes(role()) && (S.user.groups || []).length) S.unsub.push(onSnapshot(query(collection(db, 'reqs'), where('group', 'in', S.user.groups.slice(0, 10))), done, err));
  reqBadge();
}
function reqBadge() {
  const b = document.querySelector('#tabs [data-view=reqs]'); if (!b) return;
  const n = seesAll() ? (S.reqs || []).length : (S.reqs || []).filter((r) => r.state === 'pending').length;
  b.textContent = n ? `طلبات التعديل (${n})` : 'طلبات التعديل';
  const bn = $('reqBanner');
  if (bn) { bn.hidden = !(seesAll() && n && S.view !== 'reqs'); bn.innerHTML = `طلبات بانتظارك (${n}) <button type="button">افتحها</button>`; bn.querySelector('button').onclick = () => setView('reqs'); }
}

// الشفتات: الإدارة والأدمن يقرون الكل، والباقي مستند قسمهم بس
function subscribeShifts() {
  S.shiftsUnsub?.(); S.shiftDocs = new Map(); S.assignDocs = new Map();
  const onErr = (e) => toast(friendlyError(e));
  // التكليف: مستند لكل قسم assign/{القسم} { a: { 'email|المناسبة|رقم اليوم': true } } (قبل ما يجهزه الأدمن ما يكون موجود)
  if (seesAll()) {
    const u1 = onSnapshot(collection(db, 'shifts'), (snap) => {
      S.shiftDocs = new Map(snap.docs.map((d) => [d.id, d.data().s || {}])); mergeShifts(); render();
    }, onErr);
    const u2 = onSnapshot(collection(db, 'assign'), (snap) => {
      S.assignDocs = new Map(snap.docs.map((d) => [d.id, d.data().a || {}])); render();
    }, () => {});
    S.shiftsUnsub = () => { u1(); u2(); };
    return;
  }
  const us = myGroups().map((sh) => onSnapshot(doc(db, 'shifts', sh), (d) => {
    S.shiftDocs.set(sh, d.exists() ? d.data().s || {} : {}); mergeShifts(); render();
  }, onErr));
  for (const sh of myGroups()) us.push(onSnapshot(doc(db, 'assign', sh), (d) => {
    S.assignDocs.set(sh, d.exists() ? d.data().a || {} : {}); render();
  }, () => {}));
  S.shiftsUnsub = () => us.forEach((f) => f());
}

// ---------------- رصيد الإجازات ----------------
// خانات السنة كاملة لأقسامي (الإدارة والأدمن الكل)، عشان نحسب المخصوم والمحجوز
function subscribeYear() {
  S.yearUnsub?.(); S.yearDocs = new Map(); S.yearByEmp = new Map();
  const y = String(S.leave.year || LEAVE_YEAR), months = Array.from({ length: 12 }, (_, i) => `${y}-${String(i + 1).padStart(2, '0')}`);
  const onErr = (e) => toast(friendlyError(e));
  const done = () => { buildYear(); render(); };
  if (seesAll()) {
    const us = [0, 10].map((i) => onSnapshot(query(collection(db, 'att'), where('month', 'in', months.slice(i, i + 10))), (snap) => {
      const part = months.slice(i, i + 10);
      for (const k of [...S.yearDocs.keys()]) if (part.includes(S.yearDocs.get(k).month)) S.yearDocs.delete(k);
      snap.docs.forEach((d) => S.yearDocs.set(d.id, d.data())); done();
    }, onErr));
    S.yearUnsub = () => us.forEach((f) => f());
    return;
  }
  const us = [];
  for (const sh of myGroups()) for (const m of months) us.push(onSnapshot(doc(db, 'att', `${sh}_${m}`), (d) => {
    if (d.exists()) S.yearDocs.set(d.id, d.data()); else S.yearDocs.delete(d.id); done();
  }, () => {}));
  S.yearUnsub = () => us.forEach((f) => f());
}
function buildYear() {
  const by = new Map();
  for (const r of expandAtt([...S.yearDocs.values()]).values()) {
    const eff = effective(r); if (!eff) continue;
    if (!by.has(r.empId)) by.set(r.empId, []);
    by.get(r.empId).push({ date: r.date, status: eff.status, sahl: r.sahl || '' });
  }
  S.yearByEmp = by;
}
// null = بدون رصيد (ما ينحسب له شي)
function entitlementOf(email) {
  const c = S.leave.custom || {};
  if (Object.prototype.hasOwnProperty.call(c, email)) return c[email] === null ? null : Number(c[email]);
  return Number(S.leave.base ?? LEAVE_BASE);
}
function balanceOf(e) {
  const ent = entitlementOf(e.email); if (ent === null) return null;
  const u = leaveUsage(S.yearByEmp.get(e.email) || [], holidaySet(), S.leave.year || LEAVE_YEAR);
  return { ent, left: ent - u.used, ...u };
}
const balanceText = (b) => b ? `${b.left}${b.reserved ? ` (محجوز ${b.reserved})` : ''}` : '—';
const balanceCls = (b) => !b ? 'bal none' : b.left <= 0 ? 'bal out' : b.left <= 5 ? 'bal warn' : 'bal';
// المشرف والقائد يشوفون رصيد موظفينهم، والـ Viewer رصيده هو بس
const showsBalance = (e) => role() !== 'viewer' || e.email === S.me;
function openBalanceDialog(email) {
  const e = S.employees.get(email), b = e && balanceOf(e); if (!b) return;
  const rows = b.runs.map((r) => `<tr><td>${r.from === r.to ? r.from : `${r.from} → ${r.to}`}</td><td>${datesBetween(r.from, r.to).length}</td><td>${r.status === 'Vacation' ? 'مخصوم' : 'محجوز (Pending Proof)'}</td><td>${esc(r.sahls.join('، '))}</td></tr>`).join('');
  openDialog(`<h3>إجازات ${esc(e.nameAr)} في ${esc(String(S.leave.year || LEAVE_YEAR))}</h3>
    <p>الرصيد ${b.ent} يوم · المخصوم ${b.used} · المحجوز ${b.reserved} · <b>المتبقي ${b.left}</b></p>
    ${b.runs.length ? `<table class="list"><thead><tr><th>التاريخ</th><th>الأيام</th><th>النوع</th><th>رقم سهل</th></tr></thead><tbody>${rows}</tbody></table>` : '<p class="muted">ما سجل إجازات للحين.</p>'}
    <p class="muted">العد بالأيام التقويمية: الجمعة والسبت والعطل اللي داخل الإجازة تنحسب.</p>
    <div class="bar"><button value="ok" class="primary">تم</button></div>`);
}

function mergeShifts() {
  for (const e of S.employees.values()) e.shifts = {};
  for (const sm of S.shiftDocs.values()) for (const [key, val] of Object.entries(sm)) {
    const [email, pk] = key.split('|'); const e = S.employees.get(email); if (e && val) e.shifts[pk] = val;
  }
}

// ---------------- التنقل ----------------
document.querySelectorAll('#tabs button').forEach((b) => (b.onclick = () => setView(b.dataset.view)));
function stopView() { if (S.viewUnsub) { S.viewUnsub(); S.viewUnsub = null; } }
function setView(v) {
  S.view = v; stopView(); $('view').dataset.built = ''; delete $('view').dataset.hist; reqBadge();
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.view === v));
  document.querySelector('#tabs button.on')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }); // بالجوال: التبويب المختار يبان
  if (v === 'month') subscribeMonth();
  else if (v === 'day') subscribeRange(S.day, S.day);
  else if (v === 'dist') { loadDist(); return; }
  else if (v === 'coverage') subscribeRange(...monthEdges(S.month));
  else if (v === 'pending') subscribePending();
  else if (v === 'report') { repFix(); repSub(); }
  render();
}
function monthEdges(ym) { const d = monthDates(ym); return [d[0], d[d.length - 1]]; }
const prevMonth = (ym) => addDays(ym + '-01', -1).slice(0, 7);
function monthsBetween(from, to) {
  const out = []; let m = from.slice(0, 7);
  while (m <= to.slice(0, 7)) { out.push(m); m = addDays(m + '-28', 5).slice(0, 7); }
  return out;
}
// مستند لكل قسم بالشهر: att/{القسم}_{YYYY-MM} فيه خانات الاستثناءات بس
function expandAtt(docs) {
  const recs = new Map();
  for (const d of docs) {
    for (const [key, cell] of Object.entries(d.c || {})) {
      const [email, date] = key.split('|'), id = `${email}_${date}`;
      const emp = S.employees.get(email);
      // لو الموظف انتقل قسم، خانة قسمه الحالي هي المعتمدة
      if (recs.has(id) && emp && emp.sheet !== d.sheet) continue;
      recs.set(id, { ...cell, empId: email, date, sheet: d.sheet });
    }
  }
  return recs;
}
function subscribeMonths(months) {
  stopView(); S.recs = new Map();
  const unsubs = [];
  S.attDocs = new Map();
  if (!seesAll()) {
    // كل شخص قسمه: نقرأ مستند كل قسم من أقسامي بالشهر
    for (const sh of myGroups()) for (const m of months) {
      unsubs.push(onSnapshot(doc(db, 'att', `${sh}_${m}`), (d) => {
        if (d.exists()) S.attDocs.set(d.id, d.data()); else S.attDocs.delete(d.id);
        S.recs = expandAtt([...S.attDocs.values()]); render();
      }, (e) => toast(friendlyError(e))));
    }
    S.viewUnsub = () => unsubs.forEach((f) => f());
    return;
  }
  for (let i = 0; i < months.length; i += 10) {
    const part = months.slice(i, i + 10), store = new Map();
    unsubs.push(onSnapshot(query(collection(db, 'att'), where('month', 'in', part)), (snap) => {
      S.attDocs = S.attDocs || new Map();
      for (const k of [...S.attDocs.keys()]) if (part.includes(S.attDocs.get(k).month)) S.attDocs.delete(k);
      snap.docs.forEach((d) => S.attDocs.set(d.id, d.data()));
      S.recs = expandAtt([...S.attDocs.values()]); render();
    }, (e) => toast(friendlyError(e))));
  }
  S.viewUnsub = () => unsubs.forEach((f) => f());
}
function subscribeRange(from, to) { subscribeMonths(monthsBetween(from, to)); }
function subscribeMonth() { subscribeRange(...monthEdges(S.month)); }
function subscribePending() {
  const t = todayRiyadh().slice(0, 7);
  subscribeMonths([...new Set([prevMonth(prevMonth(t)), prevMonth(t), t, S.month])]);
}

function render() {
  const v = $('view'); if (v.hidden) return;
  const fn = { month: renderMonth, day: renderDay, dist: renderDist, coverage: renderCoverage, rotation: renderRotation, pending: renderPending, report: renderReport, reqs: renderReqs, log: renderLog, export: renderExport, admin: renderAdmin }[S.view];
  fn(v);
}

// ---------------- أدوات العرض ----------------
function monthOptions() {
  const out = []; let [y, m] = FIRST_MONTH.split('-').map(Number);
  while (`${y}-${String(m).padStart(2, '0')}` <= LAST_MONTH) {
    const k = `${y}-${String(m).padStart(2, '0')}`; out.push(`<option value="${k}" ${k === S.month ? 'selected' : ''}>${MONTH_AR[m - 1]} ${y}</option>`);
    m++; if (m > 12) { m = 1; y++; }
  }
  return out.join('');
}
function sectionOptions(withAll = true) {
  return (withAll ? `<option value="">كل الأقسام</option>` : '') +
    sectionKeys().map((k) => `<option value="${esc(k)}" ${k === S.section ? 'selected' : ''}>${esc(k)}</option>`).join('');
}
// بحث عربي مرن: أ/إ/آ=ا، ة=ه، ى=ي، بدون تشكيل
const normAr = (t) => String(t || '').toLowerCase().replace(/[\u064B-\u0652\u0640]/g, '').replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي');
function stFilter() { return S.stFilter || (S.stFilter = new Set()); }
// هل الحالة الفعلية تطابق الفلتر؟ (AUTO = اللي تحوّلت Unexcused تلقائياً)
function effHits(eff) {
  const f = stFilter(); if (!f.size || !eff) return false;
  return f.has(eff.status) || (eff.auto && f.has('AUTO'));
}
// المكلّف بالعطلة يطلع Active (طلب عاصم) بس بلونه البنفسجي عشان يتميز
const stLabel = (st) => (st === 'Assigned' ? 'Active' : st);
function legend() {
  const f = stFilter();
  const chips = [...STATUSES.filter((s) => !offStatuses().includes(s.key)), ...AUTO_STATUSES].map((s) => `<button type="button" class="lg${f.has(s.key) ? ' on' : ''}" data-st="${esc(s.key)}" style="background:${s.color};color:${s.fg}" title="اضغط لعرض اللي عندهم ${esc(s.ar)} بس">${s.key === 'Assigned' ? 'Active – تكليف بالعطلة' : `${s.key} – ${s.ar}`}</button>`).join('');
  return `<div class="legend">${chips}
    <button type="button" class="lg${f.has('AUTO') ? ' on' : ''}" data-st="AUTO" style="box-shadow:inset 0 0 0 2px #dc2626" title="اضغط لعرض اللي تحوّلت حالتهم تلقائياً بس">تحوّلت Unexcused تلقائياً</button>
    ${f.size ? '<button type="button" class="lgclear">إلغاء الفلتر ✕</button>' : ''}</div>`;
}
function empsOf(sheet) {
  return [...S.employees.values()].filter((e) => e.sheet === sheet && e.active !== false && leaderSees(e)).sort((a, b) => (a.order ?? 999) - (b.order ?? 999));
}
function sectionHeaderHtml(sheet, colspan) {
  const sec = S.sections[sheet] || {};
  const nm = (email) => esc(S.employees.get(email)?.nameAr || email);
  const leads = (sec.leads || []).map(nm).join('، ');
  const sups = (sec.supervisors || []).map(nm).join('، ');
  return `<tr class="sec"><th colspan="${colspan}"><span class="t">${esc(sheet)}${sec.title ? ' – ' + esc(sec.title) : ''}</span>
    ${leads ? `<span class="lead">القائد: ${leads}</span>` : ''}${sups ? `<span class="lead">المشرف: ${sups}</span>` : ''}
    <span class="lead">(${empsOf(sheet).length} موظف)</span></th></tr>`;
}
function isLeadRow(e) {
  const sec = S.sections[e.sheet] || {};
  return (sec.leads || []).includes(e.email) || (sec.supervisors || []).includes(e.email);
}
function isCoLead(e) { return /^co[\s-]*leader$/i.test(String(e.role || '').trim()); }
function jobRole(e) {
  const sec = S.sections[e.sheet] || {};
  if ((sec.leads || []).includes(e.email)) return 'Leader';
  if ((sec.supervisors || []).includes(e.email)) return 'Supervisor';
  return isCoLead(e) ? 'Co-Leader' : (e.role || '');
}
function rowCls(e) { return isLeadRow(e) ? 'lead-row' : isCoLead(e) ? 'co-row' : ''; }
function lockOf(k) { const l = S.locks.get(k); return l?.locked ? l : null; }
// جدول كل فترة يفتح للقائد يوم 25 من الشهر اللي قبلها (نفس الحساب في firestore.rules)
function openUntil() {
  const t = todayRiyadh(), k = +t.slice(8) >= 25 ? t.slice(0, 7) : prevMonth(t.slice(0, 7));
  return (S.calendar.horizon || {})[k] || '';
}
const isOpenDate = (k) => isAdmin() || k <= openUntil();
// الفترة القديمة تنقفل على القائد من بداية ثالث يوم عمل في الفترة الجديدة
const closedFor = (k) => !isAdmin() && !!S.calendar.closes?.[k] && todayRiyadh() >= S.calendar.closes[k];
// بعد القفل التلقائي: (all) كل الحالات تنقفل ما عدا Pending Proof لين مهلته، أو (leaves) الإجازة والمرضية بس
const AUTO_CLOSE_SCOPE = 'all';
function autoCloseAllows(rec, newStatus) {
  if (AUTO_CLOSE_SCOPE === 'leaves') return !['Vacation', 'Sick Leave'].includes(rec?.status) && !['Vacation', 'Sick Leave'].includes(newStatus);
  return rec?.status === 'Pending Proof' && !!rec.proofDeadline && new Date() <= rec.proofDeadline.toDate();
}
// الشفت ينقفل على القائد من أول يوم بالفترة
const shiftOpen = (p) => isAdmin() || (p.from <= openUntil() && todayRiyadh() < p.from);
// الحالة المعروضة: اليوم اللي ما له خانة = Active (الأصل الكل حاضر) في أيام العمل
function effOf(e, k) {
  // العطلة الرسمية للكل، إلا اللي عليهم تكليف بهاليوم
  if (holidaySet().has(k) && holidayAt(k)) return { status: isAssigned(e, k) ? 'Assigned' : 'Holiday', auto: false, hol: true };
  const rec = S.recs.get(`${e.email}_${k}`);
  if (rec) return effective(rec);
  return isWorkday(k, holidaySet()) ? { status: 'Active', auto: false, dflt: true } : null;
}
// هل اليوم مقفل على هالخانة؟ (القفل التلقائي للفترة القديمة أو إقفال الأدمن)
function lockedFor(k, rec) {
  if (isAdmin()) return false;
  return (closedFor(k) && !autoCloseAllows(rec)) || (!!lockOf(k) && !(lockOf(k).exceptPending && rec?.status === 'Pending Proof'));
}
const canCell = (e, k, rec) => canEditEmp(e) && isOpenDate(k) && !lockedFor(k, rec);
// يوم عمل مقفل: المشرف ورئيس القسم يرسلون طلب تعديل
const canReqCell = (e, k, rec) => !canCell(e, k, rec) && canRequest(e) && isWorkday(k, holidaySet()) && k <= todayRiyadh() && lockedFor(k, rec);
function cellHtml(e, k) {
  const id = `${e.email}_${k}`, rec = S.recs.get(id), eff = effOf(e, k);
  const hol = holidayName(k), wk = isWeekend(k);
  const h = eff?.hol ? holidayAt(k) : null, ast = h ? assignState(e, h.ev.id) : '';
  const can = !h && canCell(e, k, rec), rq = !h && !can && canReqCell(e, k, rec);
  let cls = 'cell' + (can ? ' can' : '') + (rq ? ' rq' : '') + (ast === 'open' ? ' asg' : ast === 'req' ? ' asgrq' : '') + (lockOf(k) && !h ? ' locked' : '');
  let style = '', txt = '', title = `${e.nameAr} – ${DAY_AR[dayOfWeek(k)]} ${k}`;
  if (eff) {
    const si = statusInfo(eff.status); style = `background:${si.color};color:${si.fg}`; txt = stLabel(eff.status);
    if (eff.auto) { cls += ' auto'; title += ' – تحوّلت Unexcused لانتهاء مهلة الإثبات'; }
    if (rec?.sahl) title += ` – سهل: ${rec.sahl}${rec.sahlDate ? ' (قُدّمت ' + rec.sahlDate + ')' : ''}${rec.leaveNote ? ' – ' + rec.leaveNote : ''}`;
    if (rec?.sub) title += ` – البديل: ${subName(rec.sub)}`;
    if (rec?.reason) title += ` – ${rec.reason}`;
    if (rec?.taskRequest) title += ` – ${rec.taskRequest}`;
    if (rec?.fromTime) title += ` (${rec.fromTime}–${rec.toTime})`;
    if (eff.dflt) cls += ' dflt';
    if (h) {
      title += ` – ${h.ev.name}${h.ev.expected ? ' (متوقع)' : ''}، اليوم ${h.n}${eff.status === 'Assigned' ? ` – مكلّف (يداوم${assignShift(e, k) ? ' ' + assignShift(e, k) : ''})` : ''}`;
      const w = assignWin(h.ev.id);
      title += ast === 'open' ? ' – اضغط للتكليف' : ast === 'req' ? ' – التكليف مقفل: اضغط لطلب تعديل' : ast === 'soon' && w ? ` – التكليف يفتح ${w.open}` : '';
    }
  } else if (hol) { cls += ' hol'; txt = 'عطلة'; title += ' – ' + hol; }
  else if (wk) { cls += ' wk'; txt = ''; }
  if (rq) title += ' – مقفل: اضغط لطلب تعديل';
  if (stFilter().size) cls += effHits(eff) ? ' hit' : ' dim';
  return `<td class="${cls}" style="${style}" title="${esc(title)}" data-emp="${esc(e.email)}" data-date="${k}"${h ? ` data-ev="${esc(h.ev.id)}"` : ''}>${esc(txt)}</td>`;
}

// ---------------- تنبيه Pending Proof + جدول تفاصيل الحالات ----------------
function fmtD(k) { return `${DAY_EN[dayOfWeek(k)]} ${+k.slice(8)}/${+k.slice(5, 7)}`; }
function tsKey(ts) { const d = ts?.toDate ? ts.toDate() : ts ? new Date(ts) : null; return d ? todayRiyadh(d) : ''; }
// أيام العمل الباقية من اليوم لين آخر يوم للإثبات (اليوم نفسه محسوب)
function workdaysLeft(deadlineKey) {
  const t = todayRiyadh(), hs = holidaySet(); if (!deadlineKey || deadlineKey < t) return 0;
  return datesBetween(t, deadlineKey).filter((k) => isWorkday(k, hs)).length;
}
// يجمع الأيام المتتالية لنفس الموظف ونفس الحالة ونفس التفاصيل (العطل بينها ما تقطعها)
function recRuns(recs) {
  const hs = holidaySet(), by = new Map();
  for (const r of recs) by.set(r.empId, [...(by.get(r.empId) || []), r]);
  const runs = [];
  for (const [, list] of by) {
    list.sort((a, b) => a.date.localeCompare(b.date));
    let cur = null;
    for (const r of list) {
      const sig = [r.st, r.auto, r.sahl || '', r.sahlDate || '', r.leaveNote || '', r.sub || '', r.reason || '', r.taskRequest || '', r.fromTime || '', r.toTime || '', tsKey(r.proofDeadline)].join('|');
      const gapOk = cur && cur.sig === sig && datesBetween(addDays(cur.to, 1), addDays(r.date, -1)).every((k) => !isWorkday(k, hs) && !list.some((x) => x.date === k));
      if (gapOk) { cur.to = r.date; cur.days++; } else { cur = { ...r, sig, from: r.date, to: r.date, days: 1 }; runs.push(cur); }
    }
  }
  return runs;
}
function detailText(r) {
  if (r.auto) return `تحوّلت Unexcused تلقائياً (انتهت مهلة الإثبات ${tsKey(r.proofDeadline)})`;
  const tm = r.fromTime ? `من ${r.fromTime} إلى ${r.toTime}` : '';
  switch (r.st) {
    case 'Task': return `نوع التاسك: ${r.taskRequest || '—'}${tm ? ' – ' + tm : ''}`;
    case 'Excuse': return `السبب: ${r.reason || '—'}${tm ? ' – ' + tm : ''}`;
    case 'Vacation': case 'Sick Leave': return `رقم سهل: ${r.sahl || '—'}${r.sahlDate ? ` – تاريخ التقديم ${r.sahlDate}` : ''}${r.leaveNote ? ` – ملاحظات: ${r.leaveNote}` : ''}${r.sub ? ` – البديل: ${subName(r.sub)}` : ''}`;
    case 'Pending Proof': { const dk = tsKey(r.proofDeadline), n = workdaysLeft(dk); return (dk ? `آخر موعد للإثبات ${dk} – باقي ${n} ${n === 1 ? 'يوم عمل' : 'أيام عمل'}` : 'بانتظار رقم سهل') + (r.sub ? ` – البديل: ${subName(r.sub)}` : ''); }
    default: return r.reason || r.taskRequest || r.sahl || '';
  }
}
// الخانات المسجلة (غير Active) في الأقسام المعروضة للشهر المختار
function monthRecs(sheets, anyMonth = false) {
  const out = [];
  for (const r of S.recs.values()) {
    const e = S.employees.get(r.empId);
    if (!e || e.active === false || !leaderSees(e) || !sheets.includes(e.sheet) || (!anyMonth && !r.date.startsWith(S.month))) continue;
    const eff = effective(r); if (!eff || eff.status === 'Active') continue;
    out.push({ ...r, st: eff.status, auto: eff.auto, e });
  }
  return out;
}
// ---------------- حد الغياب (تحذير التغطية) ----------------
// الحد نسبة لكل قسم ولكل فريق (config/coverage) والأدمن يحدده. ينحسب Vacation و Pending Proof بس، وهو تحذير ما يمنع الحفظ.
const COV_ST = ['Vacation', 'Pending Proof'];
const covPct = (v) => (typeof v === 'number' && v > 0 && v <= 100 ? v : null);
const covLimitSec = (sh) => covPct(S.cov?.sections?.[sh]);
const covLimitTeam = (tk) => covPct(S.cov?.teams?.[tk]);
const covMembers = (sh) => [...S.employees.values()].filter((e) => e.sheet === sh && e.active !== false);
// فريق ALL: موظف مشترك بين الفريقين، المشرف والقائد والإدارة يحولونه بين فريقه و ALL (نفس firestore.rules)
const TEAM_ALL_GROUPS = ['CR', 'MG - SR'];
function teamTargets(e) {
  const g = e.group || e.sheet, cur = e.team || '';
  if (!TEAM_ALL_GROUPS.includes(g) || e.active === false || !cur) return [];
  const opts = cur === 'ALL' ? [...new Set(covMembers(e.sheet).map((x) => x.team || '').filter((t) => t && t !== 'ALL'))].sort() : ['ALL'];
  if (isAdmin() || role() === 'manager' || (['editor', 'head'].includes(role()) && (S.user.groups || []).includes(g))) return opts;
  if (isLeader()) { const ts = S.user.teams || []; return ts.includes(`${g}|${cur}`) ? opts.filter((t) => ts.includes(`${g}|${t}`)) : []; }
  return [];
}
function openTeamDialog(email) {
  const e = S.employees.get(email); if (!e) return;
  const opts = teamTargets(e); if (!opts.length) return;
  const form = $('dlgForm');
  form.innerHTML = `<h3>فريق ${esc(e.nameAr)}</h3><div class="muted">الفريق الحالي: <b>${esc(e.team)}</b></div>
    <p class="muted">ALL يعني الموظف مشترك بين الفريقين، وفريق التوزيع يشوفه ويوزع عليه.</p>
    <label>ينتقل إلى<select name="team">${opts.map((t) => `<option>${esc(t)}</option>`).join('')}</select></label>
    <div class="err" id="dlgErr"></div><div class="row"><button value="cancel">إلغاء</button><button id="dlgSave" class="primary">حفظ</button></div>`;
  $('dlgSave').onclick = async (ev) => {
    ev.preventDefault();
    const t = form.team.value; if (!t || t === e.team) return;
    $('dlgSave').disabled = true;
    const batch = writeBatch(db);
    const lastLogId = addLog(batch, { kind: 'team', path: 'config/roster', group: e.group, empId: e.email, before: { team: e.team }, after: { team: t }, note: 'تغيير الفريق' });
    batch.update(doc(db, 'config', 'roster'), new FieldPath('emps', e.email, 'team'), t, 'updatedBy', S.me, 'updatedAt', serverTimestamp(), 'lastLogId', lastLogId);
    try { await batch.commit(); $('dlg').close(); toast(`انتقل إلى ${t}`); }
    catch (err) { $('dlgErr').textContent = friendlyError(err); $('dlgSave').disabled = false; }
  };
  $('dlg').showModal();
}
// الفرق داخل القسم (بدون ALL) إذا كانت أكثر من فريق
function multiTeams(sh) {
  const t = [...new Set(covMembers(sh).map((e) => e.team || '').filter((x) => x && x !== 'ALL'))].sort();
  return t.length > 1 ? t : [];
}
const fmtPct = (x) => `${Math.round(x * 10) / 10}%`;
// يحسب التجاوزات ليوم واحد: abs(e) هل الموظف غايب (إجازة مخططة) في اليوم
function covDayIssues(sh, k, abs, onlyTeams = null) {
  const out = [], mem = covMembers(sh); if (!mem.length) return out;
  const g = mem[0].group || sh;
  const lim = covLimitSec(sh);
  if (lim && !onlyTeams) {
    const n = mem.filter(abs).length, pct = (n / mem.length) * 100;
    if (pct > lim) out.push({ k, sh, scope: `قسم ${sh}`, n, size: mem.length, pct, lim });
  }
  for (const t of multiTeams(sh)) {
    if (onlyTeams && !onlyTeams.includes(t)) continue;
    const tl = covLimitTeam(`${g}|${t}`); if (!tl) continue;
    const tm = mem.filter((e) => e.team === t), n = tm.filter(abs).length, pct = (n / tm.length) * 100;
    if (pct > tl) out.push({ k, sh, scope: `فريق ${t} (${sh})`, n, size: tm.length, pct, lim: tl });
  }
  return out;
}
const covLine = (i) => `${esc(i.scope)} – ${fmtD(i.k)}: ${i.n} من ${i.size} (${fmtPct(i.pct)}) والحد ${fmtPct(i.lim)}`;
// تنبيه أول الصفحة: الأيام الجاية في الشهر المعروض اللي تعدّت الحد
function coverageAlertHtml(sheets) {
  if (role() === 'viewer' || !S.cov) return '';
  const t = todayRiyadh(), hs = holidaySet(), dates = monthDates(S.month).filter((k) => k >= t && isWorkday(k, hs));
  const items = [];
  for (const sh of sheets) {
    for (const k of dates) items.push(...covDayIssues(sh, k, (e) => COV_ST.includes(effOf(e, k)?.status)));
  }
  if (!items.length) return '';
  const shown = items.slice(0, 12);
  return `<div class="ppalert covalert"><div class="pphead">⚠ الإجازات المخططة (Vacation و Pending Proof) تعدّت حد الغياب في ${items.length} ${items.length === 1 ? 'يوم' : 'أيام'}:</div><ul>${shown.map((i) => `<li>${covLine(i)}</li>`).join('')}${items.length > shown.length ? `<li class="muted">و ${items.length - shown.length} ثانية في تبويب «تغطية الإجازات».</li>` : ''}</ul></div>`;
}
// وقت الحفظ: هل الإجازة الجديدة ترفع الغياب فوق الحد؟ (يقرأ جداول الأشهر اللي مو محملة)
async function coverageWarnings(emp, dates, st) {
  if (!COV_ST.includes(st) || !S.cov) return [];
  const sh = emp.sheet, months = [...new Set(dates.map((d) => d.slice(0, 7)))], cells = new Map();
  for (const m of months) {
    const did = `${sh}_${m}`;
    const d = S.attDocs?.get(did) || (await getDoc(doc(db, 'att', did)).then((x) => (x.exists() ? x.data() : null)).catch(() => null));
    for (const [key, cell] of Object.entries(d?.c || {})) cells.set(key, cell);
  }
  const stOf = (e, k) => effective(cells.get(`${e.email}|${k}`))?.status;
  const out = [];
  for (const k of dates) {
    if (COV_ST.includes(stOf(emp, k))) continue; // كان محسوب قبل، ما تغير شي
    const all = covDayIssues(sh, k, (e) => e.email === emp.email || COV_ST.includes(stOf(e, k)));
    // نعرض اللي يخص قسم الموظف وفريقه بس
    out.push(...all.filter((i) => i.scope.startsWith('قسم') || i.scope.startsWith(`فريق ${emp.team} `)));
  }
  return out;
}

// ---------------- قيود جدولة الإجازات (تنبيه بس، ما يمنع الحفظ) ----------------
// 1) المشرف والقائد ما يكونون إجازة بنفس اليوم  2) القائد والـ Co-Leader في نفس الفريق
// 3) ما يتعدى حد معين (الأصل 30%) من الفريق بنفس الشفت  5) الموظف البديل للإجازة
const TS_DEFAULT = 30;
const teamShiftLim = () => covPct(S.cov?.teamShift) ?? TS_DEFAULT;
const SUB_ST = ['Vacation', 'Pending Proof'];
const teamOf = (e) => (e.team && e.team !== 'ALL' ? e.team : '');
const actEmps = () => [...S.employees.values()].filter((x) => x.active !== false);
const secOf = (sh) => S.sections[sh] || {};
// الأقسام اللي الموظف مشرف أو قائد فيها
const supSheets = (email) => Object.keys(S.sections).filter((sh) => (secOf(sh).supervisors || []).includes(email));
const leadSheets = (email) => Object.keys(S.sections).filter((sh) => (secOf(sh).leads || []).includes(email));
const isTeamLeader = (x) => isLeaderEmp(x.email) || (secOf(x.sheet).leads || []).includes(x.email);
const sameTeam = (a, b) => a.sheet === b.sheet && teamOf(a) === teamOf(b);
const subName = (email) => (email ? S.employees.get(email)?.nameAr || email : '');
// شفت الموظف في اليوم (المرنين كلهم شفت واحد)
const dayShift = (e, k) => (isFlex(e) ? 'flex' : shiftOf(e, periodFor(k, S.calendar.periods || [])?.key, k) || '');
const ruleLine = (i) => `${esc(i.txt)} – ${fmtD(i.k)}`;
// قائمة القواعد لموظف في أيام معينة. stOf(e, k) يرجع الحالة
function leaveRuleIssues(emp, dates, stOf) {
  const out = [], acts = actEmps(), on = (x, k) => x.email === emp.email || COV_ST.includes(stOf(x, k));
  const names = (xs) => xs.map((x) => x.nameAr).join('، ');
  for (const k of dates) {
    // 1) المشرف والقائد
    for (const sh of supSheets(emp.email)) {
      const ls = (secOf(sh).leads || []).map((m) => S.employees.get(m)).filter((x) => x && x.email !== emp.email && on(x, k));
      if (ls.length) out.push({ k, rule: 1, txt: `المشرف والقائد إجازة بنفس اليوم في ${sh}: ${emp.nameAr} و ${names(ls)}` });
    }
    for (const sh of leadSheets(emp.email)) {
      const ss = (secOf(sh).supervisors || []).map((m) => S.employees.get(m)).filter((x) => x && x.email !== emp.email && on(x, k));
      if (ss.length) out.push({ k, rule: 1, txt: `القائد والمشرف إجازة بنفس اليوم في ${sh}: ${emp.nameAr} و ${names(ss)}` });
    }
    // 2) القائد والـ Co-Leader بنفس الفريق
    if (isTeamLeader(emp) || isCoLead(emp)) {
      const other = acts.filter((x) => x.email !== emp.email && sameTeam(x, emp) && (isTeamLeader(emp) ? isCoLead(x) : isTeamLeader(x)) && on(x, k));
      if (other.length) out.push({ k, rule: 2, txt: `القائد والـ Co-Leader إجازة بنفس اليوم${teamOf(emp) ? ` في فريق ${teamOf(emp)}` : ''} (${emp.sheet}): ${emp.nameAr} و ${names(other)}` });
    }
    // 3) نسبة الفريق بنفس الشفت
    const sft = dayShift(emp, k), lim = teamShiftLim();
    const grp = !sft ? [] : acts.filter((x) => sameTeam(x, emp) && dayShift(x, k) === sft);
    if (grp.length > 1) {
      const n = grp.filter((x) => on(x, k)).length, pct = (n / grp.length) * 100;
      if (pct > lim) out.push({ k, rule: 3, txt: `${teamOf(emp) ? `فريق ${teamOf(emp)}` : `قسم ${emp.sheet}`}${sft && sft !== 'flex' ? ` شفت ${sft}` : ''}: ${n} من ${grp.length} إجازة (${fmtPct(pct)}) والحد ${fmtPct(lim)}` });
    }
  }
  return out;
}
// يقرأ خانات الأقسام المطلوبة للأشهر (من المحمّل أو من القاعدة)
async function loadCells(sheets, months) {
  const cells = new Map();
  for (const sh of sheets) for (const m of months) {
    const did = `${sh}_${m}`;
    const d = S.attDocs?.get(did) || (await getDoc(doc(db, 'att', did)).then((x) => (x.exists() ? x.data() : null)).catch(() => null));
    for (const [key, cell] of Object.entries(d?.c || {})) cells.set(key, cell);
  }
  return cells;
}
// وقت الحفظ: المخالفات الجديدة اللي تسببها هالإجازة
async function leaveRuleWarnings(emp, dates, st) {
  if (!COV_ST.includes(st)) return [];
  const sheets = new Set([emp.sheet]);
  for (const sh of [...supSheets(emp.email), ...leadSheets(emp.email)]) for (const m of [...(secOf(sh).leads || []), ...(secOf(sh).supervisors || [])]) { const x = S.employees.get(m); if (x) sheets.add(x.sheet); }
  const cells = await loadCells([...sheets], [...new Set(dates.map((d) => d.slice(0, 7)))]);
  const stOf = (e, k) => effective(cells.get(`${e.email}|${k}`))?.status;
  return leaveRuleIssues(emp, dates.filter((k) => !COV_ST.includes(stOf(emp, k))), stOf);
}

function pendingAlertHtml(sheets) {
  if (role() === 'viewer') return '';
  const runs = recRuns(monthRecs(sheets, true).filter((r) => r.st === 'Pending Proof' && canEditEmp(r.e)));
  if (!runs.length) return '';
  runs.sort((a, b) => tsKey(a.proofDeadline).localeCompare(tsKey(b.proofDeadline)));
  const people = new Set(runs.map((r) => r.empId)).size;
  const items = runs.map((r) => {
    const dk = tsKey(r.proofDeadline), n = workdaysLeft(dk);
    return `<li><b>${esc(r.e.nameAr)}</b> (${esc(r.e.sheet)}) – ${r.from === r.to ? fmtD(r.from) : `${fmtD(r.from)} إلى ${fmtD(r.to)}`} – ${n <= 1 ? '<b class="urgent">آخر يوم للإثبات اليوم</b>' : `باقي ${n} أيام عمل (لين ${dk})`}</li>`;
  }).join('');
  return `<div class="ppalert"><div class="pphead">⚠ عندك ${people} ${people === 1 ? 'موظف' : 'موظفين'} بانتظار الإثبات (Pending Proof). إذا ما انضاف رقم سهل قبل الموعد تتحول Unexcused.</div><ul>${items}</ul></div>`;
}
function detailsTableHtml(sheets) {
  const f = stFilter();
  let runs = recRuns(monthRecs(sheets));
  if (f.size) runs = runs.filter((r) => f.has(r.st) || (r.auto && f.has('AUTO')));
  runs.sort((a, b) => a.from.localeCompare(b.from) || a.e.nameAr.localeCompare(b.e.nameAr, 'ar'));
  const rows = runs.map((r) => { const si = statusInfo(r.st); return `<tr><td>${esc(r.e.nameAr)}</td><td>${esc(r.e.sheet)}</td><td>${esc(jobRole(r.e))}</td>
    <td>${r.from === r.to ? fmtD(r.from) : `${fmtD(r.from)} → ${fmtD(r.to)}`}</td><td>${datesBetween(r.from, r.to).length}</td>
    <td><span class="stchip" style="background:${si.color};color:${si.fg}">${esc(r.st)}</span></td><td>${esc(detailText(r))}</td></tr>`; }).join('');
  return `<div class="details"><h3>تفاصيل الحالات المسجلة في الشهر</h3>${legend()}
    <div class="gridwrap"><table class="dt"><thead><tr><th>الموظف</th><th>القسم</th><th>Role</th><th>التاريخ</th><th>الأيام</th><th>الحالة</th><th>التفاصيل</th></tr></thead>
    <tbody>${rows || `<tr><td colspan="7" class="muted">${f.size ? 'ما فيه حالات بالفلتر المختار.' : 'ما فيه حالات مسجلة غير Active في هذا الشهر.'}</td></tr>`}</tbody></table></div></div>`;
}

// ---------------- شاشة الشهر ----------------
const DAY_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function renderMonth(v) {
  const dates = monthDates(S.month);
  const sheets = S.section ? [S.section] : sectionKeys();
  // عمود الشفت قبل أول يوم بالشهر وقبل بداية كل فترة جديدة (نفس الملف)، وعمود رمضان
  const cols = shiftCols(dates);
  const head = cols.map((c) => c.shift ? `<th class="shift${c.shift.ramadan ? ' ram' : ''}">${c.shift.ramadan ? 'شفت' : 'الشفت'}<br>${esc(c.shift.name)}</th>`
    : `<th class="${holidayName(c.date) ? 'hol' : isWeekend(c.date) ? 'wk' : ''}">${DAY_EN[dayOfWeek(c.date)]}<br>${+c.date.slice(8)}</th>`).join('');
  const balHead = `<th class="balh" title="رصيد إجازات ${esc(String(S.leave.year || LEAVE_YEAR))}: المتبقي (والمحجوز بانتظار الإثبات)">الرصيد</th>`;
  let body = '', shown = 0;
  const fOn = stFilter().size > 0;
  for (const sh of sheets) {
    const list = fOn ? empsOf(sh).filter((e) => dates.some((k) => effHits(effOf(e, k)))) : empsOf(sh);
    if (fOn && !list.length) continue;
    shown += list.length;
    body += sectionHeaderHtml(sh, cols.length + 3);
    for (const e of list) {
      body += `<tr class="${rowCls(e)}"><td class="name${teamTargets(e).length ? ' tm' : ''}" data-emp="${esc(e.email)}"${teamTargets(e).length ? ` title="الفريق: ${esc(e.team)}، اضغط لتغييره"` : ''}>${esc(e.nameAr)}${e.team === 'ALL' && TEAM_ALL_GROUPS.includes(e.group || e.sheet) ? ' <span class="allb">ALL</span>' : ''}</td><td class="jrole">${esc(jobRole(e))}</td>`;
      if (showsBalance(e)) { const b = balanceOf(e); body += `<td class="${balanceCls(b)}" data-bal="${esc(e.email)}">${esc(balanceText(b))}</td>`; } else body += '<td class="bal none"></td>';
      for (const c of cols) {
        if (c.shift) body += `<td class="shift${c.shift.ramadan ? ' ram' : ''}${isFlex(e) ? ' flex' : canEditEmp(e) && shiftOpen(c.shift) ? ' can' : canRequest(e) ? ' rq' : ''}" ${!isFlex(e) && !(canEditEmp(e) && shiftOpen(c.shift)) && canRequest(e) ? 'title="الشفت مقفل: اضغط لطلب تغيير"' : ''} data-emp="${esc(e.email)}" data-period="${c.shift.key}" ${isFlex(e) ? `title="${c.shift.ramadan ? 'دوام مرن في رمضان: يبدأ بين 9:30 و 11:30 وينتهي بين 15:30 و 17:30' : 'دوام مرن: يبدأ بين 7:30 و 9:30 وينتهي بين 15:30 و 17:30'}"` : ''}>${esc(isFlex(e) ? 'مرن' : e.shifts?.[c.shift.key] || '')}</td>`;
        else body += cellHtml(e, c.date);
      }
      body += '</tr>';
    }
  }
  v.innerHTML = `${pendingAlertHtml(sheets)}${coverageAlertHtml(sheets)}<div class="bar"><select id="mSel">${monthOptions()}</select><select id="sSel">${sectionOptions()}</select>
    <span class="sp"></span>${legend()}</div>
    <div class="gridwrap"><table class="grid"><thead><tr><th class="name">الاسم</th><th class="jrole">Role</th>${balHead}${head}</tr></thead><tbody>${body}</tbody></table></div>
    ${fOn && !shown ? '<p class="muted" style="padding:12px">ما فيه أحد عنده الحالة المختارة في هذا الشهر.</p>' : ''}
    ${detailsTableHtml(sheets)}`;
  v.querySelectorAll('.legend .lg').forEach((b) => (b.onclick = () => { const f = stFilter(), k = b.dataset.st; f.has(k) ? f.delete(k) : f.add(k); render(); }));
  v.querySelectorAll('.legend .lgclear').forEach((b) => (b.onclick = () => { stFilter().clear(); render(); }));
  $('mSel').onchange = (ev) => { S.month = ev.target.value; subscribeMonth(); };
  $('sSel').onchange = (ev) => { S.section = ev.target.value; render(); };
  v.querySelectorAll('td.cell.can').forEach((td) => (td.onclick = () => openStatusDialog(td.dataset.emp, td.dataset.date)));
  v.querySelectorAll('td.cell.rq').forEach((td) => (td.onclick = () => openStatusDialog(td.dataset.emp, td.dataset.date, true)));
  v.querySelectorAll('td.cell.asg').forEach((td) => (td.onclick = () => openAssignDialog(td.dataset.emp, td.dataset.ev)));
  v.querySelectorAll('td.cell.asgrq').forEach((td) => (td.onclick = () => openAssignDialog(td.dataset.emp, td.dataset.ev, true)));
  v.querySelectorAll('td.shift.can').forEach((td) => (td.onclick = () => openShiftDialog(td.dataset.emp, td.dataset.period)));
  v.querySelectorAll('td.shift.rq').forEach((td) => (td.onclick = () => openShiftDialog(td.dataset.emp, td.dataset.period, true)));
  v.querySelectorAll('td[data-bal]').forEach((td) => (td.onclick = () => openBalanceDialog(td.dataset.bal)));
  v.querySelectorAll('td.name.tm').forEach((td) => (td.onclick = () => openTeamDialog(td.dataset.emp)));
}

// ---------------- الكتابة مع السجل ----------------
const REC_FIELDS = ['status', 'sahl', 'sahlDate', 'leaveNote', 'sub', 'fromTime', 'toTime', 'reason', 'taskRequest', 'proofDeadline'];
function snapshotOf(rec) {
  if (!rec) return null;
  const o = {};
  for (const f of REC_FIELDS) if (rec[f] != null && rec[f] !== '') o[f] = f === 'proofDeadline' && rec[f].toDate ? rec[f].toDate().toISOString() : rec[f];
  return o;
}
function addLog(batch, { kind, path, group = '', empId = '', date = '', keys = [], before = null, after = null, note = '' }) {
  const ref = doc(collection(db, 'logs'));
  batch.set(ref, { kind, path, group, empId, date, keys, before, after, note, by: S.me, at: serverTimestamp() });
  return ref.id;
}
// إنشاء مستندات (قسم/شهر) على دفعات صغيرة: قواعد Firestore تسمح بـ 20 قراءة تحقق لكل دفعة
const CHUNK = 5;
async function inChunks(items, build, size = CHUNK) {
  for (let i = 0; i < items.length; i += size) {
    const batch = writeBatch(db);
    for (const it of items.slice(i, i + size)) await build(batch, it);
    await batch.commit();
  }
}
// قراءة خانة يوم من مستند القسم (لو مو محمّلة)
async function getRec(empId, k) {
  const id = `${empId}_${k}`;
  if (S.recs.has(id)) return S.recs.get(id);
  const emp = S.employees.get(empId); if (!emp) return null;
  const did = `${emp.sheet}_${k.slice(0, 7)}`;
  const d = S.attDocs?.get(did) || (await getDoc(doc(db, 'att', did)).then((x) => x.exists() ? x.data() : null).catch(() => null));
  const cell = d?.c?.[`${empId}|${k}`];
  return cell ? { ...cell, empId, date: k, sheet: emp.sheet } : null;
}
async function prevWorkdayRec(empId, k) {
  const hs = holidaySet(); let p = addDays(k, -1), guard = 0;
  while (!isWorkday(p, hs) && guard++ < 20) p = addDays(p, -1);
  return getRec(empId, p);
}
// كتابة خانات في مستند القسم: كل دفعة شهر واحد وحد أقصى 7 خانات + سطر واحد في السجل
// خانة وحدة بكل كتابة: قواعد Firestore لها حد بحجم الفحص لكل طلب
const CELLS_PER_WRITE = 1;
async function writeCells(sheet, entries, note, reqId = '') {
  const byMonth = new Map();
  for (const en of entries) { const m = en.date.slice(0, 7); byMonth.set(m, [...(byMonth.get(m) || []), en]); }
  for (const [month, list] of byMonth) {
    for (let i = 0; i < list.length; i += CELLS_PER_WRITE) {
      const part = list.slice(i, i + CELLS_PER_WRITE), batch = writeBatch(db);
      const keys = part.map((en) => `${en.email}|${en.date}`);
      const emails = [...new Set(part.map((en) => en.email))];
      const before = {}, after = {};
      part.forEach((en, j) => { before[keys[j]] = snapshotOf(en.before); after[keys[j]] = snapshotOf(en.cell); });
      const lastLogId = addLog(batch, { kind: 'attendance', path: `att/${sheet}_${month}`, group: sheet, empId: emails.length === 1 ? emails[0] : '', date: part[0].date, keys, before, after, note });
      const args = [];
      part.forEach((en, j) => args.push(new FieldPath('c', keys[j]), en.cell));
      args.push('cells', keys, 'updatedBy', S.me, 'updatedAt', serverTimestamp(), 'lastLogId', lastLogId);
      if (reqId) args.push('req', reqId);
      batch.update(doc(db, 'att', `${sheet}_${month}`), ...args);
      await batch.commit();
    }
  }
}

async function buildCell(emp, dates, status, f) {
  const hs = holidaySet();
  let deadline = null;
  if (status === 'Pending Proof') {
    // المهلة تبدأ من أول يوم غياب: إذا اليوم اللي قبله Pending Proof نكمل على نفس المهلة
    const prev = await prevWorkdayRec(emp.email, dates[0]);
    deadline = prev?.status === 'Pending Proof' && prev.proofDeadline ? prev.proofDeadline
      : Timestamp.fromDate(endOfDayRiyadh(proofDeadlineKey(dates[0], hs)));
  }
  const cell = { status };
  if (['Vacation', 'Sick Leave'].includes(status)) {
    Object.assign(cell, { sahl: f.sahl.trim(), sahlDate: f.sahlDate });
    if ((f.leaveNote || '').trim()) cell.leaveNote = f.leaveNote.trim();
  }
  if (status === 'Excuse') Object.assign(cell, { fromTime: f.fromTime, toTime: f.toTime, reason: f.reason.trim() });
  if (status === 'Task') Object.assign(cell, { fromTime: f.fromTime, toTime: f.toTime, taskRequest: f.taskRequest.trim() });
  if (status === 'Pending Proof') cell.proofDeadline = deadline;
  if (SUB_ST.includes(status) && f.sub && S.employees.has(f.sub)) cell.sub = f.sub;
  return cell;
}
async function saveStatus(emp, dates, status, f, note = '') {
  const cell = await buildCell(emp, dates, status, f);
  const entries = [];
  for (const k of dates) entries.push({ email: emp.email, date: k, cell, before: await getRec(emp.email, k) });
  await writeCells(emp.sheet, entries, note || (dates.length > 1 ? `من ${dates[0]} إلى ${dates[dates.length - 1]}` : ''));
}

// طلب تعديل يوم مقفل: مستند في reqs + سطر في السجل، والإدارة توافق أو ترفض
async function createRequest(emp, dates, status, f, lateReason) {
  const cell = await buildCell(emp, dates, status, f);
  const ref = doc(collection(db, 'reqs')), batch = writeBatch(db);
  const cells = Object.fromEntries(dates.map((d) => [d, cell]));
  const lastLogId = addLog(batch, { kind: 'request', path: `reqs/${ref.id}`, group: emp.group, empId: emp.email, date: dates[0], keys: [], before: null, after: { status, dates: dates.join(',') }, note: `طلب تعديل بعد الإقفال: ${lateReason}` });
  batch.set(ref, { group: emp.group, empId: emp.email, dates, cells, status, lateReason, state: 'pending', by: S.me, at: serverTimestamp(), updatedBy: S.me, updatedAt: serverTimestamp(), lastLogId });
  await batch.commit();
}

// ---------------- نافذة تعديل الحالة ----------------
async function openStatusDialog(empId, k, asReq = false) {
  const emp = S.employees.get(empId), rec = await getRec(empId, k), eff = effective(rec);
  const dlg = $('dlg'), form = $('dlgForm'); delete form.dataset.covOk;
  const cur = rec?.status || 'Active';
  const opts = STATUSES.filter((s) => (s.needs !== 'admin' || isAdmin()) && !(asReq && s.key === 'Unexcused') && (!offStatuses().includes(s.key) || isAdmin() || s.key === cur))
    .map((s) => `<option value="${s.key}" ${cur === s.key ? 'selected' : ''}>${s.key} – ${s.ar}${offStatuses().includes(s.key) ? ' (موقفة)' : ''}</option>`).join('');
  form.innerHTML = `<h3>${esc(emp.nameAr)}</h3><div class="muted">${DAY_AR[dayOfWeek(k)]} ${k}${eff?.auto ? ' – <b style="color:#b91c1c">تحوّلت Unexcused (انتهت المهلة)</b>' : ''}</div>
    ${rec?.status === 'Pending Proof' && rec.proofDeadline ? `<div class="muted">آخر موعد للإثبات: ${rec.proofDeadline.toDate().toLocaleDateString('ar-SA-u-ca-gregory')}</div>` : ''}
    ${asReq ? '<div class="reqnote">اليوم هذا مقفل. التعديل يروح طلب للإدارة، وينطبق إذا وافقوا.</div>' : ''}
    <label>الحالة<select name="status">${opts}</select></label>
    <div data-f="sahl">
      <label>رقم الإجازة في «سهل» (إجباري)<input name="sahl" inputmode="numeric" pattern="[0-9]{4,10}" maxlength="10" value="${esc(rec?.sahl || '')}"></label>
      <label>تاريخ التقديم في «سهل» (إجباري)<input type="date" name="sahlDate" value="${esc(rec?.sahlDate || '')}"></label>
      <label>ملاحظات (اختياري، 140 حرف)<input name="leaveNote" maxlength="140" value="${esc(rec?.leaveNote || '')}"></label>
    </div>
    <label data-f="sub">الموظف البديل وقت الإجازة<select name="sub"><option value="">— اختر —</option>${covMembers(emp.sheet).filter((x) => x.email !== emp.email).sort((a, b) => a.nameAr.localeCompare(b.nameAr, 'ar')).map((x) => `<option value="${esc(x.email)}" ${rec?.sub === x.email ? 'selected' : ''}>${esc(x.nameAr)}</option>`).join('')}</select></label>
    <div class="row" data-f="time"><label>من<input type="time" name="fromTime" value="${esc(rec?.fromTime || '')}"></label><label>إلى<input type="time" name="toTime" value="${esc(rec?.toTime || '')}"></label></div>
    <label data-f="reason">السبب (إجباري، 200 حرف)<input name="reason" maxlength="200" value="${esc(rec?.reason || '')}"></label>
    <label data-f="task">نوع التاسك (إجباري، 200 حرف)<input name="taskRequest" maxlength="200" value="${esc(rec?.taskRequest || '')}"></label>
    <label>تطبيق لين تاريخ (اختياري)<input type="date" name="to" min="${k}"></label>
    ${asReq ? '<label>سبب التعديل المتأخر (إجباري، 200 حرف)<input name="lateReason" maxlength="200"></label>' : ''}
    <div class="err" id="dlgErr"></div><div class="covwarn" id="dlgWarn" hidden></div>
    <div class="row"><button value="cancel" formnovalidate>إلغاء</button><button id="dlgSave" class="primary" value="save">${asReq ? 'إرسال طلب تعديل' : 'حفظ'}</button></div>`;
  const sync = () => {
    const st = form.status.value, need = statusInfo(st).needs;
    form.querySelector('[data-f=sahl]').hidden = need !== 'sahl';
    form.querySelector('[data-f=time]').hidden = !['excuse', 'task'].includes(need);
    form.querySelector('[data-f=reason]').hidden = need !== 'excuse';
    form.querySelector('[data-f=task]').hidden = need !== 'task';
    form.querySelector('[data-f=sub]').hidden = !SUB_ST.includes(st);
  };
  form.status.onchange = sync; sync();
  // رقم سهل: أرقام بس (يحوّل الأرقام العربية) وما يتعدى 10
  form.sahl.oninput = () => {
    const v = form.sahl.value.replace(/[\u0660-\u0669]/g, (c) => String(c.charCodeAt(0) - 0x660)).replace(/[\u06F0-\u06F9]/g, (c) => String(c.charCodeAt(0) - 0x6F0)).replace(/[^0-9]/g, '').slice(0, 10);
    if (v !== form.sahl.value) form.sahl.value = v;
  };
  $('dlgSave').onclick = async (ev) => {
    ev.preventDefault();
    const st = form.status.value;
    const f = { sahl: form.sahl.value, sahlDate: form.sahlDate.value, leaveNote: form.leaveNote.value, fromTime: form.fromTime.value, toTime: form.toTime.value, reason: form.reason.value, taskRequest: form.taskRequest.value, sub: form.sub.value };
    const errs = validate(st, f, isAdmin());
    const to = form.to.value;
    let dates = [k];
    if (to && to > k) dates = datesBetween(k, to).filter((d) => isWorkday(d, holidaySet()));
    if (!isAdmin() && dates.some((d) => d > openUntil())) errs.push(`جدول الفترة الجاية ما فتح للحين. تقدر تعدل لين ${openUntil()}.`);
    if (!asReq && dates.some((d) => closedFor(d) && !autoCloseAllows(rec, st))) errs.push(`الفترة هذي انقفلت (بداية ثالث يوم عمل من الفترة الجديدة). ${canRequest(emp) ? 'افتح اليوم المقفل وأرسل طلب تعديل.' : 'التعديل عند الأدمن.'}`);
    if (dates.length > 200) errs.push('المدة طويلة، قسّمها.');
    if (asReq) {
      const lr = form.lateReason.value.trim();
      if (lr.length < 3) errs.push('اكتب سبب التعديل المتأخر.');
      if (dates.length > 31) errs.push('الطلب الواحد لين 31 يوم عمل، قسّمه.');
      if (errs.length) { $('dlgErr').innerHTML = errs.map(esc).join('<br>'); return; }
      $('dlgSave').disabled = true;
      try { await createRequest(emp, dates, st, f, lr); dlg.close(); toast('انرسل الطلب للإدارة. تشوف حالته في تبويب «طلبات التعديل».', 6000); }
      catch (e) { $('dlgErr').textContent = friendlyError(e); $('dlgSave').disabled = false; }
      return;
    }
    if (!isAdmin() && offStatuses().includes(st)) errs.push(`حالة ${st} موقفة حالياً من الأدمن، اختر حالة ثانية.`);
    if (errs.length) { $('dlgErr').innerHTML = errs.map(esc).join('<br>'); return; }
    $('dlgErr').textContent = '';
    $('dlgSave').disabled = true;
    // تحذير حد الغياب: يطلع مرة، والضغطة الثانية تحفظ
    const sig = `${st}|${dates.join(',')}|${f.sub}`;
    if (form.dataset.covOk !== sig) {
      const ws = await coverageWarnings(emp, dates, st).catch(() => []);
      const rs = await leaveRuleWarnings(emp, dates, st).catch(() => []);
      const noSub = st === 'Vacation' && !f.sub;
      if (ws.length || rs.length || noSub) {
        const w = $('dlgWarn'); w.hidden = false;
        const list = (xs, fn) => `<ul>${xs.slice(0, 6).map((i) => `<li>${fn(i)}</li>`).join('')}${xs.length > 6 ? `<li>و ${xs.length - 6} ثانية</li>` : ''}</ul>`;
        w.innerHTML = (ws.length ? `<b>⚠ تحذير: الغياب يتعدّى الحد</b>${list(ws, covLine)}` : '')
          + (rs.length ? `<b>⚠ تحذير: قيود جدولة الإجازات</b>${list(rs, ruleLine)}` : '')
          + (noSub ? '<b>⚠ ما اخترت الموظف البديل.</b><br>' : '')
          + 'تقدر تحفظ عادي، اضغط «حفظ رغم التحذير».';
        form.dataset.covOk = sig; $('dlgSave').textContent = 'حفظ رغم التحذير'; $('dlgSave').disabled = false; return;
      }
    }
    try { await saveStatus(emp, dates, st, f); dlg.close(); toast('انحفظ'); if (S.view === 'pending') subscribePending(); }
    catch (e) { $('dlgErr').textContent = friendlyError(e); $('dlgSave').disabled = false; }
  };
  dlg.showModal();
}

// طلب تغيير شفت بعد قفل الفترة: نفس مسار طلب تعديل الحالة (المشرف/رئيس القسم يطلب بسبب، والإدارة توافق أو ترفض)
async function createShiftRequest(emp, p, before, shift, lateReason) {
  const ref = doc(collection(db, 'reqs')), batch = writeBatch(db);
  const lastLogId = addLog(batch, { kind: 'request', path: `reqs/${ref.id}`, group: emp.group, empId: emp.email, date: p.from, keys: [], before: { shift: before }, after: { shift, period: p.key }, note: `طلب تغيير شفت بعد القفل (${p.name}): ${lateReason}` });
  batch.set(ref, { kind: 'shift', group: emp.group, empId: emp.email, period: p.key, shift, before, lateReason, state: 'pending', by: S.me, at: serverTimestamp(), updatedBy: S.me, updatedAt: serverTimestamp(), lastLogId });
  await batch.commit();
}
async function openShiftDialog(empId, periodKey, asReq = false) {
  const emp = S.employees.get(empId), p = anyPeriod(periodKey); if (!emp || !p) return;
  const form = $('dlgForm'), cur = emp.shifts?.[periodKey] || '', list = p.ramadan ? ramadanShifts() : regShifts();
  form.innerHTML = `<h3>شفت ${esc(emp.nameAr)}</h3><div class="muted">فترة ${esc(p.name)}: ${p.from} إلى ${p.to}</div>
    ${asReq ? `<div class="reqnote">شفت هالفترة مقفل. التغيير يروح طلب للإدارة، وينطبق إذا وافقوا.${cur ? ` الشفت الحالي: <b>${esc(cur)}</b>` : ''}</div>` : ''}
    ${p.ramadan ? `<p class="muted">شفت رمضان يمشي على كل أيام رمضان، وبعده يرجع شفت الفترة.</p>${list.length ? '' : '<p class="reqnote">الأدمن ما حدد شفتات رمضان للحين.</p>'}` : ''}
    <label>الشفت<select name="shift"><option value=""></option>${[...new Set([...list, ...(cur && !list.includes(cur) ? [cur] : [])])].map((s) => `<option ${s === cur ? 'selected' : ''}>${esc(s)}</option>`).join('')}</select></label>
    ${asReq ? '<label>سبب التغيير بعد القفل (إجباري، 200 حرف)<input name="lateReason" maxlength="200"></label>' : ''}
    <div class="err" id="dlgErr"></div><div class="row"><button value="cancel">إلغاء</button><button id="dlgSave" class="primary">${asReq ? 'إرسال طلب تغيير' : 'حفظ'}</button></div>`;
  $('dlgSave').onclick = async (ev) => {
    ev.preventDefault();
    const val = form.shift.value;
    if (asReq) {
      const lr = form.lateReason.value.trim();
      const errs = [];
      if (val === cur) errs.push('اختر شفت غير الحالي.');
      if (lr.length < 3) errs.push('اكتب سبب التغيير بعد القفل.');
      if (errs.length) { $('dlgErr').innerHTML = errs.map(esc).join('<br>'); return; }
      $('dlgSave').disabled = true;
      try { await createShiftRequest(emp, p, cur, val, lr); $('dlg').close(); toast('انرسل الطلب للإدارة. تشوف حالته في تبويب «طلبات التعديل».', 6000); }
      catch (e) { $('dlgErr').textContent = friendlyError(e); $('dlgSave').disabled = false; }
      return;
    }
    const batch = writeBatch(db);
    const key = `${empId}|${periodKey}`;
    const lastLogId = addLog(batch, { kind: 'shift', path: `shifts/${emp.sheet}`, group: emp.sheet, empId, date: p.from, keys: [key], before: { shift: cur }, after: { shift: val }, note: `فترة ${p.name}` });
    batch.update(doc(db, 'shifts', emp.sheet), new FieldPath('s', key), val, 'cells', [key], 'updatedBy', S.me, 'updatedAt', serverTimestamp(), 'lastLogId', lastLogId);
    try { await batch.commit(); $('dlg').close(); toast('انحفظ'); } catch (e) { $('dlgErr').textContent = friendlyError(e); }
  };
  $('dlg').showModal();
}
// الإدارة تطبّق طلب شفت وافقت عليه
async function applyShiftReq(r, emp, note) {
  const batch = writeBatch(db), key = `${r.empId}|${r.period}`, p = anyPeriod(r.period);
  const lastLogId = addLog(batch, { kind: 'shift', path: `shifts/${emp.sheet}`, group: emp.sheet, empId: r.empId, date: p?.from || '', keys: [key], before: { shift: emp.shifts?.[r.period] || '' }, after: { shift: r.shift }, note });
  batch.update(doc(db, 'shifts', emp.sheet), new FieldPath('s', key), r.shift, 'cells', [key], 'req', r.id, 'updatedBy', S.me, 'updatedAt', serverTimestamp(), 'lastLogId', lastLogId);
  await batch.commit();
}

// ---------------- تكليف العطل (برقم يوم العيد) ----------------
// القائد والمشرف ورئيس القسم يكلفون من قبل العطلة بأسبوعين لين قبلها بثلاثة أيام. بعدها المشرف ورئيس القسم يرسلون طلب
async function writeAssign(emp, key, val, before, note, reqId = '') {
  const batch = writeBatch(db), [, evId, n] = key.split('|'), ev = calEvents().find((x) => x.id === evId);
  const lastLogId = addLog(batch, { kind: 'assign', path: `assign/${emp.sheet}`, group: emp.sheet, empId: emp.email, date: ev ? addDays(ev.from, +n - 1) : '', keys: [], before: { assigned: before }, after: { assigned: val }, note });
  const extra = reqId ? ['req', reqId] : [];
  batch.update(doc(db, 'assign', emp.sheet), new FieldPath('a', key), val, 'cells', [key], ...extra, 'updatedBy', S.me, 'updatedAt', serverTimestamp(), 'lastLogId', lastLogId);
  await batch.commit();
}
async function openAssignDialog(empId, evId, asReq = false) {
  const emp = S.employees.get(empId), ev = calEvents().find((x) => x.id === evId); if (!emp || !ev) return;
  const cur = S.assignDocs.get(emp.sheet) || {}, days = datesBetween(ev.from, ev.to), w = assignWin(evId);
  const form = $('dlgForm'), list = eidShifts(), flex = isFlex(emp), pick = !flex && list.length > 0;
  const curOf = (n) => asgVal(cur[assignKey(empId, evId, n)]);
  const shSel = (n) => { const sv = typeof curOf(n) === 'string' ? curOf(n) : ''; return `<select data-sh="${n}" aria-label="شفت اليوم ${n}"><option value="">الشفت</option>${[...new Set([...list, ...(sv && !list.includes(sv) ? [sv] : [])])].map((x) => `<option ${x === sv ? 'selected' : ''}>${esc(x)}</option>`).join('')}</select>`; };
  form.innerHTML = `<h3>تكليف ${esc(emp.nameAr)}</h3><div class="muted">${esc(ev.name)}${ev.expected ? ' (متوقع)' : ''}: ${ev.from} إلى ${ev.to}</div>
    <p class="muted">اختر أيام العيد اللي يداوم فيها. التكليف مربوط برقم اليوم، فلو تقدّمت العطلة أو تأخرت بعد الرؤية يمشي معها. الباقين عطلة رسمية.</p>
    ${asReq ? `<div class="reqnote">التكليف انقفل ${w ? `(${w.lock})` : ''}. التغيير يروح طلب للإدارة، وينطبق إذا وافقوا.</div>` : ''}
    ${flex ? '<p class="muted">دوامه مرن، فما يحتاج تختار له شفت.</p>' : pick ? '<p class="muted">اختر شفت لكل يوم يداوم فيه.</p>' : '<p class="reqnote">الأدمن ما حدد شفتات الأعياد للحين، فالتكليف ينحفظ بدون شفت.</p>'}
    <div class="asgdays">${days.map((k, i) => `<div class="asgday"><label><input type="checkbox" data-n="${i + 1}" ${asgOn(curOf(i + 1)) ? 'checked' : ''}> اليوم ${i + 1}: ${DAY_AR[dayOfWeek(k)]} ${k}</label>${pick ? shSel(i + 1) : ''}</div>`).join('')}</div>
    ${asReq ? '<label>سبب التغيير بعد القفل (إجباري، 200 حرف)<input name="lateReason" maxlength="200"></label>' : ''}
    <div class="err" id="dlgErr"></div><div class="row"><button value="cancel">إلغاء</button><button id="dlgSave" class="primary">${asReq ? 'إرسال طلب' : 'حفظ'}</button></div>`;
  form.querySelectorAll('[data-sh]').forEach((sel) => (sel.onchange = () => { if (sel.value) form.querySelector(`[data-n="${sel.dataset.sh}"]`).checked = true; }));
  $('dlgSave').onclick = async (ev2) => {
    ev2.preventDefault();
    const rows = [...form.querySelectorAll('[data-n]')].map((c) => {
      const n = c.dataset.n, before = curOf(n), sh = form.querySelector(`[data-sh="${n}"]`)?.value || '';
      return { n, before, miss: c.checked && pick && !sh, val: !c.checked ? false : sh || (typeof before === 'string' ? before : true) };
    });
    if (rows.some((r) => r.miss)) { $('dlgErr').textContent = 'اختر الشفت لكل يوم مكلّف.'; return; }
    const changes = rows.filter((c) => c.val !== c.before);
    if (!changes.length) { $('dlg').close(); return; }
    $('dlgSave').disabled = true;
    try {
      if (asReq) {
        const lr = form.lateReason.value.trim();
        if (lr.length < 3) { $('dlgErr').textContent = 'اكتب سبب التغيير بعد القفل.'; $('dlgSave').disabled = false; return; }
        const ref = doc(collection(db, 'reqs')), batch = writeBatch(db);
        const assign = Object.fromEntries(changes.map((c) => [c.n, c.val])), before = Object.fromEntries(changes.map((c) => [c.n, c.before]));
        const lastLogId = addLog(batch, { kind: 'request', path: `reqs/${ref.id}`, group: emp.group, empId, date: ev.from, keys: [], before, after: assign, note: `طلب تعديل تكليف ${ev.name} بعد القفل: ${lr}` });
        batch.set(ref, { kind: 'assign', group: emp.group, empId, event: evId, assign, before, lateReason: lr, state: 'pending', by: S.me, at: serverTimestamp(), updatedBy: S.me, updatedAt: serverTimestamp(), lastLogId });
        await batch.commit(); $('dlg').close(); toast('انرسل الطلب للإدارة. تشوف حالته في تبويب «طلبات التعديل».', 6000);
        return;
      }
      for (const c of changes) await writeAssign(emp, assignKey(empId, evId, c.n), c.val, c.before, `${ev.name} – اليوم ${c.n}`);
      $('dlg').close(); toast('انحفظ التكليف');
    } catch (e) { $('dlgErr').textContent = friendlyError(e); $('dlgSave').disabled = false; }
  };
  $('dlg').showModal();
}
const assignReqText = (r) => {
  const ev = calEvents().find((x) => x.id === r.event);
  return `تكليف ${ev?.name || r.event}: ` + Object.entries(r.assign || {}).sort((a, b) => a[0] - b[0]).map(([n, v]) => `اليوم ${n} ${asgOn(v) ? `تكليف${typeof v === 'string' ? ' ' + v : ''}` : 'عطلة'}`).join('، ');
};

// ---------------- شاشة اليوم ----------------
function renderDay(v) {
  const k = S.day, hs = holidaySet(), p = periodFor(k, S.calendar.periods);
  let counts = {}, rows = '';
  for (const sh of sectionKeys()) {
    const emps = empsOf(sh); if (!emps.length) continue;
    rows += `<tr class="sec"><th colspan="4" style="background:var(--navy);color:#fff">${esc(sh)} ${S.sections[sh]?.title ? '– ' + esc(S.sections[sh].title) : ''}</th></tr>`;
    for (const e of emps) {
      const rec = S.recs.get(`${e.email}_${k}`), eff = effOf(e, k);
      if (eff) counts[eff.status] = (counts[eff.status] || 0) + 1;
      const si = eff && statusInfo(eff.status);
      const canRow = isWorkday(k, hs) && canCell(e, k, rec), rqRow = !canRow && canReqCell(e, k, rec);
      rows += `<tr class="${rowCls(e)}${canRow ? ' can' : ''}${rqRow ? ' rq' : ''}" ${canRow || rqRow ? `data-emp="${esc(e.email)}"` : ''} ${rqRow ? 'data-rq="1" title="مقفل: اضغط لطلب تعديل"' : ''}><td>${esc(e.nameAr)} <span class="role">${esc(e.role)}</span></td><td>${esc(shiftOf(e, p?.key, k))}</td>
        <td>${si ? `<span class="pill" style="background:${si.color};color:${si.fg}">${stLabel(eff.status)}${eff.status === 'Assigned' ? ' (تكليف)' : ''}${eff.auto ? ' (تلقائي)' : ''}</span>` : `<span class="muted">${holidayName(k) || 'عطلة نهاية الأسبوع'}</span>`}</td>
        <td class="muted">${esc([eff?.hol && holidayName(k), !eff?.hol && rec?.sahl && 'سهل ' + rec.sahl, rec?.fromTime && `${rec.fromTime}–${rec.toTime}`, rec?.reason, rec?.taskRequest].filter(Boolean).join(' · '))}</td></tr>`;
    }
  }
  const leaves = (counts['Vacation'] || 0) + (counts['Sick Leave'] || 0);
  v.innerHTML = `<div class="bar"><input type="date" id="dSel" value="${k}"><b>${DAY_AR[dayOfWeek(k)]}</b><span class="sp"></span><button id="dXls" class="primary">تحميل Excel</button></div>
    <div class="stats"><div>الإجازات<b>${leaves}</b></div><div>Pending Proof<b>${counts['Pending Proof'] || 0}</b></div><div>Unexcused<b>${counts['Unexcused'] || 0}</b></div><div>حاضر<b>${(counts['Active'] || 0) + (counts['Online'] || 0) + (counts['Assigned'] || 0)}</b></div>${counts['Assigned'] || counts['Holiday'] ? `<div>منهم تكليف<b>${counts['Assigned'] || 0}</b></div>` : ''}</div>
    <table class="list"><thead><tr><th>الاسم</th><th>الشفت</th><th>الحالة</th><th>تفاصيل</th></tr></thead><tbody>${rows}</tbody></table>`;
  $('dSel').onchange = (ev) => { S.day = ev.target.value; subscribeRange(S.day, S.day); };
  $('dXls').onclick = () => exportDay();
  v.querySelectorAll('tr[data-emp]').forEach((tr) => (tr.onclick = () => openStatusDialog(tr.dataset.emp, k, !!tr.dataset.rq)));
}

// تحميل تبويب «اليوم» Excel: نفس اللي يشوفه المستخدم في الشاشة (أقسامه بس)
async function exportDay() {
  if (!window.ExcelJS) return toast('مكتبة Excel ما تحملت، حدّث الصفحة');
  const k = S.day, p = periodFor(k, S.calendar.periods), wb = new ExcelJS.Workbook(); wb.views = [{ rightToLeft: true }];
  const ws = wb.addWorksheet('Day', { views: [{ rightToLeft: true, state: 'frozen', ySplit: 2 }] });
  ws.addRow(['التاريخ', k, DAY_AR[dayOfWeek(k)]]).font = { bold: true };
  ws.addRow(['Name', 'Name Eng', 'Email', 'Section', 'Team', 'Role', 'Shift', 'Status', 'Details']).font = { bold: true };
  for (const sh of sectionKeys()) for (const e of empsOf(sh)) {
    const rec = S.recs.get(`${e.email}_${k}`), eff = effOf(e, k);
    const det = [eff?.hol && holidayName(k), !eff?.hol && rec?.sahl && 'سهل ' + rec.sahl, rec?.fromTime && `${rec.fromTime}–${rec.toTime}`, rec?.reason, rec?.taskRequest].filter(Boolean).join(' · ');
    ws.addRow([e.nameAr, e.nameEn, e.email, e.sheet, e.team, jobRole(e) || e.role || '', shiftOf(e, p?.key, k), eff ? eff.status : (holidayName(k) || 'Weekend'), det]);
  }
  ws.columns.forEach((c, i) => (c.width = [26, 24, 28, 12, 14, 12, 16, 16, 30][i] || 14));
  const buf = await wb.xlsx.writeBuffer();
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([buf])); a.download = `Day_${k}.xlsx`; a.click();
}

// ---------------- تغطية الإجازات ----------------
// ---------------- التوزيع اليوم (بدل شيت All Data / Daily_View) ----------------
// كل موظفي كل الأقسام في يوم واحد مع الفريق والدور والشفت والحالة، يقرأ مباشرة من إدخال القادة
// الليدر والكو ليدر والمشرف ما يتوزع لهم طلبات: يطلعون أول كل فريق بحالتهم، وما ينحسبون في العدد
const NO_DIST_ROLES = ['Leader', 'Supervisor', 'Co-Leader'];
function noDist(e) {
  if (NO_DIST_ROLES.includes(jobRole(e)) || NO_DIST_ROLES.includes(String(e.role || '').trim())) return true;
  return Object.values(S.sections || {}).some((s) => (s.leads || []).includes(e.email) || (s.supervisors || []).includes(e.email));
}
function distRank(e) {
  const j = jobRole(e), r = String(e.role || '').trim();
  if (j === 'Supervisor' || r === 'Supervisor' || Object.values(S.sections || {}).some((s) => (s.supervisors || []).includes(e.email))) return 0;
  if (j === 'Leader' || r === 'Leader' || Object.values(S.sections || {}).some((s) => (s.leads || []).includes(e.email))) return 1;
  if (isCoLead(e)) return 2;
  return 3;
}
// صفحة التوزيع: بس التصرفات العقارية والتصرفات اللاحقة وضبط الجودة (الدعم والأداء وCI وQA ما يطلعون)
const DIST_SECTIONS = ['DT - MR', 'CR', 'MG - SR', 'QC'];
const distSectionKeys = () => sectionKeys().filter((k) => DIST_SECTIONS.includes(k));
function distRows() {
  const F = S.dist, k = F.day, p = periodFor(k, S.calendar.periods), q = F.q.trim().toLowerCase(), out = [];
  for (const sh of distSectionKeys()) {
    const list = empsOf(sh), teamAt = {};
    list.forEach((e, i) => { if (!(e.team in teamAt)) teamAt[e.team] = i; });
    const sorted = list.map((e, i) => ({ e, i })).sort((a, b) => (teamAt[a.e.team] - teamAt[b.e.team]) || (distRank(a.e) - distRank(b.e)) || (a.i - b.i)).map((x) => x.e);
    for (const e of sorted) {
    const eff = effOf(e, k), st = eff ? eff.status : 'Off';
    if (F.statuses.length && !F.statuses.includes(st)) continue;
    if (F.section && e.sheet !== F.section) continue;
    if (F.team && e.team !== F.team) continue;
    if (F.role && e.role !== F.role) continue;
    if (q && ![e.nameAr, e.nameEn, e.email].some((x) => String(x || '').toLowerCase().includes(q))) continue;
    out.push({ e, st, auto: !!eff?.auto, shift: shiftOf(e, p?.key, k), lead: noDist(e) });
    }
  }
  return out;
}
// التوزيع يسحب الحضور مرة وحدة (لحظة الفتح أو زر تحديث) عشان القائمة ما تتغير وهم يوزعون
async function loadDist() {
  stopView(); S.recs = new Map(); S.dist.pulledAt = null; S.dist.loading = true; render();
  try {
    const m = S.dist.day.slice(0, 7);
    const snap = await getDocs(query(collection(db, 'att'), where('month', '==', m)));
    S.attDocs = new Map(snap.docs.map((d) => [d.id, d.data()]));
    S.recs = expandAtt([...S.attDocs.values()]); S.dist.pulledAt = new Date();
  } catch (e) { toast(friendlyError(e)); }
  S.dist.loading = false; if (S.view === 'dist') render();
}
function renderDist(v) {
  if (!seesAll()) { v.innerHTML = ''; return; }
  const F = S.dist, k = F.day, all = [...S.employees.values()].filter((e) => e.active !== false && DIST_SECTIONS.includes(e.sheet));
  const uniq = (f) => [...new Set(all.map(f).filter(Boolean))].sort();
  const opt = (vals, cur, label) => `<option value="">${label}</option>` + vals.map((x) => `<option ${x === cur ? 'selected' : ''}>${esc(x)}</option>`).join('');
  const rows = distRows();
  const work = rows.filter((r) => !r.lead), nLead = rows.length - work.length;
  const byShift = {}; work.forEach((r) => (byShift[r.shift || 'بدون شفت'] = (byShift[r.shift || 'بدون شفت'] || 0) + 1));
  v.innerHTML = `<div class="bar"><input type="date" id="tDay" value="${k}"><b>${DAY_AR[dayOfWeek(k)]}</b>${isWorkday(k, holidaySet()) ? '' : ` <span class="muted">${esc(holidayName(k) || 'عطلة نهاية الأسبوع')}</span>`}
      <select id="tSec">${opt(distSectionKeys(), F.section, 'كل الأقسام')}</select>
      <select id="tTeam">${opt(uniq((e) => e.team), F.team, 'كل الفرق')}</select>
      <select id="tRole">${opt(uniq((e) => e.role), F.role, 'كل الأدوار')}</select>
      <input id="tQ" placeholder="بحث بالاسم أو الإيميل" value="${esc(F.q)}"><span class="sp"></span>
      <span class="muted">${F.loading ? 'جاري السحب…' : F.pulledAt ? 'آخر سحب: ' + F.pulledAt.toLocaleTimeString('ar-SA-u-ca-gregory-nu-latn', { hour: '2-digit', minute: '2-digit' }) : ''}</span>
      <button id="tRef">تحديث</button><button id="tXls" class="primary">تحميل Excel</button></div>
    <div class="bar">الحالة: ${[...STATUSES, ...AUTO_STATUSES].map((s) => `<label style="display:inline-flex;gap:4px;align-items:center"><input type="checkbox" data-dst="${esc(s.key)}" ${F.statuses.includes(s.key) ? 'checked' : ''}>${esc(s.key)}</label>`).join(' ')}
      <button id="tActive">حاضر بس</button><button id="tAllSt">كل الحالات</button><span class="muted">يطلع هنا بس التصرفات العقارية والتصرفات اللاحقة وضبط الجودة. الليدر والكو ليدر والمشرف يطلعون أول كل فريق بحالتهم، وما ينحسبون في العدد لأنهم ما يتوزع لهم طلبات.</span></div>
    <div class="stats"><div>العدد<b>${work.length}</b></div>${nLead ? `<div>ليدر ومشرفين<b>${nLead}</b></div>` : ''}${Object.entries(byShift).sort().map(([sh, n]) => `<div>${esc(sh)}<b>${n}</b></div>`).join('')}</div>
    <table class="list"><thead><tr><th>الاسم</th><th>الإيميل</th><th>Name</th><th>القسم</th><th>الفريق</th><th>الدور</th><th>الشفت</th><th>الحالة</th></tr></thead><tbody>
    ${rows.map(({ e, st, auto, shift, lead }) => { const si = statusInfo(st); return `<tr class="${rowCls(e)}"><td>${esc(e.nameAr)}</td><td>${esc(e.email)}</td><td>${esc(e.nameEn)}</td><td>${esc(e.sheet)}</td><td>${esc(e.team)}</td><td>${esc(e.role)}${lead ? ' <span class="nodist">ما يتوزع له</span>' : ''}</td><td>${esc(shift)}</td>
      <td>${si ? `<span class="pill" style="background:${si.color};color:${si.fg}">${esc(stLabel(st))}${st === 'Assigned' ? ' (تكليف)' : ''}${auto ? ' (تلقائي)' : ''}</span>` : esc(st)}</td></tr>`; }).join('')}</tbody></table>`;
  $('tDay').onchange = (ev) => { F.day = ev.target.value; loadDist(); };
  $('tRef').onclick = () => loadDist();
  $('tSec').onchange = (ev) => { F.section = ev.target.value; render(); };
  $('tTeam').onchange = (ev) => { F.team = ev.target.value; render(); };
  $('tRole').onchange = (ev) => { F.role = ev.target.value; render(); };
  $('tQ').onchange = (ev) => { F.q = ev.target.value; render(); };
  v.querySelectorAll('[data-dst]').forEach((c) => (c.onchange = () => { F.statuses = [...v.querySelectorAll('[data-dst]:checked')].map((x) => x.dataset.dst); render(); }));
  $('tActive').onclick = () => { F.statuses = ['Active', 'Assigned']; render(); };
  $('tAllSt').onclick = () => { F.statuses = [...STATUSES, ...AUTO_STATUSES].map((s) => s.key); render(); };
  $('tXls').onclick = () => exportDist();
}
async function exportDist() {
  if (!seesAll()) return;
  if (!window.ExcelJS) return toast('مكتبة Excel ما تحملت، حدّث الصفحة');
  const rows = distRows(), wb = new ExcelJS.Workbook(); wb.views = [{ rightToLeft: true }];
  const ws = wb.addWorksheet('Daily_View', { views: [{ rightToLeft: true, state: 'frozen', ySplit: 2 }] });
  ws.addRow(['التاريخ', S.dist.day, 'وقت السحب', S.dist.pulledAt ? S.dist.pulledAt.toLocaleString('en-GB', { timeZone: 'Asia/Riyadh' }) : '']).font = { bold: true };
  ws.addRow(['Name', 'Email', 'Name Eng', 'Section', 'Team', 'Role', 'Shift on Date', 'Status on Date', 'Gets Requests']).font = { bold: true };
  rows.forEach(({ e, st, shift, lead }) => ws.addRow([e.nameAr, e.email, e.nameEn, e.sheet, e.team, e.role, shift, st, lead ? 'No' : 'Yes']));
  ws.columns.forEach((c, i) => (c.width = [26, 28, 24, 12, 14, 12, 16, 16][i] || 14));
  const buf = await wb.xlsx.writeBuffer();
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([buf])); a.download = `Daily_View_${S.dist.day}.xlsx`; a.click();
}

function renderCoverage(v) {
  const dates = monthDates(S.month), absent = ['Vacation', 'Sick Leave', 'Pending Proof', 'Unexcused'], hs = holidaySet();
  const head = dates.map((k) => `<th class="${holidayName(k) ? 'hol' : isWeekend(k) ? 'wk' : ''}">${+k.slice(8)}</th>`).join('');
  const total = Object.fromEntries(dates.map((k) => [k, 0]));
  const covCell = (list, k, lim, shown) => {
    const n = shown.filter((e) => absent.includes(effOf(e, k)?.status)).length;
    const pctAll = shown.length ? n / shown.length : 0;
    let bg = n === 0 ? '' : pctAll >= 0.25 ? '#fecaca' : pctAll >= 0.15 ? '#fed7aa' : '#fef3c7', cls = '', title = '';
    if (lim && isWorkday(k, hs) && list.length) {
      const pn = list.filter((e) => COV_ST.includes(effOf(e, k)?.status)).length, pp = (pn / list.length) * 100;
      if (pp > lim) { cls = 'over'; title = `الإجازات المخططة ${pn} من ${list.length} (${fmtPct(pp)}) والحد ${fmtPct(lim)}`; }
    }
    return { n, html: `<td class="${cls}" style="background:${bg}" ${title ? `title="${esc(title)}"` : ''}>${n || ''}</td>` };
  };
  let body = '';
  for (const sh of sectionKeys()) {
    const emps = empsOf(sh); if (!emps.length) continue;
    const mem = covMembers(sh), lim = covLimitSec(sh), g = mem[0]?.group || sh;
    body += `<tr><td class="name">${esc(sh)} <span class="role">${emps.length}</span>${lim ? ` <span class="covlim">حد ${fmtPct(lim)}</span>` : ''}</td>`;
    for (const k of dates) { const c = covCell(mem, k, lim, emps); total[k] += c.n; body += c.html; }
    body += '</tr>';
    for (const t of multiTeams(sh)) {
      const tEmps = emps.filter((e) => e.team === t); if (!tEmps.length) continue;
      const tm = mem.filter((e) => e.team === t), tl = covLimitTeam(`${g}|${t}`);
      body += `<tr class="covteam"><td class="name">↳ ${esc(t)} <span class="role">${tEmps.length}</span>${tl ? ` <span class="covlim">حد ${fmtPct(tl)}</span>` : ''}</td>`;
      for (const k of dates) body += covCell(tm, k, tl, tEmps).html;
      body += '</tr>';
    }
  }
  body += `<tr><td class="name"><b>الإجمالي</b></td>${dates.map((k) => `<td><b>${total[k] || ''}</b></td>`).join('')}</tr>`;
  v.innerHTML = `<div class="bar"><select id="mSel">${monthOptions()}</select><span class="muted">عدد الغائبين (إجازة، مرضية، بانتظار الإثبات، غير مبرر) لكل قسم في كل يوم. الخانة بإطار أحمر: الإجازات المخططة (Vacation و Pending Proof) تعدّت حد الغياب.</span></div>
    <div class="gridwrap"><table class="grid cov"><thead><tr><th class="name">القسم</th>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
  $('mSel').onchange = (ev) => { S.month = ev.target.value; subscribeRange(...monthEdges(S.month)); };
}

// ---------------- تبديل الشفتات (داشبورد بس) ----------------
// الموظف ما يكون بنفس الشفت شهرين متتاليين: الخانة تتلوّن إذا الشفت نفس الشهر اللي قبله
function renderRotation(v) {
  const periods = S.calendar.periods || [], t = todayRiyadh();
  const cur = periods.findIndex((p) => p.from <= t && t <= p.to);
  const rf = S.rotF || (S.rotF = { sec: '', rep: false });
  const sheets = sectionKeys().filter((sh) => !rf.sec || sh === rf.sec);
  let body = '', repPeople = 0, repNow = 0;
  const curKey = periods[cur]?.key, nextKey = periods[cur + 1]?.key;
  for (const sh of sheets) {
    const emps = empsOf(sh); if (!emps.length) continue;
    let rows = '';
    for (const e of emps) {
      // المرنين ما يطلعون هنا (شفتهم ثابت)، فرق الشفتات داخل الأقسام المرنة تطلع
      if (isFlex(e)) continue;
      const flex = false;
      let hasRep = false, cells = '';
      periods.forEach((p, i) => {
        const val = flex ? '' : e.shifts?.[p.key] || '', prev = i > 0 && !flex ? e.shifts?.[periods[i - 1].key] || '' : '';
        const rep = !!val && val === prev;
        if (rep) { hasRep = true; if (p.key === curKey || p.key === nextKey) repNow++; }
        cells += `<td class="${rep ? 'rep' : ''}${p.key === curKey ? ' now' : ''}" ${rep ? `title="نفس شفت ${esc(periods[i - 1].name)}"` : ''}>${flex ? (i === 0 ? '<span class="muted">مرن</span>' : '') : esc(val || '')}</td>`;
      });
      if (hasRep) repPeople++;
      if (rf.rep && !hasRep) continue;
      rows += `<tr class="${rowCls(e)}"><td class="name">${esc(e.nameAr)} <span class="role">${esc(e.role || '')}</span></td>${cells}</tr>`;
    }
    if (rows) body += `<tr class="sec"><th colspan="${periods.length + 1}"><span class="t">${esc(sh)}${S.sections[sh]?.title ? ' – ' + esc(S.sections[sh].title) : ''}</span></th></tr>${rows}`;
  }
  const head = periods.map((p) => `<th class="${p.key === curKey ? 'now' : ''}">${esc(p.name)}</th>`).join('');
  v.innerHTML = `${repPeople ? `<div class="ppalert"><div class="pphead">⚠ ${repPeople} ${repPeople === 1 ? 'موظف' : 'موظفين'} عندهم نفس الشفت شهرين متتاليين${repNow ? ` (${repNow} منها في الشهر الحالي أو الجاي)` : ''}.</div></div>` : '<div class="ppalert okalert">ما فيه أحد بنفس الشفت شهرين متتاليين.</div>'}
    <div class="bar"><select id="rotSec">${sectionOptions()}</select><label><input type="checkbox" id="rotRep" ${rf.rep ? 'checked' : ''}> اللي عندهم تكرار بس</label>
    <span class="muted">الخانة الحمراء: نفس شفت الشهر اللي قبله. الموظفين على الدوام المرن ما يطلعون هنا.</span></div>
    <div class="gridwrap"><table class="grid rot"><thead><tr><th class="name">الاسم</th>${head}</tr></thead><tbody>${body || `<tr><td colspan="${periods.length + 1}" class="muted">ما فيه موظفين.</td></tr>`}</tbody></table></div>`;
  $('rotSec').value = rf.sec;
  $('rotSec').onchange = (ev) => { rf.sec = ev.target.value; render(); };
  $('rotRep').onchange = (ev) => { rf.rep = ev.target.checked; render(); };
}

// ---------------- بانتظار الإثبات ----------------
function renderPending(v) {
  const now = new Date();
  const list = [...S.recs.values()].filter((r) => r.status === 'Pending Proof').map((r) => ({ r, e: S.employees.get(r.empId), dl: r.proofDeadline?.toDate() }))
    .filter((x) => x.e && leaderSees(x.e)).sort((a, b) => (a.dl - b.dl) || a.r.date.localeCompare(b.r.date));
  const expired = list.filter((x) => x.dl && now > x.dl);
  v.innerHTML = `<div class="bar"><b>${list.length}</b> يوم بانتظار الإثبات، منها <b style="color:#b91c1c">${expired.length}</b> انتهت مهلتها وتظهر Unexcused تلقائياً.
    <span class="sp"></span>${isAdmin() && expired.length ? `<button id="settle" class="danger">ثبّت تحويل المنتهية (${expired.length}) إلى Unexcused</button>` : ''}</div>
    <table class="list"><thead><tr><th>الاسم</th><th>القسم</th><th>يوم الغياب</th><th>آخر موعد للإثبات</th><th>الوضع</th></tr></thead><tbody>
    ${list.map((x) => `<tr><td>${esc(x.e.nameAr)}</td><td>${esc(x.e.sheet)}</td><td>${DAY_AR[dayOfWeek(x.r.date)]} ${x.r.date}</td>
      <td>${x.dl ? x.dl.toLocaleDateString('ar-SA-u-ca-gregory', { weekday: 'long', day: 'numeric', month: 'long' }) : ''}</td>
      <td>${x.dl && now > x.dl ? '<span class="pill" style="background:#fecaca">انتهت – Unexcused</span>' : '<span class="pill" style="background:#fed7aa">ضمن المهلة</span>'}
      ${canEditEmp(x.e) && !(x.dl && now > x.dl && !isAdmin()) ? ` <button data-emp="${esc(x.r.empId)}" data-date="${x.r.date}">تحديث</button>` : ''}</td></tr>`).join('')}
    </tbody></table>`;
  v.querySelectorAll('button[data-emp]').forEach((b) => (b.onclick = () => openStatusDialog(b.dataset.emp, b.dataset.date)));
  if ($('settle')) $('settle').onclick = async () => {
    if (!confirm(`تحويل ${expired.length} يوم إلى Unexcused مع تسجيلها في السجل؟`)) return;
    try {
      const bySheet = new Map();
      for (const x of expired) bySheet.set(x.e.sheet, [...(bySheet.get(x.e.sheet) || []), { email: x.r.empId, date: x.r.date, cell: { status: 'Unexcused' }, before: x.r }]);
      for (const [sheet, entries] of bySheet) await writeCells(sheet, entries, 'انتهت مهلة الإثبات');
      toast('تم التحويل');
    } catch (e) { toast(friendlyError(e)); }
  };
}

// ---------------- طلبات التعديل بعد الإقفال ----------------
const REQ_ST = { pending: ['بانتظار الموافقة', 'warn'], approved: ['انقبل وانطبق', 'ok'], rejected: ['مرفوض', 'off'] };
function reqDetail(r) {
  const c = r.cells?.[r.dates?.[0]] || {};
  return [c.sahl && `سهل ${c.sahl}${c.sahlDate ? ' (قُدّمت ' + c.sahlDate + ')' : ''}`, c.leaveNote, c.sub && `البديل: ${subName(c.sub)}`, c.fromTime && `${c.fromTime}–${c.toTime}`, c.reason, c.taskRequest].filter(Boolean).join(' · ');
}
const periodName = (k) => anyPeriod(k)?.name || k;
const reqDays = (r) => r.kind === 'shift' ? `شفت فترة ${periodName(r.period)}` : r.kind === 'assign' ? (calEvents().find((x) => x.id === r.event)?.name || r.event) : (r.dates || []).length > 1 ? `${r.dates[0]} إلى ${r.dates[r.dates.length - 1]} (${r.dates.length} يوم)` : (r.dates || [])[0] || '';
const tsText = (t) => t?.toDate ? t.toDate().toLocaleString('ar-SA-u-ca-gregory', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
async function renderReqs(v) {
  if (!(seesAll() || ['editor', 'head'].includes(role()))) { v.innerHTML = ''; return; }
  const nm = (em) => S.employees.get(em)?.nameAr || em;
  const row = (r, act) => {
    const si = r.kind ? null : statusInfo(r.status), [stt, cls] = REQ_ST[r.state] || [r.state, ''];
    return `<tr><td><span class="pill ${cls}">${stt}</span></td><td>${esc(nm(r.empId))}</td><td>${esc(r.group)}</td><td>${esc(reqDays(r))}</td>
      <td>${r.kind === 'assign' ? esc(assignReqText(r)) : r.kind === 'shift' ? `تغيير الشفت: <span class="muted">${esc(r.before || 'فاضي')}</span> ← <b>${esc(r.shift || 'فاضي')}</b>` : `<span class="pill" style="background:${si.color};color:${si.fg}">${esc(r.status)}</span> <span class="muted">${esc(reqDetail(r))}</span>`}</td>
      <td>${esc(r.lateReason)}</td><td title="${esc(r.by)}">${esc(nm(r.by))}<br><span class="muted">${esc(tsText(r.at))}</span></td>
      <td>${act ? `<div class="acts"><button class="primary" data-rok="${esc(r.id)}">موافقة</button><button class="danger" data-rno="${esc(r.id)}">رفض</button></div>`
        : r.state === 'rejected' ? `<b>سبب الرفض:</b> ${esc(r.rejectReason || '')}<br><span class="muted">${esc(nm(r.decidedBy))} · ${esc(tsText(r.decidedAt))}</span>`
        : r.state === 'approved' ? `<span class="muted">${esc(nm(r.decidedBy))} · ${esc(tsText(r.decidedAt))}</span>` : ''}</td></tr>`;
  };
  const thead = '<thead><tr><th>الحالة</th><th>الموظف</th><th>القسم</th><th>الأيام / الفترة</th><th>التعديل المطلوب</th><th>سبب التأخير</th><th>الطالب</th><th></th></tr></thead>';
  if (!seesAll()) {
    const list = S.reqs || [];
    v.innerHTML = `<p class="muted">طلبات تعديل الأيام والشفتات المقفلة في أقسامك. ترسلها من خانة اليوم أو الشفت المقفل في الشهر، والإدارة توافق أو ترفض.</p>
      ${list.length ? `<div class="tblwrap"><table class="list reqs">${thead}<tbody>${list.map((r) => row(r, false)).join('')}</tbody></table></div>` : '<p class="muted">ما فيه طلبات.</p>'}`;
    return;
  }
  const pend = S.reqs || [];
  if (!v.dataset.hist) { v.dataset.hist = '1'; getDocs(query(collection(db, 'reqs'), orderBy('at', 'desc'), limit(60))).then((sn) => { S.reqHist = sn.docs.map((d) => ({ id: d.id, ...d.data() })).filter((r) => r.state !== 'pending'); if (S.view === 'reqs') render(); }).catch(() => {}); }
  const hist = S.reqHist || [];
  v.innerHTML = `<h3>طلبات بانتظارك (${pend.length})</h3>
    ${pend.length ? `<div class="tblwrap"><table class="list reqs">${thead}<tbody>${pend.map((r) => row(r, true)).join('')}</tbody></table></div>` : '<p class="muted">ما فيه طلبات بانتظارك.</p>'}
    <details ${hist.length ? '' : ''}><summary>آخر القرارات (${hist.length})</summary>
    ${hist.length ? `<div class="tblwrap"><table class="list reqs">${thead}<tbody>${hist.map((r) => row(r, false)).join('')}</tbody></table></div>` : '<p class="muted">—</p>'}</details>`;
  const decide = async (r, state, rejectReason) => {
    const batch = writeBatch(db), ref = doc(db, 'reqs', r.id);
    const lastLogId = addLog(batch, { kind: 'request', path: `reqs/${r.id}`, group: r.group, empId: r.empId, date: r.dates?.[0] || anyPeriod(r.period)?.from || calEvents().find((x) => x.id === r.event)?.from || '', keys: [], before: { state: 'pending' }, after: { state }, note: state === 'approved' ? `موافقة على طلب ${nm(r.by)}` : `رفض طلب ${nm(r.by)}: ${rejectReason}` });
    batch.update(ref, { state, decidedBy: S.me, decidedAt: serverTimestamp(), ...(rejectReason ? { rejectReason } : {}), updatedBy: S.me, updatedAt: serverTimestamp(), lastLogId });
    await batch.commit();
  };
  v.querySelectorAll('[data-rok]').forEach((b) => (b.onclick = async () => {
    const r = pend.find((x) => x.id === b.dataset.rok), emp = S.employees.get(r.empId);
    if (!emp) return toast('الموظف مو موجود في القائمة');
    if (r.kind === 'assign') {
      if (!confirm(`موافقة على ${assignReqText(r)} لـ ${nm(r.empId)}؟ التغيير ينطبق على طول وينكتب في السجل.`)) return;
      b.disabled = true;
      try {
        await decide(r, 'approved');
        const cur = S.assignDocs.get(emp.sheet) || {};
        for (const [n, val] of Object.entries(r.assign || {})) await writeAssign(emp, assignKey(r.empId, r.event, n), val, asgVal(cur[assignKey(r.empId, r.event, n)]), `طلب تعديل تكليف بعد القفل من ${nm(r.by)} (${r.lateReason}) – وافق ${nm(S.me)}`, r.id);
        delete v.dataset.hist; toast('انقبل الطلب وتغيّر التكليف');
      } catch (e) { b.disabled = false; toast(friendlyError(e) + ' – لو انقبل الطلب وما تغيّر التكليف كلم الأدمن.', 9000); }
      return;
    }
    if (r.kind === 'shift') {
      if (!confirm(`موافقة على تغيير شفت ${nm(r.empId)} في فترة ${periodName(r.period)} إلى «${r.shift || 'فاضي'}»؟ التغيير ينطبق على طول وينكتب في السجل.`)) return;
      b.disabled = true;
      try {
        await decide(r, 'approved');
        await applyShiftReq(r, emp, `طلب تغيير شفت بعد القفل من ${nm(r.by)} (${r.lateReason}) – وافق ${nm(S.me)}`);
        delete v.dataset.hist; toast('انقبل الطلب وتغيّر الشفت');
      } catch (e) { b.disabled = false; toast(friendlyError(e) + ' – لو انقبل الطلب وما تغيّر الشفت كلم الأدمن.', 9000); }
      return;
    }
    if (!confirm(`موافقة على تعديل ${nm(r.empId)} إلى ${r.status} (${reqDays(r)})؟ التعديل ينطبق على طول وينكتب في السجل.`)) return;
    b.disabled = true;
    try {
      await decide(r, 'approved');
      const entries = [];
      for (const d of r.dates) entries.push({ email: r.empId, date: d, cell: r.cells[d], before: await getRec(r.empId, d) });
      await writeCells(emp.sheet, entries, `طلب تعديل بعد الإقفال من ${nm(r.by)} (${r.lateReason}) – وافق ${nm(S.me)}`, r.id);
      delete v.dataset.hist; toast('انقبل الطلب وانطبق التعديل');
    } catch (e) { b.disabled = false; toast(friendlyError(e) + ' – لو انقبل الطلب وما انطبق التعديل كلم الأدمن.', 9000); }
  }));
  v.querySelectorAll('[data-rno]').forEach((b) => (b.onclick = async () => {
    const r = pend.find((x) => x.id === b.dataset.rno);
    const why = prompt(`سبب رفض طلب ${nm(r.empId)} (يشوفه ${nm(r.by)}):`, '');
    if (why == null) return;
    const rr = why.trim().slice(0, 200);
    if (rr.length < 3) return toast('اكتب سبب الرفض');
    b.disabled = true;
    try { await decide(r, 'rejected', rr); delete v.dataset.hist; toast('انرفض الطلب'); } catch (e) { b.disabled = false; toast(friendlyError(e)); }
  }));
}

// ---------------- سجل التغييرات ----------------
const LOG_SHARED_KINDS = ['attendance', 'shift', 'assign', 'request', 'team'];
async function renderLog(v) {
  if (v.dataset.built === 'log') return; v.dataset.built = 'log';
  v.innerHTML = '<p class="muted">جاري التحميل…</p>';
  if (!seesAll() && !(S.user.groups || []).length) { v.innerHTML = '<p class="muted">ما عندك أقسام مسندة. كلم الأدمن.</p>'; return; }
  try {
    // المشرف ورئيس القسم يشوفون بس تغييرات الحضور والشفتات والتكليف والطلبات والفرق في أقسامهم.
    // تغييرات الأدمن والإدارة (الإعدادات، الحسابات، بيانات الموظفين) تطلع للأدمن والإدارة بس (نفس الحساب في firestore.rules)
    let docs;
    if (seesAll()) docs = (await getDocs(query(collection(db, 'logs'), orderBy('at', 'desc'), limit(300)))).docs;
    else {
      const gs = S.user.groups || [], parts = [];
      for (let i = 0; i < gs.length; i += 6) parts.push(gs.slice(i, i + 6));
      const all = (await Promise.all(parts.map((g) => getDocs(query(collection(db, 'logs'), where('group', 'in', g), where('kind', 'in', LOG_SHARED_KINDS), orderBy('at', 'desc'), limit(300)))))).flatMap((x) => x.docs);
      docs = all.sort((a, b) => (b.data().at?.toMillis?.() || 0) - (a.data().at?.toMillis?.() || 0)).slice(0, 300);
    }
    const snap = { docs };
    // الأدمن يقرأ الحسابات، فنطلع اسم اللي عدّل بدل إيميله
    const accNames = new Map();
    if (isAdmin()) { try { (await getDocs(collection(db, 'users'))).docs.forEach((d) => d.data().name && accNames.set(d.id, d.data().name)); } catch { /* نكمل بالإيميل */ } }
    const byName = (em) => accNames.get(em) || S.employees.get(em)?.nameAr || (em === S.me && S.user?.name) || em;
    const one = (o) => o == null ? 'Active (الأصل)' : typeof o !== 'object' ? String(o) : o.toDate ? o.toDate().toISOString().slice(0, 16) : Object.entries(o).map(([a, b]) => `${a}: ${one(b)}`).join(' · ');
    const nameOf = (key) => { const [em, d] = key.split('|'); return `${S.employees.get(em)?.nameAr || em} ${d || ''}`; };
    // يرجع HTML جاهز (كل نص منظّف)
    const fmt = (o, keys) => keys?.length ? keys.map((k) => esc(`${nameOf(k)}: ${one(o?.[k] ?? null)}`)).join('<br>') : o ? esc(one(o)) : '—';
    const txt = (o, keys) => keys?.length ? keys.map((k) => `${nameOf(k)}: ${one(o?.[k] ?? null)}`).join('\n') : o ? one(o) : '—';
    const pad = (n) => String(n).padStart(2, '0'), ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const now = new Date(), lf = S.logXls || { from: ymd(new Date(now.getFullYear(), now.getMonth(), 1)), to: ymd(now) };
    const xlsBar = seesAll() ? `<div class="bar"><label>من <input type="date" id="lgFrom" value="${lf.from}"></label><label>إلى <input type="date" id="lgTo" value="${lf.to}"></label><button id="lgXls" class="primary">تحميل Excel</button><span class="muted" id="lgMsg"></span></div>` : '';
    v.innerHTML = `${xlsBar}<p class="muted">آخر 300 تغيير. السجل ما يتعدل ولا ينحذف.${seesAll() ? '' : ' يطلع لك تغييرات الحضور والشفتات والتكليف والطلبات والفرق في أقسامك.'}</p><table class="list"><thead><tr><th>الوقت</th><th>بواسطة</th><th>النوع</th><th>الموظف</th><th>اليوم</th><th>قبل</th><th>بعد</th><th>ملاحظة</th></tr></thead><tbody>
      ${snap.docs.map((d) => { const l = d.data(); return `<tr><td>${l.at?.toDate().toLocaleString('ar-SA-u-ca-gregory') || ''}</td><td title="${esc(l.by)}">${esc(byName(l.by))}</td><td>${esc(l.kind)}</td>
        <td>${esc(S.employees.get(l.empId)?.nameAr || l.empId || l.path)}</td><td>${esc(l.date)}</td><td>${fmt(l.before, l.keys)}</td><td>${fmt(l.after, l.keys)}</td><td>${esc(l.note)}</td></tr>`; }).join('')}</tbody></table>`;
    if (seesAll()) $('lgXls').onclick = async () => {
      const from = $('lgFrom').value, to = $('lgTo').value;
      if (!from || !to || from > to) return toast('اختر الفترة صح: «من» قبل «إلى»');
      S.logXls = { from, to };
      if (!window.ExcelJS) return toast('مكتبة Excel ما تحملت، حدّث الصفحة');
      const btn = $('lgXls'); btn.disabled = true; $('lgMsg').textContent = 'جاري التحميل…';
      try {
        const end = new Date(to + 'T00:00:00+03:00'); end.setUTCDate(end.getUTCDate() + 1);
        const rows = (await getDocs(query(collection(db, 'logs'), where('at', '>=', Timestamp.fromDate(new Date(from + 'T00:00:00+03:00'))), where('at', '<', Timestamp.fromDate(end)), orderBy('at', 'desc')))).docs.map((d) => d.data());
        if (!rows.length) { $('lgMsg').textContent = 'ما فيه تغييرات في هالفترة'; return; }
        const wb = new ExcelJS.Workbook(); wb.views = [{ rightToLeft: true }];
        const ws = wb.addWorksheet('سجل التغييرات', { views: [{ rightToLeft: true, state: 'frozen', ySplit: 2 }] });
        ws.addRow([`سجل التغييرات من ${from} إلى ${to} (${rows.length} تغيير)`]).font = { bold: true };
        const h = ws.addRow(['الوقت', 'بواسطة', 'النوع', 'الموظف', 'اليوم', 'قبل', 'بعد', 'ملاحظة']); h.font = { bold: true };
        h.eachCell((c) => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE9EFF5' } }; });
        for (const l of rows) {
          const r = ws.addRow([l.at ? l.at.toDate().toLocaleString('en-GB', { hour12: false, timeZone: 'Asia/Riyadh' }) : '', byName(l.by), l.kind || '', S.employees.get(l.empId)?.nameAr || l.empId || l.path || '', l.date || '', txt(l.before, l.keys), txt(l.after, l.keys), l.note || '']);
          r.alignment = { vertical: 'top', wrapText: true };
        }
        [20, 24, 14, 26, 12, 40, 40, 30].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
        const buf = await wb.xlsx.writeBuffer();
        const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([buf])); a.download = `سجل التغييرات ${from} - ${to}.xlsx`; a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
        $('lgMsg').textContent = `تحمّل ${rows.length} تغيير`;
      } catch (e) { $('lgMsg').textContent = friendlyError(e); } finally { btn.disabled = false; }
    };
  } catch (e) { v.innerHTML = `<p class="err">${esc(friendlyError(e))}</p>`; }
}

// ---------------- الإدارة ----------------
async function renderAdmin(v) {
  if (!isAdmin()) { v.innerHTML = ''; return; }
  if (v.dataset.built === 'admin' + S.employees.size) return; // لا نعيد البناء مع كل تحديث
  const users = (await getDocs(collection(db, 'users'))).docs.map((d) => ({ id: d.id, ...d.data() }));
  const secs = sectionKeys();
  const sub = S.adminSub || 'set';
  const accRow = (u) => {
    const nm = u.name || S.employees.get(u.id)?.nameAr || '';
    const st = !u.active ? '<span class="pill off">موقوف</span>' : !u.uid ? '<span class="pill">بدون حساب دخول</span>' : u.mustChange ? '<span class="pill warn">ما غيّر كلمة المرور</span>' : '<span class="pill ok">نشط</span>';
    return `<tr data-acc="${esc(normAr([nm, u.id, ROLE_AR[u.role] || u.role, (u.groups || []).join(' ')].join(' ')))}" data-arole="${esc(u.role || '')}"><td>${nm ? esc(nm) : '<span class="muted">—</span>'} <button class="ico" data-uname="${esc(u.id)}" title="تعديل اسم الحساب">✎</button></td><td class="ltr">${esc(u.id)}</td><td>${esc(ROLE_AR[u.role] || u.role)}</td><td>${u.role === 'leader' ? esc((u.teams || []).map((t) => t.replace('|', ' / ')).join('، ') || '—') : esc((u.groups || []).join('، ') || '—')}</td><td>${st}</td>
      <td class="acts">${u.active ? `<button data-uoff="${esc(u.id)}">إيقاف</button>` : `<button data-uon="${esc(u.id)}">تفعيل</button>`}<button data-uedit="${esc(u.id)}">تعديل</button></td></tr>`;
  };
  const roleCount = (r) => users.filter((u) => u.role === r).length;
  const toLeaders = users.filter((u) => u.role === 'editor' && isLeaderEmp(u.id) && leaderTeams(u.id).length);
  v.innerHTML = `<nav class="subtabs"><button data-asub="set" class="${sub === 'set' ? 'on' : ''}">الإعدادات</button><button data-asub="acc" class="${sub === 'acc' ? 'on' : ''}">الحسابات والموظفين</button></nav>
  <div data-apane="acc" ${sub === 'acc' ? '' : 'hidden'}><div class="card"><h3>الحسابات</h3>
    ${toLeaders.length ? `<div class="bar"><button id="toLeaders" class="primary">حوّل الليدرز (${toLeaders.length})</button><span class="muted">يحوّل كل اللي دورهم Leader في قائمة الموظفين من Supervisor إلى Leader على فرقهم، وينكتب في السجل.</span></div>` : ''}
    <div class="bar"><input id="accQ" placeholder="ابحث بالاسم أو الإيميل أو القسم"><select id="accRole"><option value="">كل الأنواع</option>${Object.keys(ROLE_AR).map((r) => `<option value="${esc(r)}">${esc(ROLE_AR[r])} (${roleCount(r)})</option>`).join('')}</select><span class="muted" id="accN"></span></div>
    <div class="tblwrap"><table class="list acc"><thead><tr><th>الاسم</th><th>الإيميل</th><th>النوع</th><th>الأقسام</th><th>الحالة</th><th></th></tr></thead><tbody>
    ${[...users].sort((x, y) => (x.name || S.employees.get(x.id)?.nameAr || x.id).localeCompare(y.name || S.employees.get(y.id)?.nameAr || y.id, 'ar')).map(accRow).join('')}</tbody></table></div>
  </div>
   <div class="card"><h3>الموظفين</h3>
    <div class="bar"><input id="eAr" placeholder="الاسم"><input id="eEn" placeholder="Name"><input id="eEmail" type="email" placeholder="الإيميل"></div>
    <div class="bar"><input id="eTeam" placeholder="الفريق"><input id="eRole" placeholder="role"><select id="eSheet">${secs.map((s) => `<option>${esc(s)}</option>`).join('')}</select><button id="eAdd" class="primary">إضافة</button></div>
    <details open><summary>كل الموظفين (${S.employees.size})</summary>
    <div class="bar"><input id="empQ" placeholder="ابحث بالاسم (عربي أو إنجليزي) أو الإيميل" value="${esc(S.empF?.q || '')}"><select id="empSec"><option value="">كل الأقسام</option>${secs.map((s) => `<option ${s === S.empF?.sec ? 'selected' : ''}>${esc(s)}</option>`).join('')}</select><select id="empRole"><option value="">كل الأدوار</option>${[...new Set([...S.employees.values()].map((e) => e.role || '').filter(Boolean))].sort().map((r) => `<option ${r === S.empF?.role ? 'selected' : ''}>${esc(r)}</option>`).join('')}</select><span class="muted" id="empN"></span></div>
    <div class="tblwrap"><table class="list emps"><thead><tr><th>الاسم</th><th>الإيميل</th><th>الدور</th><th>القسم</th><th></th></tr></thead><tbody>
    ${[...S.employees.values()].sort((a, b) => a.sheet.localeCompare(b.sheet) || (a.order ?? 0) - (b.order ?? 0)).map((e) => `<tr data-emp="${esc(normAr([e.nameAr, e.nameEn, e.email].join(' ')))}" data-esec="${esc(e.sheet)}" data-erole="${esc(e.role || '')}" style="${e.active === false ? 'opacity:.5' : ''}"><td>${esc(e.nameAr)}</td><td>${esc(e.email)}</td>
      <td><select data-jrole="${esc(e.email)}">${[...new Set(['CW', 'CWS', 'Co-Leader', e.role || ''])].map((r) => `<option value="${esc(r)}" ${r === (e.role || '') ? 'selected' : ''}>${esc(r || '—')}</option>`).join('')}</select></td>
      <td><select data-move="${esc(e.email)}">${secs.map((s) => `<option ${s === e.sheet ? 'selected' : ''}>${esc(s)}</option>`).join('')}</select></td>
      <td>${e.active === false ? `<button data-eon="${esc(e.email)}">إظهار</button>` : `<button data-eoff="${esc(e.email)}">حذف (إخفاء)</button>`}</td></tr>`).join('')}</tbody></table></div></details>
   </div>
  </div>
  <div data-apane="set" ${sub === 'set' ? '' : 'hidden'}><div class="cols">
   <div class="card"><h3>الصلاحيات</h3>
    <div class="bar"><input id="uEmail" type="email" placeholder="الإيميل"><input id="uName" maxlength="80" placeholder="الاسم (اختياري)"><input id="uPw" type="text" inputmode="numeric" placeholder="الرقم الوظيفي (اختياري: لإنشاء حساب دخول بس)" autocomplete="off"><select id="uRole"><option value="viewer">Viewer</option><option value="leader">Leader</option><option value="editor">Supervisor</option><option value="head">Section Head</option><option value="manager">Management</option><option value="admin">Admin</option></select></div>
    <div class="bar" id="uGrpBar">${secs.map((s) => `<label><input type="checkbox" class="uGrp" value="${esc(s)}"> ${esc(s)}</label>`).join(' ')}</div>
    <div id="uTeamBar" hidden><p class="muted">فرق الليدر: فريقه من قائمة الموظفين يتأشر تلقائياً، والباقي استثناء.</p>
      <div class="bar">${allTeamKeys().map((t) => `<label><input type="checkbox" class="uTeam" value="${esc(t)}"> ${esc(t.replace('|', ' / '))}</label>`).join(' ')}</div></div>
    <div class="bar"><button id="uSave" class="primary">حفظ الصلاحية</button></div>
    <div class="bar"><label>إنشاء حسابات من ملف Excel أو CSV (عمود الإيميل + عمود الرقم الوظيفي): <input type="file" id="uFile" accept=".xlsx,.csv"></label></div>
    ${(() => { const ck = users.find((u) => u.id === CHECKER_EMAIL); return `<div class="bar"><label>حساب الفحص الأسبوعي (آلي، يقرأ بس): <input id="ckUid" placeholder="UID" autocomplete="off" value="${esc(ck?.uid || '')}"></label><button id="ckLink">${ck?.uid ? 'تحديث' : 'ربط'}</button><span class="muted">${ck?.uid ? (ck.active === false ? 'موقف' : 'مربوط: Viewer على كل الأقسام') : 'غير مربوط'}</span></div>`; })()}
    <p class="muted">Leader يشوف ويعدل فريقه بس (والفرق الاستثنائية اللي تأشر عليها)، بدون سجل التغييرات وطلب التعديل بعد الإقفال. Supervisor و Section Head يشوفون ويعدلون الأقسام اللي تأشر عليها بس. Management و Admin يشوفون ويعدلون الكل. Viewer يشوف قسمه في قائمة الموظفين بس. من الملف: القادة والمشرفين في القائمة ياخذون Supervisor على أقسامهم، والباقي Viewer. كلمة أول دخول = RER + الرقم الوظيفي (مثل RER60779)، والصفحة تجبرهم يغيرونها.</p>
    <p class="muted">قائمة الحسابات والموظفين في تبويب «الحسابات والموظفين» فوق.</p>
   </div>
   <div class="card"><h3>الإقفال (للتقييم الشهري)</h3>
    <div class="bar">من <input type="date" id="lFrom"> إلى <input type="date" id="lTo"></div>
    <label><input type="checkbox" id="lExc"> استثناء حالات Pending Proof (القائد يقدر يحدّثها لين تنتهي مهلتها)</label>
    <div class="bar"><button id="lLock" class="primary">اقفل الفترة</button><button id="lUnlock">افتح الفترة</button></div>
    <p class="muted">الأيام المقفلة: ${[...S.locks.entries()].filter(([, l]) => l.locked).length}</p>
    <p class="muted">تصدير Excel صار في تبويب "تصدير Excel" فوق.</p>
   </div>
   <div class="card"><h3>رصيد الإجازات ${esc(String(S.leave.year || LEAVE_YEAR))}</h3>
    <div class="bar">الرصيد لكل موظف <input id="lvBase" type="number" min="0" max="365" style="width:80px" value="${esc(String(S.leave.base ?? LEAVE_BASE))}"> يوم <button id="lvBaseSave">حفظ</button></div>
    <p class="muted">استثناءات (رصيد مختلف أو بدون رصيد):</p>
    <table class="list"><tbody>${Object.entries(S.leave.custom || {}).map(([em, val]) => `<tr><td>${esc(S.employees.get(em)?.nameAr || em)}</td><td>${val === null ? 'بدون رصيد' : esc(String(val)) + ' يوم'}</td><td><button data-lvdel="${esc(em)}">شيل</button></td></tr>`).join('') || '<tr><td class="muted">ما فيه استثناءات</td></tr>'}</tbody></table>
    <div class="bar"><select id="lvEmp">${[...S.employees.values()].filter((e) => e.active !== false).sort((a, b) => a.nameAr.localeCompare(b.nameAr, 'ar')).map((e) => `<option value="${esc(e.email)}">${esc(e.nameAr)} (${esc(e.sheet)})</option>`).join('')}</select>
      <input id="lvDays" type="number" min="0" max="365" style="width:80px" placeholder="أيام"><label><input type="checkbox" id="lvNone"> بدون رصيد</label><button id="lvAdd" class="primary">حفظ الاستثناء</button></div>
    <p class="muted">ينخصم Vacation بس بالأيام التقويمية، و Pending Proof يطلع محجوز لين ينضاف رقم سهل أو يتحول Unexcused.</p>
   </div>
   <div class="card"><h3>أقسام الدوام المرن</h3>
    <p class="muted">موظفين هالأقسام شفتهم تلقائي «${esc(FLEX_LABEL)}» والقائد ما يختاره.</p>
    <div class="bar">${secs.map((sh) => `<label><input type="checkbox" class="flexSec" value="${esc(sh)}" ${flexSections().includes(sh) ? 'checked' : ''}> ${esc(sh)}</label>`).join(' ')}</div>
    <p class="muted">فرق داخل الأقسام المرنة شغلها شفتات (ما تاخذ الدوام المرن):</p>
    <div class="bar">${allTeamKeys().filter((tk) => flexSections().includes(tk.split('|')[0]) && tk.split('|')[1]).map((tk) => `<label><input type="checkbox" class="flexExc" value="${esc(tk)}" ${flexExceptTeams().includes(tk) ? 'checked' : ''}> ${esc(tk.replace('|', ' / '))}</label>`).join(' ') || '<span class="muted">—</span>'}</div>
    <button id="flexSave">حفظ أقسام الدوام المرن</button>
   </div>
   <div class="card"><h3>حد الغياب (تحذير التغطية)</h3>
    <p class="muted">أعلى نسبة غياب مسموحة باليوم من الإجازات المخططة (Vacation و Pending Proof). إذا تعدّتها يطلع تحذير للقائد وقت الحفظ وأول الصفحة، ويقدر يحفظ عادي. فاضي = بدون حد.</p>
    <table class="list covset"><tbody>${secs.map((sh) => { const g = covMembers(sh)[0]?.group || sh; return `<tr><td><b>${esc(sh)}</b> <span class="muted">(${covMembers(sh).length})</span></td><td><input type="number" min="1" max="100" step="1" data-covsec="${esc(sh)}" value="${esc(String(S.cov?.sections?.[sh] ?? ''))}"> %</td></tr>`
      + multiTeams(sh).map((t) => `<tr><td>↳ فريق ${esc(t)} <span class="muted">(${covMembers(sh).filter((e) => e.team === t).length})</span></td><td><input type="number" min="1" max="100" step="1" data-covteam="${esc(`${g}|${t}`)}" value="${esc(String(S.cov?.teams?.[`${g}|${t}`] ?? ''))}"> %</td></tr>`).join(''); }).join('')}</tbody></table>
    <p><b>قيود جدولة الإجازات:</b> أعلى نسبة إجازة من الفريق بنفس الشفت باليوم (فاضي = ${TS_DEFAULT}%). مع تنبيه لو المشرف والقائد، أو القائد والـ Co-Leader، إجازة بنفس اليوم، أو ما فيه موظف بديل.</p>
    <label>حد الفريق بنفس الشفت <input type="number" min="1" max="100" step="1" id="covTs" value="${esc(String(S.cov?.teamShift ?? ''))}" placeholder="${TS_DEFAULT}"> %</label>
    <button id="covSave" class="primary">حفظ حدود الغياب</button>
   </div>
   <div class="card"><h3>الحالات المتاحة للقادة</h3>
    <p class="muted">شِل الصح عن الحالة عشان توقفها مؤقتاً. الأيام المسجلة عليها قبل تبقى مثل ما هي، والأدمن يقدر يستخدمها دايماً.</p>
    <div class="bar">${STATUSES.filter((s) => !['Active', 'Unexcused'].includes(s.key)).map((s) => `<label style="display:inline-flex;gap:4px;align-items:center"><input type="checkbox" data-st="${esc(s.key)}" ${offStatuses().includes(s.key) ? '' : 'checked'}>${esc(s.key)} – ${esc(s.ar)}</label>`).join(' ')}</div>
    <button id="stSave">حفظ الحالات</button>
   </div>
   <div class="card wide"><h3>العطل الرسمية ورمضان</h3>
    <p class="muted">العطلة: كل الموظفين «Holiday – عطلة رسمية» تلقائياً، إلا اللي كلّفهم القائد «Assigned – تكليف». رمضان: يتغير فيه الدوام المرن، وما هو عطلة. الهجرية حطها بتاريخ أم القرى وعلّم «متوقع»، وبعد إعلان الرؤية اضغط «تقديم يوم» أو «تأخير يوم»: تنتقل العطلة والتكليف يمشي معها برقم اليوم، وتأخير العيد يمدد رمضان يوم.</p>
    ${Array.isArray(S.calendar.events) ? '' : '<p class="reqnote">المناسبات ما انحفظت للحين. راجعها واضغط «حفظ العطل» عشان يشتغل التكليف.</p>'}
    <div class="tblwrap"><table class="list evs"><thead><tr><th>الاسم</th><th>النوع</th><th>من</th><th>إلى</th><th>متوقع</th><th>الرؤية</th><th>التكليف</th><th></th></tr></thead><tbody id="evBody"></tbody></table></div>
    <div class="bar"><button id="evAdd">+ إضافة عطلة</button><button id="evAddR">+ إضافة رمضان</button><span class="sp"></span><button id="hSave" class="primary">حفظ العطل</button></div>
   </div>
   <div class="card wide"><h3>الشفتات</h3>
    <p class="muted">كل شفت له «من» و«إلى». اضغط «+ شفت» لإضافة شفت، و«×» لحذفه. حذف شفت من القائمة ما يغيّر شفت موظف اختاره قبل. الأقسام المرنة دوامها تلقائي («${esc(FLEX_LABEL)}»، وفي رمضان «${esc(FLEX_LABEL_RAMADAN)}»).</p>
    <div class="shcols">
     <div><h4>الشفتات</h4><p class="muted">القائد يختار منها لكل فترة.</p>${shiftEditorHtml('shReg', regShifts())}<div><button id="shRegSave" class="primary">حفظ الشفتات</button></div></div>
     <div><h4>شفتات رمضان</h4><p class="muted">القائد يختار منها في عمود «شفت رمضان»، ويمشي على كل أيام رمضان.</p>${shiftEditorHtml('shRam', ramadanShifts())}<div><button id="rsSave" class="primary">حفظ شفتات رمضان</button></div></div>
     <div><h4>شفتات الأعياد</h4><p class="muted">القائد يختار منها للموظف المكلّف بأيام العيد والعطل الرسمية.</p>${shiftEditorHtml('shEid', eidShifts())}<div><button id="shEidSave" class="primary">حفظ شفتات الأعياد</button></div></div>
    </div>
   </div>
   <div class="card"><h3>تجهيز البيانات</h3>
    <h3 style="margin-top:16px">استيراد الموظفين (أول مرة)</h3>
    <p class="muted">اختر ملف employees-2027.json من جهازك. الموظف الموجود ما ينكتب فوقه.</p>
    <input type="file" id="impFile" accept=".json"><button id="impGo">استيراد</button>
    <p class="muted">لو أضفت قسم جديد: <button id="ensGo">جهّز الجداول الناقصة</button></p>
   </div></div></div>`;
  v.dataset.built = 'admin' + S.employees.size;
  const showSub = (k) => { S.adminSub = k; v.querySelectorAll('[data-asub]').forEach((b) => b.classList.toggle('on', b.dataset.asub === k)); v.querySelectorAll('[data-apane]').forEach((p) => (p.hidden = p.dataset.apane !== k)); };
  v.querySelectorAll('[data-asub]').forEach((b) => (b.onclick = () => showSub(b.dataset.asub)));
  const accFilter = () => {
    const q = normAr($('accQ').value.trim()), r = $('accRole').value; let n = 0;
    v.querySelectorAll('tr[data-acc]').forEach((tr) => { const ok = (!q || tr.dataset.acc.includes(q)) && (!r || tr.dataset.arole === r); tr.hidden = !ok; if (ok) n++; });
    $('accN').textContent = `${n} حساب`;
  };
  $('accQ').oninput = accFilter; $('accRole').onchange = accFilter; accFilter();
  const empFilter = () => {
    const q = normAr($('empQ').value.trim()), sec = $('empSec').value, r = $('empRole').value; let n = 0;
    S.empF = { q: $('empQ').value, sec, role: r };
    v.querySelectorAll('table.emps tr[data-emp]').forEach((tr) => { const ok = (!q || tr.dataset.emp.includes(q)) && (!sec || tr.dataset.esec === sec) && (!r || tr.dataset.erole === r); tr.hidden = !ok; if (ok) n++; });
    $('empN').textContent = `${n} موظف`;
  };
  $('empQ').oninput = empFilter; $('empSec').onchange = empFilter; $('empRole').onchange = empFilter; empFilter();
  const reb = () => { v.dataset.built = ''; render(); };
  const saveLeave = async (next, note) => {
    const batch = writeBatch(db);
    const lastLogId = addLog(batch, { kind: 'config', path: 'config/leave', before: { base: S.leave.base, custom: S.leave.custom || {} }, after: { base: next.base, custom: next.custom }, note });
    batch.set(doc(db, 'config', 'leave'), { year: S.leave.year || LEAVE_YEAR, base: next.base, custom: next.custom, updatedBy: S.me, updatedAt: serverTimestamp(), lastLogId });
    await batch.commit();
  };
  $('lvBaseSave').onclick = async () => {
    const n = Number($('lvBase').value); if (!Number.isInteger(n) || n < 0 || n > 365) return toast('اكتب عدد أيام صحيح');
    try { await saveLeave({ base: n, custom: { ...(S.leave.custom || {}) } }, 'رصيد الإجازات الافتراضي'); toast('انحفظ'); reb(); } catch (e) { toast(friendlyError(e)); }
  };
  $('lvAdd').onclick = async () => {
    const em = $('lvEmp').value, none = $('lvNone').checked, n = Number($('lvDays').value);
    if (!none && (!$('lvDays').value || !Number.isInteger(n) || n < 0 || n > 365)) return toast('اكتب عدد الأيام أو اختر بدون رصيد');
    try { await saveLeave({ base: S.leave.base ?? LEAVE_BASE, custom: { ...(S.leave.custom || {}), [em]: none ? null : n } }, 'استثناء رصيد إجازات'); toast('انحفظ'); reb(); } catch (e) { toast(friendlyError(e)); }
  };
  $('flexSave').onclick = async () => {
    const next = [...v.querySelectorAll('.flexSec:checked')].map((i) => i.value);
    const exc = [...v.querySelectorAll('.flexExc:checked')].map((i) => i.value);
    try {
      const batch = writeBatch(db);
      const lastLogId = addLog(batch, { kind: 'config', path: 'config/calendar', before: { flexSections: flexSections(), flexExceptTeams: flexExceptTeams() }, after: { flexSections: next, flexExceptTeams: exc }, note: 'أقسام الدوام المرن' });
      batch.set(doc(db, 'config', 'calendar'), { flexSections: next, flexExceptTeams: exc, updatedBy: S.me, updatedAt: serverTimestamp(), lastLogId }, { merge: true });
      await batch.commit(); toast('انحفظ'); reb();
    } catch (e) { toast(friendlyError(e)); }
  };
  $('covSave').onclick = async () => {
    const sections = {}, teams = {}; let bad = '';
    const rd = (inp) => { const t = inp.value.trim(); if (!t) return null; const n = Number(t); if (!(n > 0 && n <= 100)) { bad = 'النسبة لازم بين 1 و 100'; return null; } return Math.round(n * 10) / 10; };
    v.querySelectorAll('[data-covsec]').forEach((i) => { const n = rd(i); if (n !== null) sections[i.dataset.covsec] = n; });
    v.querySelectorAll('[data-covteam]').forEach((i) => { const n = rd(i); if (n !== null) teams[i.dataset.covteam] = n; });
    const ts = rd($('covTs'));
    if (bad) return toast(bad);
    try {
      const batch = writeBatch(db);
      const tsv = ts ?? TS_DEFAULT;
      const lastLogId = addLog(batch, { kind: 'config', path: 'config/coverage', before: { sections: S.cov?.sections || {}, teams: S.cov?.teams || {}, teamShift: teamShiftLim() }, after: { sections, teams, teamShift: tsv }, note: 'حدود الغياب (تحذير التغطية)' });
      batch.set(doc(db, 'config', 'coverage'), { sections, teams, teamShift: tsv, updatedBy: S.me, updatedAt: serverTimestamp(), lastLogId });
      await batch.commit(); toast('انحفظ'); reb();
    } catch (e) { toast(friendlyError(e)); }
  };
  v.querySelectorAll('[data-lvdel]').forEach((b) => (b.onclick = async () => {
    const custom = { ...(S.leave.custom || {}) }; delete custom[b.dataset.lvdel];
    try { await saveLeave({ base: S.leave.base ?? LEAVE_BASE, custom }, 'شيل استثناء رصيد'); reb(); } catch (e) { toast(friendlyError(e)); }
  }));

  const saveUser = async (id, data, note) => {
    const prev = users.find((u) => u.id === id);
    data = { ...data, name: data.name !== undefined ? data.name : (prev?.name || ''), teams: data.teams !== undefined ? data.teams : (prev?.teams || []) };
    if (data.checker === undefined && prev?.checker && data.role === 'viewer') data.checker = true;
    if (data.checker && data.role !== 'viewer') delete data.checker;
    const batch = writeBatch(db);
    const lastLogId = addLog(batch, { kind: 'user', path: `users/${id}`, before: users.find((u) => u.id === id) ? { role: users.find((u) => u.id === id).role, groups: (users.find((u) => u.id === id).groups || []).join(','), active: users.find((u) => u.id === id).active, name: users.find((u) => u.id === id).name || '' } : null, after: { role: data.role, groups: data.groups.join(','), active: data.active, name: data.name, ...(data.teams.length ? { teams: data.teams.join(',') } : {}) }, note });
    batch.set(doc(db, 'users', id), { ...data, updatedBy: S.me, updatedAt: serverTimestamp(), lastLogId });
    await batch.commit();
  };
  // إنشاء حساب دخول لشخص ثاني بدون ما يطلع الأدمن من حسابه (تطبيق ثانوي في الذاكرة فقط)
  const createLogin = async (email, pw) => {
    const app2 = initializeApp(firebaseConfig, 'creator-' + Date.now());
    const auth2 = initializeAuth(app2, { persistence: inMemoryPersistence });
    try { const cred = await createUserWithEmailAndPassword(auth2, email, pw); return cred.user.uid; }
    catch (e) {
      // الحساب انشأ قبل بس صلاحيته ما انحفظت (مثلاً انقطع الرفع): نجيب رقمه بكلمة أول دخول ونكمل
      if (e?.code !== 'auth/email-already-in-use') throw e;
      try { const cred = await signInWithEmailAndPassword(auth2, email, pw); return cred.user.uid; } catch (_) { throw e; }
    }
    finally { await signOut(auth2).catch(() => {}); }
  };
  const createErr = (e, email) => e?.code === 'auth/email-already-in-use'
    ? `${email} له حساب دخول من قبل. لو تبي تعطيه كلمة مرور جديدة: احذفه من Firebase ← Authentication ← Users، وبعدين احفظه هنا مع كلمة مرور.`
    : e?.code === 'auth/weak-password' ? 'كلمة المرور لازم 8 خانات أو أكثر' : friendlyError(e);
  const newAccount = async (id, empNo, role, groups, note, keepOld = false, teams = []) => {
    // كلمة أول دخول = RER + الرقم الوظيفي (Firebase يحتاج 6 خانات أو أكثر)
    const uid = await createLogin(id, 'RER' + String(empNo).replace(/^RER/i, ''));
    // لو له صلاحية محفوظة من قبل (بدون حساب دخول) نبقيها مثل ما هي
    const old = users.find((u) => u.id === id);
    if (old && keepOld) { role = old.role; groups = old.groups || []; teams = old.teams || []; }
    await saveUser(id, { role, groups, teams, active: old ? old.active !== false : true, uid, mustChange: true, ...(id === $('uEmail').value.trim().toLowerCase() && $('uName').value.trim() ? { name: $('uName').value.trim() } : {}) }, note);
  };
  // الليدر: نختار فرقه بدل الأقسام
  const syncRole = () => {
    const ld = $('uRole').value === 'leader';
    $('uGrpBar').hidden = ld; $('uTeamBar').hidden = !ld;
    if (ld && !v.querySelector('.uTeam:checked')) { const t = leaderTeams($('uEmail').value.trim().toLowerCase()); v.querySelectorAll('.uTeam').forEach((c) => (c.checked = t.includes(c.value))); }
  };
  $('uRole').onchange = syncRole;
  // حساب الفحص الأسبوعي: الحساب ينشأ برّا الصفحة (كلمة مروره ما تمر على أحد)، والأدمن يلصق رقمه (UID) هنا
  // ياخذ Viewer على كل الأقسام + علامة checker (تسمح له يقرأ طلبات التعديل بس، بدون أي كتابة)
  if ($('ckLink')) $('ckLink').onclick = async () => {
    const uid = $('ckUid').value.trim();
    if (!/^[A-Za-z0-9]{20,40}$/.test(uid)) return toast('الصق رقم الحساب (UID) كامل');
    const old = users.find((u) => u.id === CHECKER_EMAIL);
    try {
      await saveUser(CHECKER_EMAIL, { role: 'viewer', groups: [...secs], teams: [], active: old ? old.active !== false : true, uid, mustChange: false, checker: true, name: 'الفحص الأسبوعي (آلي)' }, old?.uid ? 'تحديث حساب الفحص' : 'ربط حساب الفحص');
      toast('انربط حساب الفحص', 5000); reb();
    } catch (e) { toast(friendlyError(e), 8000); }
  };
  $('uSave').onclick = async () => {
    const id = $('uEmail').value.trim().toLowerCase(); if (!id.includes('@')) return toast('اكتب الإيميل');
    let groups = [...v.querySelectorAll('.uGrp:checked')].map((c) => c.value), teams = [];
    if ($('uRole').value === 'leader') {
      teams = [...v.querySelectorAll('.uTeam:checked')].map((c) => c.value);
      if (!teams.length) teams = leaderTeams(id);
      if (!teams.length) return toast('اختر فريق الليدر');
      groups = groupsOfTeams(teams);
    }
    if (['editor', 'head'].includes($('uRole').value) && !groups.length) return toast('اختر الأقسام اللي يشرف عليها');
    if (!id.endsWith('@' + ALLOWED_EMAIL_DOMAIN)) return toast(`الإيميل لازم يكون @${ALLOWED_EMAIL_DOMAIN}`);
    const old = users.find((u) => u.id === id);
    // الرقم الوظيفي يحتاجه إنشاء حساب الدخول بس. اللي له حساب يكفي إيميله
    const empNo = old?.uid ? '' : $('uPw').value.trim();
    if (empNo && !/^\d{3,10}$/.test(empNo)) return toast('الرقم الوظيفي لازم يكون أرقام بس');
    try {
      if (empNo) await newAccount(id, empNo, $('uRole').value, groups, 'حفظ صلاحية + حساب دخول', false, teams);
      else await saveUser(id, { role: $('uRole').value, groups, teams, active: old ? old.active !== false : true, uid: old?.uid || '', mustChange: old ? !!old.mustChange : true, ...($('uName').value.trim() ? { name: $('uName').value.trim() } : {}) }, 'حفظ صلاحية');
      $('uPw').value = '';
      toast(empNo ? 'انحفظ. أول دخول: إيميله + RER ورقمه الوظيفي، والصفحة تطلب منه يغيرها.'
        : old?.uid ? 'انحفظت الصلاحية' : 'انحفظت الصلاحية. حساب الدخول ينشأ لما تستورد ملف الحسابات أو تكتب رقمه هنا.', 7000); reb();
    } catch (e) { toast(createErr(e, id), 9000); }
  };
  if ($('toLeaders')) $('toLeaders').onclick = async () => {
    if (!confirm(`تحويل ${toLeaders.length} حساب من Supervisor إلى Leader؟\n\n${toLeaders.map((u) => `${u.name || S.employees.get(u.id)?.nameAr || u.id}: ${leaderTeams(u.id).map((t) => t.replace('|', ' / ')).join('، ')}`).join('\n')}`)) return;
    let n = 0; const failed = [];
    for (const u of toLeaders) {
      const teams = leaderTeams(u.id);
      try { await saveUser(u.id, { role: 'leader', groups: groupsOfTeams(teams), teams, active: u.active !== false, uid: u.uid || '', mustChange: !!u.mustChange }, 'تحويل إلى Leader'); n++; }
      catch (e) { failed.push(u.id); }
    }
    S.adminSub = 'acc'; toast(`تحوّل ${n}${failed.length ? `، وما تحوّل ${failed.length}: ${failed.join('، ')}` : ''}`, 8000); reb();
  };
  v.querySelectorAll('[data-uname]').forEach((b) => (b.onclick = async () => {
    const u = users.find((x) => x.id === b.dataset.uname);
    const nm = prompt(`اسم الحساب ${u.id}:`, u.name || S.employees.get(u.id)?.nameAr || '');
    if (nm == null) return;
    const name = nm.trim().slice(0, 80);
    if (name === (u.name || '')) return;
    try { await saveUser(u.id, { role: u.role, groups: u.groups || [], active: u.active !== false, uid: u.uid || '', mustChange: !!u.mustChange, name }, 'تعديل اسم الحساب'); S.adminSub = 'acc'; toast('انحفظ الاسم'); reb(); } catch (e) { toast(friendlyError(e)); }
  }));
  v.querySelectorAll('[data-uedit]').forEach((b) => (b.onclick = () => {
    const u = users.find((x) => x.id === b.dataset.uedit); $('uEmail').value = u.id; $('uName').value = u.name || ''; $('uRole').value = u.role; $('uPw').value = '';
    v.querySelectorAll('.uGrp').forEach((c) => (c.checked = (u.groups || []).includes(c.value)));
    v.querySelectorAll('.uTeam').forEach((c) => (c.checked = (u.teams || []).includes(c.value)));
    syncRole(); showSub('set'); $('uEmail').scrollIntoView({ block: 'center' }); $('uEmail').focus();
  }));
  v.querySelectorAll('[data-uoff],[data-uon]').forEach((b) => (b.onclick = async () => {
    const id = b.dataset.uoff || b.dataset.uon, u = users.find((x) => x.id === id);
    if (id === S.me) return toast('ما تقدر توقف حسابك');
    try { await saveUser(id, { role: u.role, groups: u.groups || [], active: !!b.dataset.uon, uid: u.uid || '', mustChange: !!u.mustChange }, b.dataset.uon ? 'تفعيل' : 'إيقاف'); reb(); } catch (e) { toast(friendlyError(e)); }
  }));
  $('uFile').onchange = async () => {
    const file = $('uFile').files[0]; if (!file) return;
    let rows; try { rows = await readAccountsFile(file); } catch (e) { $('uFile').value = ''; return toast(String(e.message || e), 9000); }
    const leadGroups = new Map();
    for (const [sh, sec] of Object.entries(S.sections)) for (const em of [...(sec.leads || []), ...(sec.supervisors || [])]) leadGroups.set(em, [...(leadGroups.get(em) || []), sh]);
    const todo = rows.filter((r) => !users.some((u) => u.id === r.email && u.uid));
    const skipped = rows.length - todo.length;
    if (!todo.length) { $('uFile').value = ''; return toast('كل اللي في الملف لهم حسابات من قبل'); }
    const nEd = todo.filter((r) => leadGroups.has(r.email)).length;
    if (!confirm(`إنشاء ${todo.length} حساب: ${nEd} Supervisor (قادة ومشرفين) و ${todo.length - nEd} Viewer؟${skipped ? `\n(${skipped} لهم حسابات من قبل وما راح يتغيرون)` : ''}`)) { $('uFile').value = ''; return; }
    const done = [], failed = [];
    // Firebase يسمح بحوالي 100 حساب جديد بالساعة من نفس الجهاز. نمشي واحد واحد، ولو وصلنا الحد ننتظر ونعيد تلقائياً
    const WAIT_MIN = 10, MAX_WAITS = 8;
    const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
    const prog = (msg) => openDialog(`<h3>إنشاء الحسابات</h3><p>${msg}</p><p class="muted">خل الصفحة مفتوحة لين يخلص.</p>`);
    let waits = 0;
    for (let i = 0; i < todo.length; i++) {
      const r = todo[i];
      prog(`جاري الإنشاء: ${i + 1} من ${todo.length} (انضاف ${done.length})`);
      if (!r.email.endsWith('@' + ALLOWED_EMAIL_DOMAIN)) { failed.push(`${r.email}: مو إيميل @${ALLOWED_EMAIL_DOMAIN}`); continue; }
      if (!/^\d{3,10}$/.test(r.empNo)) { failed.push(`${r.email}: الرقم الوظيفي مو أرقام`); continue; }
      const g = leadGroups.get(r.email), lt = isLeaderEmp(r.email) ? leaderTeams(r.email) : [];
      try { await newAccount(r.email, r.empNo, lt.length ? 'leader' : g ? 'editor' : 'viewer', lt.length ? groupsOfTeams(lt) : g || [], 'إنشاء حساب من ملف', true, lt); done.push(r.email); await sleep(700); }
      catch (e) {
        if (e?.code === 'auth/too-many-requests' && waits < MAX_WAITS) {
          waits++;
          for (let m = WAIT_MIN; m > 0; m--) {
            prog(`وصلنا حد Firebase لإنشاء الحسابات (انضاف ${done.length}، باقي ${todo.length - i}). أعيد المحاولة تلقائياً بعد ${m} دقيقة.`);
            await sleep(60000);
          }
          i--; continue;
        }
        failed.push(`${r.email}: ${createErr(e, r.email)}`);
      }
    }
    $('uFile').value = '';
    openDialog(`<h3>إنشاء الحسابات</h3><p>انضاف ${done.length} حساب. أول دخول: الإيميل + RER والرقم الوظيفي (مثل RER60779)، والصفحة تجبرهم يغيرونها.</p>
      ${failed.length ? `<p class="err">ما انضافوا (${failed.length}):<br>${failed.map(esc).join('<br>')}</p>` : ''}
      <div class="bar"><button value="ok" class="primary">تم</button></div>`);
    reb();
  };

  const lockRange = async (locked) => {
    const from = $('lFrom').value, to = $('lTo').value; if (!from || !to || to < from) return toast('حدد الفترة');
    const dates = datesBetween(from, to); if (!confirm(`${locked ? 'إقفال' : 'فتح'} ${dates.length} يوم؟`)) return;
    try {
      const days = Object.fromEntries(S.locks);
      for (const k of dates) days[k] = { locked, exceptPending: locked && $('lExc').checked };
      const batch = writeBatch(db);
      const lastLogId = addLog(batch, { kind: 'config', path: 'config/locks', date: from, after: { from, to, locked, exceptPending: $('lExc').checked }, note: locked ? 'إقفال فترة' : 'فتح فترة' });
      batch.set(doc(db, 'config', 'locks'), { days, updatedBy: S.me, updatedAt: serverTimestamp(), lastLogId });
      await batch.commit();
      toast('تم'); reb();
    } catch (e) { toast(friendlyError(e)); }
  };
  $('lLock').onclick = () => lockRange(true); $('lUnlock').onclick = () => lockRange(false);

  // الموظفين كلهم في config/roster، نعدل موظف واحد بالمستند
  const writeEmp = async (e, before, note) => {
    const batch = writeBatch(db), rec = { ...e }; delete rec.shifts;
    const lastLogId = addLog(batch, { kind: 'employee', path: 'config/roster', group: e.group, empId: e.email, before, after: { sheet: e.sheet, active: e.active, role: e.role || '' }, note });
    batch.update(doc(db, 'config', 'roster'), new FieldPath('emps', e.email), rec, 'updatedBy', S.me, 'updatedAt', serverTimestamp(), 'lastLogId', lastLogId);
    await batch.commit();
    if (before?.sheet || !before) await ensureDocs([e.sheet]);
  };
  $('eAdd').onclick = async () => {
    const email = $('eEmail').value.trim().toLowerCase();
    if (!email.includes('@') || !$('eAr').value.trim()) return toast('الاسم والإيميل مطلوبة');
    if (S.employees.has(email)) return toast('الإيميل موجود');
    const sheet = $('eSheet').value;
    try { await writeEmp({ email, nameAr: $('eAr').value.trim(), nameEn: $('eEn').value.trim(), team: $('eTeam').value.trim(), role: $('eRole').value.trim(), sheet, group: sheet, order: 900 + S.employees.size, active: true }, null, 'إضافة موظف'); toast('انضاف'); reb(); } catch (err) { toast(friendlyError(err)); }
  };
  v.querySelectorAll('[data-eoff],[data-eon]').forEach((b) => (b.onclick = async () => {
    const e = { ...S.employees.get(b.dataset.eoff || b.dataset.eon) };
    if (b.dataset.eoff && !confirm(`إخفاء ${e.nameAr}؟ سجله القديم يبقى محفوظ.`)) return;
    const before = { active: e.active }; e.active = !!b.dataset.eon;
    try { await writeEmp(e, before, e.active ? 'إظهار موظف' : 'حذف (إخفاء) موظف'); reb(); } catch (err) { toast(friendlyError(err)); }
  }));
  v.querySelectorAll('[data-jrole]').forEach((s) => (s.onchange = async () => {
    const e = { ...S.employees.get(s.dataset.jrole) };
    const before = { role: e.role || '' }; e.role = s.value;
    if (!confirm(`تغيير دور ${e.nameAr} إلى ${s.value || '—'}؟`)) { s.value = before.role; return; }
    try { await writeEmp(e, before, 'تغيير الدور الوظيفي'); toast('تم'); reb(); } catch (err) { toast(friendlyError(err)); }
  }));
  v.querySelectorAll('[data-move]').forEach((s) => (s.onchange = async () => {
    const e = { ...S.employees.get(s.dataset.move) };
    const before = { sheet: e.sheet }; e.sheet = s.value; e.group = s.value;
    if (!confirm(`نقل ${e.nameAr} إلى ${s.value}؟`)) { s.value = before.sheet; return; }
    try { await writeEmp(e, before, 'نقل قسم'); reb(); } catch (err) { toast(friendlyError(err)); }
  }));

  $('stSave').onclick = async () => {
    const off = [...v.querySelectorAll('input[data-st]')].filter((c) => !c.checked).map((c) => c.dataset.st);
    const batch = writeBatch(db);
    const lastLogId = addLog(batch, { kind: 'config', path: 'config/calendar', before: { offStatuses: offStatuses().join(',') }, after: { offStatuses: off.join(',') }, note: 'إيقاف/تشغيل حالات' });
    batch.set(doc(db, 'config', 'calendar'), { offStatuses: off, updatedBy: S.me, updatedAt: serverTimestamp(), lastLogId }, { merge: true });
    try { await batch.commit(); toast(off.length ? `موقفة: ${off.join('، ')}` : 'كل الحالات شغالة'); } catch (e) { toast(friendlyError(e)); }
  };
  // جدول المناسبات: يتعدل بالصفحة وينحفظ بزر واحد. تقديم/تأخير يوم ينحفظ على طول وينكتب في السجل
  let evs = calEvents().map((e) => ({ ...e }));
  const evRow = (e, i) => { const w = e.kind === 'holiday' ? assignWindows([e])[e.id] : null;
    return `<tr data-i="${i}"><td><input data-f="name" value="${esc(e.name)}" maxlength="60"></td><td>${e.kind === 'ramadan' ? 'رمضان' : 'عطلة'}</td>
    <td><input type="date" data-f="from" value="${esc(e.from)}"></td><td><input type="date" data-f="to" value="${esc(e.to)}"></td>
    <td><input type="checkbox" data-f="expected" ${e.expected ? 'checked' : ''}></td>
    <td class="acts"><button data-sh="-1" title="${e.kind === 'ramadan' ? 'أول يوم رمضان يتقدم يوم' : 'العطلة كلها تتقدم يوم'}">تقديم يوم</button><button data-sh="1" title="${e.kind === 'ramadan' ? 'أول يوم رمضان يتأخر يوم' : 'العطلة كلها تتأخر يوم'}">تأخير يوم</button></td>
    <td class="muted">${w ? `يفتح ${w.open}<br>يقفل ${w.lock}` : '—'}</td><td><button class="ico" data-del title="حذف">✕</button></td></tr>`; };
  const evDraw = () => {
    $('evBody').innerHTML = evs.map(evRow).join('');
    $('evBody').querySelectorAll('[data-f]').forEach((inp) => (inp.onchange = () => { const e = evs[+inp.closest('tr').dataset.i]; e[inp.dataset.f] = inp.type === 'checkbox' ? inp.checked : inp.value.trim(); if (inp.dataset.f === 'from' && (!e.to || e.to < e.from)) e.to = e.from; evDraw(); }));
    $('evBody').querySelectorAll('[data-del]').forEach((b) => (b.onclick = () => { const i = +b.closest('tr').dataset.i; if (confirm(`حذف «${evs[i].name}»؟ (ينحذف بعد ما تضغط «حفظ العطل»)`)) { evs.splice(i, 1); evDraw(); } }));
    $('evBody').querySelectorAll('[data-sh]').forEach((b) => (b.onclick = async () => {
      const e = evs[+b.closest('tr').dataset.i], d = +b.dataset.sh, word = d < 0 ? 'تقديم' : 'تأخير';
      const next = shiftEvent(evs, e.id, d), ne = next.find((x) => x.id === e.id), ram = next.find((x) => x.kind === 'ramadan' && e.kind === 'holiday' && evs.find((o) => o.id === x.id)?.to !== x.to);
      const msg = `${word} «${e.name}» يوم:\n${e.from} – ${e.to}  ←  ${ne.from} – ${ne.to}${ram ? `\nوآخر يوم ${ram.name} يصير ${ram.to}` : ''}\nالتكليف يمشي برقم اليوم، وينحفظ على طول وينكتب في السجل.`;
      if (!confirm(msg)) return;
      await saveEvents(next, `${word} ${e.name} يوم (الرؤية)`);
    }));
  };
  const newId = (kind) => `${kind === 'ramadan' ? 'ramadan' : 'h'}-${Date.now().toString(36)}`;
  $('evAdd').onclick = () => { evs.push({ id: newId('holiday'), name: '', kind: 'holiday', from: '', to: '', expected: false }); evDraw(); };
  $('evAddR').onclick = () => { evs.push({ id: newId('ramadan'), name: 'رمضان', kind: 'ramadan', from: '', to: '', expected: true }); evDraw(); };
  const saveEvents = async (list, note) => {
    list = list.map((e) => ({ id: e.id, name: String(e.name || '').trim(), kind: e.kind, from: e.from, to: e.to, expected: !!e.expected })).sort((a, b) => (a.from || '').localeCompare(b.from || ''));
    const errs = validateEvents(list); if (errs.length) return toast(errs.join(' '), 8000);
    const holidays = eventsToHolidays(list), sum = (l) => l.map((e) => `${e.name} ${e.from}${e.to !== e.from ? '→' + e.to : ''}${e.expected ? ' (متوقع)' : ''}`).join(' | ');
    const batch = writeBatch(db);
    const lastLogId = addLog(batch, { kind: 'config', path: 'config/calendar', before: { events: sum(calEvents()) }, after: { events: sum(list) }, note });
    batch.set(doc(db, 'config', 'calendar'), { events: list, holidays, assignWin: assignWindows(list), periods: S.calendar.periods, shifts: S.calendar.shifts, ...calendarRules(S.calendar.periods, holidays, list), updatedBy: S.me, updatedAt: serverTimestamp(), lastLogId }, { merge: true });
    try {
      await batch.commit();
      S.calendar = { ...S.calendar, events: list, holidays, assignWin: assignWindows(list) }; evs = list.map((e) => ({ ...e })); evDraw();
      const n = await ensureDocs(sectionKeys(), true);
      toast(`انحفظت العطل${n ? ` وتجهزت جداول التكليف (${n})` : ''}`);
    } catch (e) { toast(friendlyError(e)); }
  };
  evDraw();
  $('hSave').onclick = () => saveEvents(evs, 'العطل الرسمية ورمضان');
  const saveShiftList = async (field, id, note, cur, needOne = false) => {
    const r = readShiftEditor(id); if (r.err) return toast(r.err);
    if (needOne && !r.list.length) return toast('حط شفت واحد على الأقل');
    const batch = writeBatch(db);
    const lastLogId = addLog(batch, { kind: 'config', path: 'config/calendar', before: { [field]: cur.join(' | ') }, after: { [field]: r.list.join(' | ') }, note });
    batch.set(doc(db, 'config', 'calendar'), { [field]: r.list, updatedBy: S.me, updatedAt: serverTimestamp(), lastLogId }, { merge: true });
    try { await batch.commit(); S.calendar = { ...S.calendar, [field]: r.list }; toast(`انحفظت ${note}`); } catch (e) { toast(friendlyError(e)); }
  };
  ['shReg', 'shRam', 'shEid'].forEach(wireShiftEditor);
  $('shRegSave').onclick = () => saveShiftList('shifts', 'shReg', 'الشفتات', regShifts(), true);
  $('rsSave').onclick = () => saveShiftList('ramadanShifts', 'shRam', 'شفتات رمضان', ramadanShifts());
  $('shEidSave').onclick = () => saveShiftList('eidShifts', 'shEid', 'شفتات الأعياد', eidShifts());
  $('impGo').onclick = async () => {
    const file = $('impFile').files[0]; if (!file) return toast('اختر الملف');
    let data; try { data = JSON.parse(await file.text()); } catch { return toast('الملف مو JSON صحيح'); }
    const fresh = (data.employees || []).filter((e) => !S.employees.has(e.email));
    if (!confirm(`استيراد ${fresh.length} موظف جديد + أسماء القادة والمشرفين لكل قسم؟`)) return;
    try {
      toast('جاري الاستيراد…', 20000);
      const emps = Object.fromEntries([...S.employees.entries()].map(([k, e]) => { const r = { ...e }; delete r.shifts; return [k, r]; }));
      for (const e of fresh) emps[e.email] = { email: e.email, nameAr: e.nameAr || '', nameEn: e.nameEn || '', team: e.team || '', role: e.role || '', sheet: e.sheet, group: e.group || e.sheet, order: e.order ?? 999, active: true };
      const batch = writeBatch(db);
      const l0 = addLog(batch, { kind: 'employee', path: 'config/roster', after: { added: fresh.length, total: Object.keys(emps).length }, note: 'استيراد من ملف 2027' });
      batch.set(doc(db, 'config', 'roster'), { emps, updatedBy: S.me, updatedAt: serverTimestamp(), lastLogId: l0 });
      const l1 = addLog(batch, { kind: 'config', path: 'config/sections', after: { sections: Object.keys(data.sections || {}).join(',') }, note: 'استيراد' });
      batch.set(doc(db, 'config', 'sections'), { sections: data.sections || {}, updatedBy: S.me, updatedAt: serverTimestamp(), lastLogId: l1 });
      if (!(await getDoc(doc(db, 'config', 'locks'))).exists()) {
        const l3 = addLog(batch, { kind: 'config', path: 'config/locks', after: { days: 0 }, note: 'تهيئة الإقفال' });
        batch.set(doc(db, 'config', 'locks'), { days: {}, updatedBy: S.me, updatedAt: serverTimestamp(), lastLogId: l3 });
      }
      if (!(await getDoc(doc(db, 'config', 'calendar'))).exists()) {
        const l2 = addLog(batch, { kind: 'config', path: 'config/calendar', after: { holidays: HOLIDAYS.length }, note: 'القيم الافتراضية' });
        batch.set(doc(db, 'config', 'calendar'), { holidays: HOLIDAYS, periods: PERIODS, shifts: SHIFTS, offStatuses: OFF_STATUSES, ...calendarRules(PERIODS, HOLIDAYS, []), updatedBy: S.me, updatedAt: serverTimestamp(), lastLogId: l2 });
      }
      await batch.commit();
      const n = await ensureDocs([...new Set(Object.values(emps).map((e) => e.sheet).concat(Object.keys(data.sections || {})))]);
      toast(`تم استيراد ${fresh.length} موظف وتجهيز ${n} جدول`, 6000); reb();
    } catch (e) { toast(friendlyError(e)); }
  };
  $('ensGo').onclick = async () => {
    try { const n = await ensureDocs(sectionKeys()); toast(n ? `انضاف ${n} جدول ناقص` : 'كل الجداول موجودة'); } catch (e) { toast(friendlyError(e)); }
  };
}

// ---------------- تجهيز الجداول: مستند لكل قسم بالشهر + مستند شفتات لكل قسم ----------------
async function ensureDocs(sheets, assignOnly = false) {
  const months = monthsBetween(FIRST_MONTH + '-01', LAST_MONTH + '-01');
  const [attSnap, shSnap, asSnap] = await Promise.all([assignOnly ? { docs: [] } : getDocs(collection(db, 'att')), assignOnly ? { docs: [] } : getDocs(collection(db, 'shifts')), getDocs(collection(db, 'assign'))]);
  const haveAtt = new Set(attSnap.docs.map((d) => d.id)), haveSh = new Set(shSnap.docs.map((d) => d.id)), haveAs = new Set(asSnap.docs.map((d) => d.id));
  const todo = [];
  for (const sh of sheets) {
    if (!sh) continue;
    if (!haveAs.has(sh)) todo.push({ col: 'assign', id: sh, data: { a: {} } });
    if (assignOnly) continue;
    if (!haveSh.has(sh)) todo.push({ col: 'shifts', id: sh, data: { s: {} } });
    for (const m of months) if (!haveAtt.has(`${sh}_${m}`)) todo.push({ col: 'att', id: `${sh}_${m}`, data: { sheet: sh, month: m, c: {} } });
  }
  await inChunks(todo, async (batch, t) => {
    const lastLogId = addLog(batch, { kind: 'config', path: `${t.col}/${t.id}`, group: t.data.sheet || t.id, note: 'تجهيز جدول' });
    batch.set(doc(db, t.col, t.id), { ...t.data, cells: [], updatedBy: S.me, updatedAt: serverTimestamp(), lastLogId });
  });
  return todo.length;
}
// متى يفتح جدول كل فترة للقائد: يوم 25 من الشهر اللي قبل بدايتها.
// horizon[الشهر] = آخر يوم يقدر القائد يعدله من يوم 25 بهذا الشهر (قبل 25 نستخدم الشهر اللي قبله)
// periodFrom[الفترة] = أول يوم بالفترة (الشفت ينقفل على القائد من هذا اليوم)
// closes[اليوم] = بداية ثالث يوم عمل من الفترة اللي بعده: من هذا اليوم ما يقدر القائد يعدل حالات الفترة القديمة
function calendarRules(periods, holidays = S.calendar.holidays, events = calEvents()) {
  const sorted = [...periods].sort((a, b) => a.from.localeCompare(b.from)), horizon = {}, periodFrom = {}, closes = {};
  const hs = new Set((holidays || []).map((h) => h.date));
  const thirdWorkday = (start) => { let k = start, n = isWorkday(k, hs) ? 1 : 0; while (n < 3) { k = addDays(k, 1); if (isWorkday(k, hs)) n++; } return k; };
  sorted.forEach((p, i) => {
    const close = thirdWorkday(sorted[i + 1]?.from || addDays(p.to, 1));
    for (const k of datesBetween(p.from, p.to)) closes[k] = close;
  });
  for (const m of monthsBetween(prevMonth(prevMonth(FIRST_MONTH)) + '-01', LAST_MONTH + '-01')) {
    const next = sorted.find((p) => p.from > `${m}-25`);
    horizon[m] = next ? next.to : sorted[sorted.length - 1]?.to || '';
  }
  for (const p of sorted) periodFrom[p.key] = p.from;
  // عمود رمضان: يفتح مثل الفترات (يوم 25) وينقفل أول يوم رمضان
  for (const e of events || []) if (e.kind === 'ramadan' && e.from) periodFrom[e.id] = e.from;
  return { horizon, periodFrom, closes };
}

// ---------------- التصدير (نفس شكل الملف) ----------------
// كل الأدوار عدا الاطلاع. كل واحد يصدّر الأقسام اللي يشوفها بس
// ---------------- التقارير ----------------
// ثلاث تقارير بفترة يحددها المستخدم (من/إلى، ممكن تعبر الشهور)، وكل واحد يشوف حسب صلاحيته (نفس أقسام الجدول وفرق الليدر).
// - تقرير الغياب: بانتظار الإثبات + غير مبرر. - تقرير الإجازات: إجازة + مرضية. (طلب عاصم 17 ديسمبر «قسمها كذا»)
// - تقرير الاستئذانات والمهام: سطر لكل يوم استئذان أو مهمة بالوقت والساعات والسبب/نوع المهمة.
// يُحسب بأيام العمل بس. العطلة الرسمية والتكليف ما تنحسب.
const REP_KINDS = {
  month: { title: 'الملخص الشهري' },
  abs: { title: 'تقرير الغياب', sts: ['Pending Proof', 'Unexcused'], total: 'إجمالي الغياب', none: 'ما فيه غياب بهالفترة.' },
  leave: { title: 'تقرير الإجازات', sts: ['Vacation', 'Sick Leave'], total: 'إجمالي الإجازات', none: 'ما فيه إجازات بهالفترة.' },
  exc: { title: 'تقرير الاستئذانات والمهام', sts: ['Excuse', 'Task'] },
  chk: { title: 'ملاحظات الفحص', mgmt: true },
  full: { title: 'التقرير الشامل', mgmt: true },
};
const repKinds = () => Object.entries(REP_KINDS).filter(([, x]) => !x.mgmt || seesAll());
// الأشهر اللي يحتاجها التقرير: ملاحظات الفحص = الشهر الماضي والحالي والجاي (نفس الفحص الأسبوعي)
function repSub() {
  if (S.rep.kind === 'chk') { const m = todayRiyadh().slice(0, 7); subscribeMonths([prevMonth(m), m, addDays(monthEdges(m)[1], 1).slice(0, 7)]); }
  else subscribeRange(S.rep.from, S.rep.to);
}
const REP_HOT = ['Pending Proof', 'Unexcused'];
function repFix() {
  if (!S.rep) { const t = todayRiyadh(), m = t.slice(0, 7) < FIRST_MONTH ? FIRST_MONTH : t.slice(0, 7) > LAST_MONTH ? LAST_MONTH : t.slice(0, 7); const [a, b] = monthEdges(m); S.rep = { from: a, to: b, section: '' }; }
  if (!REP_KINDS[S.rep.kind] || (REP_KINDS[S.rep.kind].mgmt && !seesAll())) S.rep.kind = 'month';
  const min = FIRST_MONTH + '-01', max = monthEdges(LAST_MONTH)[1];
  if (S.rep.from < min) S.rep.from = min; if (S.rep.to > max) S.rep.to = max;
  if (S.rep.to < S.rep.from) S.rep.to = S.rep.from;
  if (datesBetween(S.rep.from, S.rep.to).length > 366) S.rep.to = addDays(S.rep.from, 365);
}
// عدد الساعات بين وقتين (لو النهاية قبل البداية يعني عدّى منتصف الليل). بدون وقت = فاضي
function repHours(a, b) {
  const m = (t) => { const x = /^(\d{1,2}):(\d{2})/.exec(t || ''); return x ? +x[1] * 60 + +x[2] : null; };
  const f = m(a), t = m(b); if (f == null || t == null) return '';
  let d = t - f; if (d < 0) d += 1440;
  return Math.round(d / 6) / 10;
}
function reportData() {
  const { from, to, section, kind } = S.rep, hs = holidaySet(), cols = REP_KINDS[kind].sts;
  const days = datesBetween(from, to).filter((k) => isWorkday(k, hs));
  const sheets = section ? [section] : sectionKeys(), people = [], rows = [];
  for (const sh of sheets) for (const e of empsOf(sh)) {
    const c = { tot: 0 };
    for (const k of days) {
      const eff = effOf(e, k); if (!eff || eff.hol || !cols.includes(eff.status)) continue;
      c[eff.status] = (c[eff.status] || 0) + 1; c.tot++;
      if (kind === 'exc') {
        const r = S.recs.get(`${e.email}_${k}`) || {};
        rows.push({ e, k, st: eff.status, from: r.fromTime || '', to: r.toTime || '', h: repHours(r.fromTime, r.toTime), det: eff.status === 'Task' ? (r.taskRequest || '') : (r.reason || ''), note: r.leaveNote || '' });
      }
    }
    people.push({ e, c });
  }
  const sum = (ps) => ps.reduce((o, p) => { for (const [k, n] of Object.entries(p.c)) o[k] = (o[k] || 0) + n; return o; }, {});
  // الملخص: قسم، وتحته فرقه لو أكثر من فريق
  const groups = [];
  for (const sh of sheets) {
    const list = people.filter((p) => p.e.sheet === sh); if (!list.length) continue;
    const teams = [...new Set(list.map((p) => p.e.team || ''))].sort();
    groups.push({ sheet: sh, n: list.length, c: sum(list), teams: teams.length > 1 ? teams.map((t) => { const ps = list.filter((p) => (p.e.team || '') === t); return { team: t || '—', n: ps.length, c: sum(ps) }; }) : [] });
  }
  people.sort((a, b) => b.c.tot - a.c.tot || (b.c[cols[1]] || 0) - (a.c[cols[1]] || 0) || String(a.e.nameAr).localeCompare(String(b.e.nameAr), 'ar'));
  rows.sort((a, b) => a.k.localeCompare(b.k) || String(a.e.nameAr).localeCompare(String(b.e.nameAr), 'ar'));
  const hours = { Excuse: 0, Task: 0 }; for (const r of rows) if (r.h !== '') hours[r.st] += r.h;
  return { days: days.length, groups, people: people.filter((p) => p.c.tot), rows, cols, all: sum(people), hours };
}
const repNum = (n) => (Math.round(n * 10) / 10).toString();
function renderReport(v) {
  if (role() === 'viewer') { v.innerHTML = ''; return; }
  repFix();
  if (S.rep.kind === 'month') return renderMonthSum(v);
  if (S.rep.kind === 'chk') return renderChecks(v);
  if (S.rep.kind === 'full') return renderFull(v);
  const K = REP_KINDS[S.rep.kind], R = reportData(), cols = R.cols;
  const hd = cols.map((st) => { const si = statusInfo(st); return `<th style="background:${si.color};color:${si.fg}" title="${esc(si.ar)}">${esc(st)}</th>`; }).join('');
  const cell = (c, st) => { const n = c[st] || 0; const si = statusInfo(st); return `<td class="num"${n && REP_HOT.includes(st) ? ` style="background:${si.color};color:${si.fg};font-weight:700"` : ''}>${n || ''}</td>`; };
  const tabs = `<nav class="subtabs">${repKinds().map(([k, x]) => `<button type="button" data-rk="${k}" class="${S.rep.kind === k ? 'on' : ''}">${x.title}</button>`).join('')}</nav>`;
  const bar = `<div class="bar"><span>من</span> <input type="date" id="rFrom" value="${S.rep.from}" min="${FIRST_MONTH}-01" max="${monthEdges(LAST_MONTH)[1]}">
    <span>إلى</span> <input type="date" id="rTo" value="${S.rep.to}" min="${FIRST_MONTH}-01" max="${monthEdges(LAST_MONTH)[1]}">
    <button type="button" id="rThis">هذا الشهر</button><button type="button" id="rPrev">الشهر الماضي</button>
    <select id="rSec">${sectionOptions().replace(/ selected/g, '').replace(`value="${esc(S.rep.section)}"`, `value="${esc(S.rep.section)}" selected`)}</select>
    <span class="sp"></span><button type="button" id="rXls" class="primary">تصدير Excel</button></div>`;
  let body;
  if (S.rep.kind === 'exc') {
    const tr = R.rows.map((r) => { const si = statusInfo(r.st); return `<tr><td>${esc(r.e.nameAr)}</td><td>${esc(r.e.sheet)}</td><td>${esc(r.e.team || '')}</td><td>${r.k}</td><td>${DAY_AR[dayOfWeek(r.k)]}</td><td><span class="pill" style="background:${si.color};color:${si.fg}">${esc(si.ar)}</span></td><td>${esc(r.from)}</td><td>${esc(r.to)}</td><td class="num">${r.h === '' ? '' : repNum(r.h)}</td><td>${esc(r.det)}${r.note ? ` <span class="muted">(${esc(r.note)})</span>` : ''}</td></tr>`; }).join('');
    const ppl = R.people.map((p) => `<tr><td>${esc(p.e.nameAr)}</td><td>${esc(p.e.sheet)}</td><td>${esc(p.e.team || '')}</td>${cols.map((st) => cell(p.c, st)).join('')}</tr>`).join('');
    body = `<p class="muted">أيام العمل بالفترة: ${R.days}. اللي بدون وقت تبقى خانة الوقت والساعات فاضية.</p>
      <div class="stats"><div>استئذان<b>${R.all.Excuse || 0}</b></div><div>ساعات الاستئذان<b>${repNum(R.hours.Excuse)}</b></div><div>مهمة<b>${R.all.Task || 0}</b></div><div>ساعات المهام<b>${repNum(R.hours.Task)}</b></div></div>
      <div class="card wide"><h3>كل الاستئذانات والمهام <span class="muted">(${R.rows.length})</span></h3><div class="tblwrap"><table class="list rep"><thead><tr><th>الاسم</th><th>القسم</th><th>الفريق</th><th>التاريخ</th><th>اليوم</th><th>النوع</th><th>من</th><th>إلى</th><th>الساعات</th><th>السبب / نوع المهمة</th></tr></thead><tbody>${tr || '<tr><td colspan="10" class="muted">ما فيه استئذانات ولا مهام بهالفترة.</td></tr>'}</tbody></table></div></div>
      <div class="card wide"><h3>العدد لكل موظف <span class="muted">(${R.people.length})</span></h3><div class="tblwrap"><table class="list rep"><thead><tr><th>الاسم</th><th>القسم</th><th>الفريق</th>${hd}</tr></thead><tbody>${ppl || '<tr><td colspan="5" class="muted">—</td></tr>'}</tbody></table></div></div>`;
  } else {
    let sum = '';
    for (const g of R.groups) {
      sum += `<tr class="rsec"><td><b>${esc(g.sheet)}</b></td><td class="num">${g.n}</td>${cols.map((st) => cell(g.c, st)).join('')}<td class="num"><b>${g.c.tot || 0}</b></td></tr>`;
      for (const t of g.teams) sum += `<tr class="rteam"><td>${esc(t.team)}</td><td class="num">${t.n}</td>${cols.map((st) => cell(t.c, st)).join('')}<td class="num">${t.c.tot || 0}</td></tr>`;
    }
    const ppl = R.people.map((p) => `<tr><td>${esc(p.e.nameAr)}</td><td>${esc(p.e.sheet)}</td><td>${esc(p.e.team || '')}</td><td>${esc(jobRole(p.e))}</td>${cols.map((st) => cell(p.c, st)).join('')}<td class="num"><b>${p.c.tot || ''}</b></td></tr>`).join('');
    body = `<p class="muted">أيام العمل بالفترة: ${R.days}. العطلة الرسمية والتكليف ما تنحسب. «${K.total}» = ${cols.map((st) => statusInfo(st).ar).join(' + ')}.</p>
      <div class="card wide"><h3>الملخص</h3><div class="tblwrap"><table class="list rep"><thead><tr><th>القسم / الفريق</th><th>الموظفين</th>${hd}<th>${K.total}</th></tr></thead><tbody>${sum || `<tr><td colspan="${cols.length + 3}" class="muted">ما فيه موظفين.</td></tr>`}</tbody></table></div></div>
      <div class="card wide"><h3>الأشخاص <span class="muted">(${R.people.length})</span></h3><div class="tblwrap"><table class="list rep"><thead><tr><th>الاسم</th><th>القسم</th><th>الفريق</th><th>Role</th>${hd}<th>${K.total}</th></tr></thead><tbody>${ppl || `<tr><td colspan="${cols.length + 5}" class="muted">${K.none}</td></tr>`}</tbody></table></div></div>`;
  }
  v.innerHTML = tabs + bar + body;
  const go = () => { repFix(); repSub(); render(); };
  repTabsWire(v);
  $('rFrom').onchange = (ev) => { if (ev.target.value) { S.rep.from = ev.target.value; go(); } };
  $('rTo').onchange = (ev) => { if (ev.target.value) { S.rep.to = ev.target.value; go(); } };
  $('rThis').onclick = () => { const m = todayRiyadh().slice(0, 7); [S.rep.from, S.rep.to] = monthEdges(m); go(); };
  $('rPrev').onclick = () => { const m = prevMonth(todayRiyadh().slice(0, 7)); [S.rep.from, S.rep.to] = monthEdges(m); go(); };
  $('rSec').onchange = (ev) => { S.rep.section = ev.target.value; render(); };
  $('rXls').onclick = () => exportReport(R);
}
// ---------------- الملخص الشهري (إضافة 25 ديسمبر 2026) ----------------
// سطر لكل موظف: الشفت، أيام العمل، عدد كل حالة، ونسبة الحضور. يصدّر Excel بثلاث أوراق: الأقسام، الموظفين، الشفتات.
// نسبة الحضور = (حاضر + عن بُعد + مهمة + استئذان) من أيام عمل الموظف. «خارج الجدول» ما ينحسب من أيامه.
const MS_COLS = ['Active', 'Online', 'Task', 'Excuse', 'Vacation', 'Sick Leave', 'Pending Proof', 'Unexcused'];
const MS_IN = ['Active', 'Online', 'Task', 'Excuse'];
const msRate = (c) => { const base = MS_COLS.reduce((n, k) => n + (c[k] || 0), 0); return base ? Math.round((MS_IN.reduce((n, k) => n + (c[k] || 0), 0) / base) * 1000) / 10 : null; };
function monthSumData() {
  const { from, to, section } = S.rep, days = datesBetween(from, to), hs = holidaySet(), people = [];
  // الشهر ممكن يكون فيه فترتين شفت (مثال: 31 يناير يتبع شفت فبراير)
  const pers = [...S.calendar.periods, ...ramadanPeriods()].filter((p) => p.from <= to && p.to >= from).sort((a, b) => a.from.localeCompare(b.from));
  for (const sh of section ? [section] : sectionKeys()) for (const e of empsOf(sh)) {
    const c = {}; let asg = 0;
    for (const k of days) { const x = effOf(e, k); if (!x) continue; if (x.hol) { if (x.status === 'Assigned') asg++; continue; } if (isWeekend(k)) continue; c[x.status] = (c[x.status] || 0) + 1; }
    people.push({ e, c, asg, rate: msRate(c), shifts: pers.map((p) => shiftOf(e, p.key)) });
  }
  const groups = [...new Set(people.map((p) => p.e.sheet))].map((sheet) => { const l = people.filter((p) => p.e.sheet === sheet), c = {}; for (const p of l) for (const [k, n] of Object.entries(p.c)) c[k] = (c[k] || 0) + n; return { sheet, n: l.length, c, rate: msRate(c), asg: l.reduce((n, p) => n + p.asg, 0) }; });
  return { from, to, pers, people, groups, work: days.filter((k) => isWorkday(k, hs)).length, hol: days.filter((k) => hs.has(k) && !isWeekend(k)).length, planned: to > todayRiyadh() };
}
const monthName = (m) => `${MONTH_AR[+m.slice(5, 7) - 1]} ${m.slice(0, 4)}`;
function renderMonthSum(v) {
  const m = S.rep.from.slice(0, 7), [a, b] = monthEdges(m);
  if (S.rep.from !== a || S.rep.to !== b) { S.rep.from = a; S.rep.to = b; repSub(); }
  const R = monthSumData(), all = {}; for (const g of R.groups) for (const [k, n] of Object.entries(g.c)) all[k] = (all[k] || 0) + n;
  const hd = MS_COLS.map((st) => { const si = statusInfo(st); return `<th style="background:${si.color};color:${si.fg}">${esc(si.ar)}</th>`; }).join('');
  const cells = (c) => MS_COLS.map((st) => `<td class="num"${c[st] && REP_HOT.includes(st) ? ' style="font-weight:700;color:#991b1b"' : ''}>${c[st] || ''}</td>`).join('');
  const pct = (x) => (x == null ? '—' : x + '%');
  v.innerHTML = `<nav class="subtabs">${repKinds().map(([k, x]) => `<button type="button" data-rk="${k}" class="${k === 'month' ? 'on' : ''}">${x.title}</button>`).join('')}</nav>
    <div class="bar"><label>الشهر <select id="msM">${monthsBetween(FIRST_MONTH + '-01', LAST_MONTH + '-01').map((x) => `<option value="${x}" ${x === m ? 'selected' : ''}>${monthName(x)}</option>`).join('')}</select></label>
      <select id="rSec">${sectionOptions().replace(/ selected/g, '').replace(`value="${esc(S.rep.section)}"`, `value="${esc(S.rep.section)}" selected`)}</select><span class="sp"></span><button type="button" id="rXls" class="primary">تصدير Excel</button></div>
    <p class="muted">${R.planned ? 'الشهر ما خلص: الأيام الجاية محسوبة حضور إلا اللي مسجل لها إجازة. ' : ''}أيام العمل ${R.work}${R.hol ? `، والعطل الرسمية ${R.hol}` : ''}. ${R.pers.length ? 'فترات الشفت بهالشهر: ' : 'ما فيه فترات شفت مسجلة لهالشهر'}${R.pers.map((p) => `${esc(p.name)} (${p.from} إلى ${p.to})`).join('، ')}.</p>
    <div class="stats"><div>الموظفين<b>${R.people.length}</b></div><div>نسبة الحضور<b>${pct(msRate(all))}</b></div><div>أيام إجازة<b>${all.Vacation || 0}</b></div><div>أيام مرضية<b>${all['Sick Leave'] || 0}</b></div><div>غياب<b>${(all['Pending Proof'] || 0) + (all.Unexcused || 0)}</b></div></div>
    <div class="card wide"><h3>الأقسام</h3><div class="tblwrap"><table class="list rep"><thead><tr><th>القسم</th><th>الموظفين</th>${hd}<th>تكليف بالعطل</th><th>الحضور</th></tr></thead><tbody>${R.groups.map((g) => `<tr><td><b>${esc(g.sheet)}</b></td><td class="num">${g.n}</td>${cells(g.c)}<td class="num">${g.asg || ''}</td><td class="num"><b>${pct(g.rate)}</b></td></tr>`).join('')}</tbody></table></div></div>
    <div class="card wide"><h3>الموظفين <span class="muted">(${R.people.length})</span></h3><div class="tblwrap"><table class="list rep"><thead><tr><th>الاسم</th><th>القسم</th><th>الفريق</th>${R.pers.map((p) => `<th>شفت ${esc(p.name)}</th>`).join('')}${hd}<th>الحضور</th></tr></thead><tbody>${R.people.map((p) => `<tr><td>${esc(p.e.nameAr)}</td><td>${esc(p.e.sheet)}</td><td>${esc(p.e.team || '')}</td>${p.shifts.map((x) => `<td dir="ltr" style="text-align:right;white-space:nowrap">${esc(x) || '<span class="muted">فاضي</span>'}</td>`).join('')}${cells(p.c)}<td class="num"><b>${pct(p.rate)}</b></td></tr>`).join('')}</tbody></table></div></div>`;
  repTabsWire(v);
  $('msM').onchange = (ev) => { [S.rep.from, S.rep.to] = monthEdges(ev.target.value); repSub(); render(); };
  $('rSec').onchange = (ev) => { S.rep.section = ev.target.value; render(); };
  $('rXls').onclick = () => exportMonthSum(R, m);
}
async function exportMonthSum(R, m) {
  if (!window.ExcelJS) return toast('مكتبة Excel ما تحملت، حدّث الصفحة');
  const wb = new ExcelJS.Workbook(); wb.views = [{ rightToLeft: true }];
  const sheet = (name, title, head, rows, widths) => {
    const ws = wb.addWorksheet(name, { views: [{ rightToLeft: true, state: 'frozen', ySplit: 2, xSplit: 1 }] });
    ws.addRow([title]).font = { bold: true, size: 13 };
    const h = ws.addRow(head); h.font = { bold: true, color: { argb: 'FFFFFFFF' } }; h.eachCell((c) => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0A3456' } }; c.alignment = { horizontal: 'center', wrapText: true }; });
    rows.forEach((r) => ws.addRow(r)); widths.forEach((w, i) => (ws.getColumn(i + 1).width = w)); return ws;
  };
  const st = MS_COLS.map((k) => statusInfo(k).ar), n = (c) => MS_COLS.map((k) => c[k] || 0), rt = (x) => (x == null ? null : x / 100), T = `الملخص الشهري: ${monthName(m)}، أيام العمل ${R.work}${R.planned ? ' (الشهر ما خلص، والأيام الجاية محسوبة حضور)' : ''}`;
  const a = sheet('الأقسام', T, ['القسم', 'الموظفين', ...st, 'تكليف بالعطل', 'نسبة الحضور'], R.groups.map((g) => [g.sheet, g.n, ...n(g.c), g.asg, rt(g.rate)]), [20, 11, ...st.map(() => 12), 13, 13]);
  const b = sheet('الموظفين', T, ['الاسم', 'الايميل', 'القسم', 'الفريق', 'الدور', ...st, 'تكليف بالعطل', 'نسبة الحضور'], R.people.map((p) => [p.e.nameAr, p.e.email, p.e.sheet, p.e.team || '', jobRole(p.e), ...n(p.c), p.asg, rt(p.rate)]), [28, 26, 13, 16, 13, ...st.map(() => 12), 13, 13]);
  a.getColumn(st.length + 4).numFmt = '0.0%'; b.getColumn(st.length + 7).numFmt = '0.0%';
  sheet('الشفتات', `الشفتات: ${monthName(m)}`, ['الاسم', 'القسم', 'الفريق', ...R.pers.map((p) => `${p.name}: ${p.from} إلى ${p.to}`)], R.people.map((p) => [p.e.nameAr, p.e.sheet, p.e.team || '', ...p.shifts]), [28, 13, 16, ...R.pers.map(() => 34)]);
  const buf = await wb.xlsx.writeBuffer(), l = document.createElement('a'); l.href = URL.createObjectURL(new Blob([buf])); l.download = `الملخص الشهري ${m}.xlsx`; l.click(); setTimeout(() => URL.revokeObjectURL(l.href), 5000);
}
function repTabsWire(v) {
  v.querySelectorAll('[data-rk]').forEach((b) => (b.onclick = () => { const was = S.rep.kind; S.rep.kind = b.dataset.rk; repFix(); if ((was === 'chk') !== (S.rep.kind === 'chk')) repSub(); render(); }));
}
async function exportReport(R) {
  if (role() === 'viewer') return;
  if (!window.ExcelJS) return toast('مكتبة Excel ما تحملت، حدّث الصفحة');
  const K = REP_KINDS[S.rep.kind], cols = R.cols, wb = new ExcelJS.Workbook(); wb.views = [{ rightToLeft: true }];
  const fill = (hex) => ({ type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF' + hex.replace('#', '').toUpperCase() } });
  const head = (ws, row, at) => { const r = ws.addRow(row); r.font = { bold: true }; cols.forEach((st, i) => { r.getCell(at + i).fill = fill(statusInfo(st).color); }); };
  const title = `${K.title} من ${S.rep.from} إلى ${S.rep.to} (أيام العمل: ${R.days})`;
  if (S.rep.kind === 'exc') {
    const s1 = wb.addWorksheet('الاستئذانات والمهام', { views: [{ rightToLeft: true, state: 'frozen', ySplit: 2, xSplit: 1 }] });
    s1.addRow([title]).font = { bold: true };
    s1.addRow(['الاسم', 'الايميل', 'القسم', 'الفريق', 'Role', 'التاريخ', 'اليوم', 'النوع', 'من', 'إلى', 'الساعات', 'السبب / نوع المهمة', 'ملاحظة']).font = { bold: true };
    for (const r of R.rows) {
      const x = s1.addRow([r.e.nameAr, r.e.email, r.e.sheet, r.e.team || '', jobRole(r.e), r.k, DAY_AR[dayOfWeek(r.k)], statusInfo(r.st).ar, r.from, r.to, r.h === '' ? null : r.h, r.det, r.note]);
      x.getCell(8).fill = fill(statusInfo(r.st).color);
    }
    [28, 26, 12, 14, 12, 12, 10, 10, 8, 8, 9, 40, 28].forEach((w, i) => (s1.getColumn(i + 1).width = w));
    const s2 = wb.addWorksheet('العدد لكل موظف', { views: [{ rightToLeft: true, state: 'frozen', ySplit: 1, xSplit: 1 }] });
    head(s2, ['الاسم', 'الايميل', 'القسم', 'الفريق', 'Role', ...cols, 'ساعات الاستئذان', 'ساعات المهام'], 6);
    for (const p of R.people) {
      const h = { Excuse: 0, Task: 0 }; for (const r of R.rows) if (r.e === p.e && r.h !== '') h[r.st] += r.h;
      s2.addRow([p.e.nameAr, p.e.email, p.e.sheet, p.e.team || '', jobRole(p.e), ...cols.map((st) => p.c[st] || 0), +repNum(h.Excuse), +repNum(h.Task)]);
    }
    s2.getColumn(1).width = 28; s2.getColumn(2).width = 26;
  } else {
    const s1 = wb.addWorksheet('الملخص', { views: [{ rightToLeft: true, state: 'frozen', ySplit: 2 }] });
    s1.addRow([title]).font = { bold: true };
    head(s1, ['القسم', 'الفريق', 'الموظفين', ...cols, K.total], 4);
    for (const g of R.groups) {
      s1.addRow([g.sheet, 'الكل', g.n, ...cols.map((st) => g.c[st] || 0), g.c.tot || 0]).font = { bold: true };
      for (const t of g.teams) s1.addRow([g.sheet, t.team, t.n, ...cols.map((st) => t.c[st] || 0), t.c.tot || 0]);
    }
    s1.getColumn(1).width = 22; s1.getColumn(2).width = 20;
    const s2 = wb.addWorksheet('الأشخاص', { views: [{ rightToLeft: true, state: 'frozen', ySplit: 1, xSplit: 1 }] });
    head(s2, ['الاسم', 'الايميل', 'القسم', 'الفريق', 'Role', ...cols, K.total], 6);
    for (const p of R.people) {
      const r = s2.addRow([p.e.nameAr, p.e.email, p.e.sheet, p.e.team || '', jobRole(p.e), ...cols.map((st) => p.c[st] || 0), p.c.tot || 0]);
      cols.forEach((st, i) => { if (REP_HOT.includes(st) && p.c[st]) r.getCell(6 + i).fill = fill(statusInfo(st).color); });
    }
    s2.getColumn(1).width = 28; s2.getColumn(2).width = 26;
  }
  const buf = await wb.xlsx.writeBuffer();
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([buf])); a.download = `${K.title} ${S.rep.from} - ${S.rep.to}.xlsx`; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
// ---------------- ملاحظات الفحص (للإدارة والأدمن بس) ----------------
// نفس اللي يفحصه الفحص الأسبوعي والشهري، بس كل ملاحظة بتفاصيلها كاملة: سطر لكل موظف/فريق بكل يوم، ولكل الفرق.
// يشتغل بصلاحية الحساب الداخل نفسه (الإدارة والأدمن يقرون كل الأقسام). طلب عاصم 17 ديسمبر.
const CHK_T = {
  proof: `بانتظار الإثبات تعدى ${PROOF_WORKDAYS} أيام عمل`,
  cov: 'الإجازات تعدت حد الغياب',
  covNone: 'حدود الغياب ما انحطت',
  req: 'طلب تعديل ينتظر اعتماد',
  shift: 'شفت ناقص قبل القفل',
  r1: 'المشرف والقائد إجازة بنفس اليوم',
  r2: 'القائد والـ Co-Leader إجازة بنفس اليوم',
  r3: 'الإجازات تعدت حد الفريق بنفس الشفت',
  sub: 'إجازة بدون موظف بديل',
};
function checkNotes() {
  const now = new Date(), today = todayRiyadh(), ym = today.slice(0, 7);
  const nextYm = addDays(monthEdges(ym)[1], 1).slice(0, 7), end = monthEdges(nextYm)[1];
  const hs = holidaySet(), days = datesBetween(today, end).filter((k) => isWorkday(k, hs));
  const acts = actEmps(), rows = [];
  const add = (t, x) => rows.push({ t, sec: '', team: '', name: '', email: '', k: '', det: '', ...x });
  const nmOf = (em) => S.employees.get(em)?.nameAr || em;
  const st = (e, k) => effective(S.recs.get(`${e.email}_${k}`))?.status;
  const onLeave = (e, k) => COV_ST.includes(st(e, k));
  const people = (xs) => ({ name: xs.map((x) => x.nameAr).join('، '), email: xs.map((x) => x.email).join('، ') });
  // 1) بانتظار الإثبات تعدى المهلة
  for (const r of S.recs.values()) {
    if (r.status !== 'Pending Proof' || !r.proofDeadline) continue;
    const dl = r.proofDeadline.toDate ? r.proofDeadline.toDate() : new Date(r.proofDeadline);
    if (!(now > dl)) continue;
    const e = S.employees.get(r.empId);
    add('proof', { sec: e?.sheet || r.sheet || '', team: e?.team || '', name: nmOf(r.empId), email: r.empId, k: r.date, det: `آخر موعد للإثبات ${todayRiyadh(dl)}، وتحولت Unexcused` });
  }
  // 2) التغطية: من اليوم لآخر الشهر الجاي
  const anyLim = Object.keys(S.cov?.sections || {}).length || Object.keys(S.cov?.teams || {}).length;
  if (!anyLim) add('covNone', { det: 'حدود الغياب ما انحطت في الإعدادات، فما انفحصت التغطية.' });
  for (const sh of allSectionKeys()) for (const k of days) for (const i of covDayIssues(sh, k, (e) => onLeave(e, k))) {
    const mem = i.scope.startsWith('قسم') ? covMembers(sh) : covMembers(sh).filter((e) => `فريق ${e.team} (${sh})` === i.scope);
    add('cov', { sec: sh, team: i.scope.startsWith('قسم') ? 'القسم كله' : i.scope.replace(/^فريق /, '').replace(/ \(.*\)$/, ''), ...people(mem.filter((e) => onLeave(e, k))), k, det: `${i.n} من ${i.size} إجازة (${fmtPct(i.pct)}) والحد ${fmtPct(i.lim)}` });
  }
  // 3) طلبات التعديل اللي تنتظر اعتماد
  for (const r of S.reqs || []) {
    if (r.state !== 'pending') continue;
    const e = S.employees.get(r.empId), at = r.at?.toDate ? r.at.toDate() : null, age = at ? Math.floor((now - at) / 86400e3) : null;
    const what = r.kind === 'assign' ? assignReqText(r) : r.kind === 'shift' ? `تغيير الشفت: ${r.before || 'فاضي'} ← ${r.shift || 'فاضي'}` : `${r.status}${reqDetail(r) ? ` (${reqDetail(r)})` : ''}`;
    add('req', { sec: r.group || e?.sheet || '', team: e?.team || '', name: nmOf(r.empId), email: r.empId || '', k: reqDays(r), det: `${what}. سبب التأخير: ${r.lateReason || '—'}. الطالب: ${nmOf(r.by)}${at ? ` بتاريخ ${todayRiyadh(at)}` : ''}${age != null ? ` (له ${age} يوم)` : ''}` });
  }
  // 4) شفتات الفترة الجاية: من يوم 25 لين تبدأ الفترة، وعمود رمضان لو يبدأ داخلها
  if (+today.slice(8) >= 25) {
    const per = [...(S.calendar.periods || PERIODS)].sort((a, b) => a.from.localeCompare(b.from)).find((x) => x.from > `${ym}-25`);
    if (per && today < per.from) {
      const cols = [{ key: per.key, label: `شفتات فترة ${per.name || per.key}` }, ...ramadanPeriods().filter((r) => r.from >= per.from && r.from <= per.to).map((r) => ({ key: r.key, label: 'عمود رمضان' }))];
      for (const c of cols) for (const e of acts) if (!isFlex(e) && !e.shifts?.[c.key]) add('shift', { sec: e.sheet, team: e.team || '', name: e.nameAr, email: e.email, k: per.from, det: `${c.label} فاضي، والجدول يقفل ${per.from}` });
    }
  }
  // 5) قيود جدولة الإجازات: من اليوم لآخر الشهر الجاي
  const lim = teamShiftLim(), teams = new Map();
  for (const e of acts) { const tk = `${e.sheet}|${teamOf(e)}`; teams.set(tk, [...(teams.get(tk) || []), e]); }
  for (const k of days) {
    for (const [sh, sec] of Object.entries(S.sections)) {
      const sups = (sec.supervisors || []).map((m) => S.employees.get(m)).filter((x) => x && onLeave(x, k));
      const leads = (sec.leads || []).map((m) => S.employees.get(m)).filter((x) => x && onLeave(x, k) && !sups.includes(x));
      if (sups.length && leads.length) add('r1', { sec: sh, ...people([...sups, ...leads]), k, det: `المشرف: ${sups.map((x) => x.nameAr).join('، ')}. القائد: ${leads.map((x) => x.nameAr).join('، ')}` });
    }
    for (const [tk, mem] of teams) {
      const [sh, t] = tk.split('|'), off = mem.filter((e) => onLeave(e, k));
      if (!off.length) continue;
      const tl = off.filter(isTeamLeader), co = off.filter(isCoLead);
      if (tl.length && co.length) add('r2', { sec: sh, team: t || 'القسم كله', ...people([...tl, ...co]), k, det: `القائد: ${tl.map((x) => x.nameAr).join('، ')}. الـ Co-Leader: ${co.map((x) => x.nameAr).join('، ')}` });
      const bySh = new Map(); for (const e of mem) { const s = dayShift(e, k); if (s) bySh.set(s, [...(bySh.get(s) || []), e]); }
      for (const [s, g] of bySh) {
        if (g.length < 2) continue;
        const o = g.filter((e) => onLeave(e, k)), pct = (o.length / g.length) * 100;
        if (pct > lim) add('r3', { sec: sh, team: `${t || 'القسم كله'}${s !== 'flex' ? ` (شفت ${s})` : ' (مرن)'}`, ...people(o), k, det: `${o.length} من ${g.length} إجازة (${fmtPct(pct)}) والحد ${fmtPct(lim)}` });
      }
    }
    for (const e of acts) { const c = S.recs.get(`${e.email}_${k}`); if (c && st(e, k) === 'Vacation' && !c.sub) add('sub', { sec: e.sheet, team: e.team || '', name: e.nameAr, email: e.email, k, det: 'إجازة بدون موظف بديل' }); }
  }
  const order = Object.keys(CHK_T);
  rows.sort((a, b) => order.indexOf(a.t) - order.indexOf(b.t) || String(a.k).localeCompare(String(b.k)) || a.sec.localeCompare(b.sec) || String(a.name).localeCompare(String(b.name), 'ar'));
  const byT = {}; for (const r of rows) byT[r.t] = (byT[r.t] || 0) + 1;
  return { today, end, rows, byT, lim };
}
const chkLabel = (t, lim) => (t === 'r3' ? `الإجازات تعدت ${lim}% من الفريق بنفس الشفت` : CHK_T[t]);
const CHK_MAX = 400;
function renderChecks(v) {
  if (!seesAll()) { S.rep.kind = 'abs'; return render(); }
  const R = checkNotes();
  const tabs = `<nav class="subtabs">${repKinds().map(([k, x]) => `<button type="button" data-rk="${k}" class="${S.rep.kind === k ? 'on' : ''}">${x.title}</button>`).join('')}</nav>`;
  const bar = `<div class="bar"><span class="muted">نفس الفحص الأسبوعي والشهري، لكل الفرق. الإجازات والقيود من اليوم ${R.today} لين ${R.end}.</span><span class="sp"></span><button type="button" id="rXls" class="primary">تصدير Excel</button></div>`;
  const stats = Object.keys(CHK_T).filter((t) => R.byT[t]).map((t) => `<div>${esc(chkLabel(t, R.lim))}<b>${R.byT[t]}</b></div>`).join('');
  const tr = R.rows.slice(0, CHK_MAX).map((r) => `<tr><td>${esc(chkLabel(r.t, R.lim))}</td><td>${esc(r.sec)}</td><td>${esc(r.team)}</td><td>${esc(r.name)}</td><td>${esc(r.k)}</td><td>${esc(r.det)}</td></tr>`).join('');
  v.innerHTML = tabs + bar + (R.rows.length ? `<div class="stats">${stats}</div>
    <div class="card wide"><h3>كل الملاحظات <span class="muted">(${R.rows.length})</span></h3>${R.rows.length > CHK_MAX ? `<p class="muted">يظهر هنا أول ${CHK_MAX}، والكل في ملف Excel.</p>` : ''}
    <div class="tblwrap"><table class="list rep"><thead><tr><th>الملاحظة</th><th>القسم</th><th>الفريق</th><th>الاسم</th><th>التاريخ</th><th>التفاصيل</th></tr></thead><tbody>${tr}</tbody></table></div></div>`
    : '<p class="muted">ما فيه ملاحظات. كل شي سليم.</p>');
  repTabsWire(v);
  $('rXls').onclick = () => exportChecks(R);
}
async function exportChecks(R) {
  if (!seesAll()) return;
  if (!window.ExcelJS) return toast('مكتبة Excel ما تحملت، حدّث الصفحة');
  const wb = new ExcelJS.Workbook(); wb.views = [{ rightToLeft: true }];
  const s1 = wb.addWorksheet('الملاحظات', { views: [{ rightToLeft: true, state: 'frozen', ySplit: 2 }] });
  s1.addRow([`ملاحظات الفحص (${R.today}): ${R.rows.length} ملاحظة. الإجازات والقيود من ${R.today} إلى ${R.end}`]).font = { bold: true };
  s1.addRow(['الملاحظة', 'القسم', 'الفريق', 'الاسم', 'الايميل', 'التاريخ', 'اليوم', 'التفاصيل']).font = { bold: true };
  for (const r of R.rows) s1.addRow([chkLabel(r.t, R.lim), r.sec, r.team, r.name, r.email, r.k, /^\d{4}-\d{2}-\d{2}$/.test(r.k) ? DAY_AR[dayOfWeek(r.k)] : '', r.det]);
  [34, 14, 22, 36, 34, 14, 10, 70].forEach((w, i) => (s1.getColumn(i + 1).width = w));
  s1.getColumn(8).alignment = { wrapText: true, vertical: 'top' };
  const s2 = wb.addWorksheet('العدد', { views: [{ rightToLeft: true, state: 'frozen', ySplit: 1 }] });
  const secs = [...new Set(R.rows.map((r) => r.sec).filter(Boolean))].sort();
  s2.addRow(['الملاحظة', 'العدد', ...secs]).font = { bold: true };
  for (const t of Object.keys(CHK_T)) {
    if (!R.byT[t]) continue;
    s2.addRow([chkLabel(t, R.lim), R.byT[t], ...secs.map((sh) => R.rows.filter((r) => r.t === t && r.sec === sh).length)]);
  }
  s2.getColumn(1).width = 40;
  const buf = await wb.xlsx.writeBuffer();
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([buf])); a.download = `ملاحظات الفحص ${R.today}.xlsx`; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
// التقرير الشامل (طلب عاصم 17 ديسمبر، الشكل الثاني): سطر لكل موظف لكل يوم بالفترة، للإدارة والأدمن بس.
// التاريخ واليوم والاسم والقسم والفريق والدور والشفت وحالة اليوم والملاحظة (البديل، وقت الاستئذان، رقم سهل، السبب...).
// نهاية الأسبوع بدون خانة ما تطلع. العطلة الرسمية تطلع باسمها.
const FULL_MAX = 400;
function fullData() {
  const { from, to, section } = S.rep, days = datesBetween(from, to), rows = [], cnt = {};
  const sheets = section ? [section] : sectionKeys();
  for (const k of days) for (const sh of sheets) for (const e of empsOf(sh)) {
    const eff = effOf(e, k); if (!eff) continue;
    const rec = S.recs.get(`${e.email}_${k}`), st = eff.status;
    let label = stLabel(st) + (st === 'Assigned' ? ' (تكليف)' : '') + (eff.auto ? ' (تلقائي)' : '');
    let note = '';
    if (eff.hol) { if (st === 'Holiday') label = 'عطلة رسمية'; note = holidayName(k) || ''; }
    else if (rec && !eff.dflt) note = detailText({ ...rec, st, auto: eff.auto });
    const sft = shiftOf(e, periodFor(k, S.calendar.periods || [])?.key, k) || '';
    rows.push({ e, k, st, label, note, sft });
    cnt[st] = (cnt[st] || 0) + 1;
  }
  return { days: days.length, rows, cnt };
}
function renderFull(v) {
  if (!seesAll()) { S.rep.kind = 'abs'; return render(); }
  const R = fullData();
  const tabs = `<nav class="subtabs">${repKinds().map(([k, x]) => `<button type="button" data-rk="${k}" class="${S.rep.kind === k ? 'on' : ''}">${x.title}</button>`).join('')}</nav>`;
  const bar = `<div class="bar"><span>من</span> <input type="date" id="rFrom" value="${S.rep.from}" min="${FIRST_MONTH}-01" max="${monthEdges(LAST_MONTH)[1]}">
    <span>إلى</span> <input type="date" id="rTo" value="${S.rep.to}" min="${FIRST_MONTH}-01" max="${monthEdges(LAST_MONTH)[1]}">
    <button type="button" id="rThis">هذا الشهر</button><button type="button" id="rPrev">الشهر الماضي</button>
    <select id="rSec">${sectionOptions().replace(/ selected/g, '').replace(`value="${esc(S.rep.section)}"`, `value="${esc(S.rep.section)}" selected`)}</select>
    <span class="sp"></span><button type="button" id="rXls" class="primary">تصدير Excel</button></div>`;
  const order = ['Active', 'Online', 'Vacation', 'Sick Leave', 'Pending Proof', 'Unexcused', 'Excuse', 'Task', 'Holiday', 'Assigned'];
  const sts = [...order.filter((s) => R.cnt[s]), ...Object.keys(R.cnt).filter((s) => !order.includes(s))];
  const stats = sts.map((s) => `<div>${esc(s === 'Holiday' ? 'عطلة رسمية' : stLabel(s) + (s === 'Assigned' ? ' (تكليف)' : ''))}<b>${R.cnt[s]}</b></div>`).join('');
  const tr = R.rows.slice(0, FULL_MAX).map((r) => { const si = statusInfo(r.st); return `<tr><td>${r.k}</td><td>${DAY_AR[dayOfWeek(r.k)]}</td><td>${esc(r.e.nameAr)}</td><td>${esc(r.e.sheet)}</td><td>${esc(r.e.team || '')}</td><td>${esc(jobRole(r.e))}</td><td>${esc(r.sft)}</td><td>${si ? `<span class="pill" style="background:${si.color};color:${si.fg}">${esc(r.label)}</span>` : esc(r.label)}</td><td>${esc(r.note)}</td></tr>`; }).join('');
  v.innerHTML = tabs + bar + `<p class="muted">سطر لكل موظف لكل يوم (${R.days} يوم). نهاية الأسبوع ما تطلع إلا لو لها خانة.</p>
    <div class="stats"><div>السطور<b>${R.rows.length}</b></div>${stats}</div>
    <div class="card wide"><h3>التقرير الشامل <span class="muted">(${R.rows.length})</span></h3>${R.rows.length > FULL_MAX ? `<p class="muted">يظهر هنا أول ${FULL_MAX} سطر، والكل في ملف Excel.</p>` : ''}
    <div class="tblwrap"><table class="list rep"><thead><tr><th>التاريخ</th><th>اليوم</th><th>الاسم</th><th>القسم</th><th>الفريق</th><th>Role</th><th>الشفت</th><th>الحالة</th><th>الملاحظة</th></tr></thead><tbody>${tr || '<tr><td colspan="9" class="muted">ما فيه موظفين بهالفترة.</td></tr>'}</tbody></table></div></div>`;
  const go = () => { repFix(); repSub(); render(); };
  repTabsWire(v);
  $('rFrom').onchange = (ev) => { if (ev.target.value) { S.rep.from = ev.target.value; go(); } };
  $('rTo').onchange = (ev) => { if (ev.target.value) { S.rep.to = ev.target.value; go(); } };
  $('rThis').onclick = () => { const m = todayRiyadh().slice(0, 7); [S.rep.from, S.rep.to] = monthEdges(m); go(); };
  $('rPrev').onclick = () => { const m = prevMonth(todayRiyadh().slice(0, 7)); [S.rep.from, S.rep.to] = monthEdges(m); go(); };
  $('rSec').onchange = (ev) => { S.rep.section = ev.target.value; render(); };
  $('rXls').onclick = () => exportFull(R);
}
async function exportFull(R) {
  if (!seesAll()) return;
  if (!window.ExcelJS) return toast('مكتبة Excel ما تحملت، حدّث الصفحة');
  const wb = new ExcelJS.Workbook(); wb.views = [{ rightToLeft: true }];
  const fill = (hex) => ({ type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF' + hex.replace('#', '').toUpperCase() } });
  const ws = wb.addWorksheet('التقرير الشامل', { views: [{ rightToLeft: true, state: 'frozen', ySplit: 2 }] });
  ws.addRow([`التقرير الشامل من ${S.rep.from} إلى ${S.rep.to}${S.rep.section ? ` (${S.rep.section})` : ''}: ${R.rows.length} سطر`]).font = { bold: true };
  ws.addRow(['التاريخ', 'اليوم', 'الاسم', 'الايميل', 'القسم', 'الفريق', 'Role', 'الشفت', 'الحالة', 'الملاحظة']).font = { bold: true };
  for (const r of R.rows) {
    const x = ws.addRow([r.k, DAY_AR[dayOfWeek(r.k)], r.e.nameAr, r.e.email, r.e.sheet, r.e.team || '', jobRole(r.e) || '', r.sft, r.label, r.note]);
    const si = statusInfo(r.st); if (si && r.st !== 'Active') { x.getCell(9).fill = fill(si.color); x.getCell(9).font = { color: { argb: 'FF' + String(si.fg || '#000').replace('#', '').toUpperCase().padEnd(6, '0').slice(0, 6) } }; }
  }
  [12, 10, 30, 30, 14, 18, 12, 26, 20, 70].forEach((w, i) => (ws.getColumn(i + 1).width = w));
  ws.getColumn(10).alignment = { wrapText: true, vertical: 'top' };
  ws.autoFilter = { from: { row: 2, column: 1 }, to: { row: 2, column: 10 } };
  const buf = await wb.xlsx.writeBuffer();
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([buf])); a.download = `التقرير الشامل ${S.rep.from} - ${S.rep.to}.xlsx`; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
function renderExport(v) {
  if (role() === 'viewer') { v.innerHTML = ''; return; }
  if (v.dataset.built === 'export') return; v.dataset.built = 'export';
  v.innerHTML = `<div class="card narrow"><h3>تصدير Excel</h3>
    <p class="muted">نفس شكل ملف الحضور: شيت لكل قسم${seesAll() ? '' : isLeader() ? ' (فريقك)' : ' من أقسامك'}، وشيت الإجازات وبانتظار الإثبات${isLeader() ? '' : '، وسجل التغييرات'}.</p>
    <div class="bar">من <input type="date" id="xFrom"> إلى <input type="date" id="xTo"><button id="xGo" class="primary">صدّر</button></div></div>`;
  $('xGo').onclick = () => exportExcel($('xFrom').value, $('xTo').value);
}
async function exportExcel(from, to) {
  if (role() === 'viewer') return;
  if (!from || !to || to < from) return toast('حدد الفترة');
  if (!window.ExcelJS) return toast('مكتبة Excel ما تحملت، حدّث الصفحة');
  toast('جاري التجهيز…', 10000);
  const ms = monthsBetween(from, to), docs = [];
  if (seesAll()) for (let i = 0; i < ms.length; i += 10) docs.push(...(await getDocs(query(collection(db, 'att'), where('month', 'in', ms.slice(i, i + 10))))).docs.map((d) => d.data()));
  else for (const sh of myGroups()) for (const m of ms) { const d = await getDoc(doc(db, 'att', `${sh}_${m}`)); if (d.exists()) docs.push(d.data()); }
  const recs = expandAtt(docs);
  // في الإكسل المكلّف يطلع Active (طلب عاصم)
  const effX = (e, k) => { if (holidaySet().has(k) && holidayAt(k)) { const x = effOf(e, k); return x.status === 'Assigned' ? { ...x, status: 'Active' } : x; } const r = recs.get(`${e.email}_${k}`); return r ? effective(r) : isWorkday(k, holidaySet()) ? { status: 'Active' } : null; };
  const dates = datesBetween(from, to);
  const wb = new ExcelJS.Workbook(); wb.views = [{ rightToLeft: true }];
  const fill = (hex) => ({ type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF' + hex.replace('#', '').toUpperCase() } });
  const cols = shiftCols(dates);
  // عمود «شفت العيد» قبل أول يوم من كل عطلة فيها مكلّف بشفت (الخانات نفسها تبقى Active)
  const evWithShift = new Set();
  for (const a of S.assignDocs.values()) for (const [key, val] of Object.entries(a || {})) if (typeof val === 'string' && val) evWithShift.add(key.split('|')[1]);
  for (let i = cols.length - 1; i >= 0; i--) {
    const k = cols[i].date, h = k && holidayAt(k);
    if (h && evWithShift.has(h.ev.id) && (k === dates[0] || h.n === 1)) cols.splice(i, 0, { eid: h.ev });
  }
  const eidShiftOf = (e, ev) => {
    const ds = datesBetween(ev.from, ev.to).map((k, i) => ({ k, n: i + 1 })).filter(({ k }) => k >= from && k <= to), got = ds.map(({ k, n }) => ({ n, sh: assignShift(e, k) })).filter((x) => x.sh);
    if (!got.length) return '';
    return new Set(got.map((x) => x.sh)).size === 1 && got.length === ds.filter(({ k }) => isAssigned(e, k)).length ? got[0].sh : got.map((x) => `يوم ${x.n}: ${x.sh}`).join('، ');
  };
  const leaveRows = [];
  for (const sh of sectionKeys()) {
    const emps = empsOf(sh); if (!emps.length) continue;
    const ws = wb.addWorksheet(sh.slice(0, 31), { views: [{ rightToLeft: true, state: 'frozen', xSplit: 1, ySplit: 1 }] });
    ws.addRow(['الاسم', 'الايميل', 'Name', 'الفريق', 'role', 'إجمالي أيام الإجازة (Vacation + Sick Leave)', `رصيد الإجازات المتبقي ${S.leave.year || LEAVE_YEAR}`, `محجوز (Pending Proof)`, ...cols.map((c) => c.eid ? `شفت ${c.eid.name}` : c.shift ? (c.shift.ramadan ? 'شفت رمضان' : 'الشفت') : c.date)]).font = { bold: true };
    for (const e of emps) {
      let leaves = 0; const vals = [], fills = [];
      for (const c of cols) {
        if (c.eid) { const x = eidShiftOf(e, c.eid); vals.push(x); fills.push(x ? '#ede9fe' : null); continue; }
        if (c.shift) { vals.push(shiftOf(e, c.shift.key)); fills.push(c.shift.ramadan ? '#fef3c7' : '#e7f6ec'); continue; }
        const eff = effX(e, c.date);
        if (eff && ['Vacation', 'Sick Leave'].includes(eff.status)) leaves++;
        vals.push(eff ? eff.status : ''); fills.push(eff ? statusInfo(eff.status).color : holidayName(c.date) ? '#e0e7ff' : isWeekend(c.date) ? '#f1f1f1' : null);
      }
      const b = balanceOf(e);
      const row = ws.addRow([e.nameAr, e.email, e.nameEn, e.team, e.role, leaves, b ? b.left : 'بدون رصيد', b ? b.reserved : '', ...vals]);
      fills.forEach((f, i) => { if (f) row.getCell(9 + i).fill = fill(f); });
      if (b && b.left <= 5) row.getCell(7).fill = fill(b.left <= 0 ? '#fecaca' : '#fde68a');
      if (isLeadRow(e)) row.getCell(1).font = { bold: true };
      else if (isCoLead(e)) row.getCell(1).fill = fill('#e6e0f5');
    }
    ws.getColumn(1).width = 28; ws.getColumn(2).width = 26; ws.getColumn(3).width = 24;
    // سجل الإجازات: صف لكل فترة متصلة بنفس الحالة ورقم سهل
    for (const e of emps) {
      let run = null;
      const flush = () => { if (run) leaveRows.push(run); run = null; };
      for (const k of dates) {
        const rec = recs.get(`${e.email}_${k}`), eff = effective(rec);
        if (!eff || !['Vacation', 'Sick Leave', 'Pending Proof', 'Unexcused'].includes(eff.status)) { if (isWorkday(k, holidaySet())) flush(); continue; }
        const key = eff.status + '|' + (rec.sahl || '') + '|' + (rec.sahlDate || '') + '|' + (rec.sub || '');
        if (run && run.key === key) run.to = k;
        else { flush(); run = { key, email: e.email, name: e.nameAr, sheet: e.sheet, status: eff.status, from: k, to: k, sahl: rec.sahl || '', sahlDate: rec.sahlDate || '', leaveNote: rec.leaveNote || '', sub: subName(rec.sub), deadline: rec.proofDeadline?.toDate().toISOString().slice(0, 10) || '', auto: eff.auto }; }
      }
      flush();
    }
  }
  const lw = wb.addWorksheet('Pending Proof & Leaves', { views: [{ rightToLeft: true }] });
  lw.addRow(['م', 'الإيميل', 'الاسم', 'الإدارة / الشيت', 'نوع الحالة', 'من', 'إلى', 'رقم طلب "سهل"', 'تاريخ التقديم في "سهل"', 'آخر موعد للإثبات', 'ملاحظات', 'الموظف البديل']).font = { bold: true };
  leaveRows.forEach((r, i) => lw.addRow([i + 1, r.email, r.name, r.sheet, r.status, r.from, r.to, r.sahl, r.sahlDate, r.deadline, r.auto ? 'تحوّلت تلقائياً لانتهاء المهلة' : r.leaveNote, r.sub]));
  // السجل: الإدارة والأدمن الكل، والمشرف ورئيس القسم أقسامهم بس (تغييرات الحضور والشفتات والتكليف والطلبات والفرق)
  const logDocs = isLeader() ? null : seesAll() ? (await getDocs(query(collection(db, 'logs'), where('date', '>=', from), where('date', '<=', to)))).docs
    : (S.user.groups || []).length ? (await Promise.all(Array.from({ length: Math.ceil(S.user.groups.length / 6) }, (_, i) => S.user.groups.slice(i * 6, i * 6 + 6))
        .map((g) => getDocs(query(collection(db, 'logs'), where('group', 'in', g), where('kind', 'in', LOG_SHARED_KINDS)))))).flatMap((x) => x.docs).filter((d) => { const k = d.data().date || ''; return k >= from && k <= to; }) : [];
  const logs = { docs: logDocs || [] };
  const gw = logDocs ? wb.addWorksheet('سجل التغييرات', { views: [{ rightToLeft: true }] }) : { addRow: () => ({}) };
  gw.addRow(['الوقت', 'بواسطة', 'النوع', 'الموظف', 'اليوم', 'قبل', 'بعد', 'ملاحظة']).font = { bold: true };
  logs.docs.map((d) => d.data()).sort((a, b) => (a.at?.toMillis() || 0) - (b.at?.toMillis() || 0)).forEach((l) =>
    gw.addRow([l.at?.toDate().toISOString().replace('T', ' ').slice(0, 19), l.by, l.kind, S.employees.get(l.empId)?.nameAr || l.empId, l.date, JSON.stringify(l.before || ''), JSON.stringify(l.after || ''), l.note]));
  const buf = await wb.xlsx.writeBuffer();
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([buf])); a.download = `Attendance_${from}_${to}.xlsx`; a.click();
  toast('تم التصدير');
}

// ---------------- قراءة ملف الحسابات (الإيميل + الرقم الوظيفي). الملف يبقى على جهاز الأدمن وما ينرفع ----------------
async function readAccountsFile(file) {
  let table = [];
  if (/\.csv$/i.test(file.name)) {
    table = (await file.text()).replace(/^\ufeff/, '').split(/\r?\n/).filter((l) => l.trim()).map((l) => l.split(/[,;\t]/).map((c) => c.replace(/^"|"$/g, '').trim()));
  } else {
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(await file.arrayBuffer());
    wb.worksheets[0].eachRow((row) => table.push(row.values.slice(1).map((c) => String(c?.text ?? c?.result ?? c ?? '').trim())));
  }
  if (table.length < 2) throw new Error('الملف فاضي');
  const head = table[0].map((h) => h.toLowerCase());
  const ie = head.findIndex((h) => /mail|ايميل|إيميل|البريد/.test(h));
  const ino = head.findIndex((h) => /الرقم الوظيفي|رقم وظيفي|الرقم|employee|emp|id|no/.test(h));
  if (ie < 0 || ino < 0) throw new Error('لازم يكون في أول صف عنوان "الإيميل" وعنوان "الرقم الوظيفي"');
  return table.slice(1).map((r) => ({ email: (r[ie] || '').toLowerCase(), empNo: (r[ino] || '').replace(/\s/g, '') })).filter((r) => r.email.includes('@'));
}

// ---------------- أول دخول: لازم يغير كلمة المرور (الرقم الوظيفي) ----------------
function forceChange() {
  openDialog(`<h3>أول دخول: غيّر كلمة المرور</h3>
    <p class="muted">دخلت بكلمة أول دخول (RER + رقمك الوظيفي). اختر كلمة مرور جديدة (8 خانات أو أكثر) عشان محد يدخل باسمك.</p>
    <label>كلمة أول دخول (RER + رقمك الوظيفي) <input type="password" id="fcOld" autocomplete="current-password"></label>
    <label>كلمة المرور الجديدة <input type="password" id="fcNew" autocomplete="new-password"></label>
    <label>أعد كتابتها <input type="password" id="fcNew2" autocomplete="new-password"></label>
    <p id="fcErr" class="err"></p>
    <div class="bar"><button id="fcOut" value="out">خروج</button><button id="fcGo" class="primary" value="">حفظ</button></div>`);
  $('dlg').oncancel = (ev) => ev.preventDefault();
  $('fcOut').onclick = () => { $('dlg').oncancel = null; signOut(auth); };
  $('fcGo').onclick = async (ev) => {
    ev.preventDefault();
    const o = $('fcOld').value, n = $('fcNew').value;
    if (n.length < 8) return ($('fcErr').textContent = 'لازم 8 خانات أو أكثر');
    if (n !== $('fcNew2').value) return ($('fcErr').textContent = 'الكلمتين مو متطابقة');
    if (n.toUpperCase() === o.toUpperCase() || n.replace(/\D/g, '') === n && o.toUpperCase().endsWith(n)) return ($('fcErr').textContent = 'اختر كلمة غير الرقم الوظيفي');
    $('fcGo').disabled = true;
    try {
      await reauthenticateWithCredential(auth.currentUser, EmailAuthProvider.credential(auth.currentUser.email, o));
      await updatePassword(auth.currentUser, n);
      const batch = writeBatch(db);
      const lastLogId = addLog(batch, { kind: 'self', path: `users/${S.me}`, note: 'غيّر كلمة المرور بعد أول دخول' });
      batch.update(doc(db, 'users', S.me), { mustChange: false, updatedBy: S.me, updatedAt: serverTimestamp(), lastLogId });
      await batch.commit();
      $('dlg').oncancel = null; $('dlg').close();
      location.reload();
    } catch (e) {
      $('fcErr').textContent = e.code === 'auth/invalid-credential' || e.code === 'auth/wrong-password' ? 'كلمة أول دخول غلط (RER + رقمك الوظيفي)' : friendlyError(e);
      $('fcGo').disabled = false;
    }
  };
}
