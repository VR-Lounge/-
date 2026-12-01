/**
 * VR Lounge — чистая логика нарезки плана обзвона (без Firebase).
 * Канон: CLIENT_CALL_PLAN_SOURCE_OF_TRUTH.md
 * Используется CRM (ESM) и telegram-bot (dynamic import).
 */

export const CALL_QUOTA_PER_ADMIN = 5;
/** Открытые задачи → хвост следующей смены */
export const CALL_OPEN_STATUSES = new Set(["pending", "taken_over"]);
/** Закрытые для прогресса и «недавно обзвонили» */
export const CALL_CLOSED_STATUSES = new Set([
  "done",
  "no_answer",
  "dead",
  "callback",
  "warm",
  "booked",
]);
/** Не брать в свежую очередь, если закрывали за N дней */
export const CALL_RECENT_COOLDOWN_DAYS = 14;

export function digitsPhone(phone) {
  return String(phone || "").replace(/\D/g, "");
}

export function shiftDateByDays(dateStr, deltaDays) {
  const [y, m, d] = String(dateStr).split("-").map(Number);
  if (!y || !m || !d) return dateStr;
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

export function clientDisplayName(client) {
  return (
    client.clientName ||
    client.name ||
    client.fullName ||
    "Клиент"
  );
}

/** Отсекает тестовый мусор и номера без нормального имени */
export function isCallableClient(client) {
  const phone = digitsPhone(client.phoneDigits || client.phone);
  if (!(phone.length === 11 && phone.startsWith("7"))) return false;
  // 71111111111 / 78888888888 и т.п.
  if (/^(\d)\1{9}$/.test(phone.slice(1))) return false;
  const name = String(clientDisplayName(client) || "").trim();
  if (name.length < 2) return false;
  if (!/[A-Za-zА-Яа-яЁё]/.test(name)) return false;
  if (/^(клиент|test|тест|asdf|xxx)\b/i.test(name)) return false;
  return true;
}

export function taskIdFor(planDate, phoneDigits) {
  return `${planDate}_${digitsPhone(phoneDigits)}`;
}

/**
 * Собирает payload плана на дату (идемпотентная нарезка в памяти).
 *
 * @param {object} input
 * @param {string} input.planDate YYYY-MM-DD
 * @param {Array<{adminId:string, adminName:string, role?:string}>} input.people смена
 * @param {Array<object>} input.clients документы clients
 * @param {Array<object>} input.pastOpenTasks открытые callTasks с planDate < planDate
 * @param {Array<object>} input.recentTasks callTasks за cooldown-окно (для dead/recent)
 * @param {number} [input.quota]
 * @param {"crm"|"bot"|"manual"} [input.source]
 */
export function buildDailyCallPlan(input) {
  const planDate = String(input.planDate || "").trim();
  const people = Array.isArray(input.people) ? input.people.filter((p) => p && p.adminId) : [];
  const quota = Math.max(1, Number(input.quota) || CALL_QUOTA_PER_ADMIN);
  const source = input.source || "crm";

  if (!/^\d{4}-\d{2}-\d{2}$/.test(planDate)) {
    return { ok: false, reason: "bad_date" };
  }
  if (!people.length) {
    return { ok: false, reason: "no_shift" };
  }

  const deadPhones = new Set();
  const recentClosedPhones = new Set();
  const openPhones = new Set();

  const scanTasks = Array.isArray(input.recentTasks) ? input.recentTasks : [];
  for (const t of scanTasks) {
    const phone = digitsPhone(t.phoneDigits || t.clientPhone);
    if (!phone) continue;
    const st = t.status || "pending";
    if (st === "dead") deadPhones.add(phone);
    if (CALL_CLOSED_STATUSES.has(st) && t.planDate && t.planDate < planDate) {
      recentClosedPhones.add(phone);
    }
    if (CALL_OPEN_STATUSES.has(st) && t.planDate && t.planDate < planDate) {
      openPhones.add(phone);
    }
  }

  const pastOpen = (Array.isArray(input.pastOpenTasks) ? input.pastOpenTasks : [])
    .map((t) => ({
      ...t,
      phoneDigits: digitsPhone(t.phoneDigits || t.clientPhone),
    }))
    .filter((t) => t.phoneDigits && CALL_OPEN_STATUSES.has(t.status || "pending"))
    .filter((t) => String(t.planDate || "") < planDate)
    .sort((a, b) => String(a.planDate).localeCompare(String(b.planDate)));

  for (const t of pastOpen) {
    openPhones.add(t.phoneDigits);
    if ((t.status || "") === "dead") deadPhones.add(t.phoneDigits);
  }

  const buckets = people.map((p) => ({
    adminId: p.adminId,
    adminName: p.adminName || "Админ",
    role: p.role || null,
    taskIds: [],
    freshCount: 0,
  }));

  /** @type {Map<string, object>} */
  const tasksById = new Map();
  const usedPhones = new Set();

  function pickCarryAdmin(previousAssigneeId, rr) {
    const others = buckets.filter((b) => b.adminId !== previousAssigneeId);
    const pool = others.length ? others : buckets;
    return pool[rr % pool.length];
  }

  let carryRr = 0;
  for (const old of pastOpen) {
    if (usedPhones.has(old.phoneDigits)) continue;
    if (deadPhones.has(old.phoneDigits)) continue;
    const bucket = pickCarryAdmin(old.assignedAdminId || null, carryRr++);
    const id = taskIdFor(planDate, old.phoneDigits);
    const task = {
      id,
      clientId: old.clientId || null,
      phoneDigits: old.phoneDigits,
      clientName: old.clientName || "Клиент",
      assignedAdminId: bucket.adminId,
      assignedAdminName: bucket.adminName,
      planDate,
      status: "pending",
      resultNote: old.resultNote || "",
      previousAssigneeId: old.assignedAdminId || null,
      carriedFromDate: old.planDate || null,
    };
    tasksById.set(id, task);
    bucket.taskIds.push(id);
    usedPhones.add(old.phoneDigits);
  }

  const clients = (Array.isArray(input.clients) ? input.clients : [])
    .map((c) => ({
      ...c,
      phoneDigits: digitsPhone(c.phoneDigits || c.phone),
    }))
    .filter((c) => isCallableClient(c))
    .filter((c) => {
      const st = String(c.status || c.phoneStatus || "").toLowerCase();
      if (st === "dead" || c.phoneDead === true || c.isDead === true) return false;
      return true;
    })
    .sort((a, b) => {
      const na = clientDisplayName(a).localeCompare(clientDisplayName(b), "ru");
      if (na !== 0) return na;
      return a.phoneDigits.localeCompare(b.phoneDigits);
    });

  function isFreshEligible(phone) {
    if (!phone) return false;
    if (usedPhones.has(phone)) return false;
    if (deadPhones.has(phone)) return false;
    if (recentClosedPhones.has(phone)) return false;
    if (openPhones.has(phone)) return false;
    return true;
  }

  let clientIdx = 0;
  let guard = 0;
  const maxGuard = clients.length * 3 + 50;
  while (guard++ < maxGuard) {
    const needy = buckets.filter((b) => b.freshCount < quota);
    if (!needy.length) break;
    let added = false;
    for (const bucket of needy) {
      while (clientIdx < clients.length) {
        const client = clients[clientIdx++];
        const phone = client.phoneDigits;
        if (!isFreshEligible(phone)) continue;
        const id = taskIdFor(planDate, phone);
        const task = {
          id,
          clientId: client.id || null,
          phoneDigits: phone,
          clientName: clientDisplayName(client),
          assignedAdminId: bucket.adminId,
          assignedAdminName: bucket.adminName,
          planDate,
          status: "pending",
          resultNote: "",
          previousAssigneeId: null,
          carriedFromDate: null,
        };
        tasksById.set(id, task);
        bucket.taskIds.push(id);
        bucket.freshCount += 1;
        usedPhones.add(phone);
        added = true;
        break;
      }
    }
    if (!added) break;
  }

  const assignments = buckets.map((b) => ({
    adminId: b.adminId,
    adminName: b.adminName,
    taskIds: b.taskIds.slice(),
  }));

  const tasks = assignments.flatMap((a) =>
    a.taskIds.map((id) => tasksById.get(id)).filter(Boolean)
  );

  return {
    ok: true,
    reason: "built",
    plan: {
      date: planDate,
      assignments,
      source,
    },
    tasks,
    meta: {
      peopleCount: people.length,
      freshPerAdmin: buckets.map((b) => ({
        adminId: b.adminId,
        freshCount: b.freshCount,
        total: b.taskIds.length,
      })),
      carriedCount: tasks.filter((t) => !!t.carriedFromDate).length,
      freshCount: tasks.filter((t) => !t.carriedFromDate).length,
    },
  };
}
