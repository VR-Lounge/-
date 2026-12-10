/**
 * Диагностика хвоста: сегодняшние pending + пересечение с comment-логами.
 * Не печатает полные телефоны.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const admin = require("firebase-admin");
const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");

const sa = JSON.parse(readFileSync(join(root, "firebase-service-account.json"), "utf8"));
if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(sa) });
const db = admin.firestore();
const queue = await import(join(root, "call-plan-queue.js"));

function moscowDate() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Moscow",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}
function maskPhone(p) {
  const d = String(p || "").replace(/\D/g, "");
  return d.length < 4 ? "***" : `***${d.slice(-4)}`;
}
function maskName(n) {
  const s = String(n || "").trim();
  return !s ? "?" : s.length <= 2 ? s[0] + "*" : s.slice(0, 2) + "…";
}

const dateKey = moscowDate();
const planSnap = await db.collection("callPlans").doc(dateKey).get();
const plan = planSnap.exists ? planSnap.data() : null;
const taskIds = (plan?.assignments || []).flatMap((a) => a.taskIds || []);

const tasks = [];
for (let i = 0; i < taskIds.length; i += 30) {
  const chunk = taskIds.slice(i, i + 30);
  const refs = chunk.map((id) => db.collection("callTasks").doc(id));
  const snaps = await db.getAll(...refs);
  snaps.forEach((s) => {
    if (s.exists) tasks.push({ id: s.id, ...s.data() });
  });
}

const clientsSnap = await db.collection("clients").get();
const clients = clientsSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
const worked = queue.commentWorkedPhones(clients, "2026-12-02");

const openToday = tasks.filter((t) =>
  queue.CALL_OPEN_STATUSES.has(t.status || "pending")
);
const carriedOpen = openToday.filter((t) => !!t.carriedFromDate);
const openWithComment = openToday.filter((t) =>
  worked.has(queue.digitsPhone(t.phoneDigits))
);

// Айрат по имени (без полного телефона в логе)
const airatTasks = tasks.filter((t) =>
  String(t.clientName || "").toLowerCase().includes("айрат")
);
const airatClients = clients.filter((c) =>
  String(c.clientName || c.name || "")
    .toLowerCase()
    .includes("айрат")
);

const statusHist = {};
for (const t of tasks) {
  const st = t.status || "pending";
  statusHist[st] = (statusHist[st] || 0) + 1;
}

// все open callTasks (не только сегодня)
let openAll = 0;
const openAllWithComment = [];
for (const status of queue.CALL_OPEN_STATUSES) {
  const snap = await db.collection("callTasks").where("status", "==", status).get();
  openAll += snap.size;
  snap.docs.forEach((d) => {
    const data = d.data() || {};
    const phone = queue.digitsPhone(data.phoneDigits);
    if (worked.has(phone)) {
      openAllWithComment.push({
        id: d.id,
        name: maskName(data.clientName),
        phone: maskPhone(phone),
        status: data.status,
        planDate: data.planDate,
        carried: data.carriedFromDate || null,
        commentDate: worked.get(phone)?.date,
        commentStatus: worked.get(phone)?.status,
      });
    }
  });
}

console.log(
  JSON.stringify(
    {
      date: dateKey,
      planExists: !!plan,
      planTasks: tasks.length,
      statusHist,
      openToday: openToday.length,
      carriedOpen: carriedOpen.length,
      openTodayWithComment: openWithComment.length,
      openTodayWithCommentSample: openWithComment.slice(0, 10).map((t) => ({
        name: maskName(t.clientName),
        phone: maskPhone(t.phoneDigits),
        status: t.status,
        carried: t.carriedFromDate || null,
        comment: worked.get(queue.digitsPhone(t.phoneDigits)),
      })),
      carriedOpenSample: carriedOpen.slice(0, 10).map((t) => ({
        name: maskName(t.clientName),
        phone: maskPhone(t.phoneDigits),
        status: t.status,
        carried: t.carriedFromDate,
        hasComment: worked.has(queue.digitsPhone(t.phoneDigits)),
      })),
      openAll,
      openAllWithComment: openAllWithComment.length,
      openAllWithCommentSample: openAllWithComment.slice(0, 15),
      airat: {
        planTasks: airatTasks.map((t) => ({
          id: t.id.replace(/\d{7,}/g, "***"),
          status: t.status,
          carried: t.carriedFromDate || null,
          phone: maskPhone(t.phoneDigits),
        })),
        clients: airatClients.map((c) => {
          const logs = queue.parseCallCommentLogs(c.comments);
          return {
            name: maskName(c.clientName || c.name),
            phone: maskPhone(c.phoneDigits || c.phone),
            logs: logs.map((l) => ({ date: l.date, status: l.status, label: l.label.slice(0, 24) })),
            lastCallStatus: c.lastCallStatus || null,
          };
        }),
      },
    },
    null,
    2
  )
);
