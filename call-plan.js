/**
 * VR Lounge — План обзвона (Clients section).
 * Spark-safe: getDoc/getDocs + TTL cache, no onSnapshot.
 * Collections: callPlans/{YYYY-MM-DD}, callTasks/{id}
 * Does NOT touch payroll / split-pay / bookings listener.
 */
import {
  collection,
  doc,
  getDoc,
  getDocs,
  updateDoc,
  setDoc,
  writeBatch,
  query,
  where,
  serverTimestamp,
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";
import {
  CALL_QUOTA_PER_ADMIN as QUEUE_QUOTA,
  CALL_OPEN_STATUSES,
  CALL_CARRY_STATUSES,
  CALL_FINAL_STATUSES,
  CALL_CLOSED_STATUSES as QUEUE_CLOSED,
  CALL_SUPERSEDED_STATUS,
  CALL_RECENT_COOLDOWN_DAYS,
  buildDailyCallPlan,
  digitsPhone as queueDigitsPhone,
  shiftDateByDays,
} from "./call-plan-queue.js";

export const CALL_QUOTA_PER_ADMIN = QUEUE_QUOTA;
export const CALL_PLAN_CACHE_MS = 5 * 60 * 1000;

export const CALL_STATUS = {
  pending: "pending",
  taken_over: "taken_over",
  done: "done",
  no_answer: "no_answer",
  dead: "dead",
  callback: "callback",
  warm: "warm",
  booked: "booked",
  superseded: CALL_SUPERSEDED_STATUS,
};

export const CALL_STATUS_LABELS = {
  pending: "Ждёт звонка",
  taken_over: "Взяли в работу",
  done: "Дозвонились",
  no_answer: "Не взяли",
  dead: "Номер мёртвый",
  callback: "Перезвонить",
  warm: "Тёплый",
  booked: "Запись или карта",
  superseded: "Перенесено",
};

/** Закрытые результаты дня (модалка). Канон — call-plan-queue.js */
export const CALL_CLOSED_STATUSES = QUEUE_CLOSED;
export const CALL_FINAL_RESULT_STATUSES = CALL_FINAL_STATUSES;

/**
 * Прогресс X/5: только финально закрытые задачи.
 * pending / taken_over / no_answer / callback — не выполненные.
 */
export const CALL_PROGRESS_DONE_STATUSES = new Set([
  "done",
  "booked",
  "warm",
  "dead",
]);

export const CALL_RESULT_ACTIONS = [
  { status: "done", label: "Дозвонились", tone: "ok" },
  { status: "no_answer", label: "Не взяли", tone: "mute" },
  { status: "dead", label: "Номер мёртвый", tone: "bad" },
  { status: "callback", label: "Перезвонить", tone: "warn" },
  { status: "warm", label: "Тёплый", tone: "warm" },
  { status: "booked", label: "Запись или карта", tone: "ok" },
];

/** Разговорный скрипт обзвона — разметка в index.html `#callPlanToday [data-call-script-panel]` */
export const CALL_SCRIPT_GIFT_URL =
  "https://vr-lounge.github.io/vr-lounge-redesign/?autogift=1";

/** Не обещать клиенту */
export const CALL_SCRIPT_FORBIDDEN_PROMISES = ["ночная смена", "GTA 5 VR"];

const GIFT_ACTIVE = new Set(["pending", "issued", "partial"]);

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function digitsPhone(phone) {
  return queueDigitsPhone(phone);
}

function formatDateSafe(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function formatPhoneDisplay(phoneDigits) {
  const d = digitsPhone(phoneDigits);
  if (d.length === 11 && d[0] === "7") {
    return `+7 (${d.slice(1, 4)}) ${d.slice(4, 7)}-${d.slice(7, 9)}-${d.slice(9, 11)}`;
  }
  return phoneDigits || "—";
}

/**
 * Три цвета тегов:
 * зелёный — в работе / успешно закрыто
 * жёлтый — промежуточный
 * красный — не отработан / хвост / мёртвый
 */
function statusToneClass(status, { carried = false } = {}) {
  if (carried && (status === "pending" || status === "taken_over")) {
    return "bg-red-100 text-red-800 border-red-300";
  }
  switch (status) {
    case "done":
    case "booked":
    case "warm":
    case "taken_over":
      return "bg-green-100 text-green-800 border-green-400";
    case "no_answer":
    case "callback":
      return "bg-yellow-100 text-yellow-900 border-yellow-400";
    case "dead":
    case "pending":
      return "bg-red-100 text-red-800 border-red-300";
    case "superseded":
      return "bg-gray-100 text-gray-700 border-gray-200";
    default: {
      const _exhaustive = status;
      void _exhaustive;
      return "bg-gray-100 text-gray-700 border-gray-200";
    }
  }
}

function statusLabelRu(status, { carried = false } = {}) {
  if (carried && status === "pending") return "Хвост — не отработан";
  if (carried && status === "taken_over") return "Хвост — в работе";
  return CALL_STATUS_LABELS[status] || status;
}

/**
 * @param {object} opts
 * @param {import('firebase/firestore').Firestore} opts.db
 * @param {() => boolean} opts.isAdmin
 * @param {() => string|null} [opts.getUid]
 * @param {() => Array} [opts.getAdmins]
 * @param {() => Array} [opts.getAdminAssignments]
 * @param {() => Promise<void>} [opts.ensureShiftData]
 * @param {() => Array} [opts.getClients]
 * @param {() => Promise<void>} [opts.ensureClientsData]
 */
export function initCallPlanCrm(opts) {
  const {
    db,
    isAdmin,
    getUid = () => null,
    getAdmins = () => [],
    getAdminAssignments = () => [],
    ensureShiftData = async () => {},
    getClients = () => [],
    ensureClientsData = async () => {},
  } = opts;

  let sectionActive = false;
  let loadedAt = 0;
  let loadInFlight = null;
  let generateInFlight = null;
  let planDoc = null;
  let tasks = [];
  let giftByPhone = new Map();
  let selectedTaskId = null;
  let selectedResultStatus = null;
  let lastGenerateMeta = null;

  const root = () => document.getElementById("callPlanToday");
  const listEl = () => document.getElementById("callPlanTaskList");
  const metaEl = () => document.getElementById("callPlanMeta");
  const progressEl = () => document.getElementById("callPlanProgress");
  const emptyEl = () => document.getElementById("callPlanEmpty");
  const loadingEl = () => document.getElementById("callPlanLoading");
  const modal = () => document.getElementById("callResultModal");

  function getDebugState() {
    return {
      sectionActive,
      loadedAt,
      hasRealtimeListener: false,
      planDate: planDoc?.date || null,
      tasksCount: tasks.length,
      cacheAgeMs: loadedAt ? Date.now() - loadedAt : null,
      lastGenerateMeta,
      generateInFlight: !!generateInFlight,
    };
  }

  function todayShiftAdmins() {
    const date = formatDateSafe(new Date());
    const assignments = getAdminAssignments() || [];
    const admins = getAdmins() || [];
    const row = assignments.find((a) => a.date === date || a.id === date) || null;
    if (!row) return { date, assignment: null, people: [] };

    const people = [];
    if (row.mainAdminId) {
      const a = admins.find((x) => x.id === row.mainAdminId);
      people.push({
        adminId: row.mainAdminId,
        adminName: (a && a.name) || "Основной",
        role: "main",
      });
    }
    if (row.helperAdminId) {
      const a = admins.find((x) => x.id === row.helperAdminId);
      people.push({
        adminId: row.helperAdminId,
        adminName: (a && a.name) || "Помощник",
        role: "helper",
      });
    }
    return { date, assignment: row, people };
  }

  function tasksForAdmin(adminId) {
    const orderedIds = [];
    if (planDoc && Array.isArray(planDoc.assignments)) {
      const slot = planDoc.assignments.find((a) => a.adminId === adminId);
      if (slot && Array.isArray(slot.taskIds)) orderedIds.push(...slot.taskIds);
    }
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const fromPlan = orderedIds.map((id) => byId.get(id)).filter(Boolean);
    const extras = tasks.filter(
      (t) => t.assignedAdminId === adminId && !orderedIds.includes(t.id)
    );
    return [...fromPlan, ...extras];
  }

  function progressForAdmin(adminId) {
    const list = tasksForAdmin(adminId);
    const closed = list.filter((t) =>
      CALL_PROGRESS_DONE_STATUSES.has(t.status)
    ).length;
    return { done: closed, total: CALL_QUOTA_PER_ADMIN, assigned: list.length };
  }

  async function loadGiftIndex(force) {
    if (!force && giftByPhone.size > 0) return;
    try {
      const snap = await getDocs(collection(db, "giftCards"));
      const map = new Map();
      snap.docs.forEach((d) => {
        const data = d.data() || {};
        const digits = digitsPhone(data.buyerPhoneDigits || data.buyerPhone);
        if (!digits) return;
        if (!GIFT_ACTIVE.has(data.status)) return;
        const prev = map.get(digits) || [];
        prev.push({ id: d.id, ...data });
        map.set(digits, prev);
      });
      giftByPhone = map;
      console.log("[quota] callPlan giftCards getDocs:", snap.size);
    } catch (err) {
      console.warn("callPlan gift index:", err);
      giftByPhone = new Map();
    }
  }

  async function fetchOpenPastTasks(planDate) {
    const open = [];
    for (const status of CALL_CARRY_STATUSES) {
      try {
        const snap = await getDocs(
          query(collection(db, "callTasks"), where("status", "==", status))
        );
        snap.docs.forEach((d) => {
          const data = d.data() || {};
          if (String(data.planDate || "") < planDate) {
            open.push({ id: d.id, ...data });
          }
        });
        console.log(`[quota] callTasks getDocs status=${status}:`, snap.size);
      } catch (err) {
        console.warn(`callTasks open status=${status} failed:`, err);
      }
    }
    return open;
  }

  async function fetchRecentTasks(planDate) {
    const cutoff = shiftDateByDays(planDate, -CALL_RECENT_COOLDOWN_DAYS);
    try {
      const snap = await getDocs(
        query(collection(db, "callTasks"), where("planDate", ">=", cutoff))
      );
      console.log("[quota] callTasks getDocs recent planDate>=", cutoff, snap.size);
      return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    } catch (err) {
      console.warn("callTasks recent window failed:", err);
      return [];
    }
  }

  async function writeGeneratedPlan(built) {
    const batch = writeBatch(db);
    const now = serverTimestamp();
    const planRef = doc(db, "callPlans", built.plan.date);
    const prevSnap = await getDoc(planRef);
    const prev = prevSnap.exists() ? prevSnap.data() || {} : {};
    const planPayload = {
      date: built.plan.date,
      assignments: built.plan.assignments,
      source: built.plan.source || "crm",
      updatedAt: now,
    };
    if (!prev.createdAt) planPayload.createdAt = now;
    // не затираем TG-идемпотентность при пересборке
    batch.set(planRef, planPayload, { merge: true });

    for (const task of built.tasks) {
      const { id, ...rest } = task;
      const taskRef = doc(db, "callTasks", id);
      const existingSnap = await getDoc(taskRef);
      if (existingSnap.exists()) {
        const existing = existingSnap.data() || {};
        const existingStatus = existing.status || "pending";
        // Не затираем уже зафиксированный результат при force-пересборке
        if (CALL_CLOSED_STATUSES.has(existingStatus)) {
          batch.set(
            taskRef,
            {
              assignedAdminId: rest.assignedAdminId,
              assignedAdminName: rest.assignedAdminName,
              updatedAt: now,
            },
            { merge: true }
          );
          continue;
        }
      }
      batch.set(taskRef, {
        ...rest,
        createdAt: existingSnap.exists()
          ? existingSnap.data()?.createdAt || now
          : now,
        updatedAt: now,
      });
    }

    for (const sourceId of built.supersededSourceIds || []) {
      batch.set(
        doc(db, "callTasks", sourceId),
        {
          status: CALL_SUPERSEDED_STATUS,
          supersededByPlanDate: built.plan.date,
          updatedAt: now,
        },
        { merge: true }
      );
    }

    await batch.commit();
    console.log(
      "[callPlan] generated",
      built.plan.date,
      "tasks:",
      built.tasks.length,
      "superseded:",
      (built.supersededSourceIds || []).length,
      "source:",
      built.plan.source
    );
  }

  /**
   * Идемпотентная сборка callPlans/{date} + callTasks.
   * @param {{ force?: boolean, source?: "crm"|"manual" }} [optsGen]
   */
  async function ensureCallPlanGenerated(optsGen = {}) {
    const force = !!(optsGen && optsGen.force);
    const source = (optsGen && optsGen.source) || "crm";
    if (!isAdmin()) return { ok: false, reason: "not_admin" };
    if (generateInFlight) return generateInFlight;

    generateInFlight = (async () => {
      await ensureShiftData();
      await ensureClientsData();
      const { date, people, assignment } = todayShiftAdmins();
      if (!assignment || !people.length) {
        return { ok: false, reason: "no_shift", date };
      }

      const planRef = doc(db, "callPlans", date);
      const existing = await getDoc(planRef);
      if (existing.exists() && !force) {
        const data = existing.data() || {};
        const hasTasks =
          Array.isArray(data.assignments) &&
          data.assignments.some((a) => Array.isArray(a.taskIds) && a.taskIds.length);
        if (hasTasks) {
          return { ok: true, reason: "exists", date, plan: { id: existing.id, ...data } };
        }
      }

      const clients = getClients() || [];
      const pastOpenTasks = await fetchOpenPastTasks(date);
      const recentTasks = await fetchRecentTasks(date);
      const built = buildDailyCallPlan({
        planDate: date,
        people,
        clients,
        pastOpenTasks,
        recentTasks,
        commentSinceDate: "2026-12-02",
        quota: CALL_QUOTA_PER_ADMIN,
        source,
      });
      lastGenerateMeta = built.meta || null;
      if (!built.ok) {
        return { ok: false, reason: built.reason || "build_failed", date };
      }
      if (!built.tasks.length) {
        // Пустой план всё равно пишем — чтобы UI/бот не крутили «не собран»
        await setDoc(
          planRef,
          {
            date,
            assignments: built.plan.assignments,
            source,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          },
          { merge: true }
        );
        return { ok: true, reason: "empty_queue", date, plan: built.plan, meta: built.meta };
      }

      await writeGeneratedPlan(built);
      return {
        ok: true,
        reason: force ? "rebuilt" : "created",
        date,
        plan: built.plan,
        meta: built.meta,
      };
    })();

    try {
      return await generateInFlight;
    } finally {
      generateInFlight = null;
    }
  }

  async function fetchPlanAndTasks(date) {
    const planSnap = await getDoc(doc(db, "callPlans", date));
    planDoc = planSnap.exists() ? { id: planSnap.id, ...planSnap.data() } : null;
    console.log("[quota] callPlans getDoc:", date, planSnap.exists() ? 1 : 0);

    let loaded = [];
    try {
      const q = query(collection(db, "callTasks"), where("planDate", "==", date));
      const taskSnap = await getDocs(q);
      loaded = taskSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
      console.log("[quota] callTasks getDocs planDate:", loaded.length);
    } catch (err) {
      console.warn("callTasks query by planDate failed, fallback taskIds:", err);
      const ids = new Set();
      if (planDoc && Array.isArray(planDoc.assignments)) {
        planDoc.assignments.forEach((a) => (a.taskIds || []).forEach((id) => ids.add(id)));
      }
      for (const id of ids) {
        const tSnap = await getDoc(doc(db, "callTasks", id));
        if (tSnap.exists()) loaded.push({ id: tSnap.id, ...tSnap.data() });
      }
    }
    tasks = loaded;
  }

  async function loadCallPlanOnce(optsLoad = {}) {
    const force = !!(optsLoad && optsLoad.force);
    const autoBuild = optsLoad.autoBuild !== false;
    if (!isAdmin()) {
      renderEmpty("Войдите как админ, чтобы видеть план обзвона.");
      return;
    }
    if (
      !force &&
      loadedAt &&
      Date.now() - loadedAt < CALL_PLAN_CACHE_MS &&
      planDoc &&
      tasks.length >= 0
    ) {
      paint();
      return;
    }
    if (loadInFlight) {
      await loadInFlight;
      paint();
      return;
    }

    const loading = loadingEl();
    if (loading) {
      loading.classList.remove("hidden");
      loading.innerHTML =
        '<i class="fas fa-spinner fa-spin mr-2"></i>Загружаем план…';
    }
    const empty = emptyEl();
    if (empty) empty.classList.add("hidden");

    loadInFlight = (async () => {
      await ensureShiftData();
      const { date, people, assignment } = todayShiftAdmins();

      await fetchPlanAndTasks(date);

      const needsBuild =
        autoBuild &&
        assignment &&
        people.length > 0 &&
        (!planDoc ||
          !(
            Array.isArray(planDoc.assignments) &&
            planDoc.assignments.some((a) => Array.isArray(a.taskIds) && a.taskIds.length)
          ));

      if (needsBuild) {
        if (loading) {
          loading.innerHTML =
            '<i class="fas fa-spinner fa-spin mr-2"></i>Собираем план на сегодня…';
        }
        const gen = await ensureCallPlanGenerated({ force: false, source: "crm" });
        if (gen.ok && (gen.reason === "created" || gen.reason === "empty_queue" || gen.reason === "rebuilt")) {
          await fetchPlanAndTasks(date);
        }
      }

      await loadGiftIndex(force);
      loadedAt = Date.now();
    })();

    try {
      await loadInFlight;
      paint();
    } catch (err) {
      console.error("callPlan load failed:", err);
      renderEmpty("Не удалось загрузить план. Нажмите «Обновить» чуть позже.");
    } finally {
      loadInFlight = null;
      if (loading) {
        loading.classList.add("hidden");
        loading.innerHTML =
          '<i class="fas fa-spinner fa-spin mr-2"></i>Загружаем план…';
      }
    }
  }

  function renderEmpty(message, withBuildButton = false) {
    const empty = emptyEl();
    const list = listEl();
    const loading = loadingEl();
    if (loading) loading.classList.add("hidden");
    if (list) list.innerHTML = "";
    if (empty) {
      empty.classList.remove("hidden");
      const btn = withBuildButton
        ? `<p class="mt-3"><button type="button" data-call-build-inline class="inline-flex items-center px-3 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium">Собрать план на сегодня</button></p>`
        : "";
      empty.innerHTML = `<p class="text-sm text-gray-600 leading-relaxed">${escapeHtml(message)}</p>${btn}`;
      empty.querySelector("[data-call-build-inline]")?.addEventListener("click", () => {
        buildPlanNow({ force: true });
      });
    }
  }

  async function buildPlanNow({ force = true } = {}) {
    if (!isAdmin()) {
      alert("Нужна авторизация админа");
      return;
    }
    const loading = loadingEl();
    if (loading) {
      loading.classList.remove("hidden");
      loading.innerHTML =
        '<i class="fas fa-spinner fa-spin mr-2"></i>Собираем план на сегодня…';
    }
    const empty = emptyEl();
    if (empty) empty.classList.add("hidden");
    try {
      loadedAt = 0;
      const gen = await ensureCallPlanGenerated({ force, source: "manual" });
      if (!gen.ok && gen.reason === "no_shift") {
        renderEmpty(
          "Сегодня в графике никого нет. Когда смена появится в разделе «График», можно собрать план."
        );
        return;
      }
      if (!gen.ok) {
        renderEmpty("Не удалось собрать план. Попробуйте ещё раз чуть позже.", true);
        return;
      }
      await loadCallPlanOnce({ force: true, autoBuild: false });
    } catch (err) {
      console.error("buildPlanNow failed:", err);
      renderEmpty("Ошибка сборки плана: " + (err.message || err), true);
    } finally {
      if (loading) {
        loading.classList.add("hidden");
        loading.innerHTML =
          '<i class="fas fa-spinner fa-spin mr-2"></i>Загружаем план…';
      }
    }
  }

  function paintMetaAndProgress() {
    const { people, assignment } = todayShiftAdmins();
    const meta = metaEl();
    const progress = progressEl();

    if (meta) {
      if (!assignment || people.length === 0) {
        meta.textContent = "Сегодня в графике никого нет";
      } else {
        meta.textContent =
          "Смена: " +
          people
            .map((p) => p.adminName + (p.role === "helper" ? " (помощник)" : ""))
            .join(" · ");
      }
    }

    if (!progress) return;
    if (!people.length) {
      progress.innerHTML = "";
      return;
    }

    progress.innerHTML = people
      .map((p) => {
        const pr = progressForAdmin(p.adminId);
        const pct = Math.min(100, Math.round((pr.done / CALL_QUOTA_PER_ADMIN) * 100));
        return `
          <div class="flex-1 min-w-[140px]">
            <div class="flex items-baseline justify-between gap-2 mb-1">
              <span class="text-sm font-medium text-gray-900 truncate">${escapeHtml(p.adminName)}</span>
              <span class="text-sm tabular-nums text-gray-700">${pr.done}/${CALL_QUOTA_PER_ADMIN}</span>
            </div>
            <div class="h-1.5 rounded-full bg-gray-100 overflow-hidden">
              <div class="h-full rounded-full bg-blue-600 transition-all duration-300" style="width:${pct}%"></div>
            </div>
            <p class="mt-1 text-xs text-gray-500">${pr.assigned} в списке</p>
          </div>`;
      })
      .join("");
  }

  function paintTasks() {
    const list = listEl();
    if (!list) return;

    const { people, assignment } = todayShiftAdmins();
    const date = formatDateSafe(new Date());

    if (!assignment || people.length === 0) {
      list.innerHTML = "";
      renderEmpty(
        "Сегодня в графике никого нет. Когда смена появится в разделе «График», сюда подтянется план обзвона."
      );
      return;
    }

    if (!planDoc && tasks.length === 0) {
      list.innerHTML = "";
      renderEmpty(
        "План на сегодня ещё не собран. Нажмите «Собрать план на сегодня» — очередь появится здесь, бот сам напишет в группу.",
        true
      );
      return;
    }

    const empty = emptyEl();
    if (empty) empty.classList.add("hidden");

    const ordered = [];
    const seen = new Set();
    people.forEach((p) => {
      tasksForAdmin(p.adminId).forEach((t) => {
        if (seen.has(t.id)) return;
        seen.add(t.id);
        ordered.push({ ...t, _slotAdminName: p.adminName });
      });
    });
    tasks.forEach((t) => {
      if (seen.has(t.id)) return;
      seen.add(t.id);
      ordered.push(t);
    });

    if (ordered.length === 0) {
      list.innerHTML = "";
      renderEmpty(
        "В плане на сегодня пока нет контактов. Соберите план ещё раз или проверьте базу клиентов.",
        true
      );
      return;
    }

    list.innerHTML = ordered
      .map((task) => {
        const status = task.status || "pending";
        const isCarried = !!task.carriedFromDate;
        const label = statusLabelRu(status, { carried: isCarried });
        const gifts = giftByPhone.get(digitsPhone(task.phoneDigits)) || [];
        const giftBadge = gifts.length
          ? `<span class="inline-flex items-center gap-1 text-xs font-medium px-2 py-0.5 rounded-lg bg-violet-50 text-violet-800 border border-violet-200"><i class="fas fa-gift"></i>карта</span>`
          : "";
        const carried = isCarried
          ? `<span class="text-xs text-red-700 bg-red-50 border border-red-200 px-2 py-0.5 rounded-lg">хвост с ${escapeHtml(task.carriedFromDate)}</span>`
          : "";
        const phone = formatPhoneDisplay(task.phoneDigits);
        const needsTake = CALL_OPEN_STATUSES.has(status) && status === "pending";
        const cta = needsTake
          ? `<button type="button" data-call-cta="take" data-call-task-id="${escapeHtml(task.id)}" class="inline-flex items-center px-3 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium">Взять в работу</button>`
          : `<button type="button" data-call-cta="result" data-call-task-id="${escapeHtml(task.id)}" class="inline-flex items-center px-3 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium">Результат</button>`;
        return `
          <article class="rounded-2xl border border-gray-200 px-4 py-3 hover:border-gray-300 transition-colors" data-call-task="${escapeHtml(task.id)}">
            <div class="flex flex-wrap items-start justify-between gap-3">
              <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-center gap-2 mb-1">
                  <h4 class="text-base font-semibold text-gray-900 truncate">${escapeHtml(task.clientName || "Без имени")}</h4>
                  <span class="text-xs px-2 py-0.5 rounded-lg border font-medium ${statusToneClass(status, { carried: isCarried })}">${escapeHtml(label)}</span>
                  ${giftBadge}
                  ${carried}
                </div>
                <a href="tel:+${escapeHtml(digitsPhone(task.phoneDigits))}" class="text-sm text-blue-600 hover:underline">${escapeHtml(phone)}</a>
                <p class="text-xs text-gray-500 mt-1">Назначен: ${escapeHtml(task.assignedAdminName || task._slotAdminName || "—")}</p>
                ${task.resultNote ? `<p class="text-sm text-gray-600 mt-2 line-clamp-2">${escapeHtml(task.resultNote)}</p>` : ""}
              </div>
              <div class="flex flex-col items-end gap-2 shrink-0">
                ${cta}
              </div>
            </div>
          </article>`;
      })
      .join("");

    list.querySelectorAll("[data-call-cta]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-call-task-id");
        if (btn.getAttribute("data-call-cta") === "take") takeOver(id);
        else openResultModal(id);
      });
    });

    void date;
  }

  function paint() {
    paintMetaAndProgress();
    paintTasks();
  }

  function operatorAdmin() {
    const { people } = todayShiftAdmins();
    if (people.length === 1) return people[0];
    // Несколько в смене — берём первого (основного); бот/CRM не связывают Auth UID↔admins
    return people[0] || null;
  }

  async function takeOver(taskId) {
    if (!isAdmin()) {
      alert("Нужна авторизация админа");
      return;
    }
    const task = tasks.find((t) => t.id === taskId);
    if (!task) return;
    const op = operatorAdmin();
    if (!op) {
      alert("Сегодня нет смены в графике — сначала назначьте админов.");
      return;
    }
    if (task.assignedAdminId === op.adminId && task.status === "taken_over") {
      openResultModal(taskId);
      return;
    }
    try {
      const prev = task.assignedAdminId || null;
      await updateDoc(doc(db, "callTasks", taskId), {
        status: "taken_over",
        previousAssigneeId: prev && prev !== op.adminId ? prev : task.previousAssigneeId || null,
        assignedAdminId: op.adminId,
        assignedAdminName: op.adminName,
        updatedAt: serverTimestamp(),
      });
      task.status = "taken_over";
      task.previousAssigneeId = prev && prev !== op.adminId ? prev : task.previousAssigneeId || null;
      task.assignedAdminId = op.adminId;
      task.assignedAdminName = op.adminName;
      paint();
      openResultModal(taskId);
    } catch (err) {
      console.error(err);
      alert("Не удалось взять в работу: " + (err.message || err));
    }
  }

  function parseNoteAndRecommend(resultNote) {
    const raw = String(resultNote || "");
    const marker = "\nРекомендация: ";
    const idx = raw.indexOf(marker);
    if (idx >= 0) {
      return {
        note: raw.slice(0, idx).trim(),
        recommend: raw.slice(idx + marker.length).trim(),
      };
    }
    if (raw.startsWith("Рекомендация: ")) {
      return { note: "", recommend: raw.slice("Рекомендация: ".length).trim() };
    }
    return { note: raw, recommend: "" };
  }

  function paintSelectedStatusButtons() {
    const m = modal();
    const actions = m?.querySelector("[data-call-modal-actions]");
    if (!actions) return;
    actions.querySelectorAll("[data-call-select-status]").forEach((btn) => {
      const active = btn.getAttribute("data-call-select-status") === selectedResultStatus;
      btn.classList.toggle("ring-2", active);
      btn.classList.toggle("ring-blue-500", active);
      btn.classList.toggle("bg-blue-50", active);
      btn.classList.toggle("border-blue-400", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    });
  }

  function openResultModal(taskId) {
    const task = tasks.find((t) => t.id === taskId);
    if (!task) return;
    selectedTaskId = taskId;
    selectedResultStatus = CALL_CLOSED_STATUSES.has(task.status) ? task.status : null;
    const m = modal();
    if (!m) return;

    const nameEl = m.querySelector("[data-call-modal-name]");
    const phoneEl = m.querySelector("[data-call-modal-phone]");
    const noteEl = m.querySelector("[data-call-modal-note]");
    const recommendEl = m.querySelector("[data-call-modal-recommend]");
    const birthList = m.querySelector("[data-call-modal-birth-list]");
    const actions = m.querySelector("[data-call-modal-actions]");
    const parsed = parseNoteAndRecommend(task.resultNote);

    if (nameEl) nameEl.textContent = task.clientName || "Клиент";
    if (phoneEl) {
      phoneEl.textContent = formatPhoneDisplay(task.phoneDigits);
      phoneEl.href = "tel:+" + digitsPhone(task.phoneDigits);
    }
    if (noteEl) noteEl.value = parsed.note;
    if (recommendEl) recommendEl.value = parsed.recommend;

    const client = (getClients() || []).find(
      (c) =>
        (task.clientId && c.id === task.clientId) ||
        digitsPhone(c.phoneDigits) === digitsPhone(task.phoneDigits)
    );
    const existingBirths =
      client && Array.isArray(client.birthDates) ? client.birthDates.filter((b) => b && b.date) : [];
    if (birthList) {
      birthList.innerHTML = existingBirths.length
        ? existingBirths.map((b) => birthRowHtml(b)).join("")
        : birthRowHtml({ date: "", name: "" });
    }
    if (actions) {
      actions.innerHTML = CALL_RESULT_ACTIONS.map(
        (a) =>
          `<button type="button" data-call-select-status="${a.status}" class="px-3 py-2 rounded-xl border border-gray-200 text-sm font-medium text-gray-800 hover:bg-gray-50" aria-pressed="false">${escapeHtml(a.label)}</button>`
      ).join("");
      actions.querySelectorAll("[data-call-select-status]").forEach((btn) => {
        btn.addEventListener("click", () => {
          selectedResultStatus = btn.getAttribute("data-call-select-status");
          paintSelectedStatusButtons();
        });
      });
      paintSelectedStatusButtons();
    }

    const birthListEl = m.querySelector("[data-call-modal-birth-list]");
    if (birthListEl) bindBirthRemoves(birthListEl);
    m.classList.remove("hidden");
  }

  function birthRowHtml(entry) {
    return `
      <div class="call-birth-row flex flex-wrap items-center gap-2">
        <input type="date" class="call-birth-date rounded-xl border border-gray-300 px-3 py-2 text-sm" value="${escapeHtml(entry.date || "")}" />
        <input type="text" class="call-birth-name flex-1 min-w-[120px] rounded-xl border border-gray-300 px-3 py-2 text-sm" placeholder="Имя ребёнка / кого" value="${escapeHtml(entry.name || "")}" />
        <button type="button" class="call-birth-remove text-gray-400 hover:text-rose-600 px-2" title="Убрать"><i class="fas fa-times"></i></button>
      </div>`;
  }

  function closeResultModal() {
    const m = modal();
    if (m) m.classList.add("hidden");
    selectedTaskId = null;
    selectedResultStatus = null;
  }

  function formatCallStamp() {
    const d = new Date();
    const dd = String(d.getDate()).padStart(2, "0");
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const yyyy = d.getFullYear();
    const hh = String(d.getHours()).padStart(2, "0");
    const mi = String(d.getMinutes()).padStart(2, "0");
    return `${dd}.${mm}.${yyyy} ${hh}:${mi}`;
  }

  let saveResultInFlight = null;

  /**
   * После любого сохранённого результата (вкл. no_answer/callback)
   * закрываем осиротевшие open-таски того же телефона.
   */
  async function closeSiblingCarryTasks(task, status) {
    const phone = digitsPhone(task.phoneDigits);
    if (!phone || !CALL_CLOSED_STATUSES.has(status)) return;
    let snap;
    try {
      // одно поле phoneDigits — авто-индекс, без composite / onSnapshot
      snap = await getDocs(
        query(collection(db, "callTasks"), where("phoneDigits", "==", phone))
      );
      console.log("[quota] callTasks sibling by phone:", snap.size);
    } catch (err) {
      console.warn("closeSiblingCarryTasks", err);
      return;
    }
    const batch = writeBatch(db);
    let ops = 0;
    snap.docs.forEach((d) => {
      if (d.id === task.id) return;
      const data = d.data() || {};
      const st = data.status || "pending";
      if (!CALL_OPEN_STATUSES.has(st) && !CALL_CARRY_STATUSES.has(st)) return;
      batch.set(
        d.ref,
        {
          status: CALL_SUPERSEDED_STATUS,
          supersededByTaskId: task.id,
          supersededByStatus: status,
          updatedAt: serverTimestamp(),
        },
        { merge: true }
      );
      ops += 1;
      const local = tasks.find((t) => t.id === d.id);
      if (local) local.status = CALL_SUPERSEDED_STATUS;
    });
    if (ops) await batch.commit();
  }

  async function saveResult() {
    if (!selectedTaskId || !isAdmin()) return;
    if (saveResultInFlight) return saveResultInFlight;
    if (!selectedResultStatus) {
      alert("Выберите, как прошёл звонок");
      return;
    }
    const status = selectedResultStatus;
    const task = tasks.find((t) => t.id === selectedTaskId);
    if (!task) return;
    const m = modal();
    const note = (m?.querySelector("[data-call-modal-note]")?.value || "").trim();
    const recommend = (m?.querySelector("[data-call-modal-recommend]")?.value || "").trim();
    const birthDates = [];
    m?.querySelectorAll(".call-birth-row").forEach((row) => {
      const date = row.querySelector(".call-birth-date")?.value || "";
      const name = (row.querySelector(".call-birth-name")?.value || "").trim();
      if (date) birthDates.push({ date, name });
    });

    let resultNote = note;
    if (recommend) {
      resultNote = (resultNote ? resultNote + "\n" : "") + "Рекомендация: " + recommend;
    }

    const saveBtn = m?.querySelector("[data-call-modal-save]");
    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.textContent = "Сохраняем…";
    }

    saveResultInFlight = (async () => {
      try {
        await updateDoc(doc(db, "callTasks", task.id), {
          status,
          resultNote,
          updatedAt: serverTimestamp(),
        });
        task.status = status;
        task.resultNote = resultNote;

        await closeSiblingCarryTasks(task, status);

        if (task.clientId || task.phoneDigits) {
          await patchClientFromCall({
            clientId: task.clientId,
            phoneDigits: task.phoneDigits,
            birthDates,
            note,
            recommend,
            status,
          });
        }

        closeResultModal();
        paint();
      } catch (err) {
        console.error(err);
        alert("Не удалось сохранить: " + (err.message || err));
      } finally {
        if (saveBtn) {
          saveBtn.disabled = false;
          saveBtn.textContent = "Сохранить";
        }
      }
    })();

    try {
      await saveResultInFlight;
    } finally {
      saveResultInFlight = null;
    }
  }

  function syncClientCache(refId, localPatch) {
    const list = getClients() || [];
    const client = list.find((c) => c.id === refId);
    if (!client) return;
    if (localPatch.comments != null) client.comments = localPatch.comments;
    if (localPatch.birthDates) client.birthDates = localPatch.birthDates;
    if (localPatch.phoneDead != null) client.phoneDead = localPatch.phoneDead;
    if (localPatch.lastCallStatus != null) client.lastCallStatus = localPatch.lastCallStatus;
  }

  async function patchClientFromCall({
    clientId,
    phoneDigits,
    birthDates,
    note,
    recommend,
    status,
  }) {
    let ref = null;
    if (clientId) {
      ref = doc(db, "clients", clientId);
      const snap = await getDoc(ref);
      if (!snap.exists()) ref = null;
    }
    if (!ref && phoneDigits) {
      const q = query(
        collection(db, "clients"),
        where("phoneDigits", "==", digitsPhone(phoneDigits))
      );
      const snap = await getDocs(q);
      if (!snap.empty) ref = snap.docs[0].ref;
    }
    if (!ref) return;

    const snap = await getDoc(ref);
    const data = snap.data() || {};
    const patch = { updatedAt: serverTimestamp() };
    const localPatch = {};

    if (birthDates && birthDates.length) {
      const existing = Array.isArray(data.birthDates) ? data.birthDates.slice() : [];
      birthDates.forEach((b) => {
        if (!existing.some((e) => e.date === b.date && (e.name || "") === (b.name || ""))) {
          existing.push(b);
        }
      });
      patch.birthDates = existing;
      localPatch.birthDates = existing;
    }

    const lines = [];
    const stamp = formatCallStamp();
    const statusRu = CALL_STATUS_LABELS[status] || status;
    lines.push(`[обзвон ${stamp}] ${statusRu}`);
    if (note) lines.push(note);
    if (recommend) lines.push("Рекомендация: " + recommend);
    if (lines.length) {
      const prev = (data.comments || "").trim();
      const add = lines.join("\n");
      patch.comments = prev ? prev + "\n\n" + add : add;
      localPatch.comments = patch.comments;
    }

    if (status) {
      patch.lastCallStatus = status;
      patch.lastCallAt = serverTimestamp();
      localPatch.lastCallStatus = status;
    }
    if (status === "dead") {
      patch.phoneDead = true;
      localPatch.phoneDead = true;
    }

    if (Object.keys(patch).length > 1) {
      await updateDoc(ref, patch);
      syncClientCache(ref.id, localPatch);
      console.log("[callPlan] clients patched", ref.id);
    }
  }

  function wireUi() {
    const r = root();
    if (!r || r.dataset.wired === "1") return;
    r.dataset.wired = "1";

    r.querySelector("[data-call-refresh]")?.addEventListener("click", () => {
      loadCallPlanOnce({ force: true, autoBuild: true });
    });

    r.querySelector("[data-call-build]")?.addEventListener("click", () => {
      buildPlanNow({ force: true });
    });

    r.querySelector("[data-call-script-toggle]")?.addEventListener("click", () => {
      const panel = r.querySelector("[data-call-script-panel]");
      if (!panel) return;
      panel.classList.toggle("hidden");
    });

    const m = modal();
    m?.querySelector("[data-call-modal-close]")?.addEventListener("click", closeResultModal);
    m?.querySelector("[data-call-modal-cancel]")?.addEventListener("click", closeResultModal);
    m?.querySelector("[data-call-modal-save]")?.addEventListener("click", () => {
      saveResult();
    });
    m?.addEventListener("click", (e) => {
      if (e.target === m) closeResultModal();
    });
    m?.querySelector("[data-call-modal-add-birth]")?.addEventListener("click", () => {
      const list = m.querySelector("[data-call-modal-birth-list]");
      if (!list) return;
      list.insertAdjacentHTML("beforeend", birthRowHtml({ date: "", name: "" }));
      bindBirthRemoves(list);
    });
  }

  function bindBirthRemoves(list) {
    list.querySelectorAll(".call-birth-remove").forEach((btn) => {
      if (btn._bound) return;
      btn._bound = true;
      btn.addEventListener("click", () => btn.closest(".call-birth-row")?.remove());
    });
  }

  wireUi();

  return {
    activate: (o) => {
      sectionActive = true;
      wireUi();
      return loadCallPlanOnce(o || {});
    },
    pause: () => {
      sectionActive = false;
    },
    refresh: (force = true) => loadCallPlanOnce({ force, autoBuild: true }),
    buildPlan: (force = true) => buildPlanNow({ force }),
    ensureGenerated: (o) => ensureCallPlanGenerated(o || {}),
    getDebugState,
  };
}
