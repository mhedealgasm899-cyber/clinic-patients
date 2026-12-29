'use strict';
/* لوحة تحكم تطبيق مرضى العيادة — Supabase للحسابات والاشتراكات والإشعارات فقط. */

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const SUPABASE_URL = window.CLINIC_SUPABASE_URL || '';
const SUPABASE_PUBLISHABLE_KEY = window.CLINIC_SUPABASE_PUBLISHABLE_KEY || '';
const SUPABASE_CDN_URL = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2';
const supabaseConfigured = () => Boolean(SUPABASE_URL && SUPABASE_PUBLISHABLE_KEY);
const supabaseLibraryReady = () => Boolean(window.supabase && window.supabase.createClient);
let sb = supabaseConfigured() && supabaseLibraryReady()
  ? window.supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY)
  : null;
let supabaseLibraryPromise = null;
async function ensureSupabaseClient() {
  if (!supabaseConfigured()) return null;
  if (sb) return sb;
  if (!navigator.onLine) return null;
  if (!supabaseLibraryPromise) {
    supabaseLibraryPromise = new Promise((resolve) => {
      if (supabaseLibraryReady()) { resolve(true); return; }
      const script = document.createElement('script');
      script.src = SUPABASE_CDN_URL;
      script.onload = () => resolve(supabaseLibraryReady());
      script.onerror = () => resolve(false);
      document.head.appendChild(script);
    }).finally(() => { supabaseLibraryPromise = null; });
  }
  if (await supabaseLibraryPromise) {
    sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY);
    bindAuthStateChange();
  }
  return sb;
}
const adminNeedsInternetMessage = 'لوحة التحكم تفتح من ذاكرة الجهاز دون نت، لكن إدارة الحسابات والاشتراكات والإشعارات تحتاج إنترنتاً. اتصل بالإنترنت ثم حدّث الصفحة أو سجل الدخول.';
let authStateBound = false;
function bindAuthStateChange() {
  if (!sb || authStateBound) return;
  authStateBound = true;
  sb.auth.onAuthStateChange((event) => {
    if (event === 'SIGNED_OUT') showLogin('');
  });
}

let doctors = [];
let adminProfile = null;

function loginMessage(msg) { $('adminLoginMessage').textContent = msg || ''; }
function adminMessage(msg) { $('adminMessage').textContent = msg || ''; }
function notificationMessage(msg) { $('notificationMessage').textContent = msg || ''; }

function daysRemaining(profile) {
  const end = new Date(profile.subscription_end).getTime();
  if (!Number.isFinite(end)) return 0;
  return Math.ceil((end - Date.now()) / 86400000);
}
function isExpired(profile) {
  return profile.status === 'active' && new Date(profile.subscription_end).getTime() <= Date.now();
}
function statusLabel(profile) {
  if (profile.status === 'suspended') return 'موقوف';
  if (profile.status === 'deleted') return 'محذوف';
  if (isExpired(profile)) return 'منتهي الاشتراك';
  return 'مفعّل';
}
function statusClass(profile) {
  if (profile.status === 'active' && !isExpired(profile)) return 'ok';
  if (profile.status === 'suspended' || isExpired(profile)) return 'warn';
  return 'bad';
}
function fmtDateTime(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (isNaN(d)) return '—';
  return d.toLocaleString('ar', { dateStyle: 'medium', timeStyle: 'short' });
}
function remainingText(profile) {
  const days = daysRemaining(profile);
  if (days > 3650) return 'اشتراك إدارة مفتوح';
  if (days <= 0) return 'انتهى الاشتراك';
  if (days === 1) return 'متبقي يوم واحد';
  if (days === 2) return 'متبقي يومان';
  return 'متبقي ' + days + ' يوم';
}

function showLogin(message) {
  adminProfile = null;
  doctors = [];
  $('adminLoginCard').hidden = false;
  $('adminDashboard').hidden = true;
  $('adminLogoutBtn').hidden = true;
  loginMessage(message || '');
}
function showDashboard() {
  $('adminLoginCard').hidden = true;
  $('adminDashboard').hidden = false;
  $('adminLogoutBtn').hidden = false;
  loginMessage('');
}

async function verifyAdmin() {
  if (!supabaseConfigured()) {
    showLogin('Supabase غير مضبوط بعد: املأ SUPABASE_URL وPublishable key في supabase-config.js.');
    return false;
  }
  if (!navigator.onLine) {
    showLogin(adminNeedsInternetMessage);
    return false;
  }
  if (!await ensureSupabaseClient()) {
    showLogin('تعذر تحميل مكتبة Supabase. ' + adminNeedsInternetMessage);
    return false;
  }
  const { data: sessionData, error: sessionError } = await sb.auth.getSession();
  if (sessionError || !sessionData.session) {
    showLogin('');
    return false;
  }
  const user = sessionData.session.user;
  const { data: profile, error } = await sb
    .from('profiles')
    .select('*')
    .eq('id', user.id)
    .single();
  if (error || !profile || profile.role !== 'admin' || profile.status !== 'active') {
    await sb.auth.signOut();
    showLogin('هذا الحساب ليس حساب إدارة مفعّلاً، لذلك لم تُفتح لوحة التحكم.');
    return false;
  }
  adminProfile = profile;
  showDashboard();
  await loadDoctors();
  return true;
}

async function loadDoctors() {
  if (!adminProfile) return;
  if (!navigator.onLine || !await ensureSupabaseClient()) {
    adminMessage(adminNeedsInternetMessage);
    return;
  }
  adminMessage('جارٍ تحميل حسابات الأطباء…');
  const { data, error } = await sb
    .from('profiles')
    .select('*')
    .eq('role', 'doctor')
    .order('created_at', { ascending: false });
  if (error) {
    adminMessage('تعذر تحميل الأطباء: ' + error.message);
    return;
  }
  doctors = data || [];
  renderDoctors();
  renderRecipientOptions();
  adminMessage('آخر تحديث: ' + new Date().toLocaleTimeString('ar'));
}

function filteredDoctors() {
  const q = $('doctorSearch').value.trim().toLowerCase();
  const filter = $('doctorStatusFilter').value;
  return doctors.filter((p) => {
    const haystack = [p.full_name, p.email, p.phone, p.specialty, p.clinic, p.address]
      .join(' ').toLowerCase();
    if (q && !haystack.includes(q)) return false;
    if (filter === 'all') return true;
    if (filter === 'expired') return isExpired(p);
    return p.status === filter;
  });
}

function renderStats() {
  const active = doctors.filter((p) => p.status === 'active' && !isExpired(p)).length;
  const suspended = doctors.filter((p) => p.status === 'suspended').length;
  const expired = doctors.filter(isExpired).length;
  $('adminStats').innerHTML =
    '<div class="admin-stat"><b>' + doctors.length + '</b><span>كل الأطباء</span></div>' +
    '<div class="admin-stat"><b>' + active + '</b><span>مفعّل</span></div>' +
    '<div class="admin-stat"><b>' + suspended + '</b><span>موقوف</span></div>' +
    '<div class="admin-stat"><b>' + expired + '</b><span>منتهي الاشتراك</span></div>';
}

function renderDoctors() {
  renderStats();
  const list = filteredDoctors();
  $('doctorsEmpty').hidden = list.length > 0;
  $('doctorsList').innerHTML = list.map((p) => {
    const days = Math.max(daysRemaining(p), 0);
    return '<article class="doctor-admin-card" data-doctor-card="' + esc(p.id) + '">' +
      '<div class="doctor-admin-head">' +
        '<div><h3>د. ' + esc(p.full_name || 'طبيب بلا اسم') + '</h3>' +
        '<div class="hint" dir="ltr">' + esc(p.email || '') + '</div></div>' +
        '<span class="status-pill ' + statusClass(p) + '">' + esc(statusLabel(p)) + '</span>' +
      '</div>' +
      '<div class="detail-grid">' +
        '<div><b>الاختصاص:</b> ' + esc(p.specialty || '—') + '</div>' +
        '<div><b>العيادة:</b> ' + esc(p.clinic || '—') + '</div>' +
        '<div><b>الهاتف:</b> <span dir="ltr">' + esc(p.phone || '—') + '</span></div>' +
        '<div><b>العنوان:</b> ' + esc(p.address || '—') + '</div>' +
        '<div><b>بداية الاشتراك:</b> ' + esc(fmtDateTime(p.subscription_start)) + '</div>' +
        '<div><b>نهاية الاشتراك:</b> ' + esc(fmtDateTime(p.subscription_end)) + '</div>' +
        '<div><b>المدة المتبقية:</b> ' + esc(remainingText(p)) + '</div>' +
        '<div><b>آخر ظهور:</b> ' + esc(fmtDateTime(p.last_seen_at)) + '</div>' +
        '<div><b>تاريخ إنشاء الحساب:</b> ' + esc(fmtDateTime(p.created_at)) + '</div>' +
      '</div>' +
      '<div class="admin-actions">' +
        '<label>عدد الأيام<input type="number" min="1" max="36500" step="1" inputmode="numeric" value="' + esc(days || 30) + '" data-days-for="' + esc(p.id) + '"></label>' +
        '<button type="button" class="btn" data-action="set-days" data-id="' + esc(p.id) + '">تحديد مدة جديدة</button>' +
        '<button type="button" class="btn secondary" data-action="extend-days" data-id="' + esc(p.id) + '">تمديد بالأيام</button>' +
        '<button type="button" class="btn secondary" data-action="extend-months" data-months="3" data-id="' + esc(p.id) + '">3 أشهر — 2500 ل.س جديدة</button>' +
        '<button type="button" class="btn secondary" data-action="extend-months" data-months="6" data-id="' + esc(p.id) + '">6 أشهر — 5000 ل.س جديدة</button>' +
        '<button type="button" class="btn secondary" data-action="extend-months" data-months="9" data-id="' + esc(p.id) + '">9 أشهر — 7500 ل.س جديدة</button>' +
        '<button type="button" class="btn secondary" data-action="extend-months" data-months="12" data-id="' + esc(p.id) + '">سنة — 10000 ل.س جديدة</button>' +
        (p.status === 'active'
          ? '<button type="button" class="btn danger-outline" data-action="suspend" data-id="' + esc(p.id) + '">إيقاف الحساب</button>'
          : '<button type="button" class="btn" data-action="activate" data-id="' + esc(p.id) + '">تشغيل الحساب</button>') +
        '<button type="button" class="btn secondary" data-action="notify" data-id="' + esc(p.id) + '">إشعار لهذا الطبيب</button>' +
        '<button type="button" class="btn danger" data-action="delete" data-id="' + esc(p.id) + '">حذف الحساب</button>' +
      '</div>' +
    '</article>';
  }).join('');

  document.querySelectorAll('[data-action]').forEach((button) => {
    button.addEventListener('click', () => handleDoctorAction(button));
  });
}

function renderRecipientOptions() {
  const current = $('notificationRecipient').value;
  $('notificationRecipient').innerHTML = '<option value="">كل الأطباء</option>' + doctors
    .slice()
    .sort((a, b) => (a.full_name || '').localeCompare(b.full_name || '', 'ar'))
    .map((p) => '<option value="' + esc(p.id) + '">د. ' + esc(p.full_name || p.email) + ' — ' + esc(p.email) + '</option>')
    .join('');
  if ([...$('notificationRecipient').options].some((o) => o.value === current)) {
    $('notificationRecipient').value = current;
  }
}

function doctorById(id) {
  return doctors.find((p) => p.id === id) || null;
}
function daysInputFor(id) {
  const input = document.querySelector('[data-days-for="' + CSS.escape(id) + '"]');
  return input ? Number(input.value) : NaN;
}
function setBusy(button, busy) {
  if (!button) return;
  button.disabled = busy;
  if (busy) {
    button.dataset.originalText = button.textContent;
    button.textContent = 'جارٍ التنفيذ…';
  } else if (button.dataset.originalText) {
    button.textContent = button.dataset.originalText;
    delete button.dataset.originalText;
  }
}

async function handleDoctorAction(button) {
  const id = button.dataset.id;
  const action = button.dataset.action;
  const doctor = doctorById(id);
  if (!doctor) return;
  if (action !== 'notify' && (!navigator.onLine || !await ensureSupabaseClient())) {
    adminMessage(adminNeedsInternetMessage);
    return;
  }

  if (action === 'notify') {
    $('notificationRecipient').value = id;
    $('notificationTitle').focus();
    $('notificationForm').scrollIntoView({ behavior: 'smooth', block: 'start' });
    notificationMessage('المستلم الآن: د. ' + (doctor.full_name || doctor.email));
    return;
  }

  if (action === 'delete') {
    const ok = window.confirm(
      'حذف حساب الدكتور ' + (doctor.full_name || doctor.email) + ' نهائياً من Supabase؟\n\n' +
      'سيُحذف دخوله واشتراكه وإشعاراته، لكن ملفات مرضاه على Google Drive الخاص به لن تُحذف.'
    );
    if (!ok) return;
    setBusy(button, true);
    const { data, error } = await sb.functions.invoke('admin-delete-doctor', {
      body: { doctorId: id }
    });
    setBusy(button, false);
    if (error || !data || data.ok !== true) {
      adminMessage('تعذر حذف الحساب: ' + ((data && data.error) || (error && error.message) || 'تأكد من نشر Edge Function admin-delete-doctor.'));
      return;
    }
    adminMessage('حُذف حساب الدكتور ' + (doctor.full_name || doctor.email) + ' من Supabase.');
    await loadDoctors();
    return;
  }

  let rpcName = '';
  let rpcArgs = null;
  let success = '';

  if (action === 'suspend' || action === 'activate') {
    const status = action === 'suspend' ? 'suspended' : 'active';
    if (action === 'suspend' && !window.confirm('إيقاف حساب الدكتور ' + (doctor.full_name || doctor.email) + '؟ سيُقفل التطبيق عنده عند التحقق التالي.')) return;
    rpcName = 'admin_set_doctor_status';
    rpcArgs = { p_doctor_id: id, p_status: status };
    success = status === 'active' ? 'شُغّل حساب الدكتور.' : 'أُوقف حساب الدكتور.';
  } else if (action === 'extend-months') {
    const months = Number(button.dataset.months);
    const prices = { 3: 2500, 6: 5000, 9: 7500, 12: 10000 };
    if (!prices[months]) {
      adminMessage('الباقة غير صالحة.');
      return;
    }
    if (!window.confirm('تفعيل/تمديد باقة ' + (months === 12 ? 'سنة' : months + ' أشهر') + ' بسعر ' + prices[months] + ' ليرة سورية جديدة للدكتور ' + (doctor.full_name || doctor.email) + '؟\n\nسيبدأ التمديد من الأحدث بين الآن وتاريخ الانتهاء الحالي.')) return;
    rpcName = 'admin_extend_subscription_months';
    rpcArgs = { p_doctor_id: id, p_months: months };
    success = 'فُعّلت/مُدّدت باقة ' + (months === 12 ? 'سنة' : months + ' أشهر') + ' للدكتور.';
  } else if (action === 'set-days' || action === 'extend-days') {
    const days = daysInputFor(id);
    if (!Number.isInteger(days) || days <= 0 || days > 36500) {
      adminMessage('أدخل عدد أيام صحيحاً أكبر من صفر.');
      return;
    }
    rpcName = 'admin_set_subscription_days';
    rpcArgs = {
      p_doctor_id: id,
      p_days: days,
      p_mode: action === 'extend-days' ? 'extend' : 'set'
    };
    success = action === 'extend-days'
      ? 'مُدّد اشتراك الدكتور ' + days + ' يوماً.'
      : 'حُددت مدة اشتراك الدكتور ' + days + ' يوماً من الآن.';
  } else {
    return;
  }

  setBusy(button, true);
  const { error } = await sb.rpc(rpcName, rpcArgs);
  setBusy(button, false);
  if (error) {
    adminMessage('تعذر تنفيذ العملية: ' + error.message);
    return;
  }
  adminMessage(success);
  await loadDoctors();
}

async function adminLogin(e) {
  e.preventDefault();
  if (!supabaseConfigured()) {
    loginMessage('Supabase غير مضبوط بعد: املأ supabase-config.js أولاً.');
    return;
  }
  if (!navigator.onLine || !await ensureSupabaseClient()) {
    loginMessage(adminNeedsInternetMessage);
    return;
  }
  const email = $('adminEmail').value.trim().toLowerCase();
  const password = $('adminPassword').value;
  loginMessage('جارٍ تسجيل الدخول…');
  const { error } = await sb.auth.signInWithPassword({ email, password });
  if (error) {
    loginMessage('تعذر الدخول: ' + error.message);
    return;
  }
  $('adminPassword').value = '';
  await verifyAdmin();
}

async function sendNotification(e) {
  e.preventDefault();
  if (!adminProfile) return;
  if (!navigator.onLine || !await ensureSupabaseClient()) {
    notificationMessage(adminNeedsInternetMessage);
    return;
  }
  const recipientId = $('notificationRecipient').value || null;
  const title = $('notificationTitle').value.trim();
  const body = $('notificationBody').value.trim();
  if (!title || !body) {
    notificationMessage('عنوان الإشعار ونصه مطلوبان.');
    return;
  }
  notificationMessage('جارٍ إرسال الإشعار…');
  const { error } = await sb.rpc('admin_send_notification', {
    p_title: title,
    p_body: body,
    p_recipient_id: recipientId
  });
  if (error) {
    notificationMessage('تعذر إرسال الإشعار: ' + error.message);
    return;
  }
  $('notificationTitle').value = '';
  $('notificationBody').value = '';
  notificationMessage(recipientId ? 'أُرسل الإشعار إلى الطبيب المحدد.' : 'أُرسل الإشعار إلى كل الأطباء.');
}

function bindAdmin() {
  $('adminLoginForm').addEventListener('submit', adminLogin);
  $('adminLogoutBtn').addEventListener('click', async () => {
    if (sb) {
      try { await sb.auth.signOut(); } catch (_) {}
    }
    showLogin('خرجت من لوحة التحكم.');
  });
  $('refreshDoctorsBtn').addEventListener('click', loadDoctors);
  $('doctorSearch').addEventListener('input', renderDoctors);
  $('doctorStatusFilter').addEventListener('change', renderDoctors);
  $('notificationForm').addEventListener('submit', sendNotification);
  bindAuthStateChange();
  window.addEventListener('offline', () => {
    if ($('adminDashboard').hidden) loginMessage(adminNeedsInternetMessage);
    else adminMessage(adminNeedsInternetMessage);
  });
  window.addEventListener('online', async () => {
    if (await ensureSupabaseClient()) await verifyAdmin();
  });
}

bindAdmin();
verifyAdmin();
