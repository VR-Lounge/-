/**
 * Регрессия P0: «дозвонились» не должно возвращать контакт в хвост.
 * Запуск: node call-plan-queue.test.mjs
 */
import {
  buildDailyCallPlan,
  selectCarrySources,
  CALL_FINAL_STATUSES,
  CALL_CARRY_STATUSES,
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

  // 2) no_answer / callback → остаются в хвосте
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
      clients: [],
      pastOpenTasks,
      recentTasks: pastOpenTasks,
      quota: 5,
      source: "crm",
    });
    assert(built.ok, "retry plan should build");
    const phones = new Set(built.tasks.map((t) => t.phoneDigits));
    assert(phones.has(phoneRetry), "no_answer должен уйти в хвост");
    assert(phones.has(phoneAnastasia), "callback должен уйти в хвост");
    assert(
      built.tasks.every((t) => t.status === "pending"),
      "хвост стартует как pending"
    );
    assert(
      (built.supersededSourceIds || []).includes(`2026-12-09_${phoneRetry}`),
      "источник no_answer помечается superseded"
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

  // 5) канон статусов
  assert(CALL_FINAL_STATUSES.has("done"), "done final");
  assert(CALL_FINAL_STATUSES.has("dead"), "dead final");
  assert(!CALL_FINAL_STATUSES.has("no_answer"), "no_answer not final");
  assert(CALL_CARRY_STATUSES.has("no_answer"), "no_answer carry");
  assert(CALL_CARRY_STATUSES.has("callback"), "callback carry");
  assert(!CALL_CARRY_STATUSES.has("done"), "done not carry");

  console.log("OK call-plan-queue.test.mjs — all scenarios passed");
}

run();
