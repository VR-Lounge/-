/**
 * One-shot: force rebuild callPlans/{today Moscow} с новой логикой хвоста.
 * Usage: node scripts/rebuild-call-plan-today.mjs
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

const saPath = join(root, "firebase-service-account.json");
const sa = JSON.parse(readFileSync(saPath, "utf8"));
if (!admin.apps.length) {
  admin.initializeApp({ credential: admin.credential.cert(sa) });
}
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
  if (d.length < 4) return "***";
  return `***${d.slice(-4)}`;
}

const dateKey = moscowDate();
console.log("rebuild date:", dateKey);

const assignSnap = await db.collection("adminAssignments").doc(dateKey).get();
if (!assignSnap.exists) {
  console.error("no_shift for", dateKey);
  process.exit(1);
}
const row = assignSnap.data() || {};
const people = [];
for (const [adminId, role, fallback] of [
  [row.mainAdminId, "main", "Основной"],
  [row.helperAdminId, "helper", "Помощник"],
]) {
  if (!adminId) continue;
  let adminName = fallback;
  const aSnap = await db.collection("admins").doc(adminId).get();
  if (aSnap.exists) adminName = aSnap.data().name || fallback;
  people.push({ adminId, adminName, role });
}

const clientsSnap = await db.collection("clients").get();
const clients = clientsSnap.docs.map((d) => ({ id: d.id, ...d.data() }));

const pastOpenTasks = [];
for (const status of queue.CALL_CARRY_STATUSES) {
  const snap = await db.collection("callTasks").where("status", "==", status).get();
  snap.docs.forEach((d) => {
    const data = d.data() || {};
    if (String(data.planDate || "") < dateKey) {
      pastOpenTasks.push({ id: d.id, ...data });
    }
  });
}

const cutoff = queue.shiftDateByDays(dateKey, -queue.CALL_RECENT_COOLDOWN_DAYS);
const recentSnap = await db.collection("callTasks").where("planDate", ">=", cutoff).get();
const recentTasks = recentSnap.docs.map((d) => ({ id: d.id, ...d.data() }));

const built = queue.buildDailyCallPlan({
  planDate: dateKey,
  people,
  clients,
  pastOpenTasks,
  recentTasks,
  commentSinceDate: "2026-12-02",
  quota: queue.CALL_QUOTA_PER_ADMIN,
  source: "manual",
});

if (!built.ok) {
  console.error("build failed:", built.reason);
  process.exit(1);
}

const batch = db.batch();
const ts = admin.firestore.FieldValue.serverTimestamp();
const planRef = db.collection("callPlans").doc(dateKey);
const existing = await planRef.get();
const prev = existing.exists ? existing.data() || {} : {};
batch.set(
  planRef,
  {
    date: dateKey,
    assignments: built.plan.assignments,
    source: "manual",
    updatedAt: ts,
    ...(prev.createdAt ? {} : { createdAt: ts }),
  },
  { merge: true }
);

for (const task of built.tasks) {
  const { id, ...rest } = task;
  const taskRef = db.collection("callTasks").doc(id);
  const ex = await taskRef.get();
  if (ex.exists) {
    const st = (ex.data() || {}).status || "pending";
    if (queue.CALL_CLOSED_STATUSES.has(st)) {
      batch.set(
        taskRef,
        {
          assignedAdminId: rest.assignedAdminId,
          assignedAdminName: rest.assignedAdminName,
          updatedAt: ts,
        },
        { merge: true }
      );
      continue;
    }
  }
  batch.set(taskRef, {
    ...rest,
    createdAt: ex.exists ? ex.data()?.createdAt || ts : ts,
    updatedAt: ts,
  });
}

for (const sourceId of built.supersededSourceIds || []) {
  batch.set(
    db.collection("callTasks").doc(sourceId),
    {
      status: queue.CALL_SUPERSEDED_STATUS,
      supersededByPlanDate: dateKey,
      updatedAt: ts,
    },
    { merge: true }
  );
}

await batch.commit();

const finalInCarry = pastOpenTasks.filter((t) => {
  const phone = queue.digitsPhone(t.phoneDigits);
  return recentTasks.some(
    (r) =>
      queue.digitsPhone(r.phoneDigits) === phone &&
      queue.CALL_FINAL_STATUSES.has(r.status || "") &&
      String(r.planDate || "") < dateKey
  );
});

console.log(
  JSON.stringify(
    {
      ok: true,
      date: dateKey,
      people: people.map((p) => p.adminName),
      tasks: built.tasks.length,
      carried: built.meta.carriedCount,
      fresh: built.meta.freshCount,
      superseded: (built.supersededSourceIds || []).length,
      orphanFinalsBlocked: finalInCarry.length,
      sampleCarried: built.tasks
        .filter((t) => t.carriedFromDate)
        .slice(0, 5)
        .map((t) => ({
          name: t.clientName,
          phone: maskPhone(t.phoneDigits),
          from: t.carriedFromDate,
        })),
    },
    null,
    2
  )
);
