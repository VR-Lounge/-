/**
 * Регрессия P0: обзвоненные (callTasks ИЛИ comments) не в «хвост не отработан».
 * Запуск: node call-plan-queue.test.mjs
 */
import {
  buildDailyCallPlan,
  selectCarrySources,
  parseCallCommentLogs,
  latestCallCommentLog,
  statusFromCallResultLabel,
  commentWorkedPhones,
  CALL_FINAL_STATUSES,
  CALL_CARRY_STATUSES,
  CALL_COOLDOWN_STATUSES,
  CALL_OPEN_STATUSES,
} from "./call-plan-queue.js";

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const people = [
  { adminId: "a1", adminName: "Даша" },
  { adminId: "a2", adminName: "Яна" },
];

const phoneAirat = "79674501726";
const phoneAnastasia = "79104666587";
const phoneRetry = "79119756545";

function run() {
  // 0) парсер comments
  {
    const logs = parseCallCommentLogs(
      "[обзвон 02.12.2026 16:26] Дозвонились По...\n\n[обзвон 03.12.2026 20:11] Не взяли"
    );
    assert(logs.length === 2, "два штампа");
    assert(logs[0].date === "2026-12-02" && logs[0].status === "done", "done 02.12");
    assert(logs[1].date === "2026-12-03" && logs[1].status === "no_answer", "no_answer 03.12");
    assert(latestCallCommentLog(logs.map((l) => l.raw).join("\n")).status === "no_answer");
    assert(statusFromCallResultLabel("Номер мёртвый …") === "dead");
    assert(statusFromCallResultLabel("Перезвонить По...") === "callback");
  }

  // 1) Баг: старый pending 01.12 + done 02.12 → 10.12 НЕ должен нести в хвост
  {
    const pastOpenTasks = [
      {
        id: `2026-12-01_${phoneAirat}`,
        phoneDigits: phoneAirat,
        clientName: "Айрат",
        status: "pending",
        planDate: "2026-12-01",
        assignedAdminId: "a1",
      },
    ];
    const recentTasks = [
      ...pastOpenTasks,
      {
        id: `2026-12-02_${phoneAirat}`,
        phoneDigits: phoneAirat,
        clientName: "Айрат",
        status: "done",
        planDate: "2026-12-02",
        assignedAdminId: "a1",
      },
    ];
    const built = buildDailyCallPlan({
      planDate: "2026-12-10",
      people,
      clients: [],
      pastOpenTasks,
      recentTasks,
      quota: 5,
      source: "crm",
    });
    assert(built.ok, "plan should build");
    const carried = built.tasks.filter((t) => t.phoneDigits === phoneAirat);
    assert(carried.length === 0, "Айрат с done не должен быть в хвосте 10.12");
    assert(
      (built.supersededSourceIds || []).includes(`2026-12-01_${phoneAirat}`),
      "осиротевший pending при наличии done → superseded"
    );
  }

  // 2) no_answer / callback → НЕ красный хвост; cooldown свежей квоты
  {
    const pastOpenTasks = [
      {
        id: `2026-12-09_${phoneRetry}`,
        phoneDigits: phoneRetry,
        clientName: "Алексей",
        status: "no_answer",
        planDate: "2026-12-09",
        assignedAdminId: "a1",
      },
      {
        id: `2026-12-08_${phoneAnastasia}`,
        phoneDigits: phoneAnastasia,
        clientName: "альфия",
        status: "callback",
        planDate: "2026-12-08",
        assignedAdminId: "a2",
      },
    ];
    const built = buildDailyCallPlan({
      planDate: "2026-12-10",
      people,
      clients: [
        {
          id: "c-retry",
          phoneDigits: phoneRetry,
          clientName: "Алексей",
        },
        {
          id: "c-cb",
          phoneDigits: phoneAnastasia,
          clientName: "альфия",
        },
      ],
      pastOpenTasks,
      recentTasks: pastOpenTasks,
      quota: 5,
      source: "crm",
    });
    assert(built.ok, "retry plan should build");
    const phones = new Set(built.tasks.map((t) => t.phoneDigits));
    assert(!phones.has(phoneRetry), "no_answer не в хвосте «не отработан»");
    assert(!phones.has(phoneAnastasia), "callback не в хвосте «не отработан»");
  }

  // 2b) orphan pending + comment [обзвон Не взяли] → не в хвосте, superseded
  {
    const pastOpenTasks = [
      {
        id: `2026-12-01_${phoneRetry}`,
        phoneDigits: phoneRetry,
        clientName: "Алексей",
        status: "pending",
        planDate: "2026-12-01",
        assignedAdminId: "a1",
      },
    ];
    const clients = [
      {
        id: "c1",
        phoneDigits: phoneRetry,
        clientName: "Алексей",
        comments: "[обзвон 04.12.2026 19:24] Не взяли [обз...",
      },
    ];
    const worked = commentWorkedPhones(clients, "2026-12-02");
    assert(worked.has(phoneRetry), "commentWorked видит Не взяли");
    assert(worked.get(phoneRetry).status === "no_answer");

    const built = buildDailyCallPlan({
      planDate: "2026-12-10",
      people,
      clients,
      pastOpenTasks,
      recentTasks: pastOpenTasks,
      commentSinceDate: "2026-12-02",
      quota: 5,
      source: "crm",
    });
    assert(
      !built.tasks.some((t) => t.phoneDigits === phoneRetry),
      "коммент-обзвон снимает с хвоста"
    );
    assert(
      (built.supersededSourceIds || []).includes(`2026-12-01_${phoneRetry}`),
      "pending при comment-логе → superseded"
    );
  }

  // 3) dead → никогда в хвост / свежие
  {
    const pastOpenTasks = [
      {
        id: `2026-12-01_${phoneAirat}`,
        phoneDigits: phoneAirat,
        clientName: "Айрат",
        status: "pending",
        planDate: "2026-12-01",
        assignedAdminId: "a1",
      },
    ];
    const recentTasks = [
      ...pastOpenTasks,
      {
        id: `2026-12-03_${phoneAirat}`,
        phoneDigits: phoneAirat,
        clientName: "Айрат",
        status: "dead",
        planDate: "2026-12-03",
      },
    ];
    const built = buildDailyCallPlan({
      planDate: "2026-12-10",
      people,
      clients: [
        {
          id: "c1",
          phoneDigits: phoneAirat,
          clientName: "Айрат",
        },
      ],
      pastOpenTasks,
      recentTasks,
      quota: 5,
      source: "crm",
    });
    assert(
      !built.tasks.some((t) => t.phoneDigits === phoneAirat),
      "dead не в плане"
    );
  }

  // 4) дубль телефона в pastOpen — один раз
  {
    const pastOpenTasks = [
      {
        id: `2026-12-01_${phoneAirat}`,
        phoneDigits: phoneAirat,
        clientName: "Айрат",
        status: "pending",
        planDate: "2026-12-01",
        assignedAdminId: "a1",
      },
      {
        id: `2026-12-05_${phoneAirat}`,
        phoneDigits: phoneAirat,
        clientName: "Айрат",
        status: "taken_over",
        planDate: "2026-12-05",
        assignedAdminId: "a2",
        carriedFromDate: "2026-12-01",
      },
    ];
    const { sources } = selectCarrySources({
      pastOpenTasks,
      recentTasks: pastOpenTasks,
      planDate: "2026-12-10",
    });
    assert(sources.length === 1, "один источник на телефон");
    assert(sources[0].planDate === "2026-12-05", "берём самый свежий carry");

    const built = buildDailyCallPlan({
      planDate: "2026-12-10",
      people,
      clients: [],
      pastOpenTasks,
      recentTasks: pastOpenTasks,
      quota: 5,
      source: "crm",
    });
    const hits = built.tasks.filter((t) => t.phoneDigits === phoneAirat);
    assert(hits.length === 1, "в плане дня нет дубля телефона");
    assert(hits[0].carriedFromDate === "2026-12-01", "сохраняем исходную дату хвоста");
  }

  // 5) канон статусов (2026-12-10 уточнение)
  assert(CALL_FINAL_STATUSES.has("done"), "done final");
  assert(CALL_FINAL_STATUSES.has("dead"), "dead final");
  assert(!CALL_FINAL_STATUSES.has("no_answer"), "no_answer not final");
  assert(CALL_OPEN_STATUSES.has("pending"), "pending open");
  assert(!CALL_CARRY_STATUSES.has("no_answer"), "no_answer not carry");
  assert(!CALL_CARRY_STATUSES.has("callback"), "callback not carry");
  assert(CALL_COOLDOWN_STATUSES.has("no_answer"), "no_answer cooldown");
  assert(CALL_COOLDOWN_STATUSES.has("callback"), "callback cooldown");
  assert(!CALL_CARRY_STATUSES.has("done"), "done not carry");

  console.log("OK call-plan-queue.test.mjs — all scenarios passed");
}

run();
