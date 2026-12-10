/**
 * One-shot: закрыть открытые callTasks по штампам [обзвон …] в clients.comments.
 * Канон: с 2026-12-02 любой результат обзвона в comments = уже отработан
 * (включая «Не взяли» / «Перезвонить») — не «Взять в работу» / не хвост.
 *
 * Usage: node scripts/close-call-tasks-from-comments.mjs [--dry-run]
 * Не печатает полные телефоны / ПДн.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const admin = require("firebase-admin");
const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");

const dryRun = process.argv.includes("--dry-run");
const COMMENT_SINCE = "2026-12-02";

const saPath = join(root, "firebase-service-account.json");
const sa = JSON.parse(readFileSync(saPath, "utf8"));
if (!admin.apps.length) {
  admin.initializeApp({ credential: admin.credential.cert(sa) });
}
const db = admin.firestore();

const queue = await import(join(root, "call-plan-queue.js"));

function maskPhone(p) {
  const d = String(p || "").replace(/\D/g, "");
  if (d.length < 4) return "***";
  return `***${d.slice(-4)}`;
}

function maskName(name) {
  const s = String(name || "").trim();
  if (!s) return "?";
  return s.length <= 2 ? s[0] + "*" : s.slice(0, 2) + "…";
}

const clientsSnap = await db.collection("clients").get();
const clients = clientsSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
const worked = queue.commentWorkedPhones(clients, COMMENT_SINCE);

console.log(
  JSON.stringify(
    {
      phase: "scan",
      dryRun,
      commentSince: COMMENT_SINCE,
      clientsScanned: clients.length,
      phonesWithCallLog: worked.size,
    },
    null,
    2
  )
);

/** phone → open callTasks */
const openByPhone = new Map();
for (const status of queue.CALL_OPEN_STATUSES) {
  const snap = await db.collection("callTasks").where("status", "==", status).get();
  snap.docs.forEach((d) => {
    const data = d.data() || {};
    const phone = queue.digitsPhone(data.phoneDigits || data.clientPhone);
    if (!phone || !worked.has(phone)) return;
    if (!openByPhone.has(phone)) openByPhone.set(phone, []);
    openByPhone.get(phone).push({ id: d.id, ref: d.ref, ...data });
  });
}

/** Also close today's pending that match comment logs (same as open scan above). */
const updates = [];
const statusCounts = {};
const deadClientIds = new Set();

for (const [phone, hit] of worked) {
  const tasks = openByPhone.get(phone) || [];
  if (!tasks.length) continue;
  const resultStatus =
    hit.status && queue.CALL_CLOSED_STATUSES.has(hit.status)
      ? hit.status
      : hit.status === "taken_over"
        ? "callback"
        : "no_answer";

  for (const t of tasks) {
    const taskDate = String(t.planDate || "");
    // Канон: штамп ≥ 2026-12-02 = уже отработан → закрыть любой open (вкл. сегодняшний pending)
    updates.push({
      id: t.id,
      phone,
      name: t.clientName || "",
      fromStatus: t.status || "pending",
      toStatus: resultStatus,
      planDate: taskDate,
      commentDate: hit.date,
      clientId: t.clientId || null,
    });
    statusCounts[resultStatus] = (statusCounts[resultStatus] || 0) + 1;
    if (resultStatus === "dead" && (t.clientId || null)) {
      deadClientIds.add(String(t.clientId));
    }
  }
}

console.log(
  JSON.stringify(
    {
      phase: "plan",
      openTasksToClose: updates.length,
      byResultStatus: statusCounts,
      sample: updates.slice(0, 8).map((u) => ({
        name: maskName(u.name),
        phone: maskPhone(u.phone),
        from: u.fromStatus,
        to: u.toStatus,
        planDate: u.planDate,
        commentDate: u.commentDate,
      })),
    },
    null,
    2
  )
);

if (dryRun) {
  console.log(JSON.stringify({ ok: true, dryRun: true, wrote: 0 }));
  process.exit(0);
}

const ts = admin.firestore.FieldValue.serverTimestamp();
const CHUNK = 400;
let wrote = 0;

for (let i = 0; i < updates.length; i += CHUNK) {
  const chunk = updates.slice(i, i + CHUNK);
  const batch = db.batch();
  for (const u of chunk) {
    batch.set(
      db.collection("callTasks").doc(u.id),
      {
        status: u.toStatus,
        resultNote: `synced from clients.comments [обзвон ${u.commentDate}]`,
        closedFromCommentsAt: ts,
        closedFromCommentsStatus: u.toStatus,
        updatedAt: ts,
      },
      { merge: true }
    );
    wrote += 1;
  }
  await batch.commit();
}

// phoneDead на clients при dead (осторожный batch)
const deadIds = Array.from(deadClientIds);
for (let i = 0; i < deadIds.length; i += CHUNK) {
  const chunk = deadIds.slice(i, i + CHUNK);
  const batch = db.batch();
  for (const id of chunk) {
    batch.set(
      db.collection("clients").doc(id),
      { phoneDead: true, updatedAt: ts },
      { merge: true }
    );
  }
  if (chunk.length) await batch.commit();
}

console.log(
  JSON.stringify(
    {
      ok: true,
      dryRun: false,
      wrote,
      deadClientsFlagged: deadIds.length,
    },
    null,
    2
  )
);
