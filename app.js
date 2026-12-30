'use strict';
/* تطبيق مرضى العيادة — برنامج عام متعدد الأطباء
   البيانات النصية: Google Sheets | الصور الأصلية: Google Drive
   لكل دكتور ملف محلي معزول وحساب Google خاص به، ومجلد عام باسمه داخله الشيت ومجلد لكل مريض.
   الصلاحية الوحيدة: drive.file (ملفات أنشأها التطبيق فقط). لا أسرار في الكود، ولا مشاركة عامة، ولا فيديو. */

const APP_NAME = 'تطبيق مرضى العيادة';
const LEGACY_FOLDER_NAME = 'تطبيق مرضى العيادة';
const SHEET_TITLE = 'بيانات المرضى';
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
/* Client ID مركزي واحد بإدارة صاحب البرنامج: الطبيب لا ينشئ مشروعاً ولا يدخل رمزاً. */
const CENTRAL_CLIENT_ID = '511390141024-3bm0td3eei39da06o8632cqcp5q59fl4.apps.googleusercontent.com';
/* phone أُضيف في النهاية حتى لا تتزحزح أعمدة الصفوف القديمة */
const PATIENT_HEADERS = ['id', 'name', 'age', 'birthDate', 'firstVisitDate', 'firstReviewDate', 'notes', 'folderId', 'createdAt', 'updatedAt', 'deleted', 'phone'];
const IMAGE_HEADERS = ['id', 'patientId', 'fileId', 'fileName', 'category', 'imageDate', 'note', 'createdAt', 'deleted'];
const VISIT_HEADERS = ['id', 'patientId', 'visitDate', 'diagnosis', 'treatment', 'prescription', 'notes', 'nextReviewDate', 'createdAt', 'updatedAt', 'deleted'];
const DEFAULT_PROFILE_ID = 'doctor-raad-fawzi-alfaraj';

const $ = (id) => document.getElementById(id);
const nowIso = () => new Date().toISOString();
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id-' + Date.now() + '-' + Math.random().toString(16).slice(2));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const todayStr = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };

function normalizeDigits(s) {
  return String(s ?? '')
    .replace(/[٠-٩]/g, (c) => '٠١٢٣٤٥٦٧٨٩'.indexOf(c))
    .replace(/[۰-۹]/g, (c) => '۰۱۲۳۴۵۶۷۸۹'.indexOf(c));
}
const phoneDigits = (s) => normalizeDigits(s).replace(/\D/g, '');
function phoneIntl(s) {
  let d = phoneDigits(s);
  if (!d) return '';
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('0')) d = '963' + d.slice(1); // افتراض رقم سوري محلي
  return d;
}

/* ---------- IndexedDB ---------- */
let dbPromise = null;
function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open('clinic-patients', 2);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('patients')) d.createObjectStore('patients', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('images')) d.createObjectStore('images', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('ops')) d.createObjectStore('ops', { keyPath: 'opId' });
        if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'key' });
        if (!d.objectStoreNames.contains('profiles')) d.createObjectStore('profiles', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('visits')) d.createObjectStore('visits', { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}
async function store(name, mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const tx = d.transaction(name, mode);
    const req = fn(tx.objectStore(name));
    tx.oncomplete = () => resolve(req ? req.result : undefined);
    tx.onerror = () => reject(tx.error);
    if (req) req.onerror = () => reject(req.error);
  });
}
const getAll = (name) => store(name, 'readonly', (s) => s.getAll());
const putOne = (name, val) => store(name, 'readwrite', (s) => s.put(val));
const delOne = (name, key) => store(name, 'readwrite', (s) => s.delete(key));

/* ---------- ملفات الأطباء والحالة ---------- */
let profiles = [];
let currentProfileId = localStorage.getItem('clinicCurrentProfileId') || '';
let enteredProfileId = localStorage.getItem('clinicEnteredProfileId') || sessionStorage.getItem('clinicEnteredProfileId') || '';
let pendingRecoveryProfileId = '';
let claimProfileId = '';
let patients = [];
let images = [];
let visits = [];
let ops = [];
let currentPatientId = null;
let accessToken = '';
let tokenExpiry = 0;
let tokenClient = null;
let tokenClientProfileId = '';
let syncing = false;
let driveCtx = null; // {profileId, rootId, sheetId, patientRows, imageRows, visitRows}


/* ---------- Supabase: الحسابات والاشتراكات والإشعارات فقط ---------- */
const SUPABASE_URL = window.CLINIC_SUPABASE_URL || '';
const SUPABASE_PUBLISHABLE_KEY = window.CLINIC_SUPABASE_PUBLISHABLE_KEY || '';
const SUPABASE_CDN_URL = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2';
/* الإعدادات تعني أن الحساب مركزي حتى لو تعذر تحميل مكتبة CDN دون نت.
   لا نرجع عندها للحساب المحلي القديم؛ الجلسة والتحقق المحفوظان يكفيان للفتح دون نت. */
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
  }
  return sb;
}
const centralNeedsInternetMessage = 'الدخول المركزي أول مرة يحتاج إنترنتاً لتحميل مكتبة Supabase والتحقق من الحساب والاشتراك. بعد دخول ناجح مرة واحدة يفتح التطبيق دون نت اعتماداً على آخر تحقق محفوظ.';
const SUBSCRIPTION_PLANS = [
  { months: 3, label: '3 أشهر', price: 2500 },
  { months: 6, label: '6 أشهر', price: 5000 },
  { months: 9, label: '9 أشهر', price: 7500 },
  { months: 12, label: 'سنة كاملة', price: 10000 }
];
let supabaseUser = null;
let supabaseProfile = null;
let accessState = null;
let notifications = [];
let notificationReads = new Set();
let pendingNotificationReads = new Set();
let notificationsChannel = null;
let passwordRecoveryMode = false;
let centralSessionInvalid = false;

const isSupabaseProfileId = (id) => String(id || '').startsWith('sb-');
const accessCacheKey = (profileId) => 'clinicSupabaseAccess:' + profileId;
function cachedAccess(profileId) {
  try { return JSON.parse(localStorage.getItem(accessCacheKey(profileId)) || 'null'); }
  catch (_) { return null; }
}
function restoreCentralSessionInvalid(profileId) {
  centralSessionInvalid = Boolean(profileId && localStorage.getItem('clinicCentralSessionInvalid:' + profileId) === '1');
  return centralSessionInvalid;
}
function saveAccessCache(profileId, state) {
  if (profileId && state) localStorage.setItem(accessCacheKey(profileId), JSON.stringify(state));
}
const notificationCacheKey = (profileId) => 'clinicSupabaseNotifications:' + profileId;
function notificationProfileId() {
  if (enteredProfileId && isSupabaseProfileId(enteredProfileId)) return enteredProfileId;
  if (supabaseUser && supabaseUser.id) return 'sb-' + supabaseUser.id;
  if (currentProfileId && isSupabaseProfileId(currentProfileId)) return currentProfileId;
  return '';
}
function restoreNotificationsCache(profileId) {
  const id = profileId || notificationProfileId();
  if (!id) return false;
  try {
    const cached = JSON.parse(localStorage.getItem(notificationCacheKey(id)) || 'null');
    if (!cached || !Array.isArray(cached.notifications)) return false;
    notifications = cached.notifications;
    notificationReads = new Set(Array.isArray(cached.reads) ? cached.reads : []);
    pendingNotificationReads = new Set(Array.isArray(cached.pendingReads) ? cached.pendingReads : []);
    return true;
  } catch (_) { return false; }
}
function saveNotificationsCache(profileId) {
  const id = profileId || notificationProfileId();
  if (!id) return;
  try {
    localStorage.setItem(notificationCacheKey(id), JSON.stringify({
      notifications,
      reads: [...notificationReads],
      pendingReads: [...pendingNotificationReads],
      savedAt: nowIso()
    }));
  } catch (_) { /* امتلاء التخزين لا يجب أن يكسر العمل المحلي */ }
}
function subscriptionDaysLeft(state) {
  if (!state || !state.subscription_end) return 0;
  return Math.ceil((new Date(state.subscription_end).getTime() - Date.now()) / 86400000);
}
function accessAllowed(state) {
  if (!supabaseConfigured()) return true;
  if (centralSessionInvalid) return false;
  const current = state || accessState;
  return Boolean(current && current.status === 'active' &&
    new Date(current.subscription_end).getTime() > Date.now());
}
function subscriptionText(state) {
  if (!supabaseConfigured()) return '';
  if (!state) return navigator.onLine ? 'جارٍ التحقق من الاشتراك…' : 'لا يوجد تحقق اشتراك محفوظ على هذا الجهاز. الدخول المركزي أول مرة يحتاج إنترنتاً.';
  if (state.status === 'suspended') return 'حسابك موقوف من الإدارة.';
  if (state.status === 'deleted') return 'حسابك محذوف من الإدارة.';
  const days = subscriptionDaysLeft(state);
  if (days <= 0) return 'انتهى اشتراكك.';
  if (days > 3650) return 'حساب إدارة — اشتراك مفتوح.';
  if (days === 1) return 'متبقي لاشتراكك يوم واحد.';
  if (days === 2) return 'متبقي لاشتراكك يومان.';
  return 'متبقي لاشتراكك ' + days + ' يوم.';
}
function renewalWhatsappUrl(plan) {
  const p = profile() || {};
  const name = p.name || (supabaseProfile && supabaseProfile.full_name) || '';
  const email = p.email || (supabaseProfile && supabaseProfile.email) || (supabaseUser && supabaseUser.email) || '';
  const message = 'مرحباً، أريد تفعيل/تجديد اشتراك تطبيق مرضى العيادة.\n' +
    'اسم الطبيب: ' + name + '\n' +
    'الإيميل: ' + email + '\n' +
    'الباقة المختارة: ' + plan.label + ' — ' + plan.price + ' ليرة سورية جديدة.\n' +
    'أعلم أن التفعيل يدوي من لوحة التحكم بعد تأكيد الإدارة.';
  return 'https://wa.me/963958410263?text=' + encodeURIComponent(message);
}
function renderPricing() {
  document.querySelectorAll('[data-pricing-grid]').forEach((grid) => {
    grid.innerHTML = SUBSCRIPTION_PLANS.map((plan) =>
      '<div class="pricing-card"><span>' + esc(plan.label) + '</span>' +
      '<b>' + esc(plan.price) + ' ليرة سورية جديدة</b>' +
      '<a class="btn whatsapp-btn" target="_blank" rel="noopener" href="' + esc(renewalWhatsappUrl(plan)) + '">طلب التجديد واتساب</a></div>'
    ).join('');
  });
}
function renderSubscriptionUi() {
  const configured = supabaseConfigured();
  const text = subscriptionText(accessState);
  $('subscriptionBanner').hidden = !configured || !enteredProfileId;
  $('subscriptionBanner').textContent = text;
  $('adminBtn').hidden = !(enteredProfileId && ((accessState && accessState.role === 'admin' && accessState.status === 'active') || (supabaseProfile && supabaseProfile.role === 'admin' && supabaseProfile.status === 'active')));
  $('subscriptionProfileLine').hidden = !configured;
  $('subscriptionProfileLine').textContent = text + (accessState && accessState.subscription_end && subscriptionDaysLeft(accessState) <= 3650
    ? ' تاريخ الانتهاء: ' + new Date(accessState.subscription_end).toLocaleString('ar')
    : '');
  renderPricing();
  const locked = configured && enteredProfileId && isSupabaseProfileId(enteredProfileId) && !accessAllowed(accessState);
  $('subscriptionLock').hidden = !locked;
  if (locked) {
    $('subscriptionLockMessage').textContent = centralSessionInvalid
      ? 'انتهت جلسة الحساب المركزي. اتصل بالإنترنت وسجل الدخول من جديد للتحقق من الاشتراك.'
      : !accessState
        ? centralNeedsInternetMessage
        : text + ' التفعيل أو التجديد حصراً عبر واتساب المطور، ثم التفعيل اليدوي من لوحة التحكم.';
    renderPricing();
  }
}
function setAccessState(remoteProfile) {
  if (!remoteProfile) return;
  centralSessionInvalid = false;
  localStorage.removeItem('clinicCentralSessionInvalid:sb-' + remoteProfile.id);
  supabaseProfile = remoteProfile;
  accessState = {
    userId: remoteProfile.id,
    email: remoteProfile.email,
    role: remoteProfile.role,
    status: remoteProfile.status,
    subscription_start: remoteProfile.subscription_start,
    subscription_end: remoteProfile.subscription_end,
    checkedAt: nowIso()
  };
  saveAccessCache('sb-' + remoteProfile.id, accessState);
  renderSubscriptionUi();
}
async function fetchSupabaseProfile(userId) {
  if (!sb) throw new Error(centralNeedsInternetMessage);
  let result = await sb.from('profiles').select('*').eq('id', userId).single();
  if (result.error) {
    await new Promise((resolve) => setTimeout(resolve, 700));
    result = await sb.from('profiles').select('*').eq('id', userId).single();
  }
  if (result.error) throw result.error;
  return result.data;
}
async function migrateLocalProfileToSupabase(user, remoteProfile) {
  const centralId = 'sb-' + user.id;
  const email = (user.email || remoteProfile.email || '').toLowerCase();
  const oldProfiles = profiles.filter((x) => x.id !== centralId && (x.email || '').toLowerCase() === email);
  for (const old of oldProfiles) {
    for (const storeName of ['patients', 'images', 'visits', 'ops']) {
      const records = await getAll(storeName);
      const centralIds = new Set(records.filter((r) => r.profileId === centralId).map((r) => r.id || r.opId));
      for (const record of records.filter((r) => r.profileId === old.id)) {
        const key = record.id || record.opId;
        if (!centralIds.has(key)) await putOne(storeName, { ...record, profileId: centralId });
      }
    }
    await delOne('profiles', old.id);
  }
  const existingCentral = profiles.find((x) => x.id === centralId) || {};
  const hasPendingProfileSync = localStorage.getItem('clinicPendingProfileSync:' + centralId) === '1';
  const localProfile = {
    ...existingCentral,
    id: centralId,
    supabaseUserId: user.id,
    name: hasPendingProfileSync ? (existingCentral.name || remoteProfile.full_name || '') : (remoteProfile.full_name || existingCentral.name || ''),
    specialty: hasPendingProfileSync ? (existingCentral.specialty || '') : (remoteProfile.specialty || existingCentral.specialty || ''),
    clinic: hasPendingProfileSync ? (existingCentral.clinic || '') : (remoteProfile.clinic || existingCentral.clinic || ''),
    phone: hasPendingProfileSync ? (existingCentral.phone || '') : (remoteProfile.phone || existingCentral.phone || ''),
    address: hasPendingProfileSync ? (existingCentral.address || '') : (remoteProfile.address || existingCentral.address || ''),
    email: remoteProfile.email || email,
    clientId: existingCentral.clientId || '',
    createdAt: existingCentral.createdAt || remoteProfile.created_at || nowIso(),
    updatedAt: nowIso()
  };
  await putOne('profiles', localProfile);
  return localProfile;
}
async function syncPendingProfile() {
  if (!sb || !navigator.onLine || !supabaseUser || !enteredProfileId) return false;
  const key = 'clinicPendingProfileSync:' + enteredProfileId;
  if (localStorage.getItem(key) !== '1') return false;
  const p = profiles.find((x) => x.id === enteredProfileId);
  if (!p) return false;
  const { data, error } = await sb.from('profiles').update({
    full_name: p.name,
    specialty: p.specialty,
    clinic: p.clinic,
    phone: p.phone,
    address: p.address,
    last_seen_at: nowIso()
  }).eq('id', supabaseUser.id).select('*').single();
  if (error) return false;
  localStorage.removeItem(key);
  setAccessState(data);
  return true;
}
async function activateSupabaseUser(user) {
  if (!sb) throw new Error(centralNeedsInternetMessage);
  supabaseUser = user;
  const remoteProfile = await fetchSupabaseProfile(user.id);
  await migrateLocalProfileToSupabase(user, remoteProfile);
  currentProfileId = 'sb-' + user.id;
  enteredProfileId = currentProfileId;
  localStorage.setItem('clinicEnteredProfileId', enteredProfileId);
  localStorage.setItem('clinicCurrentProfileId', currentProfileId);
  sessionStorage.removeItem('clinicEnteredProfileId');
  currentPatientId = null;
  driveCtx = null;
  tokenClient = null; tokenClientProfileId = '';
  setAccessState(remoteProfile);
  await loadLocal();
  renderSubscriptionUi();
  if (accessAllowed()) {
    await syncPendingProfile();
    restoreNotificationsCache(enteredProfileId);
    renderNotifications();
    await loadNotifications();
    subscribeNotifications();
    if (navigator.onLine && CENTRAL_CLIENT_ID && !tokenValid()) requestLogin();
    else maybeSync();
  }
  return remoteProfile;
}
async function verifySupabaseAccess() {
  if (!supabaseConfigured()) {
    renderSubscriptionUi();
    return accessAllowed();
  }
  if (!enteredProfileId || !isSupabaseProfileId(enteredProfileId)) {
    accessState = null;
    renderSubscriptionUi();
    return false;
  }
  accessState = cachedAccess(enteredProfileId);
    restoreCentralSessionInvalid(enteredProfileId);
  restoreNotificationsCache(enteredProfileId);
  renderNotifications();
  renderSubscriptionUi();
  if (!navigator.onLine) {
    if (!accessAllowed()) setStatus(accessState
      ? subscriptionText(accessState)
      : 'دون إنترنت، ولا يوجد تحقق اشتراك محفوظ لهذا الحساب. الدخول المركزي أول مرة يحتاج إنترنتاً.');
    return accessAllowed();
  }
  if (!await ensureSupabaseClient()) {
    if (!accessAllowed()) setStatus(centralNeedsInternetMessage);
    return accessAllowed();
  }
  if (!supabaseUser) {
    const { data, error } = await sb.auth.getSession();
    if (error) {
      if (!accessAllowed()) setStatus('تعذر التحقق من جلسة الحساب: ' + error.message);
      return accessAllowed();
    }
    supabaseUser = data.session ? data.session.user : null;
  }
  if (!supabaseUser || ('sb-' + supabaseUser.id) !== enteredProfileId) {
    centralSessionInvalid = true;
    localStorage.setItem('clinicCentralSessionInvalid:' + enteredProfileId, '1');
    renderSubscriptionUi();
    setStatus('انتهت جلسة الحساب المركزي. سجل الدخول من جديد للتحقق من الاشتراك.');
    return false;
  }
  try {
    const remoteProfile = await fetchSupabaseProfile(supabaseUser.id);
    setAccessState(remoteProfile);
    await syncPendingProfile();
    sb.from('profiles').update({ last_seen_at: nowIso() }).eq('id', supabaseUser.id).then(() => {}, () => {});
    if (!accessAllowed()) setStatus(subscriptionText(accessState));
    return accessAllowed();
  } catch (e) {
    accessState = cachedAccess(enteredProfileId);
    restoreCentralSessionInvalid(enteredProfileId);
    renderSubscriptionUi();
    setStatus(accessAllowed()
      ? 'تعذر تحديث حالة الاشتراك الآن، وسيُستخدم آخر تحقق محفوظ.'
      : 'تعذر التحقق من الاشتراك: ' + e.message);
    return accessAllowed();
  }
}
function renderNotifications() {
  const unread = notifications.filter((n) => !notificationReads.has(n.id)).length;
  [$('notificationBadge'), $('notificationNavBadge')].forEach((badge) => {
    badge.hidden = unread === 0;
    badge.textContent = unread ? String(unread) : '';
  });
  $('notificationsList').innerHTML = notifications.length ? notifications.map((n) => {
    const read = notificationReads.has(n.id);
    return '<article class="notification-card' + (read ? '' : ' unread') + '">' +
      '<h3>' + esc(n.title) + (read ? '' : ' <span class="badge">جديد</span>') + '</h3>' +
      '<p>' + esc(n.body).replace(/\n/g, '<br>') + '</p>' +
      '<p class="hint">' + esc(new Date(n.created_at).toLocaleString('ar')) + '</p>' +
      (read ? '' : '<button type="button" class="btn secondary small-btn" data-read-notification="' + esc(n.id) + '">تعليم كمقروء</button>') +
      '</article>';
  }).join('') : '<p class="hint">لا إشعارات بعد.</p>';
  document.querySelectorAll('[data-read-notification]').forEach((button) => {
    button.addEventListener('click', () => markNotificationRead(button.dataset.readNotification));
  });
}
async function loadNotifications() {
  restoreNotificationsCache();
  renderNotifications();
  if (!supabaseConfigured()) {
    $('notificationsStatus').textContent = '';
    return;
  }
  if (!navigator.onLine || !sb || !supabaseUser) {
    $('notificationsStatus').textContent = notifications.length
      ? 'دون إنترنت حالياً؛ هذه آخر إشعارات محفوظة على الجهاز، وستُحدَّث عند عودة الاتصال.'
      : 'الإشعارات تحتاج إنترنتاً أول مرة لتحميلها، وبعدها تُحفظ على الجهاز وتظهر دون نت.';
    return;
  }
  $('notificationsStatus').textContent = 'جارٍ تحميل الإشعارات…';
  try {
    if (pendingNotificationReads.size) {
      const pending = [...pendingNotificationReads];
      const { error: pendingError } = await sb.from('notification_reads').upsert(
        pending.map((id) => ({ notification_id: id, user_id: supabaseUser.id, read_at: nowIso() }))
      );
      if (!pendingError) pending.forEach((id) => pendingNotificationReads.delete(id));
    }
    const [notesResult, readsResult] = await Promise.all([
      sb.from('notifications').select('*').order('created_at', { ascending: false }).limit(100),
      sb.from('notification_reads').select('notification_id').eq('user_id', supabaseUser.id)
    ]);
    if (notesResult.error || readsResult.error) throw (notesResult.error || readsResult.error);
    notifications = notesResult.data || [];
    notificationReads = new Set([
      ...(readsResult.data || []).map((r) => r.notification_id),
      ...pendingNotificationReads
    ]);
    saveNotificationsCache();
    $('notificationsStatus').textContent = notifications.length ? '' : 'لا إشعارات بعد.';
  } catch (e) {
    restoreNotificationsCache();
    $('notificationsStatus').textContent = notifications.length
      ? 'تعذر تحديث الإشعارات الآن؛ تظهر آخر نسخة محفوظة على الجهاز.'
      : 'تعذر تحميل الإشعارات: ' + e.message;
  }
  renderNotifications();
}
async function markNotificationRead(id) {
  if (!id) return;
  notificationReads.add(id);
  pendingNotificationReads.add(id);
  saveNotificationsCache();
  renderNotifications();
  if (!sb || !supabaseUser || !navigator.onLine) {
    $('notificationsStatus').textContent = 'عُلّم الإشعار كمقروء على الجهاز، وسيُزامَن عند عودة الإنترنت.';
    return;
  }
  try {
    const { error } = await sb.from('notification_reads')
      .upsert({ notification_id: id, user_id: supabaseUser.id, read_at: nowIso() });
    if (error) throw error;
    pendingNotificationReads.delete(id);
    saveNotificationsCache();
  } catch (_) {
    $('notificationsStatus').textContent = 'عُلّم الإشعار كمقروء على الجهاز، وسيُزامَن عند عودة الإنترنت.';
  }
}
async function markAllNotificationsRead() {
  const unread = notifications.filter((n) => !notificationReads.has(n.id));
  if (!unread.length) return;
  unread.forEach((n) => {
    notificationReads.add(n.id);
    pendingNotificationReads.add(n.id);
  });
  saveNotificationsCache();
  renderNotifications();
  if (!sb || !supabaseUser || !navigator.onLine) {
    $('notificationsStatus').textContent = 'عُلّمت الإشعارات كمقروءة على الجهاز، وستُزامَن عند عودة الإنترنت.';
    return;
  }
  try {
    const { error } = await sb.from('notification_reads').upsert(
      unread.map((n) => ({ notification_id: n.id, user_id: supabaseUser.id, read_at: nowIso() }))
    );
    if (error) throw error;
    unread.forEach((n) => pendingNotificationReads.delete(n.id));
    saveNotificationsCache();
  } catch (_) {
    $('notificationsStatus').textContent = 'عُلّمت الإشعارات كمقروءة على الجهاز، وستُزامَن عند عودة الإنترنت.';
  }
}
function subscribeNotifications() {
  if (!sb || !supabaseUser || notificationsChannel || !navigator.onLine) return;
  try {
    notificationsChannel = sb.channel('clinic-notifications-' + supabaseUser.id)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'notifications' }, () => loadNotifications())
      .subscribe();
  } catch (_) { notificationsChannel = null; }
}
async function signOutSupabase() {
  if (enteredProfileId) localStorage.removeItem('clinicCentralSessionInvalid:' + enteredProfileId);
  centralSessionInvalid = false;
  if (notificationsChannel && sb) {
    try { await sb.removeChannel(notificationsChannel); } catch (_) {}
    notificationsChannel = null;
  }
  if (sb) {
    try { await sb.auth.signOut(); } catch (_) { /* الخروج المحلي يتم حتى دون نت */ }
  }
  supabaseUser = null;
  supabaseProfile = null;
  accessState = null;
  notifications = [];
  notificationReads = new Set();
  pendingNotificationReads = new Set();
  renderNotifications();
  renderSubscriptionUi();
}
async function bootstrapSupabase() {
  if (!supabaseConfigured()) {
    renderSubscriptionUi();
    renderPricing();
    return;
  }
  if (enteredProfileId && isSupabaseProfileId(enteredProfileId)) {
    accessState = cachedAccess(enteredProfileId);
    restoreCentralSessionInvalid(enteredProfileId);
    restoreNotificationsCache(enteredProfileId);
    renderNotifications();
    renderSubscriptionUi();
  }
  const hash = new URLSearchParams(location.hash.replace(/^#/, ''));
  passwordRecoveryMode = hash.get('type') === 'recovery';

  /* دون نت أو دون مكتبة CDN: لا نستدعي Supabase ولا نرجع للحساب المحلي.
     آخر تحقق محفوظ صالح يفتح البيانات المحلية، وغيابه أو انتهاؤه/إيقافه يقفلها. */
  if (!navigator.onLine || !await ensureSupabaseClient()) {
    if (enteredProfileId && isSupabaseProfileId(enteredProfileId)) {
      accessState = cachedAccess(enteredProfileId);
    restoreCentralSessionInvalid(enteredProfileId);
      restoreNotificationsCache(enteredProfileId);
      renderAuthGate();
      renderSubscriptionUi();
      renderNotifications();
      if (accessAllowed()) {
        currentProfileId = enteredProfileId;
        show('list');
        await loadLocal();
        setStatus('دون إنترنت. التطبيق مفتوح اعتماداً على آخر تحقق اشتراك محفوظ، والعمل المحلي والمزامنة المعلقة محفوظان.');
      } else {
        setStatus(accessState ? subscriptionText(accessState) : centralNeedsInternetMessage);
      }
      return;
    }
    renderAuthGate();
    renderSubscriptionUi();
    authMessage(centralNeedsInternetMessage);
    return;
  }

  const { data, error } = await sb.auth.getSession();
  if (error) authMessage('تعذر التحقق من جلسة الحساب: ' + error.message);
  const user = data && data.session ? data.session.user : null;
  if (user && passwordRecoveryMode) {
    supabaseUser = user;
    enteredProfileId = '';
    localStorage.removeItem('clinicEnteredProfileId');
    renderAuthGate();
    showAuthForm('reset');
    $('resetEmail').value = user.email || '';
    authMessage('اختر كلمة سر جديدة لحسابك.');
    return;
  }
  if (user) {
    try { await activateSupabaseUser(user); }
    catch (e) {
      supabaseUser = user;
      enteredProfileId = 'sb-' + user.id;
      currentProfileId = enteredProfileId;
      localStorage.setItem('clinicEnteredProfileId', enteredProfileId);
      localStorage.setItem('clinicCurrentProfileId', currentProfileId);
      accessState = cachedAccess(enteredProfileId);
    restoreCentralSessionInvalid(enteredProfileId);
      restoreNotificationsCache(enteredProfileId);
      renderAuthGate();
      renderSubscriptionUi();
      renderNotifications();
      if (accessAllowed()) {
        show('list');
        await loadLocal();
        setStatus('تعذر تحديث ملف الحساب الآن، والتطبيق مفتوح اعتماداً على آخر تحقق اشتراك محفوظ.');
      } else {
        authMessage('تعذر تحميل ملف الحساب من Supabase: ' + e.message);
        setStatus(accessState ? subscriptionText(accessState) : centralNeedsInternetMessage);
      }
    }
    return;
  }
  if (enteredProfileId && isSupabaseProfileId(enteredProfileId)) {
    enteredProfileId = '';
    localStorage.removeItem('clinicEnteredProfileId');
    sessionStorage.removeItem('clinicEnteredProfileId');
    accessState = null;
    notifications = [];
    notificationReads = new Set();
    pendingNotificationReads = new Set();
  }
  renderAuthGate();
  renderSubscriptionUi();
  renderNotifications();
}

const profile = () => profiles.find((p) => p.id === currentProfileId) || profiles[0] || null;
const clientId = () => CENTRAL_CLIENT_ID || (profile() && profile().clientId) || '';
const tokenValid = () => accessToken && Date.now() < tokenExpiry - 60000;
const rootFolderName = () => APP_NAME + ' - د. ' + ((profile() && profile().name) || 'العيادة');

function defaultProfile() {
  return {
    id: DEFAULT_PROFILE_ID,
    name: 'رعد فوزي الفرج',
    specialty: 'أمراض جهاز الهضم والكبد والطرق الصفراوية · إيكو بطن · تنظير هضمي علوي وسفلي',
    clinic: 'عيادة الدكتور رعد فوزي الفرج',
    address: 'دير الزور - جانب نادي الضباط (المصرف العقاري سابقاً)',
    phone: '0999530942',
    email: '',
    clientId: localStorage.getItem('clinicClientId') || '',
    createdAt: nowIso(), updatedAt: nowIso()
  };
}

function loadTokenForProfile() {
  accessToken = localStorage.getItem('clinicAccessToken:' + currentProfileId) || sessionStorage.getItem('clinicAccessToken:' + currentProfileId) || '';
  tokenExpiry = Number(localStorage.getItem('clinicTokenExpiry:' + currentProfileId) || sessionStorage.getItem('clinicTokenExpiry:' + currentProfileId) || 0);
  if (!tokenValid()) { accessToken = ''; tokenExpiry = 0; }
}
function saveToken() {
  localStorage.setItem('clinicAccessToken:' + currentProfileId, accessToken);
  localStorage.setItem('clinicTokenExpiry:' + currentProfileId, String(tokenExpiry));
  sessionStorage.setItem('clinicAccessToken:' + currentProfileId, accessToken);
  sessionStorage.setItem('clinicTokenExpiry:' + currentProfileId, String(tokenExpiry));
}
function clearToken() {
  accessToken = ''; tokenExpiry = 0;
  localStorage.removeItem('clinicAccessToken:' + currentProfileId);
  localStorage.removeItem('clinicTokenExpiry:' + currentProfileId);
  sessionStorage.removeItem('clinicAccessToken:' + currentProfileId);
  sessionStorage.removeItem('clinicTokenExpiry:' + currentProfileId);
}

function setStatus(msg) { $('statusLine').textContent = msg; }
function refreshStatus() {
  const p = profile();
  const net = navigator.onLine ? 'متصل بالإنترنت' : 'دون إنترنت — العمل محلي وسيُزامَن لاحقاً';
  const auth = tokenValid() ? 'مسجل الدخول' : 'غير مسجل الدخول';
  setStatus((p ? 'الدكتور الحالي: ' + p.name + ' • ' : '') + net + ' • ' + auth);
  $('authLine').textContent = tokenValid()
    ? 'مسجل الدخول بحساب Google لهذا الدكتور. المزامنة متاحة لبياناته وحده.'
    : 'غير مسجل الدخول. البيانات المحلية لهذا الدكتور محفوظة على الجهاز، والمزامنة تحتاج تسجيل دخول بحسابه وإنترنت.';
  $('pendingLine').textContent = ops.length
    ? 'عمليات بانتظار المزامنة لهذا الدكتور: ' + ops.length
    : 'لا عمليات معلقة لهذا الدكتور على هذا الجهاز.';
  renderReviewBadge();
}

async function ensureProfiles() {
  profiles = await getAll('profiles');
  if (!profiles.length) {
    // لا حساب افتراضياً لزائر جديد: تظهر شاشة إنشاء الحساب.
    // الاستثناء الوحيد سجلات قديمة دون profileId من النسخة الأولى، حتى لا تضيع.
    let hasLegacy = false;
    for (const name of ['patients', 'images', 'visits', 'ops']) {
      if ((await getAll(name)).some((r) => !r.profileId)) { hasLegacy = true; break; }
    }
    if (hasLegacy) {
      const d = defaultProfile();
      await putOne('profiles', d);
      profiles = [d];
    }
  }
  if (!profiles.some((p) => p.id === enteredProfileId)) {
    enteredProfileId = '';
    localStorage.removeItem('clinicEnteredProfileId');
    sessionStorage.removeItem('clinicEnteredProfileId');
  }
  // الدخول المحفوظ هو المرجع: لا نبدّل الدكتور الحالي لملف آخر عند إعادة الفتح.
  if (enteredProfileId) {
    currentProfileId = enteredProfileId;
    localStorage.setItem('clinicEnteredProfileId', enteredProfileId);
    sessionStorage.removeItem('clinicEnteredProfileId');
  }
  if (!profiles.some((p) => p.id === currentProfileId)) currentProfileId = profiles.length ? profiles[0].id : '';
  if (currentProfileId) localStorage.setItem('clinicCurrentProfileId', currentProfileId);
  else localStorage.removeItem('clinicCurrentProfileId');
}

/* ترحيل سجلات النسخة الأولى (دون profileId) إلى ملف الدكتور رعد الافتراضي */
async function migrateLegacy() {
  for (const name of ['patients', 'images', 'visits', 'ops']) {
    const all = await getAll(name);
    for (const rec of all) {
      if (!rec.profileId) { rec.profileId = DEFAULT_PROFILE_ID; await putOne(name, rec); }
    }
  }
}

async function loadLocal() {
  await ensureProfiles();
  await migrateLegacy();
  renderAuthGate();
  if (!profile() || enteredProfileId !== currentProfileId) return;
  if (supabaseConfigured() && !isSupabaseProfileId(currentProfileId)) return;
  if (supabaseConfigured() && !accessAllowed()) { renderSubscriptionUi(); return; }
  const mine = (r) => r.profileId === currentProfileId;
  patients = (await getAll('patients')).filter(mine);
  images = (await getAll('images')).filter(mine);
  visits = (await getAll('visits')).filter(mine);
  ops = (await getAll('ops')).filter(mine).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  loadTokenForProfile();
  renderProfileUi();
  renderList();
  renderReviews();
  if (currentPatientId && patients.some((p) => p.id === currentPatientId)) renderDetail();
  refreshStatus();
  const sharedParam = new URLSearchParams(location.search).get('shared');
  if (sharedParam && tokenValid() && !$('importSharedInput').value) {
    $('importSharedInput').value = sharedParam;
    importSharedPatient();
  } else if (sharedParam && !tokenValid()) {
    $('importSharedInput').value = sharedParam;
    $('importSharedStatus').textContent = 'وصلتك دعوة مريض مشترك. سجل دخول Google بالإيميل الذي شارك معه زميلك من الإعدادات، وبعدها اضغط «فتح المريض المشترك».';
  }
}

async function queueOp(type, entityId) {
  const existing = ops.find((o) => o.type === type && o.entityId === entityId);
  if (existing) return;
  const op = { opId: uid(), profileId: currentProfileId, type, entityId, createdAt: nowIso(), attempts: 0 };
  await putOne('ops', op);
  ops.push(op);
}
async function removeOp(opId) {
  await delOne('ops', opId);
  ops = ops.filter((o) => o.opId !== opId);
}
async function dropOpsFor(entityId, types) {
  for (const op of ops.filter((o) => o.entityId === entityId && (!types || types.includes(o.type)))) {
    await removeOp(op.opId);
  }
}

/* ---------- العمر والهاتف ---------- */
function calcAge(birthDate) {
  if (!birthDate) return null;
  const b = new Date(birthDate + 'T00:00:00');
  if (isNaN(b)) return null;
  const t = new Date();
  let age = t.getFullYear() - b.getFullYear();
  const m = t.getMonth() - b.getMonth();
  if (m < 0 || (m === 0 && t.getDate() < b.getDate())) age--;
  return age >= 0 ? age : null;
}
function displayAge(p) {
  const a = calcAge(p.birthDate);
  if (a !== null) return a + ' سنة';
  if (p.age !== '' && p.age !== null && p.age !== undefined) return p.age + ' سنة (يدوي)';
  return '—';
}
const fmtDate = (d) => d || '—';
const patientPending = (id) => ops.some((o) => o.entityId === id ||
  (o.type === 'uploadImage' && images.find((i) => i.id === o.entityId && i.patientId === id)) ||
  (o.type === 'upsertVisit' && visits.find((v) => v.id === o.entityId && v.patientId === id)));
const patientVisits = (id) => visits.filter((v) => v.patientId === id && !Number(v.deleted))
  .sort((a, b) => (b.visitDate || b.createdAt).localeCompare(a.visitDate || a.createdAt));
const patientImages = (id) => images.filter((i) => i.patientId === id && !Number(i.deleted))
  .sort((a, b) => (b.imageDate || b.createdAt).localeCompare(a.imageDate || a.createdAt));

function phoneButtons(phone) {
  if (!phone) return '';
  const intl = phoneIntl(phone);
  return '<span class="phone-actions">' +
    '<a class="btn secondary small-btn" href="tel:+' + esc(intl) + '">اتصال</a>' +
    '</span>';
}

/* ---------- واجهة ملف الدكتور ---------- */
function renderProfileUi() {
  const p = profile();
  if (!p) return;
  $('doctorTitle').textContent = p.name || 'تطبيق مرضى العيادة';
  $('doctorLine1').textContent = p.specialty || '';
  $('doctorLine2').innerHTML = esc(p.address || '') + (p.phone ? ' · <a href="tel:+' + esc(phoneIntl(p.phone)) + '">' + esc(p.phone) + '</a>' : '') + (p.email ? ' · <span dir="ltr">' + esc(p.email) + '</span>' : '');
  $('footerLine').textContent = 'بيانات كل دكتور في حساب Google الخاص به فقط. لا تشارك مجلد التطبيق علناً.';
  document.title = APP_NAME + ' - د. ' + p.name;
  $('profileName').value = p.name || '';
  $('profileSpecialty').value = p.specialty || '';
  $('profileClinic').value = p.clinic || '';
  $('profileAddress').value = p.address || '';
  $('profilePhone').value = p.phone || '';
  $('profileEmail').value = p.email || '';
  $('clientIdInput').value = p.clientId || '';
  renderSubscriptionUi();
}

async function switchProfile(id) {
  if (id === currentProfileId) return;
  currentProfileId = id;
  enteredProfileId = id;
  localStorage.setItem('clinicEnteredProfileId', id);
  sessionStorage.removeItem('clinicEnteredProfileId');
  localStorage.setItem('clinicCurrentProfileId', id);
  currentPatientId = null;
  driveCtx = null;
  tokenClient = null; tokenClientProfileId = '';
  show('list');
  await loadLocal();
  const p = profile();
  setStatus('انتقلت إلى ملف الدكتور ' + (p ? p.name : '') + '. بياناته المحلية معزولة، والمزامنة تحتاج تسجيل دخول بحساب Google الخاص به.');
  maybeSync();
}

async function saveProfile() {
  const p = profile();
  if (!p) return;
  const name = $('profileName').value.trim();
  const email = $('profileEmail').value.trim().toLowerCase();
  if (!name) { setStatus('اسم الدكتور مطلوب.'); return; }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { setStatus('إيميل الدكتور غير صحيح.'); return; }
  if (supabaseConfigured() && isSupabaseProfileId(p.id) && email !== (p.email || '').toLowerCase()) {
    $('profileEmail').value = p.email || '';
    setStatus('إيميل حساب Supabase لا يُغيَّر من التطبيق. تواصل مع المطور واتساب عند الحاجة.');
    return;
  }
  if (email && profiles.some((x) => x.id !== p.id && (x.email || '').toLowerCase() === email)) { setStatus('هذا الإيميل مستخدم لحساب دكتور آخر على هذا الجهاز.'); return; }
  Object.assign(p, {
    name,
    specialty: $('profileSpecialty').value.trim(),
    clinic: $('profileClinic').value.trim(),
    address: $('profileAddress').value.trim(),
    phone: $('profilePhone').value.trim(),
    email,
    clientId: $('clientIdInput').value.trim(),
    updatedAt: nowIso()
  });
  await putOne('profiles', p);
  tokenClient = null; tokenClientProfileId = '';
  driveCtx = null;
  renderProfileUi();
  if (supabaseConfigured() && isSupabaseProfileId(p.id) && (!sb || !supabaseUser || !navigator.onLine)) {
    localStorage.setItem('clinicPendingProfileSync:' + p.id, '1');
    setStatus('حُفظ ملف الدكتور ' + p.name + ' على الجهاز، وسيُزامَن إلى حسابه المركزي عند عودة الإنترنت.');
    return;
  }
  if (supabaseConfigured() && sb && supabaseUser && navigator.onLine && isSupabaseProfileId(p.id)) {
    const { data, error } = await sb.from('profiles').update({
      full_name: p.name,
      specialty: p.specialty,
      clinic: p.clinic,
      phone: p.phone,
      address: p.address,
      last_seen_at: nowIso()
    }).eq('id', supabaseUser.id).select('*').single();
    if (error) {
      localStorage.setItem('clinicPendingProfileSync:' + p.id, '1');
      setStatus('حُفظ الملف على الجهاز، وتعذرت مزامنته إلى Supabase الآن؛ ستتم عند عودة الاتصال: ' + error.message);
      return;
    }
    localStorage.removeItem('clinicPendingProfileSync:' + p.id);
    setAccessState(data);
    setStatus('حُفظ ملف الدكتور ' + p.name + ' وزُومِن إلى حسابه المركزي.');
    return;
  }
  setStatus('حُفظ ملف الدكتور ' + p.name + ' على هذا الجهاز.');
}

/* ---------- حساب الدكتور: إنشاء ودخول وإعادة تعيين ----------
   كلمة سر التطبيق ورمز الاسترداد لا يُحفظان كنص صريح أبداً، بل بصمة PBKDF2 مع ملح عشوائي.
   هذا الحساب على هذا الجهاز؛ المزامنة بين الأجهزة تتم بتسجيل دخول Google الخاص بالدكتور. */
const validEmail = (email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
const normalizeRecoveryCode = (code) => String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
function bytesToB64(bytes) {
  let bin = '';
  bytes.forEach((b) => { bin += String.fromCharCode(b); });
  return btoa(bin);
}
function b64ToBytes(b64) {
  const bin = atob(b64 || '');
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
async function makeSecretHash(secret) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iterations = 150000;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, key, 256);
  return { salt: bytesToB64(salt), hash: bytesToB64(new Uint8Array(bits)), iterations };
}
async function verifySecret(secret, stored) {
  if (!stored || !stored.salt || !stored.hash) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: b64ToBytes(stored.salt), iterations: stored.iterations || 150000, hash: 'SHA-256' }, key, 256);
  const actual = bytesToB64(new Uint8Array(bits));
  let diff = actual.length ^ stored.hash.length;
  for (let i = 0; i < Math.min(actual.length, stored.hash.length); i++) diff |= actual.charCodeAt(i) ^ stored.hash.charCodeAt(i);
  return diff === 0;
}
function generateRecoveryCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const raw = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
  return raw.slice(0, 4) + '-' + raw.slice(4, 8) + '-' + raw.slice(8, 12);
}
function authMessage(msg) { $('authMessage').textContent = msg || ''; }
function showAuthForm(which) {
  const central = supabaseConfigured();
  $('resetCodeLabel').hidden = central || passwordRecoveryMode;
  $('resetCode').required = !central && !passwordRecoveryMode;
  $('resetPasswordFields').hidden = central && !passwordRecoveryMode;
  $('resetPassword').required = !central || passwordRecoveryMode;
  $('resetPassword2').required = !central || passwordRecoveryMode;
  $('resetSubmitBtn').textContent = central
    ? (passwordRecoveryMode ? 'حفظ كلمة السر الجديدة' : 'إرسال رابط إعادة التعيين')
    : 'إعادة تعيين كلمة السر';
  $('resetHint').textContent = central
    ? (passwordRecoveryMode
      ? 'اختر كلمة سر جديدة لحسابك، ثم ادخل بها من «عندي حساب».'
      : 'أدخل إيميل الحساب، وسنرسل لك رابط إعادة تعيين كلمة السر. افتح الرابط من نفس المتصفح ثم اختر كلمة سر جديدة.')
    : 'أدخل إيميل الحساب ورمز الاسترداد الذي ظهر عند إنشاء الحساب، ثم اختر كلمة سر جديدة.';
  $('signupForm').hidden = which !== 'signup';
  $('loginForm').hidden = which !== 'login';
  $('resetForm').hidden = which !== 'reset';
  $('recoveryBox').hidden = true;
  $('showSignupBtn').className = 'btn' + (which === 'signup' ? '' : ' secondary');
  $('showLoginBtn').className = 'btn' + (which === 'login' ? '' : ' secondary');
  $('showResetBtn').className = 'btn' + (which === 'reset' ? '' : ' secondary');
  authMessage('');
}
function renderAuthGate() {
  const entered = profile() && enteredProfileId === currentProfileId &&
    (!supabaseConfigured() || isSupabaseProfileId(currentProfileId));
  $('authGate').hidden = !!entered;
  $('cancelAuthBtn').hidden = !entered;
  if (entered) return;
  $('existingAccounts').innerHTML = profiles.length
    ? supabaseConfigured() ? '<p class="hint">حسابات محلية سابقة على هذا الجهاز. ادخل بنفس الإيميل وكلمة سر الحساب المركزي، وستُرحَّل بيانات المرضى المحلية إلى حسابك:</p>' : '<p class="hint">حسابات موجودة على هذا الجهاز، اضغط الحساب لملء إيميله:</p>' + profiles
      .slice().sort((a, b) => a.name.localeCompare(b.name, 'ar'))
      .map((x) => '<button type="button" class="btn existing-account" data-account-id="' + esc(x.id) + '" data-account-email="' + esc(x.email || '') + '">د. ' + esc(x.name) +
        (x.specialty ? ' — ' + esc(x.specialty) : '') + (x.email ? '<br><span dir="ltr">' + esc(x.email) + '</span>' : '<br>يحتاج إكمال الإيميل وكلمة السر') + '</button>').join('')
    : '<p class="hint">لا حساب على هذا الجهاز بعد. أنشئ حساب الدكتور أولاً.</p>';
  document.querySelectorAll('[data-account-id]').forEach((el) => {
    el.addEventListener('click', () => {
      const x = profiles.find((p) => p.id === el.dataset.accountId);
      if (x && supabaseConfigured()) {
        $('loginEmail').value = x.email || '';
        if (x.email) $('loginPassword').focus();
        else {
          claimProfileId = x.id;
          $('signupName').value = x.name || '';
          $('signupSpecialty').value = x.specialty || '';
          $('signupAddress').value = x.address || '';
          $('signupPhone').value = x.phone || '';
          showAuthForm('signup');
          authMessage('أنشئ الحساب المركزي بإيميلك، وستُرحَّل بيانات هذا الملف المحلي إليه.');
        }
        return;
      }
      if (x && (!x.email || !x.passwordHash)) {
        claimProfileId = x.id;
        $('signupTitle').textContent = 'إكمال حساب الدكتور ' + x.name;
        $('signupSubmitBtn').textContent = 'حفظ الحساب والدخول';
        $('signupName').value = x.name || '';
        $('signupSpecialty').value = x.specialty || '';
        $('signupAddress').value = x.address || '';
        $('signupPhone').value = x.phone || '';
        $('signupEmail').value = x.email || '';
        showAuthForm('signup');
        authMessage('هذا حساب من النسخة القديمة. أكمل الإيميل وكلمة السر، وبيانات مرضاه المحفوظة ستبقى كما هي.');
        return;
      }
      $('loginEmail').value = el.dataset.accountEmail || '';
      $('loginPassword').focus();
    });
  });
  showAuthForm(profiles.length ? 'login' : 'signup');
}
async function enterProfile(id) {
  currentProfileId = id;
  enteredProfileId = id;
  localStorage.setItem('clinicEnteredProfileId', id);
  sessionStorage.removeItem('clinicEnteredProfileId');
  localStorage.setItem('clinicCurrentProfileId', id);
  currentPatientId = null;
  driveCtx = null;
  tokenClient = null; tokenClientProfileId = '';
  show('list');
  await loadLocal();
  if (supabaseConfigured() && isSupabaseProfileId(id)) await verifySupabaseAccess();
  if (!accessAllowed()) { renderSubscriptionUi(); return; }
  if (navigator.onLine && CENTRAL_CLIENT_ID && !tokenValid()) {
    setStatus('جارٍ ربط حساب Google الخاص بك والمزامنة تلقائياً…');
    requestLogin();
  } else maybeSync();
}
async function createAccount(e) {
  e.preventDefault();
  const name = $('signupName').value.trim();
  const specialty = $('signupSpecialty').value.trim();
  const address = $('signupAddress').value.trim();
  const phone = $('signupPhone').value.trim();
  const email = $('signupEmail').value.trim().toLowerCase();
  const password = $('signupPassword').value;
  const password2 = $('signupPassword2').value;
  if (!name || !specialty || !address || !phone || !email) { authMessage('املأ الاسم والاختصاص والعنوان ورقم التواصل والإيميل.'); return; }
  if (!validEmail(email)) { authMessage('الإيميل غير صحيح.'); return; }
  if (phoneDigits(phone).length < 7) { authMessage('رقم التواصل غير صحيح.'); return; }
  if (!supabaseConfigured() && profiles.some((x) => x.id !== claimProfileId && (x.email || '').toLowerCase() === email)) { authMessage('هذا الإيميل له حساب على هذا الجهاز. ادخل من «عندي حساب».'); return; }
  if (password.length < 8) { authMessage('كلمة السر يجب أن تكون 8 أحرف على الأقل.'); return; }
  if (password !== password2) { authMessage('كلمتا السر غير متطابقتين.'); return; }
  if (supabaseConfigured()) {
    if (!navigator.onLine || !await ensureSupabaseClient()) { authMessage(centralNeedsInternetMessage); return; }
    authMessage('جارٍ إنشاء الحساب المركزي وبدء تجربة 7 أيام…');
    const { data, error } = await sb.auth.signUp({
      email,
      password,
      options: {
        emailRedirectTo: location.origin + location.pathname,
        data: {
          full_name: name,
          specialty,
          clinic: 'عيادة الدكتور ' + name,
          phone,
          address
        }
      }
    });
    if (error) { authMessage('تعذر إنشاء الحساب: ' + error.message); return; }
    $('signupForm').reset();
    if (data.session && data.user) {
      await activateSupabaseUser(data.user);
      setStatus('أُنشئ حسابك وبدأت تجربة 7 أيام. ' + subscriptionText(accessState));
    } else {
      showAuthForm('login');
      $('loginEmail').value = email;
      authMessage('أُنشئ الحساب وبدأت تجربة 7 أيام. أكّد إيميلك من الرابط المرسل إليك، ثم ادخل من «عندي حساب».');
    }
    return;
  }
  const recoveryCode = generateRecoveryCode();
  const claimed = profiles.find((x) => x.id === claimProfileId);
  const p = claimed || {
    id: 'doctor-' + uid(), clinic: 'عيادة الدكتور ' + name,
    clientId: '', createdAt: nowIso()
  };
  Object.assign(p, {
    name, specialty, address, phone, email, updatedAt: nowIso(),
    passwordHash: await makeSecretHash(password),
    recoveryHash: await makeSecretHash(normalizeRecoveryCode(recoveryCode))
  });
  if (!p.clinic) p.clinic = 'عيادة الدكتور ' + name;
  await putOne('profiles', p);
  if (!claimed) profiles.push(p);
  claimProfileId = '';
  pendingRecoveryProfileId = p.id;
  $('signupForm').reset();
  $('signupForm').hidden = true;
  $('loginForm').hidden = true;
  $('resetForm').hidden = true;
  $('recoveryCodeText').textContent = recoveryCode;
  $('recoveryBox').hidden = false;
  authMessage('أُنشئ حساب الدكتور ' + name + ' على هذا الجهاز.');
}
async function loginAccount(e) {
  e.preventDefault();
  const email = $('loginEmail').value.trim().toLowerCase();
  const password = $('loginPassword').value;
  if (supabaseConfigured()) {
    if (!navigator.onLine || !await ensureSupabaseClient()) { authMessage(centralNeedsInternetMessage); return; }
    authMessage('جارٍ تسجيل الدخول والتحقق من الاشتراك…');
    const { data, error } = await sb.auth.signInWithPassword({ email, password });
    if (error || !data.user) {
      authMessage('تعذر الدخول: ' + ((error && error.message) || 'تأكد من الإيميل وكلمة السر وتأكيد الإيميل.'));
      return;
    }
    $('loginForm').reset();
    await activateSupabaseUser(data.user);
    setStatus(accessAllowed()
      ? 'مرحباً بالدكتور ' + ((profile() && profile().name) || '') + '. ' + subscriptionText(accessState)
      : subscriptionText(accessState));
    return;
  }
  const p = profiles.find((x) => (x.email || '').toLowerCase() === email);
  if (!p) { authMessage('لا حساب بهذا الإيميل على هذا الجهاز. أنشئ حساباً جديداً أو تأكد من الإيميل.'); return; }
  if (!p.passwordHash) { authMessage('هذا الحساب من النسخة القديمة وبلا كلمة سر. أنشئ حساباً جديداً بنفس البيانات، أو تواصل مع المطور.'); return; }
  if (!(await verifySecret(password, p.passwordHash))) { authMessage('كلمة السر غير صحيحة. إذا نسيتها اضغط «نسيت كلمة السر».'); return; }
  $('loginForm').reset();
  await enterProfile(p.id);
  setStatus('مرحباً بالدكتور ' + p.name + '.');
}
async function resetPassword(e) {
  e.preventDefault();
  const email = $('resetEmail').value.trim().toLowerCase();
  const code = normalizeRecoveryCode($('resetCode').value);
  const password = $('resetPassword').value;
  const password2 = $('resetPassword2').value;
  if (supabaseConfigured()) {
    if (!navigator.onLine || !await ensureSupabaseClient()) { authMessage(centralNeedsInternetMessage); return; }
    if (passwordRecoveryMode) {
      if (password.length < 8) { authMessage('كلمة السر الجديدة يجب أن تكون 8 أحرف على الأقل.'); return; }
      if (password !== password2) { authMessage('كلمتا السر الجديدتان غير متطابقتين.'); return; }
      const { error } = await sb.auth.updateUser({ password });
      if (error) { authMessage('تعذر حفظ كلمة السر الجديدة: ' + error.message); return; }
      passwordRecoveryMode = false;
      history.replaceState(null, '', location.pathname + location.search);
      $('resetForm').reset();
      showAuthForm('login');
      $('loginEmail').value = email;
      authMessage('حُفظت كلمة السر الجديدة. ادخل بها الآن.');
      return;
    }
    if (!validEmail(email)) { authMessage('الإيميل غير صحيح.'); return; }
    const { error } = await sb.auth.resetPasswordForEmail(email, {
      redirectTo: location.origin + location.pathname
    });
    if (error) { authMessage('تعذر إرسال رابط إعادة التعيين: ' + error.message); return; }
    $('resetForm').reset();
    showAuthForm('login');
    $('loginEmail').value = email;
    authMessage('إذا كان الإيميل مسجلاً، سيصلك رابط إعادة تعيين كلمة السر. افتحه من نفس المتصفح.');
    return;
  }
  const p = profiles.find((x) => (x.email || '').toLowerCase() === email);
  if (!p) { authMessage('لا حساب بهذا الإيميل على هذا الجهاز.'); return; }
  if (!p.recoveryHash) { authMessage('هذا الحساب بلا رمز استرداد. تواصل مع المطور.'); return; }
  if (!(await verifySecret(code, p.recoveryHash))) { authMessage('رمز الاسترداد غير صحيح.'); return; }
  if (password.length < 8) { authMessage('كلمة السر الجديدة يجب أن تكون 8 أحرف على الأقل.'); return; }
  if (password !== password2) { authMessage('كلمتا السر الجديدتان غير متطابقتين.'); return; }
  const recoveryCode = generateRecoveryCode();
  p.passwordHash = await makeSecretHash(password);
  p.recoveryHash = await makeSecretHash(normalizeRecoveryCode(recoveryCode));
  p.updatedAt = nowIso();
  await putOne('profiles', p);
  pendingRecoveryProfileId = p.id;
  $('resetForm').reset();
  $('signupForm').hidden = true;
  $('loginForm').hidden = true;
  $('resetForm').hidden = true;
  $('recoveryCodeText').textContent = recoveryCode;
  $('recoveryBox').hidden = false;
  authMessage('أُعيد تعيين كلمة سر الدكتور ' + p.name + ' بنجاح.');
}
async function newProfile() {
  if (supabaseConfigured()) await signOutSupabase();
  enteredProfileId = '';
  localStorage.removeItem('clinicEnteredProfileId');
    sessionStorage.removeItem('clinicEnteredProfileId');
  renderAuthGate();
  showAuthForm('signup');
  $('cancelAuthBtn').hidden = false;
}
async function exitAccount() {
  if (supabaseConfigured()) await signOutSupabase();
  enteredProfileId = '';
  localStorage.removeItem('clinicEnteredProfileId');
    sessionStorage.removeItem('clinicEnteredProfileId');
  driveCtx = null;
  renderAuthGate();
  showAuthForm(profiles.length ? 'login' : 'signup');
}

/* ---------- الواجهة: المرضى ---------- */
let currentView = 'list';
let navReady = false;
function show(view, push = true) {
  if (push && navReady && view !== currentView) {
    history.pushState({ view, patientId: currentPatientId || '' }, '');
  }
  currentView = view;
  $('settingsPanel').hidden = view !== 'profile';
  $('listView').hidden = view !== 'list';
  $('reviewsView').hidden = view !== 'reviews';
  $('notificationsView').hidden = view !== 'notifications';
  $('detailView').hidden = view !== 'detail';
  $('formView').hidden = view !== 'form';
  $('navPatientsBtn').className = 'btn' + (view === 'list' || view === 'detail' || view === 'form' ? '' : ' secondary');
  $('navReviewsBtn').className = 'btn' + (view === 'reviews' ? '' : ' secondary');
  $('navNotificationsBtn').className = 'btn' + (view === 'notifications' ? '' : ' secondary');
  $('notificationsBtn').className = 'btn' + (view === 'notifications' ? '' : ' secondary');
  $('navProfileBtn').className = 'btn' + (view === 'profile' ? '' : ' secondary');
  $('settingsBtn').className = 'btn' + (view === 'profile' ? '' : ' secondary');
  $('homeBtn').className = 'btn' + (view === 'list' ? '' : ' secondary');
}
window.addEventListener('popstate', (e) => {
  if (!$('imageViewer').hidden) { closeImageViewer(); history.pushState({ view: currentView, patientId: currentPatientId || '' }, ''); return; }
  const state = e.state || { view: 'list' };
  if (state.patientId) currentPatientId = state.patientId;
  if (state.view === 'detail') renderDetail();
  if (state.view === 'list') renderList();
  if (state.view === 'reviews') renderReviews();
  show(state.view || 'list', false);
});
function renderList() {
  const qRaw = $('searchInput').value.trim();
  const q = qRaw.toLowerCase();
  const qDigits = phoneDigits(qRaw);
  const list = patients
    .filter((p) => !Number(p.deleted))
    .filter((p) => !qRaw || (p.name || '').toLowerCase().includes(q) || (qDigits && phoneDigits(p.phone).includes(qDigits)))
    .sort((a, b) => a.name.localeCompare(b.name, 'ar'));
  const allPatients = patients.filter((p) => !Number(p.deleted));
  const today = new Date().toISOString().slice(0, 10);
  const todayCount = allPatients.filter((p) => p.firstReviewDate === today).length + visits.filter((v) => !Number(v.deleted) && v.nextReviewDate === today).length;
  if ($('statPatients')) $('statPatients').textContent = allPatients.length;
  if ($('statToday')) $('statToday').textContent = todayCount;
  if ($('statImages')) $('statImages').textContent = images.filter((img) => !Number(img.deleted)).length;
  $('emptyLine').hidden = list.length > 0;
  $('patientList').innerHTML = list.map((p) => {
    const count = patientImages(p.id).length;
    const badge = (p.sharedSheetId ? '<span class="badge ok">نسخة من زميل</span>' : '') + (patientPending(p.id) ? '<span class="badge">بانتظار المزامنة</span>' : '<span class="badge ok">مزامَن</span>');
    const initial = (p.name || '؟').trim().charAt(0);
    const pill = p.firstReviewDate && p.firstReviewDate >= today ? '<span class="status-pill ok">مراجعة</span>' : '<span class="status-pill">متابعة</span>';
    return '<div class="patient-card" data-open="' + esc(p.id) + '" role="button" tabindex="0">' +
      '<div class="patient-avatar">' + esc(initial) + '</div>' +
      '<div class="patient-main"><h3>' + esc(p.name) + '</h3>' +
      '<div class="patient-sub">' + esc(displayAge(p)) + (p.phone ? ' · <span dir="ltr">' + esc(p.phone) + '</span>' : '') + '</div>' +
      '<div class="patient-sub">الزيارات: ' + patientVisits(p.id).length + ' · الصور: ' + count + badge + '</div></div>' +
      pill + '<span class="patient-arrow">‹</span></div>';
  }).join('');
  document.querySelectorAll('[data-open]').forEach((el) => {
    el.addEventListener('click', (e) => { if (!e.target.closest('a')) openPatient(el.dataset.open); });
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter') openPatient(el.dataset.open); });
  });
  refreshStatus();
}

function openPatient(id) {
  currentPatientId = id;
  if (typeof preparedPatientPdf !== 'undefined') preparedPatientPdf = null;
  resetVisitForm();
  $('shareStatus').textContent = '';
  renderDetail();
  show('detail');
}
function renderDetail() {
  const p = patients.find((x) => x.id === currentPatientId);
  if (!p) { show('list'); return; }
  $('patientDetail').innerHTML =
    '<div class="patient-title-row"><h2>' + esc(p.name) + (patientPending(p.id) ? '<span class="badge">بانتظار المزامنة</span>' : '') + '</h2>' +
    '</div>' +
    '<div class="detail-grid">' +
    '<div><b>العمر:</b> ' + esc(displayAge(p)) + '</div>' +
    '<div><b>تاريخ الولادة:</b> ' + esc(fmtDate(p.birthDate)) + '</div>' +
    '<div><b>الهاتف:</b> ' + (p.phone ? '<span dir="ltr">' + esc(p.phone) + '</span> ' + phoneButtons(p.phone) : '—') + '</div>' +
    '<div><b>أول دخول للعيادة:</b> ' + esc(fmtDate(p.firstVisitDate)) + '</div>' +
    '<div><b>المراجعة الأولى:</b> ' + esc(fmtDate(p.firstReviewDate)) + '</div>' +
    '</div>' +
    (p.notes ? '<p><b>ملاحظات:</b><br>' + esc(p.notes).replace(/\n/g, '<br>') + '</p>' : '') +
    '<div class="row"><button class="btn secondary" id="editPatientBtn">تعديل بيانات المريض</button>' +
    '<button type="button" class="btn danger" id="deletePatientDetailBtn">حذف المريض</button>' +
    (p.folderId ? '<a class="btn secondary" style="text-decoration:none" target="_blank" rel="noopener" href="https://drive.google.com/drive/folders/' + esc(p.folderId) + '">فتح مجلد المريض في Drive</a>' : '<span class="hint">مجلد Drive يظهر بعد أول مزامنة ناجحة.</span>') +
    '</div>';
  $('editPatientBtn').addEventListener('click', () => openForm(p));
  $('deletePatientDetailBtn').addEventListener('click', deletePatient);
  renderVisits(p.id);
  renderImages(p.id);
}

function renderVisits(patientId) {
  const list = patientVisits(patientId);
  $('visitList').innerHTML = list.length ? list.map((v) =>
    '<div class="visit-card">' +
    '<div class="visit-head"><b>' + esc(fmtDate(v.visitDate)) + '</b>' +
    (ops.some((o) => o.type === 'upsertVisit' && o.entityId === v.id) ? '<span class="badge">بانتظار المزامنة</span>' : '') +
    (v.nextReviewDate ? '<span class="badge ok">مراجعة قادمة: ' + esc(v.nextReviewDate) + '</span>' : '') + '</div>' +
    (v.diagnosis ? '<p><b>التشخيص:</b><br>' + esc(v.diagnosis).replace(/\n/g, '<br>') + '</p>' : '') +
    (v.treatment ? '<p><b>العلاج:</b><br>' + esc(v.treatment).replace(/\n/g, '<br>') + '</p>' : '') +
    (v.prescription ? '<p><b>الوصفة / الأدوية:</b><br>' + esc(v.prescription).replace(/\n/g, '<br>') + '</p>' : '') +
    (v.notes ? '<p><b>ملاحظات:</b><br>' + esc(v.notes).replace(/\n/g, '<br>') + '</p>' : '') +
    '<div class="row"><button class="btn secondary small-btn" data-edit-visit="' + esc(v.id) + '">تعديل</button>' +
    '<button class="btn danger-outline small-btn" data-del-visit="' + esc(v.id) + '">حذف الزيارة</button></div></div>'
  ).join('') : '<p class="hint">لا زيارات مسجلة بعد. أضف أول زيارة من النموذج تحت.</p>';
  document.querySelectorAll('[data-edit-visit]').forEach((el) => el.addEventListener('click', () => editVisit(el.dataset.editVisit)));
  document.querySelectorAll('[data-del-visit]').forEach((el) => el.addEventListener('click', () => deleteVisit(el.dataset.delVisit)));
}

function resetVisitForm() {
  $('visitFormTitle').textContent = 'إضافة زيارة';
  $('vId').value = '';
  $('vDate').value = todayStr();
  $('vNextReview').value = '';
  $('vDiagnosis').value = '';
  $('vTreatment').value = '';
  $('vPrescription').value = '';
  $('vNotes').value = '';
}
function editVisit(id) {
  const v = visits.find((x) => x.id === id);
  if (!v) return;
  $('visitFormTitle').textContent = 'تعديل زيارة ' + fmtDate(v.visitDate);
  $('vId').value = v.id;
  $('vDate').value = v.visitDate || '';
  $('vNextReview').value = v.nextReviewDate || '';
  $('vDiagnosis').value = v.diagnosis || '';
  $('vTreatment').value = v.treatment || '';
  $('vPrescription').value = v.prescription || '';
  $('vNotes').value = v.notes || '';
  $('visitForm').scrollIntoView({ behavior: 'smooth', block: 'start' });
}
async function saveVisit(event) {
  event.preventDefault();
  if (!currentPatientId) return;
  const id = $('vId').value || uid();
  const old = visits.find((v) => v.id === id);
  const v = {
    id, profileId: currentProfileId, patientId: currentPatientId,
    visitDate: $('vDate').value || todayStr(),
    diagnosis: $('vDiagnosis').value.trim(),
    treatment: $('vTreatment').value.trim(),
    prescription: $('vPrescription').value.trim(),
    notes: $('vNotes').value.trim(),
    nextReviewDate: $('vNextReview').value,
    createdAt: old ? old.createdAt : nowIso(),
    updatedAt: nowIso(), deleted: 0
  };
  await putOne('visits', v);
  visits = visits.filter((x) => x.id !== id).concat(v);
  await queueOp('upsertVisit', id);
  resetVisitForm();
  renderList(); renderDetail(); renderReviews();
  maybeSync();
}
async function deleteVisit(id) {
  const v = visits.find((x) => x.id === id);
  if (!v || !confirm('حذف زيارة ' + fmtDate(v.visitDate) + '؟')) return;
  v.deleted = 1;
  v.updatedAt = nowIso();
  await putOne('visits', v);
  await queueOp('upsertVisit', id);
  resetVisitForm();
  renderList(); renderDetail(); renderReviews();
  maybeSync();
}

/* ---------- المراجعات القادمة ---------- */
function reviewEntries() {
  const entries = [];
  for (const p of patients.filter((x) => !Number(x.deleted))) {
    if (p.firstReviewDate) entries.push({ patient: p, date: p.firstReviewDate, label: 'المراجعة الأولى' });
    for (const v of patientVisits(p.id)) {
      if (v.nextReviewDate) entries.push({ patient: p, date: v.nextReviewDate, label: 'مراجعة بعد زيارة ' + fmtDate(v.visitDate) });
    }
  }
  return entries.sort((a, b) => a.date.localeCompare(b.date));
}
function renderReviewBadge() {
  const el = $('reviewCount');
  if (!el) return;
  const t = todayStr();
  const due = reviewEntries().filter((e) => e.date <= t).length;
  el.textContent = due ? due + ' مستحقة' : '';
  el.hidden = !due;
}
function renderReviews() {
  const t = todayStr();
  const weekEnd = (() => { const d = new Date(); d.setDate(d.getDate() + 7); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); })();
  const groups = [
    ['متأخرة', (d) => d < t],
    ['اليوم', (d) => d === t],
    ['هذا الأسبوع', (d) => d > t && d <= weekEnd],
    ['لاحقاً', (d) => d > weekEnd]
  ];
  const entries = reviewEntries();
  $('reviewsList').innerHTML = entries.length ? groups.map(([title, test]) => {
    const items = entries.filter((e) => test(e.date));
    if (!items.length) return '';
    return '<h3>' + title + ' (' + items.length + ')</h3>' + items.map((e) =>
      '<div class="review-card"><div><b>' + esc(e.patient.name) + '</b> — ' + esc(e.label) + '<br>' +
      '<span class="' + (e.date < t ? 'overdue' : '') + '">' + esc(e.date) + '</span>' +
      (e.patient.phone ? ' · <span dir="ltr">' + esc(e.patient.phone) + '</span>' : '') + '</div>' +
      '<div class="row">' + phoneButtons(e.patient.phone) +
      '<button class="btn secondary small-btn" data-review-open="' + esc(e.patient.id) + '">فتح ملفه</button></div></div>'
    ).join('');
  }).join('') : '<p class="hint">لا مواعيد مراجعة مسجلة بعد.</p>';
  document.querySelectorAll('[data-review-open]').forEach((el) => el.addEventListener('click', () => openPatient(el.dataset.reviewOpen)));
  renderReviewBadge();
}

/* ---------- الصور ---------- */

const cachingImages = new Set();
async function cachePatientImages(patientId) {
  for (const img of patientImages(patientId)) {
    if ((img.blob && img.blob.type && img.blob.type.startsWith('image/')) || cachingImages.has(img.id)) continue;
    cachingImages.add(img.id);
    try {
      const blob = await imageBlobForReport(img, (pct) => { progressEl.textContent = pct + '%'; });
      img.blob = blob;
      await putOne('images', img);
      if (currentPatientId === patientId) renderImages(patientId);
    } catch (e) { /* تبقى الصورة على Drive وتُجلب عند فتحها */ }
    cachingImages.delete(img.id);
  }
}

function renderImages(patientId) {
  const list = patientImages(patientId);
  $('imageGrid').innerHTML = list.length ? list.map((i) => {
    const pending = !i.fileId;
    const thumb = i.blob ? URL.createObjectURL(i.blob) : (i.thumbnailLink || '');
    return '<div class="image-card" data-view-image="' + esc(i.id) + '">' +
      (thumb ? '<img alt="' + esc(i.fileName) + '" src="' + esc(thumb) + '" loading="lazy" onerror="this.style.display=\'none\'">' : '') +
      '<div class="meta"><b>' + esc(i.category || 'أخرى') + '</b>' + (pending ? '<span class="badge">بانتظار الرفع</span>' : '') +
      '<div>' + esc(fmtDate(i.imageDate)) + '</div>' +
      '<div dir="ltr" style="text-align:right;word-break:break-all">' + esc(i.fileName) + '</div>' +
      (i.note ? '<div>' + esc(i.note) + '</div>' : '') +
      '<div class="row">' +
      (i.fileId ? '<a target="_blank" rel="noopener" href="https://drive.google.com/file/d/' + esc(i.fileId) + '/view">فتح في Drive</a>' : '') +
      '<button class="btn danger-outline small-btn" data-del-image="' + esc(i.id) + '">حذف</button>' +
      '</div></div></div>';
  }).join('') : '<p class="hint">لا صور لهذا المريض بعد.</p>';
  document.querySelectorAll('[data-del-image]').forEach((el) =>
    el.addEventListener('click', (e) => { e.stopPropagation(); deleteImage(el.dataset.delImage); }));
  document.querySelectorAll('[data-view-image]').forEach((el) =>
    el.addEventListener('click', (e) => { if (!e.target.closest('a,button')) openImageViewer(patientId, el.dataset.viewImage); }));
  cachePatientImages(patientId);
}


/* ---------- عارض الصور داخل التطبيق ---------- */
let viewerList = [];
let viewerIndex = 0;
let viewerZoom = 1;
let viewerObjectUrl = '';
async function showViewerImage() {
  const img = viewerList[viewerIndex];
  if (!img) return;
  viewerZoom = 1;
  const el = $('viewerImg');
  el.style.transform = 'scale(1)';
  $('viewerCaption').textContent = (img.category || 'صورة طبية') + ' · ' + fmtDate(img.imageDate);
  $('viewerCount').textContent = (viewerIndex + 1) + ' / ' + viewerList.length;
  el.removeAttribute('src');
  el.style.visibility = 'hidden';
  $('viewerLogin').hidden = true;
  const progressEl = $('viewerProgress');
  progressEl.hidden = false;
  progressEl.textContent = img.blob ? '100%' : '0%';
  try {
    const blob = await imageBlobForReport(img, (pct) => { progressEl.textContent = pct + '%'; });
    if (!img.blob) { img.blob = blob; try { await putOne('images', img); } catch (e) {} }
    if (viewerObjectUrl) URL.revokeObjectURL(viewerObjectUrl);
    viewerObjectUrl = URL.createObjectURL(blob);
    el.src = viewerObjectUrl;
    $('viewerCaption').textContent = (img.category || 'صورة طبية') + ' · ' + fmtDate(img.imageDate);
    el.onload = () => { progressEl.hidden = true; el.style.visibility = 'visible'; };
    if (el.complete && el.naturalWidth) { progressEl.hidden = true; el.style.visibility = 'visible'; }
  } catch (e) {
    progressEl.hidden = true;
    $('viewerCaption').textContent = (img.category || 'صورة طبية') + ' · ' + fmtDate(img.imageDate) + ' — الصورة على Drive وتحتاج ربط Google مرة واحدة لجلبها وحفظها داخل التطبيق';
    $('viewerLogin').hidden = false;
  }
}
function openImageViewer(patientId, imageId) {
  viewerList = patientImages(patientId);
  viewerIndex = Math.max(0, viewerList.findIndex((i) => i.id === imageId));
  $('imageViewer').hidden = false;
  document.body.style.overflow = 'hidden';
  showViewerImage();
}
function closeImageViewer() {
  $('imageViewer').hidden = true;
  document.body.style.overflow = '';
  if (viewerObjectUrl) { URL.revokeObjectURL(viewerObjectUrl); viewerObjectUrl = ''; }
}
function viewerStep(dir) {
  if (!viewerList.length) return;
  viewerIndex = (viewerIndex + dir + viewerList.length) % viewerList.length;
  showViewerImage();
}
function viewerSetZoom(z) {
  viewerZoom = Math.min(4, Math.max(1, z));
  $('viewerImg').style.transform = 'scale(' + viewerZoom + ')';
}

function openForm(p) {
  $('formTitle').textContent = p ? 'تعديل مريض' : 'مريض جديد';
  $('fId').value = p ? p.id : '';
  $('fName').value = p ? p.name : '';
  $('fPhone').value = p ? (p.phone || '') : '';
  $('fBirthDate').value = p ? (p.birthDate || '') : '';
  $('fAge').value = p ? (p.age ?? '') : '';
  $('fFirstVisit').value = p ? (p.firstVisitDate || '') : '';
  $('fFirstReview').value = p ? (p.firstReviewDate || '') : '';
  $('fNotes').value = p ? (p.notes || '') : '';
  $('deletePatientBtn').hidden = !p;
  updateAgeHint();
  show('form');
}
function updateAgeHint() {
  const a = calcAge($('fBirthDate').value);
  if (a !== null) {
    $('fAge').value = a;
    $('fAge').readOnly = true;
    $('ageHint').textContent = 'العمر محسوب تلقائياً من تاريخ الولادة: ' + a + ' سنة.';
  } else {
    $('fAge').readOnly = false;
    $('ageHint').textContent = '';
  }
}

async function savePatient(event) {
  event.preventDefault();
  const id = $('fId').value || uid();
  const old = patients.find((p) => p.id === id);
  const p = {
    ...(old || {}),
    id, profileId: currentProfileId,
    name: $('fName').value.trim(),
    phone: $('fPhone').value.trim(),
    age: $('fAge').value === '' ? '' : Number($('fAge').value),
    birthDate: $('fBirthDate').value,
    firstVisitDate: $('fFirstVisit').value,
    firstReviewDate: $('fFirstReview').value,
    notes: $('fNotes').value.trim(),
    folderId: old ? (old.folderId || '') : '',
    createdAt: old ? old.createdAt : nowIso(),
    updatedAt: nowIso(),
    deleted: 0
  };
  if (!p.name) return;
  await putOne('patients', p);
  patients = patients.filter((x) => x.id !== id).concat(p);
  await queueOp('upsertPatient', id);
  currentPatientId = id;
  renderList(); renderDetail(); renderReviews(); show('detail');
  maybeSync();
}

async function deletePatient() {
  const id = currentPatientId || $('fId').value;
  const p = patients.find((x) => x.id === id);
  if (!p || !confirm('حذف المريض «' + p.name + '» من القائمة؟ مجلد صوره في Drive لن يُحذف تلقائياً.')) return;
  p.deleted = 1;
  p.updatedAt = nowIso();
  await putOne('patients', p);
  await queueOp('upsertPatient', id);
  currentPatientId = null;
  renderList(); renderReviews(); show('list');
  maybeSync();
}

async function addImages(fileList) {
  const patientId = currentPatientId;
  if (!patientId) return;
  let added = 0;
  for (const file of fileList) {
    if (!file.type.startsWith('image/')) continue; // صور فقط، لا فيديو
    const img = {
      id: uid(), profileId: currentProfileId, patientId, fileId: '', fileName: file.name,
      category: $('imageCategory').value,
      imageDate: $('imageDate').value || todayStr(),
      note: $('imageNote').value.trim(),
      createdAt: nowIso(), deleted: 0,
      blob: file, mimeType: file.type, thumbnailLink: ''
    };
    await putOne('images', img);
    images.push(img);
    await queueOp('uploadImage', img.id);
    added++;
  }
  $('imageInput').value = '';
  renderList(); renderDetail();
  if (added) setStatus('أُضيفت ' + added + ' صورة محلياً' + (navigator.onLine && tokenValid() ? '، جارٍ الرفع…' : '، ستُرفع عند عودة النت وتسجيل الدخول.'));
  maybeSync();
}

async function deleteImage(id) {
  const img = images.find((i) => i.id === id);
  if (!img || !confirm('حذف هذه الصورة؟ إن كانت مرفوعة ستُنقل إلى مهملات Drive.')) return;
  img.deleted = 1;
  delete img.blob;
  await putOne('images', img);
  await dropOpsFor(id, ['uploadImage']);
  if (img.fileId) await queueOp('deleteImage', id);
  renderList(); renderDetail();
  maybeSync();
}

/* ---------- تقرير المريض ---------- */
function buildReportHtml(p, embeddedImages) {
  const d = profile() || {};
  const vs = patientVisits(p.id).slice().reverse(); // الأقدم أولاً في التقرير
  const imgs = patientImages(p.id).slice().reverse();
  const nl = (s) => esc(s).replace(/\n/g, '<br>');
  const visitHtml = vs.length ? vs.map((v) =>
    '<section class="visit"><h3>زيارة ' + esc(fmtDate(v.visitDate)) + '</h3>' +
    (v.diagnosis ? '<p><b>التشخيص:</b><br>' + nl(v.diagnosis) + '</p>' : '') +
    (v.treatment ? '<p><b>العلاج:</b><br>' + nl(v.treatment) + '</p>' : '') +
    (v.prescription ? '<p><b>الوصفة / الأدوية:</b><br>' + nl(v.prescription) + '</p>' : '') +
    (v.notes ? '<p><b>ملاحظات:</b><br>' + nl(v.notes) + '</p>' : '') +
    (v.nextReviewDate ? '<p><b>موعد المراجعة القادمة:</b> ' + esc(v.nextReviewDate) + '</p>' : '') +
    '</section>').join('') : '<p>لا زيارات مسجلة.</p>';
  const imageHtml = imgs.length ? imgs.map((i) => {
    const dataUrl = embeddedImages && embeddedImages.get(i.id);
    const caption = esc(i.category || 'أخرى') + ' — ' + esc(fmtDate(i.imageDate)) + (i.note ? ' — ' + esc(i.note) : '');
    if (embeddedImages) {
      return '<figure class="report-image"><figcaption>' + caption + '</figcaption>' +
        (dataUrl ? '<img src="' + dataUrl + '" alt="' + esc(i.category || 'صورة طبية') + '">' : '<p>تعذر تضمين هذه الصورة.</p>') + '</figure>';
    }
    return '<p>' + caption + (i.fileId ? ' — <a href="https://drive.google.com/file/d/' + esc(i.fileId) + '/view">فتح الصورة في Drive</a>' : ' — (بانتظار الرفع إلى Drive)') + '</p>';
  }).join('') : '<p>لا صور مسجلة.</p>';
  return '<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>تقرير مريض - ' + esc(p.name) + '</title><style>' +
    'body{font-family:system-ui,Tahoma,Arial,sans-serif;line-height:1.7;color:#17201e;margin:24px;max-width:820px}' +
    'header{background:#0b6e63;color:#fff;border-radius:14px;padding:20px 24px;margin-bottom:22px}header h1{margin:0 0 4px;font-size:28px}header .doctor{font-size:20px;font-weight:700}header .specialty{opacity:.92}header .contact{margin-top:10px;padding-top:10px;border-top:1px solid rgba(255,255,255,.35);font-size:15px}' +
    'h2{color:#0b6e63;border-bottom:1px solid #d8e2df;padding-bottom:4px}.visit{border:1px solid #d8e2df;border-radius:10px;padding:10px 14px;margin:10px 0}' +
    'table{border-collapse:collapse}td{padding:3px 14px 3px 0}footer{margin-top:24px;color:#5d6b68;font-size:13px}.report-image{margin:16px 0;page-break-inside:avoid}.report-image figcaption{font-weight:700;margin-bottom:6px}.report-image img{display:block;width:100%;max-height:900px;object-fit:contain;border:1px solid #d8e2df;border-radius:8px}' +
    '@media print{body{margin:10mm}a{color:#17201e;text-decoration:none}}' +
    '</style></head><body>' +
    '<header><h1>' + esc(d.clinic || ('عيادة الدكتور ' + (d.name || ''))) + '</h1>' +
    '<div class="doctor">الدكتور ' + esc(d.name || '') + '</div>' +
    (d.specialty ? '<div class="specialty">' + esc(d.specialty) + '</div>' : '') +
    ((d.address || d.phone) ? '<div class="contact">' + esc(d.address || '') + (d.address && d.phone ? ' · ' : '') + (d.phone ? 'الهاتف: <span dir="ltr">' + esc(d.phone) + '</span>' : '') + '</div>' : '') +
    '</header>' +
    '<h2>بيانات المريض</h2><table>' +
    '<tr><td><b>الاسم</b></td><td>' + esc(p.name) + '</td></tr>' +
    '<tr><td><b>العمر</b></td><td>' + esc(displayAge(p)) + '</td></tr>' +
    '<tr><td><b>تاريخ الولادة</b></td><td>' + esc(fmtDate(p.birthDate)) + '</td></tr>' +
    '<tr><td><b>الهاتف</b></td><td dir="ltr">' + esc(p.phone || '—') + '</td></tr>' +
    '<tr><td><b>أول دخول للعيادة</b></td><td>' + esc(fmtDate(p.firstVisitDate)) + '</td></tr>' +
    '<tr><td><b>المراجعة الأولى</b></td><td>' + esc(fmtDate(p.firstReviewDate)) + '</td></tr></table>' +
    (p.notes ? '<p><b>ملاحظات عامة:</b><br>' + nl(p.notes) + '</p>' : '') +
    '<h2>الزيارات والتشخيص والعلاج</h2>' + visitHtml +
    '<h2>الصور الطبية</h2>' + imageHtml +
    '<footer>أُنشئ هذا التقرير بتاريخ ' + esc(todayStr()) + '.</footer>' +
    '</body></html>';
}
function currentPatient() { return patients.find((x) => x.id === currentPatientId) || null; }
function reportFileName(p) { return 'تقرير-' + p.name.replace(/[\\/:*?"<>|]/g, '-') + '-' + todayStr() + '.html'; }
async function printReport() {
  const p = currentPatient();
  if (!p) return;
  const w = window.open('', '_blank');
  if (w) w.document.write('<p style="font-family:Tahoma,Arial;direction:rtl">جارٍ إنشاء PDF مع الصور المدمجة…</p>');
  try {
    const file = await createPatientPdf(p);
    const url = URL.createObjectURL(file);
    if (w) w.location.href = url;
    else window.open(url, '_blank', 'noopener');
    $('shareStatus').textContent = 'فُتح تقرير PDF مع الصور المدمجة للطباعة أو الحفظ.';
  } catch (e) {
    if (w) w.close();
    $('shareStatus').textContent = 'تعذر إنشاء PDF للطباعة: ' + e.message;
  }
}
function downloadReport() {
  const p = currentPatient();
  if (!p) return;
  const blob = new Blob([buildReportHtml(p)], { type: 'text/html;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = reportFileName(p);
  a.click();
  URL.revokeObjectURL(a.href);
}
async function shareReport() {
  const p = currentPatient();
  if (!p) return;
  const file = new File([buildReportHtml(p)], reportFileName(p), { type: 'text/html' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: 'تقرير مريض - ' + p.name }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  downloadReport();
  $('shareStatus').textContent = 'المشاركة المباشرة غير متاحة في هذا المتصفح، فنُزّل التقرير ملف HTML مستقلاً؛ أرسله بالطريقة التي تريدها، أو استعمل الطباعة لحفظ PDF.';
}


function reportPdfFileName(p) { return 'تقرير-' + p.name.replace(/[\\/:*?"<>|]/g, '-') + '-' + todayStr() + '.pdf'; }
function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error('تعذر قراءة الصورة'));
    reader.readAsDataURL(blob);
  });
}
async function fetchBlobWithProgress(url, options, onProgress) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const res = await fetch(url, { ...(options || {}), signal: controller.signal });
    if (!res.ok) return null;
    const total = Number(res.headers.get('content-length') || 0);
    if (!res.body || !total) { const b = await res.blob(); if (onProgress) onProgress(100); return b; }
    const reader = res.body.getReader();
    const chunks = []; let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); received += value.length;
      if (onProgress) onProgress(Math.min(99, Math.round(received / total * 100)));
    }
    if (onProgress) onProgress(100);
    return new Blob(chunks, { type: res.headers.get('content-type') || 'image/jpeg' });
  } finally { clearTimeout(timer); }
}
async function imageBlobForReport(img, onProgress) {
  if (img.blob && img.blob.type && img.blob.type.startsWith('image/')) return img.blob;
  if (img.blob) { delete img.blob; try { await putOne('images', img); } catch (e) {} }
  if (img.fileId && tokenValid()) {
    const b = await fetchBlobWithProgress('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(img.fileId) + '?alt=media', {
      headers: { Authorization: 'Bearer ' + accessToken }
    }, onProgress);
    if (b && b.type.startsWith('image/')) return b;
  }
  if (img.thumbnailLink) {
    const res = await fetch(img.thumbnailLink);
    if (res.ok) return await res.blob();
  }
  throw new Error('تعذر جلب الصورة ' + (img.fileName || img.category || ''));
}
async function imageDataUrlForReport(img) {
  const blob = await imageBlobForReport(img);
  try {
    const bitmap = await createImageBitmap(blob);
    const maxSide = 1200;
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    if (scale >= 1 && blob.size < 2500000) return await blobToDataUrl(blob);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const out = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.88));
    return await blobToDataUrl(out || blob);
  } catch (_) {
    return await blobToDataUrl(blob);
  }
}
async function ensureHtml2Pdf() {
  if (!window.html2canvas || !(window.jspdf && window.jspdf.jsPDF)) {
    throw new Error('مكتبات PDF المحلية غير محملة. حدّث التطبيق مرة واحدة بالإنترنت ثم حاول مجدداً.');
  }
}
async function createPatientPdf(p) {
  await ensureHtml2Pdf();
  const imgs = patientImages(p.id).slice().reverse();
  const embedded = new Map();
  const failed = [];
  for (let index = 0; index < imgs.length; index++) {
    $('shareStatus').textContent = 'جارٍ تضمين الصور في PDF: ' + (index + 1) + ' من ' + imgs.length + '…';
    try { embedded.set(imgs[index].id, await imageDataUrlForReport(imgs[index])); }
    catch (_) { failed.push(imgs[index]); }
  }
  if (failed.length && !confirm('تعذر تضمين ' + failed.length + ' صورة. هل تريد إنشاء PDF بدونها؟')) {
    throw new Error('أُلغي إنشاء PDF حتى لا يخرج ناقص الصور. سجل دخول Google من الملف الشخصي ثم حاول مجدداً.');
  }
  $('shareStatus').textContent = 'جارٍ إنشاء ملف PDF الكامل…';
  const parsed = new DOMParser().parseFromString(buildReportHtml(p, embedded), 'text/html');
  const container = document.createElement('div');
  container.className = 'pdf-report';
  container.style.cssText = 'position:absolute;left:0;top:0;width:820px;max-width:none;z-index:9999;background:#fff';
  const style = document.createElement('style');
  style.textContent = (parsed.querySelector('style') ? parsed.querySelector('style').textContent : '')
    .replace(/body\{/g, '.pdf-report{')
    .replace(/header/g, '.pdf-report header')
    .replace(/h1\{/g, '.pdf-report h1{')
    .replace(/h2\{/g, '.pdf-report h2{')
    .replace(/\.visit\{/g, '.pdf-report .visit{')
    .replace(/table\{/g, '.pdf-report table{')
    .replace(/td\{/g, '.pdf-report td{')
    .replace(/footer\{/g, '.pdf-report footer{')
    .replace(/\.report-image/g, '.pdf-report .report-image');
  container.appendChild(style);
  const content = document.createElement('div');
  content.innerHTML = parsed.body.innerHTML;
  container.appendChild(content);
  const imageFigures = [...content.querySelectorAll('.report-image')].map((figure) => figure.outerHTML);
  content.querySelectorAll('.report-image').forEach((figure) => figure.remove());
  document.body.appendChild(container);
  try {
    await Promise.all([...container.querySelectorAll('img')].map((img) => img.complete ? Promise.resolve() : new Promise((resolve) => { img.onload = resolve; img.onerror = resolve; })));
    if (document.fonts && document.fonts.ready) await document.fonts.ready;
    await new Promise((resolve) => setTimeout(resolve, 350));
    window.scrollTo(0, 0);
    const canvas = await window.html2canvas(container, { scale: 2, useCORS: true, logging: false, width: 820, height: container.scrollHeight, windowWidth: 820, windowHeight: container.scrollHeight, scrollX: 0, scrollY: 0, x: 0, y: 0, backgroundColor: '#ffffff' });
    const JsPdf = window.jspdf && window.jspdf.jsPDF;
    if (!JsPdf) throw new Error('مكتبة PDF غير جاهزة.');
    const pdf = new JsPdf({ unit: 'mm', format: 'a4', orientation: 'portrait' });
    const pageWidth = 210, pageHeight = 297, margin = 10;
    const imgWidth = pageWidth - margin * 2;
    const pageCanvasHeight = Math.floor(canvas.width * ((pageHeight - margin * 2) / imgWidth));
    let rendered = 0, page = 0;
    while (rendered < canvas.height) {
      const sliceHeight = Math.min(pageCanvasHeight, canvas.height - rendered);
      const slice = document.createElement('canvas');
      slice.width = canvas.width; slice.height = sliceHeight;
      const ctx = slice.getContext('2d');
      ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, slice.width, slice.height);
      ctx.drawImage(canvas, 0, rendered, canvas.width, sliceHeight, 0, 0, canvas.width, sliceHeight);
      if (page > 0) pdf.addPage();
      pdf.addImage(slice.toDataURL('image/jpeg', 0.95), 'JPEG', margin, margin, imgWidth, imgWidth * sliceHeight / canvas.width);
      rendered += sliceHeight; page++;
    }
    for (const figureHtml of imageFigures) {
      const imagePage = document.createElement('div');
      imagePage.className = 'pdf-report';
      imagePage.style.cssText = 'position:absolute;left:0;top:0;width:820px;max-width:none;z-index:9999;background:#fff';
      imagePage.appendChild(style.cloneNode(true));
      const figureWrap = document.createElement('div');
      figureWrap.innerHTML = figureHtml;
      const img = figureWrap.querySelector('img');
      if (img) img.style.cssText = 'display:block;width:100%;max-height:1050px;object-fit:contain;border:1px solid #d8e2df;border-radius:8px';
      imagePage.appendChild(figureWrap);
      document.body.appendChild(imagePage);
      try {
        await Promise.all([...imagePage.querySelectorAll('img')].map((image) => image.complete ? Promise.resolve() : new Promise((resolve) => { image.onload = resolve; image.onerror = resolve; })));
        await new Promise((resolve) => setTimeout(resolve, 200));
        const imageCanvas = await window.html2canvas(imagePage, { scale: 2, useCORS: true, logging: false, width: 820, height: imagePage.scrollHeight, windowWidth: 820, windowHeight: imagePage.scrollHeight, scrollX: 0, scrollY: 0, x: 0, y: 0, backgroundColor: '#ffffff' });
        pdf.addPage();
        const maxHeight = pageHeight - margin * 2;
        const drawWidth = Math.min(imgWidth, maxHeight * imageCanvas.width / imageCanvas.height);
        const drawHeight = drawWidth * imageCanvas.height / imageCanvas.width;
        pdf.addImage(imageCanvas.toDataURL('image/jpeg', 0.95), 'JPEG', (pageWidth - drawWidth) / 2, margin, drawWidth, drawHeight);
      } finally {
        imagePage.remove();
      }
    }
    const blob = pdf.output('blob');
    return new File([blob], reportPdfFileName(p), { type: 'application/pdf' });
  } finally {
    container.remove();
  }
}
async function downloadPatientPdf() {
  const p = currentPatient();
  if (!p) return;
  const btn = $('pdfDownloadBtn');
  btn.disabled = true;
  try {
    const file = await createPatientPdf(p);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file);
    a.download = file.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    $('shareStatus').textContent = 'نُزّل تقرير PDF كاملاً مع الصور المدمجة.';
  } catch (e) {
    $('shareStatus').textContent = 'تعذر إنشاء PDF: ' + e.message;
  } finally { btn.disabled = false; }
}
let preparedPatientPdf = null;
const PDF_ENGINE_VERSION = 30;
async function sharePatientPdfWhatsapp() {
  const p = currentPatient();
  if (!p) return;
  const btn = $('pdfWhatsappBtn');
  btn.disabled = true;
  try {
    if (!preparedPatientPdf || preparedPatientPdf.patientId !== p.id || preparedPatientPdf.version !== PDF_ENGINE_VERSION) {
      btn.textContent = 'جارٍ إنشاء PDF مع الصور…';
      $('shareStatus').scrollIntoView({ behavior: 'smooth', block: 'center' });
      const created = await createPatientPdf(p);
      preparedPatientPdf = { patientId: p.id, file: created, version: PDF_ENGINE_VERSION };
      btn.textContent = 'إرسال PDF الجاهز واتساب';
      $('shareStatus').textContent = 'صار ملف PDF جاهزاً مع الصور. اضغط الزر مرة ثانية لفتح المشاركة واختيار واتساب.';
      $('shareStatus').scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    const file = preparedPatientPdf.file;
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      $('shareStatus').textContent = 'اختر واتساب ثم المريض من قائمة المشاركة لإرسال ملف PDF.';
      await navigator.share({ files: [file], title: 'تقرير مريض - ' + p.name, text: 'تقريرك الطبي الكامل بصيغة PDF.' });
      $('shareStatus').textContent = 'فُتحت مشاركة ملف PDF. تأكد من إرساله إلى المريض داخل واتساب.';
      return;
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file);
    a.download = file.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    $('shareStatus').textContent = 'هذا المتصفح لا يدعم إرفاق الملفات مباشرة، فنُزّل PDF. افتح واتساب وأرفقه من التنزيلات.';
    if (p.phone) window.open('https://wa.me/' + phoneIntl(p.phone), '_blank', 'noopener');
  } catch (e) {
    if (e.name !== 'AbortError') $('shareStatus').textContent = 'تعذر إنشاء أو مشاركة PDF: ' + e.message;
  } finally { btn.disabled = false; if (!preparedPatientPdf) btn.textContent = 'إنشاء PDF وإرساله واتساب'; }
}

/* ---------- Google API ---------- */
async function api(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: { Authorization: 'Bearer ' + accessToken, ...(options.headers || {}) }
  });
  if (res.status === 401) {
    clearToken();
    refreshStatus();
    throw new Error('انتهت جلسة تسجيل الدخول، سجل الدخول من جديد بحساب هذا الدكتور.');
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { /* نص عادي */ }
  if (!res.ok) throw new Error((data && data.error && data.error.message) || ('خطأ Google: ' + res.status));
  return data;
}
const driveFiles = 'https://www.googleapis.com/drive/v3/files';
const sheetsBase = 'https://sheets.googleapis.com/v4/spreadsheets';

async function findFiles(query) {
  const data = await api(driveFiles + '?q=' + encodeURIComponent(query) + '&fields=' + encodeURIComponent('files(id,name,parents,appProperties)') + '&pageSize=20');
  return data.files || [];
}
const findByAppProperty = async (value) =>
  (await findFiles("appProperties has { key='clinicApp' and value='" + value + "' } and appProperties has { key='clinicProfileId' and value='" + currentProfileId + "' } and trashed=false"))[0] || null;
async function findByName(name, parentId) {
  let q = "name='" + name.replace(/'/g, "\\'") + "' and trashed=false";
  if (parentId) q += " and '" + parentId + "' in parents";
  return (await findFiles(q))[0] || null;
}
async function createFolder(name, parentId, appValue, extraProps) {
  const body = {
    name, mimeType: 'application/vnd.google-apps.folder',
    appProperties: { clinicApp: appValue, clinicProfileId: currentProfileId, ...(extraProps || {}) }
  };
  if (parentId) body.parents = [parentId];
  return api(driveFiles + '?fields=id,name,parents', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
}
async function patchFile(fileId, body) {
  return api(driveFiles + '/' + fileId, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
}

async function ensureStructure() {
  if (driveCtx && driveCtx.profileId === currentProfileId) return driveCtx;
  const wantedRoot = rootFolderName();
  let root = await findByAppProperty('root');
  if (!root && currentProfileId === DEFAULT_PROFILE_ID) {
    // توافق مع نسخة الدكتور رعد الأولى: مجلد «تطبيق مرضى العيادة» دون وسم ملف تعريف
    root = (await findFiles("appProperties has { key='clinicApp' and value='root' } and trashed=false"))
      .find((f) => !f.appProperties || !f.appProperties.clinicProfileId) || await findByName(LEGACY_FOLDER_NAME);
    if (root) {
      await patchFile(root.id, {
        name: wantedRoot,
        appProperties: { clinicApp: 'root', clinicProfileId: currentProfileId }
      }).catch(() => {});
    }
  }
  if (!root) root = await createFolder(wantedRoot, null, 'root');
  else if (root.name !== wantedRoot) await patchFile(root.id, { name: wantedRoot }).catch(() => {});

  let sheetFile = await findByAppProperty('sheet');
  if (!sheetFile) {
    // شيت قديم داخل مجلد الجذر (نسخة أولى) قبل إنشاء جديد
    const inRoot = await findFiles("'" + root.id + "' in parents and mimeType='application/vnd.google-apps.spreadsheet' and trashed=false");
    sheetFile = inRoot.find((f) => f.name === SHEET_TITLE) || null;
    if (sheetFile) {
      await patchFile(sheetFile.id, { appProperties: { clinicApp: 'sheet', clinicProfileId: currentProfileId } }).catch(() => {});
    }
  }
  if (!sheetFile) {
    const created = await api(sheetsBase, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        properties: { title: SHEET_TITLE },
        sheets: [{ properties: { title: 'Patients' } }, { properties: { title: 'Images' } }, { properties: { title: 'Visits' } }]
      })
    });
    const meta = await api(driveFiles + '/' + created.spreadsheetId + '?fields=id,parents');
    const remove = (meta.parents || []).join(',');
    await api(driveFiles + '/' + created.spreadsheetId + '?addParents=' + root.id + (remove ? '&removeParents=' + remove : ''), {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appProperties: { clinicApp: 'sheet', clinicProfileId: currentProfileId } })
    });
    sheetFile = { id: created.spreadsheetId };
  }
  const sheetId = sheetFile.id;
  const book = await api(sheetsBase + '/' + sheetId + '?fields=' + encodeURIComponent('sheets(properties(title))'));
  const titles = (book.sheets || []).map((s) => s.properties.title);
  const missing = ['Patients', 'Images', 'Visits'].filter((t) => !titles.includes(t));
  if (missing.length) {
    await api(sheetsBase + '/' + sheetId + ':batchUpdate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requests: missing.map((t) => ({ addSheet: { properties: { title: t } } })) })
    });
  }
  await ensureHeaders(sheetId, 'Patients', PATIENT_HEADERS);
  await ensureHeaders(sheetId, 'Images', IMAGE_HEADERS);
  await ensureHeaders(sheetId, 'Visits', VISIT_HEADERS);
  driveCtx = { profileId: currentProfileId, rootId: root.id, sheetId, patientRows: new Map(), imageRows: new Map(), visitRows: new Map() };
  return driveCtx;
}
async function ensureHeaders(sheetId, tab, headers) {
  const data = await api(sheetsBase + '/' + sheetId + '/values/' + encodeURIComponent(tab + '!A1:Z1'));
  const first = (data.values || [])[0] || [];
  /* ترحيل آمن: الأعمدة القديمة بمواضعها، والجديدة (مثل phone) في النهاية؛ نكتب صف العناوين الكامل عند أي نقص */
  const ok = headers.every((h, i) => first[i] === h);
  if (!ok) {
    await api(sheetsBase + '/' + sheetId + '/values/' + encodeURIComponent(tab + '!A1') + '?valueInputOption=RAW', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ values: [headers] })
    });
  }
}
async function readTab(sheetId, tab) {
  const data = await api(sheetsBase + '/' + sheetId + '/values/' + encodeURIComponent(tab + '!A2:Z100000'));
  return data.values || [];
}
function rowTo(headers, r) {
  const o = {};
  headers.forEach((h, i) => { o[h] = r[i] ?? ''; });
  o.deleted = Number(o.deleted || 0);
  o.profileId = currentProfileId;
  return o;
}
const rowOf = (headers, o) => headers.map((h) => o[h] ?? '');

async function upsertRow(ctx, tab, rowMap, id, row) {
  const existing = rowMap.get(id);
  if (existing) {
    await api(sheetsBase + '/' + ctx.sheetId + '/values/' + encodeURIComponent(tab + '!A' + existing) + '?valueInputOption=RAW', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ values: [row] })
    });
  } else {
    const data = await api(sheetsBase + '/' + ctx.sheetId + '/values/' + encodeURIComponent(tab + '!A:A') + ':append?valueInputOption=RAW&insertDataOption=INSERT_ROWS', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ values: [row] })
    });
    const range = data.updates && data.updates.updatedRange;
    const m = range && range.match(/![A-Z]+(\d+)/);
    if (m) rowMap.set(id, Number(m[1]));
  }
}

function folderNameFor(p) {
  const sameName = patients.some((x) => x.id !== p.id && !Number(x.deleted) && x.name === p.name);
  return sameName ? p.name + ' - ' + p.id.slice(0, 6) : p.name;
}
async function ensurePatientFolder(ctx, p) {
  const wanted = folderNameFor(p);
  if (p.folderId) {
    try {
      const f = await api(driveFiles + '/' + p.folderId + '?fields=id,name,trashed');
      if (!f.trashed) {
        if (f.name !== wanted) await patchFile(p.folderId, { name: wanted });
        return p.folderId;
      }
    } catch (e) { if (!/not found|404/i.test(e.message)) throw e; }
    p.folderId = '';
  }
  const found = await findFiles("appProperties has { key='clinicPatientId' and value='" + p.id + "' } and trashed=false");
  const mine = found.find((f) => !f.appProperties || !f.appProperties.clinicProfileId || f.appProperties.clinicProfileId === currentProfileId);
  if (mine) {
    p.folderId = mine.id;
    if (mine.name !== wanted) await patchFile(p.folderId, { name: wanted }).catch(() => {});
    return p.folderId;
  }
  const created = await createFolder(wanted, ctx.rootId, 'patient', { clinicPatientId: p.id });
  p.folderId = created.id;
  return p.folderId;
}

async function uploadMultipart(metadata, blob, mimeType) {
  const boundary = 'clinic-' + uid();
  const head = '--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify(metadata) + '\r\n--' + boundary + '\r\nContent-Type: ' + mimeType + '\r\n\r\n';
  const tail = '\r\n--' + boundary + '--';
  const body = new Blob([head, blob, tail], { type: 'multipart/related; boundary=' + boundary });
  return api('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink,thumbnailLink', {
    method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + boundary }, body
  });
}
async function uploadImageFile(ctx, img, patient) {
  await ensurePatientFolder(ctx, patient);
  const data = await uploadMultipart({
    name: img.fileName, parents: [patient.folderId],
    appProperties: { clinicApp: 'image', clinicProfileId: currentProfileId, clinicPatientId: patient.id, clinicImageId: img.id }
  }, img.blob, img.mimeType || img.blob.type || 'image/jpeg');
  img.fileId = data.id;
  img.thumbnailLink = data.thumbnailLink || '';
}

/* ---------- رابط قراءة فقط للمريض دون بريد ---------- */
function shareReady(p) {
  if (!navigator.onLine) { $('shareStatus').textContent = 'المشاركة تحتاج إنترنتاً. اتصل ثم حاول مجدداً.'; return false; }
  if (!tokenValid()) { $('shareStatus').textContent = 'المشاركة تحتاج تسجيل دخول بحساب الدكتور الحالي. سجل الدخول من الملف الشخصي ثم حاول مجدداً.'; return false; }
  if (!p.folderId) { $('shareStatus').textContent = 'مجلد هذا المريض غير مزامَن بعد على Drive. اضغط «مزامنة الآن» أولاً ثم شارك.'; return false; }
  return true;
}
async function createAnyoneReaderPermission(fileId) {
  return api(driveFiles + '/' + fileId + '/permissions?fields=id,role,type', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'anyone', role: 'reader', allowFileDiscovery: false })
  });
}
function showPatientShareLink(link) {
  const p = currentPatient();
  $('patientShareLink').value = link;
  $('patientShareLinkRow').hidden = false;
  const wa = $('whatsappPatientShareLink');
  if (p && p.phone) {
    wa.href = 'https://wa.me/' + phoneIntl(p.phone) + '?text=' + encodeURIComponent('مرحباً، هذا رابط ملفك الطبي للقراءة فقط: ' + link);
    wa.hidden = false;
  } else wa.hidden = true;
}
async function shareReportOnDrive() {
  const p = currentPatient();
  if (!p || !shareReady(p)) return;
  if (!confirm('إنشاء رابط تقرير المريض «' + p.name + '» بصلاحية قراءة فقط؟\n\nأي شخص يصله الرابط يقدر يفتحه ويحوّله لغيره. تقدر تلغي الرابط لاحقاً. تأكيد؟')) return;
  $('shareStatus').textContent = 'جارٍ رفع التقرير وإنشاء رابط المريض…';
  try {
    const ctx = await ensureStructure();
    await ensurePatientFolder(ctx, p);
    const data = await uploadMultipart({
      name: reportFileName(p), parents: [p.folderId],
      appProperties: { clinicApp: 'report', clinicProfileId: currentProfileId, clinicPatientId: p.id }
    }, new Blob([buildReportHtml(p)], { type: 'text/html;charset=utf-8' }), 'text/html');
    p.reportFileId = data.id;
    await putOne('patients', p);
    await createAnyoneReaderPermission(data.id);
    $('shareStatus').textContent = 'صار رابط التقرير جاهزاً بصلاحية قراءة فقط ودون بريد. انسخه أو ابعته واتساب للمريض. لم يُشارك مجلد الصور.';
    showPatientShareLink('https://drive.google.com/file/d/' + data.id + '/view?usp=sharing');
    listShares();
  } catch (e) {
    $('shareStatus').textContent = 'تعذرت مشاركة التقرير: ' + e.message;
  }
}
async function shareFolderOnDrive() {
  const p = currentPatient();
  if (!p || !shareReady(p)) return;
  if (!confirm('تحذير: إنشاء رابط مجلد صور المريض «' + p.name + '» كاملاً بصلاحية قراءة فقط؟\n\nأي شخص يصله الرابط سيرى كل الصور الحالية والمستقبلية في هذا المجلد. تأكيد؟')) return;
  $('shareStatus').textContent = 'جارٍ إنشاء رابط مجلد الصور…';
  try {
    await createAnyoneReaderPermission(p.folderId);
    $('shareStatus').textContent = 'صار رابط مجلد الصور جاهزاً بصلاحية قراءة فقط ودون بريد. انسخه أو ابعته واتساب للمريض.';
    showPatientShareLink('https://drive.google.com/drive/folders/' + p.folderId + '?usp=sharing');
    listShares();
  } catch (e) {
    $('shareStatus').textContent = 'تعذرت مشاركة المجلد: ' + e.message;
  }
}
async function listPermissions(fileId) {
  const data = await api(driveFiles + '/' + fileId + '/permissions?fields=' + encodeURIComponent('permissions(id,emailAddress,displayName,role,type)'));
  return (data.permissions || []).filter((x) => x.role !== 'owner');
}
async function listShares() {
  const p = currentPatient();
  if (!p || !shareReady(p)) return;
  $('shareStatus').textContent = 'جارٍ جلب المشاركات…';
  try {
    const targets = [{ label: 'مجلد الصور', fileId: p.folderId }];
    if (p.reportFileId) targets.push({ label: 'آخر تقرير مشترك', fileId: p.reportFileId });
    let html = '';
    for (const t of targets) {
      const perms = await listPermissions(t.fileId);
      html += '<h4>' + esc(t.label) + '</h4>' + (perms.length ? perms.map((x) =>
        '<div class="review-card"><div>' + esc(x.type === 'anyone' ? 'رابط لأي شخص يصله' : (x.emailAddress || x.displayName || x.type)) + ' — ' + esc(x.role) + '</div>' +
        '<button class="btn danger-outline small-btn" data-revoke="' + esc(t.fileId) + ':' + esc(x.id) + '">إلغاء المشاركة</button></div>'
      ).join('') : '<p class="hint">لا مشاركات على ' + esc(t.label) + '.</p>');
    }
    $('sharesList').innerHTML = html;
    $('shareStatus').textContent = '';
    document.querySelectorAll('[data-revoke]').forEach((el) => el.addEventListener('click', async () => {
      const [fileId, permId] = el.dataset.revoke.split(':');
      if (!confirm('إلغاء هذه المشاركة؟ لن يعود المستلم قادراً على فتح الملف من Drive.')) return;
      try {
        await api(driveFiles + '/' + fileId + '/permissions/' + permId, { method: 'DELETE' });
        $('shareStatus').textContent = 'أُلغيت المشاركة.';
        listShares();
      } catch (e) {
        $('shareStatus').textContent = 'تعذر إلغاء المشاركة: ' + e.message;
      }
    }));
  } catch (e) {
    $('shareStatus').textContent = 'تعذر جلب المشاركات: ' + e.message;
  }
}

/* ---------- مريض مشترك تعاونياً بين دكتورين ----------
   لكل مريض مشترك شيت ومجلد صور منفصلان يُشاركان بصلاحية كاتب مع إيميل الزميل فقط.
   الزميل لا يصل إلى شيت الطبيب المالك ولا بقية مرضاه. التحديثات تمر عبر شيت المريض المشترك.
   شرط عملي: نفس Client ID عند الدكتورين حتى يتعرف التطبيق على الملفات التي أنشأها. */
function collabLink(p) {
  return location.origin + location.pathname + '?shared=' + encodeURIComponent(p.copySheetId || p.sharedSheetId || '');
}
function renderCollabStatus() {
  const p = currentPatient();
  const el = $('collabStatus');
  if (!el || !p) return;
  el.textContent = p.sharedSheetId && p.sharedRole === 'guest'
    ? 'هذه نسخة مستقلة وصلتك من زميل. تعديلاتك عليها لا تغيّر ملف الطبيب الأساسي.'
    : (p.copySheetId ? 'أرسلت نسخة مستقلة إلى ' + (p.copyWith || 'دكتور آخر') + '. تعديلاته على النسخة لا تغيّر ملفك الأساسي.' : 'لم ترسل نسخة من هذا المريض لدكتور آخر بعد.');
  if (p.copyWith) $('collabEmail').value = p.copyWith;
}
async function createPermission(fileId, email, role) {
  return api(driveFiles + '/' + fileId + '/permissions?sendNotificationEmail=true&fields=id,emailAddress,role,type', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'user', role, emailAddress: email })
  });
}
async function createSpreadsheetInFolder(title, parentId, appValue, extraProps) {
  const created = await api(sheetsBase, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      properties: { title },
      sheets: [{ properties: { title: 'Patients' } }, { properties: { title: 'Images' } }, { properties: { title: 'Visits' } }, { properties: { title: 'Meta' } }]
    })
  });
  const meta = await api(driveFiles + '/' + created.spreadsheetId + '?fields=id,parents');
  const remove = (meta.parents || []).join(',');
  await api(driveFiles + '/' + created.spreadsheetId + '?addParents=' + parentId + (remove ? '&removeParents=' + remove : ''), {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ appProperties: { clinicApp: appValue, clinicProfileId: currentProfileId, ...(extraProps || {}) } })
  });
  return created.spreadsheetId;
}
async function writeSharedRows(sheetId) {
  const p = patients.find((x) => x.sharedSheetId === sheetId);
  if (!p) return;
  await ensureHeaders(sheetId, 'Patients', PATIENT_HEADERS);
  await ensureHeaders(sheetId, 'Images', IMAGE_HEADERS);
  await ensureHeaders(sheetId, 'Visits', VISIT_HEADERS);
  const put = (tab, rows) => api(sheetsBase + '/' + sheetId + '/values/' + encodeURIComponent(tab + '!A2') + '?valueInputOption=RAW', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ values: rows })
  });
  await put('Patients', [rowOf(PATIENT_HEADERS, p)]);
  const vs = visits.filter((v) => v.patientId === p.id);
  if (vs.length) await put('Visits', vs.map((v) => rowOf(VISIT_HEADERS, v)));
  const imgs = images.filter((i) => i.patientId === p.id);
  if (imgs.length) await put('Images', imgs.map((i) => rowOf(IMAGE_HEADERS, i)));
  await api(sheetsBase + '/' + sheetId + '/values/' + encodeURIComponent('Meta!A1') + '?valueInputOption=RAW', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ values: [['patientId', p.id], ['folderId', p.folderId || ''], ['ownerEmail', (profile() && profile().email) || ''], ['sharedWith', p.sharedWith || '']] })
  });
}

async function copyDriveFile(fileId, name, parentId) {
  return api(driveFiles + '/' + fileId + '/copy?fields=id,name,parents', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, parents: [parentId] })
  });
}
async function writeCopyRows(sheetId, copyPatient, copyVisits, copyImages, meta) {
  await ensureHeaders(sheetId, 'Patients', PATIENT_HEADERS);
  await ensureHeaders(sheetId, 'Images', IMAGE_HEADERS);
  await ensureHeaders(sheetId, 'Visits', VISIT_HEADERS);
  const put = (tab, rows) => api(sheetsBase + '/' + sheetId + '/values/' + encodeURIComponent(tab + '!A2') + '?valueInputOption=RAW', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ values: rows })
  });
  await put('Patients', [rowOf(PATIENT_HEADERS, copyPatient)]);
  if (copyVisits.length) await put('Visits', copyVisits.map((v) => rowOf(VISIT_HEADERS, v)));
  if (copyImages.length) await put('Images', copyImages.map((i) => rowOf(IMAGE_HEADERS, i)));
  await api(sheetsBase + '/' + sheetId + '/values/' + encodeURIComponent('Meta!A1') + '?valueInputOption=RAW', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ values: [['patientId', copyPatient.id], ['folderId', copyPatient.folderId], ['ownerEmail', meta.ownerEmail], ['sharedWith', meta.sharedWith], ['mode', 'copy'], ['copyOf', meta.copyOf]] })
  });
}
async function shareCollabPatient() {
  const p = currentPatient();
  if (!p) return;
  const email = $('collabEmail').value.trim().toLowerCase();
  if (!validEmail(email)) { $('collabStatus').textContent = 'أدخل إيميلاً صحيحاً للدكتور الثاني.'; return; }
  if (!navigator.onLine || !tokenValid()) { $('collabStatus').textContent = 'إرسال النسخة يحتاج إنترنتاً وتسجيل دخول Google بحسابك. سجل الدخول من الملف الشخصي ثم حاول مجدداً.'; return; }
  if (ops.some((o) => o.entityId === p.id || visits.some((v) => v.id === o.entityId && v.patientId === p.id) || images.some((i) => i.id === o.entityId && i.patientId === p.id))) {
    $('collabStatus').textContent = 'فيه تحديثات لهذا المريض بانتظار المزامنة. اضغط «مزامنة الآن» أولاً ثم أرسل النسخة.';
    return;
  }
  if (!confirm('إرسال نسخة مستقلة من ملف المريض «' + p.name + '» إلى الدكتور:\n' + email + '\n\nسيقدر على تعديل نسخته وزياراتها وصورها، وتعديلاته لن تغيّر ملفك الأساسي. تأكيد؟')) return;
  $('collabStatus').textContent = 'جارٍ إنشاء نسخة مستقلة من ملف المريض وصوره…';
  try {
    const ctx = await ensureStructure();
    await ensurePatientFolder(ctx, p);
    const copyFolder = await createFolder('نسخة مريض - ' + p.name + ' - ' + email, ctx.rootId, 'patientCopy', { clinicPatientId: p.id });
    const copyPatientId = uid();
    const copyPatient = { ...p, id: copyPatientId, folderId: copyFolder.id, createdAt: nowIso(), updatedAt: nowIso(), deleted: 0 };
    delete copyPatient.profileId; delete copyPatient.sharedSheetId; delete copyPatient.sharedFolderId;
    delete copyPatient.sharedRole; delete copyPatient.sharedWith; delete copyPatient.reportFileId;
    delete copyPatient.copySheetId; delete copyPatient.copyFolderId; delete copyPatient.copyWith;
    const copyVisits = visits.filter((v) => v.patientId === p.id && !Number(v.deleted)).map((v) => ({ ...v, id: uid(), patientId: copyPatientId }));
    const copyImages = [];
    for (const img of images.filter((i) => i.patientId === p.id && !Number(i.deleted))) {
      if (!img.fileId) throw new Error('فيه صورة لم تُرفع بعد. زامن أولاً ثم أرسل النسخة.');
      const copied = await copyDriveFile(img.fileId, img.fileName || 'صورة مريض', copyFolder.id);
      copyImages.push({ ...img, id: uid(), patientId: copyPatientId, fileId: copied.id, blob: null });
    }
    const copySheetId = await createSpreadsheetInFolder('نسخة مريض - ' + p.name, copyFolder.id, 'patientCopy', { clinicPatientId: copyPatientId });
    await writeCopyRows(copySheetId, copyPatient, copyVisits, copyImages, {
      ownerEmail: (profile() && profile().email) || '', sharedWith: email, copyOf: p.id
    });
    await createPermission(copyFolder.id, email, 'writer');
    await createPermission(copySheetId, email, 'writer');
    // لا نربط النسخة بملفك الأساسي: لا sharedSheetId هنا، حتى لا تعود تعديلات الدكتور الثاني إليك.
    p.copySheetId = copySheetId;
    p.copyFolderId = copyFolder.id;
    p.copyWith = email;
    await putOne('patients', p);
    renderCollabStatus();
    $('collabStatus').textContent = 'أُرسلت نسخة مستقلة من «' + p.name + '» إلى ' + email + '. انسخ رابط النسخة وأرسله له، وخليه يسجل بحساب Google نفسه وبنفس Client ID.';
  } catch (e) {
    $('collabStatus').textContent = 'تعذر إرسال النسخة: ' + e.message;
  }
}
function parseSharedId(value) {
  const v = String(value || '').trim();
  const q = v.match(/[?&]shared=([^&]+)/);
  if (q) return decodeURIComponent(q[1]);
  const d = v.match(/\/d\/([A-Za-z0-9_-]+)/);
  if (d) return d[1];
  return /^[A-Za-z0-9_-]{20,}$/.test(v) ? v : '';
}
async function pullSharedPatient(p) {
  const sheetId = p.sharedSheetId;
  const [pRows, iRows, vRows] = await Promise.all([
    readTab(sheetId, 'Patients'), readTab(sheetId, 'Images'), readTab(sheetId, 'Visits')
  ]);
  const remote = pRows.length ? rowTo(PATIENT_HEADERS, pRows[0]) : null;
  if (remote && remote.id === p.id && (remote.updatedAt || '') > (p.updatedAt || '')) {
    const keep = { profileId: currentProfileId, sharedSheetId: p.sharedSheetId, sharedFolderId: p.sharedFolderId || remote.folderId, sharedRole: p.sharedRole, sharedWith: p.sharedWith, reportFileId: p.reportFileId };
    Object.assign(p, remote, keep);
    await putOne('patients', p);
    await dropOpsFor(p.id, ['upsertPatient']);
  }
  for (const r of vRows) {
    const remoteV = rowTo(VISIT_HEADERS, r);
    if (!remoteV.id || remoteV.patientId !== p.id) continue;
    const local = visits.find((v) => v.id === remoteV.id);
    if (!local) { visits.push(remoteV); await putOne('visits', remoteV); }
    else if ((remoteV.updatedAt || '') > (local.updatedAt || '')) {
      Object.assign(local, remoteV);
      await putOne('visits', local);
      await dropOpsFor(remoteV.id, ['upsertVisit']);
    }
  }
  for (const r of iRows) {
    const remoteI = rowTo(IMAGE_HEADERS, r);
    if (!remoteI.id || remoteI.patientId !== p.id) continue;
    const local = images.find((i) => i.id === remoteI.id);
    if (!local) {
      const rec = { ...remoteI, blob: null, thumbnailLink: '' };
      images.push(rec);
      await putOne('images', rec);
    } else if (Number(remoteI.deleted) && !Number(local.deleted)) {
      local.deleted = 1; delete local.blob;
      await putOne('images', local);
      await dropOpsFor(remoteI.id);
    } else if (!local.fileId && remoteI.fileId) {
      local.fileId = remoteI.fileId; delete local.blob;
      await putOne('images', local);
      await dropOpsFor(remoteI.id, ['uploadImage']);
    }
  }
}
async function pushSharedPatient(p) {
  // إعادة كتابة صفوف هذا المريض فقط في شيته المشترك؛ لا يمس شيت بقية المرضى.
  await writeSharedRows(p.sharedSheetId);
}
async function syncSharedPatients(phase) {
  for (const p of patients.filter((x) => x.sharedSheetId)) {
    if (phase === 'pull') await pullSharedPatient(p);
    else await pushSharedPatient(p);
  }
}
async function importSharedPatient() {
  const sheetId = parseSharedId($('importSharedInput').value);
  if (!sheetId) { $('importSharedStatus').textContent = 'الصق رابط نسخة مريض صحيحاً.'; return; }
  if (!navigator.onLine || !tokenValid()) { $('importSharedStatus').textContent = 'فتح نسخة المريض يحتاج إنترنتاً وتسجيل دخول Google بالإيميل الذي شارك معه زميلك. سجل الدخول من الملف الشخصي ثم حاول مجدداً.'; return; }
  $('importSharedStatus').textContent = 'جارٍ فتح نسخة المريض…';
  try {
    const pRows = await readTab(sheetId, 'Patients');
    if (!pRows.length) throw new Error('ملف نسخة المريض فارغ أو ليس ملف نسخة مريض.');
    const remote = rowTo(PATIENT_HEADERS, pRows[0]);
    if (!remote.id) throw new Error('ملف نسخة المريض غير صحيح.');
    let metaRows = [];
    try { metaRows = await readTab(sheetId, 'Meta'); } catch (_) {}
    const meta = Object.fromEntries(metaRows.filter((r) => r[0]).map((r) => [r[0], r[1] || '']));
    let p = patients.find((x) => x.id === remote.id);
    const myEmail = ((profile() && profile().email) || '').toLowerCase();
    const role = 'guest';
    if (!p) { p = { ...remote }; patients.push(p); }
    else if ((remote.updatedAt || '') >= (p.updatedAt || '')) Object.assign(p, remote);
    Object.assign(p, {
      profileId: currentProfileId,
      sharedSheetId: sheetId,
      sharedFolderId: meta.folderId || remote.folderId || p.folderId || '',
      folderId: meta.folderId || remote.folderId || p.folderId || '',
      sharedRole: role,
      sharedWith: meta.ownerEmail || ''
    });
    await putOne('patients', p);
    await pullSharedPatient(p);
    $('importSharedInput').value = '';
    $('importSharedStatus').textContent = 'فُتحت نسخة المريض «' + p.name + '». تعديلاتك عليها تبقى عندك ولا تغيّر ملف الطبيب الأساسي.';
    renderList(); renderReviews(); openPatient(p.id);
  } catch (e) {
    $('importSharedStatus').textContent = 'تعذر فتح نسخة المريض: ' + e.message + ' تأكد أنك مسجل بحساب Google الذي وصلته النسخة وبنفس Client ID عند زميلك.';
  }
}
async function revokeCollabPatient() {
  const p = currentPatient();
  if (!p || !p.copySheetId) { $('collabStatus').textContent = 'لم ترسل نسخة من هذا المريض بعد.'; return; }
  if (!navigator.onLine || !tokenValid()) { $('collabStatus').textContent = 'إلغاء الوصول يحتاج إنترنتاً وتسجيل دخول Google.'; return; }
  if (!confirm('إلغاء وصول الدكتور ' + (p.copyWith || '') + ' إلى نسخة المريض «' + p.name + '»؟ لن يعود يقدر على فتح النسخة من Drive، لكن نسخة محلية سبق أن نزلت على جهازه لا تُمحى.' )) return;
  try {
    for (const fileId of [p.copySheetId, p.copyFolderId]) {
      if (!fileId) continue;
      const perms = await listPermissions(fileId);
      for (const perm of perms.filter((x) => !p.copyWith || (x.emailAddress || '').toLowerCase() === p.copyWith.toLowerCase())) {
        await api(driveFiles + '/' + fileId + '/permissions/' + perm.id, { method: 'DELETE' });
      }
    }
    p.copyWith = '';
    await putOne('patients', p);
    renderCollabStatus();
    $('collabStatus').textContent = 'أُلغي وصول الدكتور إلى النسخة. ملفك الأساسي لم يتغير.';
  } catch (e) {
    $('collabStatus').textContent = 'تعذر إلغاء الوصول: ' + e.message;
  }
}

/* ---------- المزامنة ---------- */
async function pullRemote(ctx) {
  const [pRows, iRows, vRows] = await Promise.all([
    readTab(ctx.sheetId, 'Patients'), readTab(ctx.sheetId, 'Images'), readTab(ctx.sheetId, 'Visits')
  ]);
  ctx.patientRows = new Map(); ctx.imageRows = new Map(); ctx.visitRows = new Map();
  for (let idx = 0; idx < pRows.length; idx++) {
    const remote = rowTo(PATIENT_HEADERS, pRows[idx]);
    if (!remote.id) continue;
    remote.age = remote.age === '' ? '' : Number(remote.age);
    ctx.patientRows.set(remote.id, idx + 2);
    const local = patients.find((p) => p.id === remote.id);
    if (!local) { patients.push(remote); await putOne('patients', remote); }
    else if ((remote.updatedAt || '') > (local.updatedAt || '')) {
      const keep = { reportFileId: local.reportFileId, sharedSheetId: local.sharedSheetId, sharedFolderId: local.sharedFolderId, sharedRole: local.sharedRole, sharedWith: local.sharedWith };
      Object.assign(local, remote, keep);
      await putOne('patients', local);
      await dropOpsFor(remote.id, ['upsertPatient']);
    } else if (!local.folderId && remote.folderId) {
      local.folderId = remote.folderId;
      await putOne('patients', local);
    }
  }
  for (let idx = 0; idx < iRows.length; idx++) {
    const remote = rowTo(IMAGE_HEADERS, iRows[idx]);
    if (!remote.id) continue;
    ctx.imageRows.set(remote.id, idx + 2);
    const local = images.find((i) => i.id === remote.id);
    if (!local) {
      const rec = { ...remote, blob: null, thumbnailLink: '' };
      images.push(rec);
      await putOne('images', rec);
    } else if (Number(remote.deleted) && !Number(local.deleted)) {
      local.deleted = 1; delete local.blob;
      await putOne('images', local);
      await dropOpsFor(remote.id);
    } else if (!local.fileId && remote.fileId) {
      local.fileId = remote.fileId; delete local.blob;
      await putOne('images', local);
      await dropOpsFor(remote.id, ['uploadImage']);
    }
  }
  for (let idx = 0; idx < vRows.length; idx++) {
    const remote = rowTo(VISIT_HEADERS, vRows[idx]);
    if (!remote.id) continue;
    ctx.visitRows.set(remote.id, idx + 2);
    const local = visits.find((v) => v.id === remote.id);
    if (!local) { visits.push(remote); await putOne('visits', remote); }
    else if ((remote.updatedAt || '') > (local.updatedAt || '')) {
      Object.assign(local, remote);
      await putOne('visits', local);
      await dropOpsFor(remote.id, ['upsertVisit']);
    }
  }
}

async function processOp(ctx, op) {
  if (op.type === 'upsertPatient') {
    const p = patients.find((x) => x.id === op.entityId);
    if (!p) return;
    if (!Number(p.deleted)) await ensurePatientFolder(ctx, p);
    if (p.sharedRole !== 'guest') await upsertRow(ctx, 'Patients', ctx.patientRows, p.id, rowOf(PATIENT_HEADERS, p));
    await putOne('patients', p);
  } else if (op.type === 'upsertVisit') {
    const v = visits.find((x) => x.id === op.entityId);
    if (!v) return;
    const vp = patients.find((x) => x.id === v.patientId);
    if (!vp || vp.sharedRole !== 'guest') await upsertRow(ctx, 'Visits', ctx.visitRows, v.id, rowOf(VISIT_HEADERS, v));
  } else if (op.type === 'uploadImage') {
    const img = images.find((x) => x.id === op.entityId);
    if (!img || Number(img.deleted)) return;
    const patient = patients.find((x) => x.id === img.patientId);
    if (!patient) return;
    if (!img.fileId) {
      if (!img.blob) return;
      await uploadImageFile(ctx, img, patient);
      await putOne('patients', patient);
      if (patient.sharedRole !== 'guest') await upsertRow(ctx, 'Patients', ctx.patientRows, patient.id, rowOf(PATIENT_HEADERS, patient));
    }
    if (patient.sharedRole !== 'guest') await upsertRow(ctx, 'Images', ctx.imageRows, img.id, rowOf(IMAGE_HEADERS, img));
    delete img.blob;
    await putOne('images', img);
  } else if (op.type === 'deleteImage') {
    const img = images.find((x) => x.id === op.entityId);
    if (!img) return;
    if (img.fileId) {
      await patchFile(img.fileId, { trashed: true })
        .catch((e) => { if (!/not found|404/i.test(e.message)) throw e; });
    }
    const dp = patients.find((x) => x.id === img.patientId);
    if (!dp || dp.sharedRole !== 'guest') await upsertRow(ctx, 'Images', ctx.imageRows, img.id, rowOf(IMAGE_HEADERS, img));
  }
}

async function syncNow() {
  if (syncing) return;
  if (!navigator.onLine) { setStatus('لا إنترنت حالياً. العمليات محفوظة وستُزامَن عند عودة الاتصال.'); return; }
  if (!tokenValid()) { requestLogin(); return; }
  syncing = true;
  $('syncBtn').disabled = true;
  setStatus('جارٍ مزامنة بيانات الدكتور الحالي مع Google Sheets وDrive…');
  try {
    const ctx = await ensureStructure();
    await pullRemote(ctx);
    await syncSharedPatients('pull');
    for (const op of [...ops]) {
      await processOp(ctx, op);
      await removeOp(op.opId);
    }
    await syncSharedPatients('push');
    await pullRemote(ctx);
    await syncSharedPatients('pull');
    await putOne('meta', { key: 'lastSync:' + currentProfileId, value: nowIso() });
    renderList(); renderReviews();
    if (currentPatientId) renderDetail();
    setStatus('اكتملت المزامنة ' + new Date().toLocaleTimeString('ar') + '. المجلد العام: «' + rootFolderName() + '» والشيت داخله.');
  } catch (e) {
    driveCtx = null;
    setStatus('تعذرت المزامنة: ' + e.message + ' العمليات المعلقة محفوظة على الجهاز.');
  } finally {
    syncing = false;
    $('syncBtn').disabled = false;
    refreshStatus();
    if (ops.length === 0 && navigator.onLine && tokenValid()) {
      setStatus('مزامَن. الدكتور الحالي مسجل الدخول، ولا عمليات معلقة لبياناته.');
    }
  }
}
function maybeSync() {
  refreshStatus();
  if (accessAllowed() && navigator.onLine && tokenValid()) syncNow();
}

/* ---------- تسجيل الدخول ---------- */
function initTokenClient() {
  if (!window.google || !google.accounts || !google.accounts.oauth2) return false;
  if (!clientId()) return false;
  if (tokenClient && tokenClientProfileId === currentProfileId) return true;
  const forProfile = currentProfileId;
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: clientId(),
    scope: SCOPE,
    callback: (resp) => {
      if (forProfile !== currentProfileId) return;
      if (resp.error) { setStatus('فشل تسجيل الدخول: ' + resp.error); return; }
      accessToken = resp.access_token;
      tokenExpiry = Date.now() + (resp.expires_in || 3600) * 1000;
      saveToken();
      driveCtx = null;
      refreshStatus();
      syncNow();
      if (!$('imageViewer').hidden) showViewerImage();
      if (currentPatientId) cachePatientImages(currentPatientId);
    }
  });
  tokenClientProfileId = currentProfileId;
  return true;
}
function requestLogin() {
  if (!clientId()) {
    setStatus('ربط Google المركزي غير مفعّل بعد من صاحب البرنامج. بياناتك محفوظة على الجهاز.');
    return;
  }
  if (!navigator.onLine) { setStatus('تسجيل الدخول يحتاج إنترنت. بياناتك المحلية محفوظة.'); return; }
  if (!initTokenClient()) {
    setStatus('مكتبة Google لم تُحمَّل بعد. تأكد من الإنترنت وحاول مجدداً.');
    return;
  }
  tokenClient.requestAccessToken({ prompt: '', login_hint: (profile() && profile().email) || '' });
}

/* ---------- تصدير ---------- */
function exportJson() {
  const d = profile() || {};
  const data = {
    exportedAt: nowIso(),
    app: APP_NAME,
    doctor: { name: d.name, specialty: d.specialty, clinic: d.clinic, address: d.address, phone: d.phone, email: d.email || '' },
    patients: patients.map((p) => ({ ...p })),
    visits: visits.map((v) => ({ ...v })),
    images: images.map((i) => {
      const { blob, ...rest } = i;
      return { ...rest, driveUrl: i.fileId ? 'https://drive.google.com/file/d/' + i.fileId + '/view' : '' };
    })
  };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'clinic-patients-backup-' + todayStr() + '.json';
  a.click();
  URL.revokeObjectURL(a.href);
}

/* ---------- بدء التشغيل ---------- */
function bind() {
  $('settingsBtn').addEventListener('click', () => show('profile'));
  $('saveProfileBtn').addEventListener('click', saveProfile);
  $('newProfileBtn').addEventListener('click', newProfile);
  $('exitAccountBtn').addEventListener('click', exitAccount);
  $('showSignupBtn').addEventListener('click', () => { claimProfileId = ''; $('signupTitle').textContent = 'إنشاء حساب دكتور'; $('signupSubmitBtn').textContent = 'إنشاء الحساب والدخول'; showAuthForm('signup'); });
  $('showLoginBtn').addEventListener('click', () => showAuthForm('login'));
  $('showResetBtn').addEventListener('click', () => showAuthForm('reset'));
  $('signupForm').addEventListener('submit', createAccount);
  $('loginForm').addEventListener('submit', loginAccount);
  $('resetForm').addEventListener('submit', resetPassword);
  $('copyRecoveryBtn').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('recoveryCodeText').textContent); authMessage('نُسخ رمز الاسترداد. احفظه بمكان آمن.'); }
    catch (_) { authMessage('انسخ رمز الاسترداد يدوياً واحفظه بمكان آمن.'); }
  });
  $('continueAfterRecoveryBtn').addEventListener('click', async () => {
    const id = pendingRecoveryProfileId;
    pendingRecoveryProfileId = '';
    $('recoveryCodeText').textContent = '';
    if (id) { await enterProfile(id); setStatus('أنت داخل حسابك، وهذه صفحة المرضى. أكمل إعداد Google من الملف الشخصي للمزامنة، أو ابدأ بإضافة مريض وهمي للتجربة.'); }
  });
  $('cancelAuthBtn').addEventListener('click', async () => {
    if (profile() && accessAllowed()) await enterProfile(currentProfileId);
  });
  $('loginBtn').addEventListener('click', requestLogin);
  $('logoutBtn').addEventListener('click', () => {
    if (accessToken && window.google && google.accounts) google.accounts.oauth2.revoke(accessToken, () => {});
    clearToken();
    driveCtx = null;
    refreshStatus();
    setStatus('سُجل خروج الدكتور الحالي. بياناته المحلية باقية معزولة على الجهاز.');
  });
  $('syncBtn').addEventListener('click', syncNow);
  $('homeBtn').addEventListener('click', () => { currentPatientId = null; renderList(); show('list'); window.scrollTo({ top: 0, behavior: 'smooth' }); });
  $('exportBtn').addEventListener('click', exportJson);
  $('navPatientsBtn').addEventListener('click', () => { renderList(); show('list'); });
  $('navReviewsBtn').addEventListener('click', () => { renderReviews(); show('reviews'); });
  $('navProfileBtn').addEventListener('click', () => show('profile'));
  $('notificationsBtn').addEventListener('click', async () => { show('notifications'); await loadNotifications(); });
  $('navNotificationsBtn').addEventListener('click', async () => { show('notifications'); await loadNotifications(); });
  $('refreshNotificationsBtn').addEventListener('click', loadNotifications);
  $('markAllNotificationsBtn').addEventListener('click', markAllNotificationsRead);
  $('lockExitBtn').addEventListener('click', exitAccount);
  $('searchInput').addEventListener('input', renderList);
  $('addPatientBtn').addEventListener('click', () => openForm(null));
$('viewerClose').addEventListener('click', closeImageViewer);
$('viewerLogin').addEventListener('click', () => requestLogin());
$('viewerPrev').addEventListener('click', () => viewerStep(-1));
$('viewerNext').addEventListener('click', () => viewerStep(1));
$('viewerZoomIn').addEventListener('click', () => viewerSetZoom(viewerZoom + 0.5));
$('viewerZoomOut').addEventListener('click', () => viewerSetZoom(viewerZoom - 0.5));
$('viewerImg').addEventListener('error', async () => {
  const img = viewerList[viewerIndex];
  if (img && img.blob) { delete img.blob; try { await putOne('images', img); } catch (e) {} }
  $('viewerCaption').textContent = 'تعذر عرض الصورة المحفوظة، اضغط ربط Google لجلبها من جديد';
  $('viewerLogin').hidden = false;
});
$('viewerImg').addEventListener('dblclick', () => viewerSetZoom(viewerZoom > 1 ? 1 : 2));
$('imageViewer').addEventListener('click', (e) => { if (e.target.id === 'viewerStage') closeImageViewer(); });
document.addEventListener('keydown', (e) => { if (!$('imageViewer').hidden && e.key === 'Escape') closeImageViewer(); });
  $('backBtn').addEventListener('click', () => { currentPatientId = null; renderList(); show('list'); });
  $('patientForm').addEventListener('submit', savePatient);
  $('cancelFormBtn').addEventListener('click', () => { if (currentPatientId) { renderDetail(); show('detail'); } else show('list'); });
  $('deletePatientBtn').addEventListener('click', deletePatient);
  $('fBirthDate').addEventListener('change', updateAgeHint);
  $('visitForm').addEventListener('submit', saveVisit);
  $('cancelVisitBtn').addEventListener('click', resetVisitForm);
  $('printReportBtn').addEventListener('click', printReport);
  $('pdfDownloadBtn').addEventListener('click', downloadPatientPdf);
  $('imageInput').addEventListener('change', (e) => addImages(e.target.files));
  $('imageDate').value = todayStr();
  resetVisitForm();
  window.addEventListener('online', async () => {
    refreshStatus();
    if (supabaseConfigured()) {
      await ensureSupabaseClient();
      if (enteredProfileId && isSupabaseProfileId(enteredProfileId)) {
        await verifySupabaseAccess();
        if (accessAllowed()) {
          await loadNotifications();
          subscribeNotifications();
          if (CENTRAL_CLIENT_ID && !tokenValid()) requestLogin();
        }
      } else if (!enteredProfileId) {
        await bootstrapSupabase();
      }
    }
    maybeSync();
  });
  window.addEventListener('offline', () => {
    if (enteredProfileId && isSupabaseProfileId(enteredProfileId)) {
      accessState = cachedAccess(enteredProfileId);
    restoreCentralSessionInvalid(enteredProfileId);
      restoreNotificationsCache(enteredProfileId);
      renderNotifications();
    }
    renderSubscriptionUi();
    refreshStatus();
  });

  let deferredInstall = null;
  const installSeen = () => localStorage.getItem('clinicInstallNoticeSeen') === '1';
  const markInstallSeen = () => localStorage.setItem('clinicInstallNoticeSeen', '1');
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone;
  if (!installSeen() && !isStandalone) $('installNotice').hidden = false;
  $('installNoticeClose').addEventListener('click', () => { markInstallSeen(); $('installNotice').hidden = true; });
  $('installNoticeBtn').addEventListener('click', async () => {
    if (deferredInstall) {
      deferredInstall.prompt();
      await deferredInstall.userChoice;
      deferredInstall = null;
      markInstallSeen();
      $('installNotice').hidden = true;
      $('installBtn').hidden = true;
    } else {
      $('installNoticeText').textContent = 'من قائمة المتصفح ⋮ اختر «تثبيت التطبيق» أو «إضافة إلى الشاشة الرئيسية».';
    }
  });
  window.addEventListener('appinstalled', () => { markInstallSeen(); $('installNotice').hidden = true; });
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstall = e;
    $('installBtn').hidden = false;
  });
  $('installBtn').addEventListener('click', async () => {
    if (!deferredInstall) return;
    deferredInstall.prompt();
    await deferredInstall.userChoice;
    deferredInstall = null;
    $('installBtn').hidden = true;
  });

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  const timer = setInterval(() => { if (initTokenClient()) clearInterval(timer); }, 500);
  setTimeout(() => clearInterval(timer), 15000);
}

async function initApp() {
  history.replaceState({ view: 'list', patientId: '' }, '');
  navReady = true;
  bind();
  renderPricing();
  if (supabaseConfigured() && enteredProfileId && isSupabaseProfileId(enteredProfileId)) {
    accessState = cachedAccess(enteredProfileId);
    restoreCentralSessionInvalid(enteredProfileId);
    restoreNotificationsCache(enteredProfileId);
    renderNotifications();
    renderSubscriptionUi();
  }
  await loadLocal();
  await bootstrapSupabase();
  show('list');
  renderSubscriptionUi();
  const due = enteredProfileId && accessAllowed()
    ? reviewEntries().filter((e) => e.date <= todayStr()).length
    : 0;
  if (due) setStatus('تنبيه: ' + due + ' مراجعة مستحقة أو متأخرة للدكتور الحالي. افتح «المراجعات القادمة».');
  maybeSync();
}
initApp();
