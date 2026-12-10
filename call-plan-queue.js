/**
 * VR Lounge — чистая логика нарезки плана обзвона (без Firebase).
 * Канон: CLIENT_CALL_PLAN_SOURCE_OF_TRUTH.md
 * Используется CRM (ESM) и telegram-bot (dynamic import).
 */

export const CALL_QUOTA_PER_ADMIN = 5;

/** В работе сегодня (ещё нет результата звонка) */
export const CALL_OPEN_STATUSES = new Set(["pending", "taken_over"]);

/**
 * Финальные: не тащить в хвост на следующий день.
 * dead — навсегда вне очереди; остальные — cooldown.
 */
export const CALL_FINAL_STATUSES = new Set([
  "done",
  "dead",
  "warm",
  "booked",
]);

/**
 * Промежуточные результаты: задача дня закрыта.
 * Повторный набор — только через свежую квоту после cooldown,
 * не как красный «хвост — не отработан».
 */
export const CALL_RETRY_STATUSES = new Set(["no_answer", "callback"]);

/**
 * Хвост с прошлых дат = только реально не отработанные.
 * no_answer/callback уже отмечены админом → не «Взять в работу».
 */
export const CALL_CARRY_STATUSES = new Set([...CALL_OPEN_STATUSES]);

/**
 * Любой зафиксированный результат звонка (UI модалки / «закрыли задачу дня»).
 * Промежуточные no_answer/callback тоже сюда — контакт уже трогали.
 */
export const CALL_CLOSED_STATUSES = new Set([
  ...CALL_FINAL_STATUSES,
  ...CALL_RETRY_STATUSES,
]);

/**
 * Cooldown свежей очереди: финалы + retry (Не взяли / Перезвонить).
 * dead — навсегда (отдельно через deadPhones).
 */
export const CALL_COOLDOWN_STATUSES = new Set([
  ...CALL_FINAL_STATUSES,
  ...CALL_RETRY_STATUSES,
]);

/** Не брать в свежую очередь, если закрывали за N дней */
export const CALL_RECENT_COOLDOWN_DAYS = 14;

/** Старый open после переноса / комментария-обзвона */
export const CALL_SUPERSEDED_STATUS = "superseded";

/** Русские ярлыки результата → status (как в call-plan.js / comments) */
export const CALL_RESULT_LABEL_TO_STATUS = {
  дозвонились: "done",
  "не взяли": "no_answer",
  "номер мёртвый": "dead",
  "номер мертвый": "dead",
  перезвонить: "callback",
  тёплый: "warm",
  теплый: "warm",
  "запись или карта": "booked",
  запись: "booked",
  "взяли в работу": "taken_over",
};

/** Штамп в clients.comments: [обзвон DD.MM.YYYY HH:MM] … */
export const CALL_COMMENT_STAMP_RE =
  /\[обзвон\s+(\d{2})\.(\d{2})\.(\d{4})(?:\s+(\d{2}):(\d{2}))?\]\s*([^\n\[]*)/gi;

export function digitsPhone(phone) {
  return String(phone || "").replace(/\D/g, "");
}

/** DD.MM.YYYY → YYYY-MM-DD */
export function dmyToIso(dd, mm, yyyy) {
  const d = String(dd || "").padStart(2, "0");
  const m = String(mm || "").padStart(2, "0");
  const y = String(yyyy || "");
  if (!/^\d{4}$/.test(y) || !/^\d{2}$/.test(m) || !/^\d{2}$/.test(d)) return null;
  return `${y}-${m}-${d}`;
}

export function statusFromCallResultLabel(label) {
  const key = String(label || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
  if (!key) return null;
  if (CALL_RESULT_LABEL_TO_STATUS[key]) return CALL_RESULT_LABEL_TO_STATUS[key];
  for (const [ru, st] of Object.entries(CALL_RESULT_LABEL_TO_STATUS)) {
    if (key.startsWith(ru)) return st;
  }
  return null;
}

/**
 * Парсит все штампы [обзвон …] из comments клиента.
 * @returns {Array<{date:string, status:string|null, label:string, raw:string}>}
 */
export function parseCallCommentLogs(comments) {
  const text = String(comments || "");
  if (!text.includes("[обзвон")) return [];
  const out = [];
  const re = new RegExp(CALL_COMMENT_STAMP_RE.source, "gi");
  let m;
  while ((m = re.exec(text)) !== null) {
    const date = dmyToIso(m[1], m[2], m[3]);
    if (!date) continue;
    const label = String(m[6] || "").trim();
    out.push({
      date,
      status: statusFromCallResultLabel(label),
      label,
      raw: m[0],
    });
  }
  return out;
}

/** Последний (по дате, затем порядку в тексте) лог обзвона */
export function latestCallCommentLog(comments) {
  const logs = parseCallCommentLogs(comments);
  if (!logs.length) return null;
  let best = logs[0];
  for (let i = 1; i < logs.length; i++) {
    const cur = logs[i];
    if (cur.date > best.date) best = cur;
    else if (cur.date === best.date) best = cur;
  }
  return best;
}

/**
 * Телефоны, у которых в comments есть обзвон-лог с date >= sinceDate (YYYY-MM-DD).
 * @returns {Map<string, {date:string, status:string|null, label:string}>}
 */
export function commentWorkedPhones(clients, sinceDate) {
  const since = String(sinceDate || "");
  /** @type {Map<string, {date:string, status:string|null, label:string}>} */
  const map = new Map();
  for (const c of Array.isArray(clients) ? clients : []) {
    const phone = digitsPhone(c.phoneDigits || c.phone);
    if (!phone) continue;
    const logs = parseCallCommentLogs(c.comments);
    let best = null;
    for (const log of logs) {
      if (since && log.date < since) continue;
      if (!best || log.date >= best.date) best = log;
    }
    if (best) {
      map.set(phone, {
        date: best.date,
        status: best.status,
        label: best.label,
      });
    }
  }
  return map;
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
 * Один телефон → одна «исходная» задача для хвоста:
 * берём самую свежую open-статусную; игнор финалов / retry / comment-логов.
 *
 * @param {object} opts
 * @param {Array<object>} opts.pastOpenTasks
 * @param {Array<object>} opts.recentTasks
 * @param {string} opts.planDate
 * @param {Map<string, {date:string, status?:string|null}>} [opts.commentWorked]
 */
export function selectCarrySources({
  pastOpenTasks,
  recentTasks,
  planDate,
  commentWorked,
}) {
  const deadPhones = new Set();
  const finalPhones = new Set();
  const byPhone = new Map();
  const commentMap =
    commentWorked instanceof Map ? commentWorked : new Map();

  const scanTasks = Array.isArray(recentTasks) ? recentTasks : [];
  for (const t of scanTasks) {
    const phone = digitsPhone(t.phoneDigits || t.clientPhone);
    if (!phone) continue;
    const st = t.status || "pending";
    const taskDate = String(t.planDate || "");
    if (st === "dead") {
      deadPhones.add(phone);
      finalPhones.add(phone);
    }
    // Любой закрытый результат (вкл. no_answer/callback) — не в «хвост не отработан»
    if (CALL_CLOSED_STATUSES.has(st) && taskDate && taskDate < planDate) {
      finalPhones.add(phone);
    }
  }

  const pastOpenAll = (Array.isArray(pastOpenTasks) ? pastOpenTasks : [])
    .map((t) => ({
      ...t,
      phoneDigits: digitsPhone(t.phoneDigits || t.clientPhone),
    }))
    .filter((t) => t.phoneDigits && CALL_CARRY_STATUSES.has(t.status || "pending"))
    .filter((t) => String(t.planDate || "") < planDate);

  /** Осиротевшие open у телефонов с результатом / comment-логом — закрыть */
  const blockedSourceIds = [];
  /** Более старые дубли того же телефона (не выбранные как carry-source) */
  const duplicateOlderIds = [];
  for (const t of pastOpenAll) {
    // Любой comment-лог в окне sinceDate = уже обзвонен → не «хвост не отработан»
    const commentHit = commentMap.get(t.phoneDigits);
    if (
      deadPhones.has(t.phoneDigits) ||
      finalPhones.has(t.phoneDigits) ||
      commentHit
    ) {
      if (t.id) blockedSourceIds.push(String(t.id));
      continue;
    }
    const prev = byPhone.get(t.phoneDigits);
    if (!prev) {
      byPhone.set(t.phoneDigits, t);
      continue;
    }
    if (String(t.planDate) > String(prev.planDate)) {
      if (prev.id) duplicateOlderIds.push(String(prev.id));
      byPhone.set(t.phoneDigits, t);
    } else if (t.id && String(t.id) !== String(prev.id)) {
      duplicateOlderIds.push(String(t.id));
    }
  }

  const sources = Array.from(byPhone.values()).sort((a, b) =>
    String(a.planDate).localeCompare(String(b.planDate))
  );

  return {
    sources,
    deadPhones,
    finalPhones,
    blockedSourceIds: Array.from(
      new Set([...blockedSourceIds, ...duplicateOlderIds])
    ),
  };
}

/**
 * Собирает payload плана на дату (идемпотентная нарезка в памяти).
 *
 * @param {object} input
 * @param {string} input.planDate YYYY-MM-DD
 * @param {Array<{adminId:string, adminName:string, role?:string}>} input.people смена
 * @param {Array<object>} input.clients документы clients
 * @param {Array<object>} input.pastOpenTasks open callTasks с planDate < planDate
 * @param {Array<object>} input.recentTasks callTasks за cooldown-окно (для dead/closed/recent)
 * @param {number} [input.quota]
 * @param {"crm"|"bot"|"manual"} [input.source]
 * @param {string} [input.commentSinceDate] нижняя граница логов comments (по умолч. cooldown cutoff)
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

  const cooldownCutoff = shiftDateByDays(planDate, -CALL_RECENT_COOLDOWN_DAYS);
  const commentSince = String(input.commentSinceDate || cooldownCutoff);
  const commentWorked = commentWorkedPhones(input.clients, commentSince);

  const {
    sources: pastOpen,
    deadPhones,
    finalPhones,
    blockedSourceIds = [],
  } = selectCarrySources({
    pastOpenTasks: input.pastOpenTasks,
    recentTasks: input.recentTasks,
    planDate,
    commentWorked,
  });

  const recentClosedPhones = new Set(finalPhones);
  const openPhones = new Set(pastOpen.map((t) => t.phoneDigits));

  // Comment-логи в cooldown-окне — как закрытый результат (не свежая квота / не хвост)
  for (const [phone, hit] of commentWorked) {
    if (hit && hit.date && hit.date <= planDate) {
      recentClosedPhones.add(phone);
      if (hit.status === "dead") deadPhones.add(phone);
    }
  }

  const scanTasks = Array.isArray(input.recentTasks) ? input.recentTasks : [];
  for (const t of scanTasks) {
    const phone = digitsPhone(t.phoneDigits || t.clientPhone);
    if (!phone) continue;
    const st = t.status || "pending";
    // cooldown по любому закрытому результату (вкл. no_answer/callback)
    if (CALL_COOLDOWN_STATUSES.has(st) && t.planDate && t.planDate < planDate) {
      recentClosedPhones.add(phone);
    }
    if (CALL_CARRY_STATUSES.has(st) && t.planDate && t.planDate < planDate) {
      if (
        !finalPhones.has(phone) &&
        !deadPhones.has(phone) &&
        !commentWorked.has(phone)
      ) {
        openPhones.add(phone);
      }
    }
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
  /** Исходные task id, которые нужно пометить superseded при записи */
  const supersededSourceIds = [];

  function pickCarryAdmin(previousAssigneeId, rr) {
    const others = buckets.filter((b) => b.adminId !== previousAssigneeId);
    const pool = others.length ? others : buckets;
    return pool[rr % pool.length];
  }

  let carryRr = 0;
  for (const old of pastOpen) {
    if (usedPhones.has(old.phoneDigits)) continue;
    if (deadPhones.has(old.phoneDigits)) continue;
    if (finalPhones.has(old.phoneDigits)) continue;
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
      carriedFromDate: old.carriedFromDate || old.planDate || null,
    };
    tasksById.set(id, task);
    bucket.taskIds.push(id);
    usedPhones.add(old.phoneDigits);
    if (old.id && String(old.id) !== id) {
      supersededSourceIds.push(String(old.id));
    }
  }

  for (const blockedId of blockedSourceIds) {
    supersededSourceIds.push(blockedId);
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
    supersededSourceIds: Array.from(new Set(supersededSourceIds)),
    meta: {
      peopleCount: people.length,
      freshPerAdmin: buckets.map((b) => ({
        adminId: b.adminId,
        freshCount: b.freshCount,
        total: b.taskIds.length,
      })),
      carriedCount: tasks.filter((t) => !!t.carriedFromDate).length,
      freshCount: tasks.filter((t) => !t.carriedFromDate).length,
      supersededCount: supersededSourceIds.length,
    },
  };
}
