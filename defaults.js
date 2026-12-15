// القيم الافتراضية (مأخوذة من ملف Attendance_System_2027 – شيت Lists وتعليمات الحضور)
// ما فيها أي بيانات موظفين. الأدمن يقدر يعدل العطل وفترات الشفت من صفحة الإدارة.

export const STATUSES = [
  { key: 'Active',        ar: 'حاضر',                 color: '#d9f2e3', fg: '#14532d', needs: '' },
  { key: 'Online',        ar: 'عن بُعد',              color: '#dbeafe', fg: '#1e3a8a', needs: '' },
  { key: 'Vacation',      ar: 'إجازة',                color: '#fde68a', fg: '#713f12', needs: 'sahl' },
  { key: 'Sick Leave',    ar: 'إجازة مرضية',          color: '#fbcfe8', fg: '#831843', needs: 'sahl' },
  { key: 'Excuse',        ar: 'استئذان',              color: '#e9d5ff', fg: '#581c87', needs: 'excuse' },
  { key: 'Task',          ar: 'مهمة',                 color: '#cffafe', fg: '#164e63', needs: 'task' },
  { key: 'Pending Proof', ar: 'غياب – بانتظار الإثبات', color: '#fed7aa', fg: '#7c2d12', needs: '' },
  { key: 'Unexcused',     ar: 'غياب غير مبرر',        color: '#fecaca', fg: '#7f1d1d', needs: 'admin' },
  { key: 'Off',           ar: 'خارج الجدول',          color: '#e5e7eb', fg: '#374151', needs: '' },
];

// حالات تلقائية (ما يختارها أحد من القائمة): العطلة الرسمية للكل، والتكليف لمن أسنده القائد بيوم العيد
export const AUTO_STATUSES = [
  { key: 'Holiday',  ar: 'عطلة رسمية', color: '#e0e7ff', fg: '#3730a3', needs: 'auto' },
  { key: 'Assigned', ar: 'تكليف',      color: '#a5b4fc', fg: '#1e1b4b', needs: 'auto' },
];

// حالات موقفة مؤقتاً من البداية (الأدمن يشغلها من صفحة الإدارة)
export const OFF_STATUSES = ['Online'];

export const SHIFTS = ['8 AM - 4 PM', '10 AM - 6 PM', '4 PM - 12 AM', '5 PM - 1 AM'];

export const PERIODS = [
  { key: '2027-01', name: 'يناير',  from: '2027-01-01', to: '2027-01-30' },
  { key: '2027-02', name: 'فبراير', from: '2027-01-31', to: '2027-02-27' },
  { key: '2027-03', name: 'مارس',   from: '2027-02-28', to: '2027-04-03' },
  { key: '2027-04', name: 'أبريل',  from: '2027-04-04', to: '2027-05-01' },
  { key: '2027-05', name: 'مايو',   from: '2027-05-02', to: '2027-05-29' },
  { key: '2027-06', name: 'يونيو',  from: '2027-05-30', to: '2027-07-03' },
  { key: '2027-07', name: 'يوليو',  from: '2027-07-04', to: '2027-07-31' },
  { key: '2027-08', name: 'أغسطس',  from: '2027-08-01', to: '2027-09-04' },
  { key: '2027-09', name: 'سبتمبر', from: '2027-09-05', to: '2027-10-02' },
  { key: '2027-10', name: 'أكتوبر', from: '2027-10-03', to: '2027-10-30' },
  { key: '2027-11', name: 'نوفمبر', from: '2027-10-31', to: '2027-12-04' },
  { key: '2027-12', name: 'ديسمبر', from: '2027-12-05', to: '2027-12-31' },
];

export const HOLIDAYS = [
  { date: '2027-02-22', name: 'يوم التأسيس' },
  { date: '2027-03-09', name: 'عيد الفطر (متوقع)' },
  { date: '2027-03-10', name: 'عيد الفطر (متوقع)' },
  { date: '2027-03-11', name: 'عيد الفطر (متوقع)' },
  { date: '2027-03-12', name: 'عيد الفطر (متوقع)' },
  { date: '2027-05-15', name: 'يوم عرفة وعيد الأضحى (متوقع)' },
  { date: '2027-05-16', name: 'يوم عرفة وعيد الأضحى (متوقع)' },
  { date: '2027-05-17', name: 'يوم عرفة وعيد الأضحى (متوقع)' },
  { date: '2027-05-18', name: 'يوم عرفة وعيد الأضحى (متوقع)' },
  { date: '2027-09-23', name: 'اليوم الوطني' },
];

// المناسبات: العطل الرسمية (kind: holiday) ورمضان (kind: ramadan). الهجرية بتواريخ أم القرى المتوقعة (expected)
// والأدمن يقدّم أو يأخر يوم بعد إعلان الرؤية. id ثابت عشان التكليف (برقم يوم العيد) يمشي مع التاريخ
export const EVENTS = [
  { id: 'founding-2027', name: 'يوم التأسيس',          kind: 'holiday', from: '2027-02-22', to: '2027-02-22', expected: false },
  { id: 'ramadan-1448',  name: 'رمضان',                kind: 'ramadan', from: '2027-02-08', to: '2027-03-08', expected: true },
  { id: 'fitr-1448',     name: 'عيد الفطر',            kind: 'holiday', from: '2027-03-09', to: '2027-03-12', expected: true },
  { id: 'adha-1448',     name: 'يوم عرفة وعيد الأضحى', kind: 'holiday', from: '2027-05-15', to: '2027-05-18', expected: true },
  { id: 'national-2027', name: 'اليوم الوطني',         kind: 'holiday', from: '2027-09-23', to: '2027-09-23', expected: false },
];
// التكليف يفتح قبل أول يوم بالعطلة بأسبوعين، وينقفل قبله بثلاثة أيام (بعدها بطلب تعديل)
export const ASSIGN_OPEN_DAYS = 14;
export const ASSIGN_LOCK_DAYS = 3;

// ترتيب الأقسام كما في الملف (QA و CI منفصلين)
export const SECTION_ORDER = ['CR', 'MG - SR', 'DT - MR', 'QC', 'QA', 'CI', 'Performance', 'Support'];

export const PROOF_WORKDAYS = 3;          // مهلة الإثبات
export const WEEKEND = [5, 6];            // الجمعة والسبت (getUTCDay)
export const FIRST_MONTH = '2026-12';     // أول شهر يظهر في القائمة
export const LAST_MONTH = '2027-12';

// رصيد الإجازات: السنة والرصيد الافتراضي. الاستثناءات (رصيد مختلف أو بدون رصيد) يحددها الأدمن في config/leave
export const LEAVE_YEAR = 2027;
export const LEAVE_BASE = 30;
