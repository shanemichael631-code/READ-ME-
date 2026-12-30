#!/usr/bin/env node
/*
 * build-jobber-data.js — turn raw Jobber exports into the report's data shape (same as data.js).
 *
 *   node tools/build-jobber-data.js <rawDir> <out.js> [--through YYYY-MM-DD] [--asof YYYY-MM-DD] [--settings tech-settings.json] [--check]
 *
 * --through is the last day of data (usually yesterday). The 8 report weeks end on the last full
 * Mon–Sun week on or before it, and the days after that week become "this week so far".
 * --asof (a Monday) overrides the week anchor directly.
 * --settings is the owner's own notes per tech (kept outside the repo: they're staff schedules), keyed by
 * the tech's Jobber name: {"techs": {"Jane Doe": {"partTime": true, "note": "until 2 PM", "group": "Service tech"}}}.
 * partTime = shown but never compared with full-time techs; group overrides the installer/service-tech rule.
 *
 * <rawDir> holds compact JSONL pulled from Jobber (one record per line):
 *   jobs-created-*.jsonl     jobs booked in the 8-week window   {id,n,t,c,d,s,ty,v,cid,cn}
 *   jobs-completed-*.jsonl   jobs completed from 5 weeks before  {same}
 *   techjobs-*.jsonl         completed jobs per tech (search_jobs visitsAssignedToUserId) {id,n,tech}
 *   visits-*.jsonl           visits: job id, assignees, completedBy, leak notes {id,j,d,by,un,t,ins}
 *   invoices-*.jsonl         invoices not paid same day + all unpaid {id,n,s,i,u,v,p,b,cid,cn}
 *                            ({id,n,s:"deleted"} marks one Jobber no longer has)
 *   quotes.jsonl             quotes created in the window       {id,n,t,s,c,sent,view,appr,u,v,cid,cn}
 *
 * Business rules (job title codes, systems, leak causes, test jobs) follow Nova Filters' weekly
 * totals playbook. Real customer data stays out of git: write <out.js> outside the repo.
 */
"use strict";
const fs = require("fs");
const path = require("path");

const args = process.argv.slice(2);
const RAW = args[0];
const OUT = args[1];
function argOf(name) { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; }
const THROUGH = argOf("--through");
const CHECK = args.includes("--check");
const SETTINGS = argOf("--settings") ? JSON.parse(require("fs").readFileSync(argOf("--settings"), "utf8")) : {};
if (!RAW || !OUT) { console.error("usage: build-jobber-data.js <rawDir> <out.js> [--through YYYY-MM-DD] [--asof YYYY-MM-DD] [--check]"); process.exit(1); }

const WEEKS = 8;
const CALLBACK_WINDOW_DAYS = 30;

// ---------- dates (America/New_York) ----------
function nthSunday(year, month, n) { // month 0-based
  const first = new Date(Date.UTC(year, month, 1));
  const firstSun = 1 + ((7 - first.getUTCDay()) % 7);
  return firstSun + 7 * (n - 1);
}
function etOffsetHours(utc) { // -4 during DST (2nd Sun Mar 2am .. 1st Sun Nov 2am local), else -5
  const y = utc.getUTCFullYear();
  const start = Date.UTC(y, 2, nthSunday(y, 2, 2), 7); // 2am EST = 07:00Z
  const end = Date.UTC(y, 10, nthSunday(y, 10, 1), 6); // 2am EDT = 06:00Z
  return utc.getTime() >= start && utc.getTime() < end ? -4 : -5;
}
function etDate(ts) { // ISO timestamp (any offset) -> "YYYY-MM-DD" in Eastern time
  if (!ts) return null;
  const u = new Date(ts);
  if (isNaN(u)) return null;
  return new Date(u.getTime() + etOffsetHours(u) * 3600e3).toISOString().slice(0, 10);
}
function addDays(s, n) { return new Date(Date.parse(s + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10); }
function daysBetween(a, b) { return Math.round((Date.parse(b) - Date.parse(a)) / 864e5); }
function dow(s) { return (new Date(s + "T00:00:00Z").getUTCDay() + 6) % 7; } // 0 = Monday

// Week anchor: the Monday after the last full Mon–Sun week of data.
const ASOF = argOf("--asof") || (THROUGH ? addDays(addDays(THROUGH, 1), -dow(addDays(THROUGH, 1))) : "2026-10-05");
const TODAY = THROUGH ? addDays(THROUGH, 1) : ASOF; // the morning the report is read
const DATA_END = THROUGH && THROUGH >= ASOF ? THROUGH : addDays(ASOF, -1); // last day of data

// ---------- load ----------
function readJsonl(file) {
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l, i) => {
    try { return JSON.parse(l); } catch (e) { throw new Error(file + ":" + (i + 1) + " bad JSON: " + l.slice(0, 120)); }
  });
}
function loadAll(prefix) {
  const files = fs.readdirSync(RAW).filter((f) => f.startsWith(prefix) && f.endsWith(".jsonl") && !f.endsWith(".pages.jsonl")).sort();
  const map = new Map();
  files.forEach((f) => readJsonl(path.join(RAW, f)).forEach((r) => map.set(r.id, Object.assign(map.get(r.id) || {}, r))));
  return { rows: [...map.values()], files };
}

const jobsAll = loadAll("jobs-");
const visitsAll = loadAll("visits-");
const invAll = loadAll("invoices-");
const techRows = fs.readdirSync(RAW).filter((f) => f.startsWith("techjobs-") && f.endsWith(".jsonl")).flatMap((f) => readJsonl(path.join(RAW, f)));
const quotesAll = fs.existsSync(path.join(RAW, "quotes.jsonl")) ? readJsonl(path.join(RAW, "quotes.jsonl")) : [];

// ---------- names (privacy: first name + last initial) ----------
// "Gary Brumbaugh RF" -> "Gary B.", "Allen & Donna Aitken 5W" -> "Allen & Donna A.",
// "Barb Snell / Marvin Bell" -> "Barb S. / Marvin B.". Office tags in the client name (3W, 5W, RF, JR,
// Mr., single letters, "(UNINSTALLED)") are skipped so a surname never shows in full, and middle names
// are dropped: each person is a first name plus their last name's initial.
const NAME_TAG = (t) => !/[A-Za-z]/.test(t) || /\d/.test(t) || /^[A-Za-z]\.?$/.test(t) || /^(RF|WRF|JR|SR|II|III|IV|MR|MRS|MS|DR)\.?$/i.test(t);
const JOINER = (t) => /^[&\/+]$/.test(t);
function shortName(full) {
  const n = String(full || "").replace(/\([^)]*\)/g, " ").replace(/\s*([&\/+])\s*/g, " $1 ").replace(/\s+/g, " ").trim();
  if (!n) return "Unknown";
  const parts = n.split(" ").map((t) => (/^and$/i.test(t) ? "&" : t)).filter((t) => JOINER(t) || !NAME_TAG(t));
  if (!parts.some((t) => !JOINER(t))) return n.split(" ")[0];
  const normalCase = parts.some((t) => /[a-z]/.test(t));
  while (normalCase && parts.length > 2 && /^[A-Z]{2,4}$/.test(parts[parts.length - 1])) parts.pop(); // "Smith CPM"
  const people = [[]];
  parts.forEach((t) => { if (!JOINER(t)) people[people.length - 1].push(t); else if (people[people.length - 1].length) people.push([t]); });
  return people.filter((p) => p.some((t) => !JOINER(t))).map((p) => {
    const words = p.filter((t) => !JOINER(t)), join = JOINER(p[0]) ? p[0] + " " : "";
    if (words.length === 1) return join + words[0];
    const initial = words[words.length - 1].replace(/[^A-Za-z]/g, "").charAt(0).toUpperCase();
    return join + words[0] + " " + initial + ".";
  }).join(" ");
}

const cents = (v) => Math.round((Number(v) || 0) * 100);
const sumDollars = (list) => list.reduce((n, j) => n + cents(j.total), 0) / 100; // exact to the cent

// ---------- test / internal jobs ----------
const INTERNAL_CLIENTS = [/zztest/i, /^test\b/i, /^shane novak$/i, /^brad novak$/i, /^jobber account holder$/i]; // the last is Jobber's own account record: $0 placeholder jobs
function isTest(j) {
  const t = j.t || "", cn = (j.cn || "").trim();
  const noMoney = !(Number(j.v) > 0); // "SALT DROP OFF", "DROP OFF CANISTER" and a paid job for a client named Alex are real sales
  if (/\btest\b/i.test(t.replace(/water\s*test/ig, ""))) return "title"; // "WATER TEST" is real work
  if (/drop\s*off/i.test(t) && noMoney) return "title";
  if (INTERNAL_CLIENTS.some((re) => re.test(cn))) return "internal client";
  if (/^alex$/i.test(cn) && noMoney) return "Alex test client";
  return null;
}

// ---------- job title codes ----------
const FC_TOKEN = /(^|[^A-Z])FC([^A-Z]|$)/;
function isInstall(T) {
  if (/CONSULT|SERVICE/.test(T) || /^(ADD )?(WHF|SOFTY|SOFTENER) (BYPASS|BP)\b/.test(T)) return false; // "ADD WHF BP & PR" = bypass work
  if (/^(ADD |OUTSIDE MOUNT )?WHF\b/.test(T)) return true; // "WHF ...", "ADD WHF & BYPASS", "OUTSIDE MOUNT WHF SOFTENER"
  // "SOFTENER SODIUM CHLORIDE" is a sale; "SOFTENER HEAD O RING REPLACEMENT" is a repair.
  if (/^SOFTENER\b/.test(T)) return !/REPLACE|REPAIR|O ?-?RING|\bHEAD\b|REPROGRAM|REINSTALL|UNINSTALL|INSPECT|CHECK|BOTTLE SWAP|SALT D\/O|NO WATER|BYPASS|MOVE|CLEAN/.test(T);
  return /(^|& )ADD (SOFTY|SOFTENER|RO|UV)\b|WHF & SOFTY & RO|SOFTY BOTH SALTS/.test(T); // also "FC & ADD SOFTENER ..."
}
const SERVICE = /LOW (WATER )?PRESSURE|\b(RE)?MOVE\b|REMOUNT|\bREDO\b|SOFTY SERVICE|CHECK SOFTY|CHECK SYSTEM|CHECK WHF|CHECK GAUGE|INSPECT|GAUGE|BOTTLE SWAP|\bPR\b|PRESSURE REGULATOR|(WHF|SOFTY|SOFTENER) BYPASS|CONSULT|RO SERVICE|WHF SERVICE|PR SERVICE|SALT D\/O|REINSTALL|UNINSTALL|REPROGRAM|REPLACE|NO WATER|PRESSURE PROBLEM/;
function bucketOf(title) {
  const T = (title || "").toUpperCase().replace(/\s+/g, " ").trim();
  if (/LEAK|CANITER|SALT BUCKET OVERFLOW/.test(T)) return "Leak"; // incl. "PUP CANISTER LEAK" (office handles it)
  if (/\bF?PUP\b/.test(T)) return "Parts pickup"; // PUP / FPUP = customer parts pickup
  if (/UPGRADE/.test(T)) return "Upgrade";
  if (isInstall(T)) return "New install";
  if (/^(CTS )?FC\b|^ROCH\b|^FILTER CHANGE\b/.test(T)) return "Filter change"; // FC, FC OL#, CTS FC, ROCH FC, FC SALT D/O
  if (SERVICE.test(T)) return "Service/other"; // an "& FC" on these counts as a bundled FC
  if (FC_TOKEN.test(T)) return "Filter change";
  return "Other";
}
function bundledFC(title, bucket) {
  const T = (title || "").toUpperCase();
  return bucket !== "Filter change" && FC_TOKEN.test(T) && !/AFTER FC/.test(T);
}
function systemsOf(title) { // only meaningful for new installs
  const T = (title || "").toUpperCase();
  // On "ADD RO ... & WHF PR" the WHF part is only a regulator or bypass at the filter, not a new filter.
  const noBypass = T.replace(/^ADD (SOFTY|SOFTENER|RO|UV)\b.*/.test(T) ? /WHF (BYPASS|BP|PR)\b/g : /WHF (BYPASS|BP)\b/g, "");
  const newOnly = T.replace(/\b(TO|WITH|ON) (THE )?(CURRENT|EXISTING) (SOFTY|SOFTENER)\b/g, ""); // "ADD WHF TO CURRENT SOFTY"
  return {
    WHF: /\bWHF\b/.test(noBypass) ? 1 : 0,
    Softener: /SOFTENER|SOFTY/.test(newOnly) ? 1 : 0,
    RO: /(^|[^A-Z])RO([^A-Z]|$)/.test(T) ? 1 : 0,
    UV: /\bUV\b/.test(T) ? 1 : 0,
  };
}

// Systems sold on a booked job: a new install's systems, plus anything added on an upgrade
// ("UPGRADE WHF 3W & ADD SOFTENER" sells a softener).
function systemsBooked(j) {
  if (j.bucket === "New install") return systemsOf(j.title);
  const add = j.bucket === "Upgrade" && /& (ADD (SOFTY|SOFTENER|RO|UV)\b.*)$/.exec((j.title || "").toUpperCase());
  return add ? systemsOf(add[1]) : { WHF: 0, Softener: 0, RO: 0, UV: 0 };
}

// ---------- leak causes (from the visit notes, then the title) ----------
const CAUSES = ["Canister", "O-ring / not tightened", "Softener / salt overflow", "Gauge", "Pressure regulator", "RO", "Cause not noted"];
function causeOf(title, notes) {
  const T = (title || "").toUpperCase();
  const n = (notes || "").toLowerCase();
  if (/SALT BUCKET OVERFLOW|OVERFLOW/.test(T)) return "Softener / salt overflow";
  if (/O ?-?RING/.test(T)) return "O-ring / not tightened";
  if (/CANIT|CANITER|CANISTER/.test(T)) return "Canister";
  if (/crack|pinhole|pin hole|split|canister|canaster|cannister|housing|sump/.test(n)) return "Canister";
  if (/o-?ring|oring|o ring|not tight|loose|tighten|cross ?thread/.test(n)) return "O-ring / not tightened";
  if (/overflow|salt|brine|softener|softy/.test(n)) return "Softener / salt overflow";
  if (/gauge|gage/.test(n)) return "Gauge";
  if (/regulator|\bprv?\b|pressure reducing/.test(n)) return "Pressure regulator";
  if (/\bro\b|reverse osmosis|tank/.test(n)) return "RO";
  return "Cause not noted";
}

// ---------- weeks ----------
const lastMonday = addDays(ASOF, -7);
const weekStarts = Array.from({ length: WEEKS }, (_, i) => addDays(lastMonday, -7 * (WEEKS - 1 - i)));
const windowStart = weekStarts[0], windowEnd = addDays(lastMonday, 6);
function weekIndex(date) {
  if (!date || date < windowStart || date > windowEnd) return -1;
  return Math.floor(daysBetween(windowStart, date) / 7);
}

// ---------- jobs ----------
const dropped = [];
const jobs = [];
// Old records closed out in a clean-up (booked over a year before they were marked complete, $0) are
// paperwork, not that week's work: they'd pad "jobs done" without any revenue.
function isOldCloseout(j) {
  return j.d && j.c && !(Number(j.v) > 0) && daysBetween(etDate(j.c), etDate(j.d)) > 365;
}
jobsAll.rows.forEach((j) => {
  const why = isTest(j) || (isOldCloseout(j) ? "old job closed out" : null);
  if (why) { dropped.push({ n: j.n, t: j.t, cn: j.cn, why }); return; }
  const bucket = bucketOf(j.t);
  jobs.push({
    id: j.id, n: j.n, title: j.t, bucket,
    created: etDate(j.c), completed: etDate(j.d), createdAt: j.c || null, completedAt: j.d || null,
    total: cents(j.v) / 100, // keep cents: rounding each job up to the dollar overstated weekly revenue by $20-60
    cid: j.cid, customer: shortName(j.cn),
  });
});
const jobById = new Map(jobs.map((j) => [j.id, j]));

// ---------- visits -> who did each job ----------
const visitsByJob = new Map();
visitsAll.rows.forEach((v) => { if (!visitsByJob.has(v.j)) visitsByJob.set(v.j, []); visitsByJob.get(v.j).push(v); });
// Who did the work: the tech(s) whose visits are on the job; when two are, the one the latest visit
// lists first; with no assignee at all, whoever marked the visit complete.
function crewOf(jobId) {
  const vs = (visitsByJob.get(jobId) || []).filter((v) => v.d && ((v.un && v.un.length) || v.by)).sort((a, b) => (a.d < b.d ? 1 : -1));
  const fromVisit = vs.length ? (vs[0].un && vs[0].un.length ? vs[0].un : [vs[0].by]).map((n) => n.trim()) : [];
  const all = techsByJob.has(jobId) ? [...techsByJob.get(jobId)].sort() : [];
  const listed = all.filter((n) => FIELD.has(n)).length ? all.filter((n) => FIELD.has(n)) : all; // a field tech beats the owner/office
  if (listed.length) return listed.slice().sort((a, b) => (fromVisit.indexOf(b) >= 0) - (fromVisit.indexOf(a) >= 0));
  return fromVisit;
}
function notesOf(jobId) {
  return (visitsByJob.get(jobId) || []).map((v) => v.ins || "").filter(Boolean).join(" | ");
}

// Field techs = everyone we pulled a per-tech job list for (plus a deleted account that still
// shows as "completed by" on old visits). Anyone else who closes visits is office staff.
const NOT_FIELD = new Set(["Shane"]); // owner: assigned to counter pickups, not a route
const FIELD = new Set(techRows.map((r) => r.tech.trim()).filter((n) => !NOT_FIELD.has(n)));
FIELD.add("Deleted User");
const techsByJob = new Map();
techRows.forEach((r) => { const k = r.id; if (!techsByJob.has(k)) techsByJob.set(k, new Set()); techsByJob.get(k).add(r.tech.trim()); });
const OFFICE = new Set();
function displayName(full) { return full === "Deleted User" ? "Former tech (account deleted)" : shortName(full); }

// Completed work in the report (parts pickups are counter sales, not field jobs).
const done = jobs.filter((j) => j.completed && j.bucket !== "Parts pickup");
const techKey = (name) => "t-" + name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const techMeta = new Map(); // id -> {id, name, full, revenue8, installRevenue8}
function techFor(job) {
  const crew = crewOf(job.id);
  const lead = crew[0];
  if (!lead) return "unassigned";
  if (!FIELD.has(lead)) { OFFICE.add(lead); return "office"; }
  const id = techKey(lead);
  if (!techMeta.has(id)) techMeta.set(id, { id, full: lead, name: displayName(lead), revenue8: 0, installRevenue8: 0, jobs8: 0 });
  return id;
}
done.forEach((j) => { j.techId = techFor(j); });

const inWindowDone = done.filter((j) => weekIndex(j.completed) >= 0);
inWindowDone.forEach((j) => {
  const m = techMeta.get(j.techId);
  if (!m) return;
  m.revenue8 += j.total; m.jobs8 += 1;
  if (j.bucket === "New install" || j.bucket === "Upgrade") m.installRevenue8 += j.total;
});

const techs = [...techMeta.values()].filter((m) => m.jobs8 > 0).sort((a, b) => b.revenue8 - a.revenue8).map((m) => {
  const installer = m.revenue8 > 0 && m.installRevenue8 / m.revenue8 >= 0.5;
  const set = (SETTINGS.techs || {})[m.full] || {};
  const group = set.group || (installer ? "Installer" : "Service tech");
  const t = { id: m.id, name: m.name, role: group, group };
  if (set.partTime) t.partTime = true;
  if (set.note) t.note = String(set.note);
  return t;
});
Object.keys(SETTINGS.techs || {}).forEach((n) => { if (![...techMeta.values()].some((m) => m.full === n)) console.warn("settings: no tech named", JSON.stringify(n), "in the data"); });
if (inWindowDone.some((j) => j.techId === "office")) techs.push({ id: "office", name: "Office", role: "Closed out by the office", field: false });
if (inWindowDone.some((j) => j.techId === "unassigned")) techs.push({ id: "unassigned", name: "No tech on record", role: "No visit found in Jobber", field: false });

// ---------- callbacks: leak calls traced to our own recent work ----------
const leakJobs = jobs.filter((j) => j.bucket === "Leak" && weekIndex(j.created) >= 0);
const priorByClient = new Map();
done.forEach((j) => { if (!priorByClient.has(j.cid)) priorByClient.set(j.cid, []); priorByClient.get(j.cid).push(j); });
const callbacks = [];
// The visit before a leak call is the latest field-tech job finished before the call was booked (by
// time of day, not just date). A repeat leak after a leak call that was itself a callback is the same
// problem coming back: it's traced to that first job ("LEAK ON NEW INSTALL" twice is still the install).
const ts = (s) => Date.parse(s);
leakJobs.slice().sort((a, b) => ts(a.createdAt) - ts(b.createdAt)).forEach((lj) => {
  lj.cause = causeOf(lj.title, notesOf(lj.id));
  const prior = (priorByClient.get(lj.cid) || [])
    .filter((p) => p.id !== lj.id && p.completedAt && ts(p.completedAt) <= ts(lj.createdAt) && daysBetween(p.completed, lj.created) <= CALLBACK_WINDOW_DAYS &&
      p.techId !== "unassigned" && p.techId !== "office")
    .sort((a, b) => ts(b.completedAt) - ts(a.completedAt))[0];
  lj.prior = prior || null;
  if (!prior) return;
  const root = prior.bucket === "Leak" && prior.callbackRoot ? prior.callbackRoot : prior;
  lj.callbackRoot = root;
  const cb = {
    date: lj.created, techId: root.techId, customer: lj.customer, issue: lj.cause,
    jobNumber: lj.n, after: (root !== prior ? "repeat leak; first after " : "") + root.bucket.toLowerCase() + " on " + root.completed + " (job #" + root.n + ")", afterBucket: root.bucket,
  };
  if (root !== prior) cb.repeat = true;
  callbacks.push(cb);
});
callbacks.sort((a, b) => (a.date < b.date ? -1 : 1));

// ---------- holidays (so a short week reads as a holiday, not a slump) ----------
function nthWeekday(y, m, wd, n) { // n-th weekday (0 = Monday) of month m (1-12); n = -1 for the last
  if (n > 0) { const first = y + "-" + String(m).padStart(2, "0") + "-01"; return addDays(first, ((wd - dow(first) + 7) % 7) + 7 * (n - 1)); }
  const last = addDays((m === 12 ? y + 1 : y) + "-" + String(m === 12 ? 1 : m + 1).padStart(2, "0") + "-01", -1);
  return addDays(last, -((dow(last) - wd + 7) % 7));
}
function holidayIn(ws) {
  const we = addDays(ws, 6), names = [];
  [+ws.slice(0, 4), +we.slice(0, 4)].filter((y, i, a) => a.indexOf(y) === i).forEach((y) => {
    [["New Year's", y + "-01-01"], ["Memorial Day", nthWeekday(y, 5, 0, -1)], ["July 4th", y + "-07-04"], ["Labor Day", nthWeekday(y, 9, 0, 1)],
      ["Thanksgiving", nthWeekday(y, 11, 3, 4)], ["Christmas", y + "-12-25"]].forEach(([n, d]) => { if (d >= ws && d <= we) names.push(n); });
  });
  return names.join(" & ") || null;
}

// ---------- weeks ----------
const weeks = weekStarts.map((ws, i) => {
  const wDone = inWindowDone.filter((j) => weekIndex(j.completed) === i);
  const booked = jobs.filter((j) => weekIndex(j.created) === i);
  const daily = [0, 0, 0, 0, 0, 0, 0];
  wDone.forEach((j) => { daily[dow(j.completed)] += cents(j.total); });
  const byTech = new Map();
  wDone.forEach((j) => {
    const s = byTech.get(j.techId) || { techId: j.techId, jobs: 0, revenue: 0, addOns: 0, dates: new Set() };
    s.jobs += 1; s.revenue += cents(j.total); s.dates.add(j.completed);
    if (j.bucket === "New install" || j.bucket === "Upgrade") s.addOns += 1;
    byTech.set(j.techId, s);
  });
  const bookedBy = {};
  booked.forEach((j) => { bookedBy[j.bucket] = (bookedBy[j.bucket] || 0) + 1; });
  const sys = { WHF: 0, Softener: 0, RO: 0, UV: 0 };
  booked.forEach((j) => { const s = systemsBooked(j); Object.keys(sys).forEach((k) => { sys[k] += s[k]; }); });
  Object.keys(sys).forEach((k) => { if (!sys[k]) delete sys[k]; });
  const leaks = booked.filter((j) => j.bucket === "Leak");
  const causes = {};
  leaks.forEach((j) => { causes[j.cause] = (causes[j.cause] || 0) + 1; });
  const holiday = holidayIn(ws);
  return {
    weekStart: ws,
    ...(holiday ? { holiday } : {}),
    revenue: sumDollars(wDone),
    jobsCompleted: wDone.length,
    dailyRevenue: daily.map((c) => c / 100),
    techStats: [...byTech.values()].map(({ dates, ...s }) => Object.assign(s, { revenue: s.revenue / 100, days: dates.size })), // days = days with a completed job
    metrics: {
      booked: booked.length,
      systems: Object.values(sys).reduce((a, b) => a + b, 0),
      leakCalls: leaks.length,
      fcsBooked: (bookedBy["Filter change"] || 0) + booked.filter((j) => bundledFC(j.title, j.bucket)).length,
    },
    breakdown: { booked: bookedBy, systems: sys, callbacks: causes },
  };
});

// ---------- this week so far (the days after the last full week) ----------
// Compared with the same weekdays of earlier weeks, so a 4-day week is never measured against a 7-day one.
function spanStats(from, to) {
  const inSpan = (d) => !!d && d >= from && d <= to;
  const wDone = done.filter((j) => inSpan(j.completed));
  const booked = jobs.filter((j) => inSpan(j.created));
  const systems = booked.reduce((n, j) => { const x = systemsBooked(j); return n + x.WHF + x.Softener + x.RO + x.UV; }, 0);
  return {
    revenue: sumDollars(wDone),
    jobs: wDone.length,
    booked: booked.length,
    systems,
    leakCalls: booked.filter((j) => j.bucket === "Leak").length,
    fcsBooked: booked.filter((j) => j.bucket === "Filter change").length + booked.filter((j) => bundledFC(j.title, j.bucket)).length,
  };
}
let weekToDate = null;
if (DATA_END >= ASOF) {
  const days = daysBetween(ASOF, DATA_END) + 1;
  const back = (k) => spanStats(addDays(ASOF, -7 * k), addDays(DATA_END, -7 * k));
  const prior = [1, 2, 3, 4].map(back);
  const avg4 = {};
  Object.keys(prior[0]).forEach((k) => { avg4[k] = Math.round((prior.reduce((n, x) => n + x[k], 0) / prior.length) * 10) / 10; });
  const wDone = done.filter((j) => j.completed >= ASOF && j.completed <= DATA_END);
  const byTech = new Map();
  wDone.forEach((j) => {
    const t = byTech.get(j.techId) || { techId: j.techId, jobs: 0, revenue: 0 };
    t.jobs += 1; t.revenue += cents(j.total);
    byTech.set(j.techId, t);
  });
  weekToDate = {
    start: ASOF, through: DATA_END, days,
    now: spanStats(ASOF, DATA_END), lastWeek: prior[0], avg4,
    techs: [...byTech.values()].map((t) => Object.assign(t, { revenue: t.revenue / 100 })).sort((a, b) => b.revenue - a.revenue),
    daily: Array.from({ length: days }, (_, i) => wDone.filter((j) => j.completed === addDays(ASOF, i)).reduce((n, j) => n + cents(j.total), 0) / 100),
  };
}

// ---------- quotes ----------
// The report counts sales opportunities, not quote records:
//  - Options sent as separate quotes to one customer within OPTION_DAYS are alternatives: they count
//    once, won if any option was approved, and worth the largest option while still open.
//  - A customer who booked an install or upgrade within BOUGHT_DAYS of the quote bought, even when the
//    quote itself was never converted in Jobber (it then drops off the open-quote call list). So did one
//    whose install was already booked and still to do when the quote went out, for about the same amount.
//  - A quote the customer approved is won even if it was archived afterwards (but not within the hour).
//  - A quote that lost to a newer quote the same customer then accepted was replaced, not lost.
//  - Jobber keeps only the latest send. A quote re-sent more than RESEND_DAYS after it was made (the office
//    re-sends old quotes in batches) is dated the day it was made, or the day it was first opened.
const OPTION_DAYS = 3, BOUGHT_DAYS = 60, RESEND_DAYS = 3;
const quoteRecs = quotesAll.map((q) => {
  const st = q.s;
  let status = st === "approved" || st === "converted" ? "won" : st === "archived" ? "lost" : st === "awaiting_response" || st === "changes_requested" ? "open" : null;
  if (!status || !q.sent) return null;
  // Approved, then archived later (job made by hand). Archived within the hour is an undo, not a sale.
  if (status === "lost" && q.appr && Date.parse(q.u) - Date.parse(q.appr) > 3600e3) status = "won";
  let sentAt = q.view && q.view < q.sent ? q.view : q.sent;
  if (q.c && q.c < sentAt && daysBetween(etDate(q.c), etDate(sentAt)) > RESEND_DAYS) sentAt = q.c;
  return {
    n: q.n, cid: q.cid, cn: q.cn, title: String(q.t || "Quote").trim(), amount: Math.round(Number(q.v) || 0),
    sentDate: etDate(sentAt), status,
    decidedDate: status === "won" ? etDate(q.appr || q.u) : status === "lost" ? etDate(q.u) : null,
    viewedDate: etDate(q.view),
  };
}).filter(Boolean).filter((q) => q.sentDate <= DATA_END).sort((a, b) => (a.sentDate < b.sentDate ? -1 : a.sentDate > b.sentDate ? 1 : a.n - b.n));
const oppGroups = [], lastGroup = new Map();
quoteRecs.forEach((q) => {
  const g = q.cid && lastGroup.get(q.cid);
  if (g && daysBetween(g[0].sentDate, q.sentDate) <= OPTION_DAYS) g.push(q);
  else { const ng = [q]; oppGroups.push(ng); if (q.cid) lastGroup.set(q.cid, ng); }
});
const salesByClient = new Map();
jobs.filter((j) => (j.bucket === "New install" || j.bucket === "Upgrade") && j.cid && j.created && j.created <= DATA_END).forEach((j) => {
  // created on or before DATA_END; "completed" may be later or empty (still to do)
  if (!salesByClient.has(j.cid)) salesByClient.set(j.cid, []);
  salesByClient.get(j.cid).push(j);
});
const minOf = (a) => a.slice().sort()[0], maxOf = (a) => a.slice().sort().pop();
const opps = oppGroups.map((g) => {
  const won = g.filter((q) => q.status === "won"), open = g.filter((q) => q.status === "open");
  const top = g.slice().sort((a, b) => b.amount - a.amount)[0];
  const o = {
    id: "Q" + g[0].n, customer: shortName(g[0].cn), service: top.title + (g.length > 1 ? " · " + g.length + " options" : ""),
    amount: won.length ? won.reduce((n, q) => n + q.amount, 0) : top.amount,
    techId: null, sentDate: g[0].sentDate,
    status: won.length ? "won" : open.length ? "open" : "lost",
    decidedDate: won.length ? minOf(won.map((q) => q.decidedDate)) : open.length ? null : maxOf(g.map((q) => q.decidedDate)),
    viewedDate: g.map((q) => q.viewedDate).filter(Boolean).sort()[0] || null,
  };
  if (g.length > 1) o.options = g.length;
  return { o, g, cid: g[0].cid };
});
// Each booked install/upgrade explains at most one quote. Jobs that came from a quote Jobber already
// counts as won are taken first; then the latest quote before a booking gets it (a re-quote, not the
// original it replaced).
const usedSales = new Set();
const salesFor = (cid) => (cid && salesByClient.get(cid)) || [];
opps.filter((x) => x.o.status === "won").forEach((x) => {
  const j = salesFor(x.cid).find((s) => !usedSales.has(s.id) && s.created >= x.o.sentDate && s.created <= addDays(x.o.decidedDate, 3));
  if (j) usedSales.add(j.id);
});
const closestOf = (g, total) => g.slice().sort((a, b) => Math.abs(a.amount - total) - Math.abs(b.amount - total))[0];
const sameAmount = (g, total) => Math.abs(closestOf(g, total).amount - total) <= Math.max(50, 0.1 * total);
opps.filter((x) => x.o.status !== "won").sort((a, b) => (a.o.sentDate < b.o.sentDate ? 1 : -1)).forEach((x) => {
  const o = x.o;
  const free = salesFor(x.cid).filter((j) => !usedSales.has(j.id));
  const after = free.filter((j) => j.created >= o.sentDate && daysBetween(o.sentDate, j.created) <= BOUGHT_DAYS)
    .sort((a, b) => (a.created < b.created ? -1 : 1))[0];
  // An install booked before the quote and still to do when it went out: the quote is paperwork for it.
  const before = !after && free.filter((j) => j.created < o.sentDate && (!j.completed || j.completed >= o.sentDate) && sameAmount(x.g, j.total))
    .sort((a, b) => Math.abs(closestOf(x.g, a.total).amount - a.total) - Math.abs(closestOf(x.g, b.total).amount - b.total))[0];
  const sale = after || before;
  if (!sale) return;
  usedSales.add(sale.id);
  Object.assign(o, { status: "won", decidedDate: after ? sale.created : o.sentDate, amount: closestOf(x.g, sale.total).amount, boughtJob: sale.n, wasStatus: o.status });
});
// A lost quote followed by a newer quote the same customer accepted (within BOUGHT_DAYS) was replaced.
opps.filter((x) => x.o.status === "lost" && x.cid).forEach((x) => {
  const next = opps.find((y) => y !== x && y.cid === x.cid && y.o.status === "won" && y.o.sentDate > x.o.sentDate && daysBetween(x.o.sentDate, y.o.sentDate) <= BOUGHT_DAYS);
  if (next) Object.assign(x.o, { status: "replaced", replacedBy: next.o.id });
});
const quotes = opps.map((x) => x.o);

// Numbers behind the quote-handling steps (last 6 months of decided opportunities).
// Only quotes sent since the job data starts can be checked for a booked install, and a decision made
// after the report's last day doesn't count yet.
const jobDataFrom = jobs.map((j) => j.completed).filter(Boolean).sort()[0] || DATA_END;
const qFrom = [addDays(DATA_END, -182), jobDataFrom, quoteRecs.length ? quoteRecs[0].sentDate : DATA_END].sort().pop();
const decidedQ = quotes.filter((q) => q.sentDate >= qFrom && q.decidedDate && q.decidedDate <= DATA_END);
const rateOf = (list) => (list.length ? list.filter((q) => q.status === "won").length / list.length : null);
const pctS = (x) => Math.round(x * 100) + "%";
const opened = decidedQ.filter((q) => q.viewedDate), unopened = decidedQ.filter((q) => !q.viewedDate);
const optionSets = decidedQ.filter((q) => q.options), singles = decidedQ.filter((q) => !q.options);
const wonQ = decidedQ.filter((q) => q.status === "won");
const lateWins = wonQ.filter((q) => daysBetween(q.sentDate, q.decidedDate) > 14);
const recentLost = quotes.filter((q) => q.status === "lost" && q.decidedDate >= addDays(DATA_END, -90) && q.decidedDate <= DATA_END);
const lostDays = recentLost.map((q) => daysBetween(q.sentDate, q.decidedDate)).sort((a, b) => a - b);
const medianLost = lostDays.length ? lostDays[Math.floor(lostDays.length / 2)] : null;
const quoteStats = {
  decided: decidedQ.length, opened: opened.length, unopened: unopened.length, openedRate: rateOf(opened), unopenedRate: rateOf(unopened),
  optionSets: optionSets.length, optionWon: optionSets.filter((q) => q.status === "won").length, singleRate: rateOf(singles),
  wins: wonQ.length, lateWins: lateWins.length, recentLost: recentLost.length, medianLostDays: medianLost,
  bought: quotes.filter((q) => q.boughtJob && q.decidedDate <= DATA_END).length, from: qFrom,
};
const followupSteps = [];
if (medianLost !== null && recentLost.length >= 5 && medianLost < 30)
  followupSteps.push("Leave a quote open for 30 days unless the customer says no. Lost quotes in the last 90 days were archived after a median of " + medianLost + " days" +
    (lateWins.length ? ", but " + lateWins.length + " of your " + wonQ.length + " wins since " + ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][+qFrom.slice(5, 7) - 1] + " " + +qFrom.slice(8) + " came more than 2 weeks after the quote went out." : "."));
if (quoteStats.openedRate !== null && quoteStats.unopenedRate !== null && unopened.length >= 5 && quoteStats.openedRate - quoteStats.unopenedRate >= 0.1)
  followupSteps.push("Every morning, call anyone who hasn't opened their quote after 2 days: the text or email didn't reach them. Never-opened quotes closed " + pctS(quoteStats.unopenedRate) + " of the time vs " + pctS(quoteStats.openedRate) + " for opened ones.");
if (optionSets.length >= 4 && quoteStats.singleRate !== null && quoteStats.optionWon / optionSets.length < quoteStats.singleRate)
  followupSteps.push("Send choices as one quote with optional line items, not a separate quote per option. " + quoteStats.optionWon + " of " + optionSets.length + " option sets sent as separate quotes were won, vs " + pctS(quoteStats.singleRate) + " of single quotes.");
if (quoteStats.bought >= 2)
  followupSteps.push("When a quoted customer books by phone, convert their quote in Jobber instead of starting a new job. " + quoteStats.bought + " quotes stayed open or archived even though the customer booked the install.");
followupSteps.push("When you archive a quote, note why (price, timing, went elsewhere, no answer). Fix the top reason each month.");

// ---------- invoices (only ones that could be open at a week's end) ----------
// Balances more than a year old are old-system leftovers or write-offs, not this week's calls:
// they stay out of the weekly numbers and are listed once in the tile's note instead.
const STALE_DAYS = 365;
const staleCutoff = addDays(windowEnd, -STALE_DAYS);
const staleInvoices = [];
const invoices = invAll.rows.map((x) => {
  if (["bad_debt", "voided", "draft", "deleted"].includes(x.s)) return null; // "deleted": gone from Jobber since an earlier pull
  const issued = etDate(x.i);
  if (!issued || issued > DATA_END) return null;
  const paid = x.s === "paid" ? etDate(x.paidAt || x.u) : null; // paidAt when verified, else last update
  if (paid && paid <= issued) return null; // paid the day it was issued: never open at a week's end
  const amount = Math.round(x.s === "paid" ? Number(x.v) : Number(x.b) > 0 ? Number(x.b) : Number(x.v));
  if (amount <= 0) return null; // credits
  if (!paid && issued < staleCutoff) { staleInvoices.push({ n: x.n, issued, amount }); return null; }
  return { id: "INV-" + x.n, customer: shortName(x.cn), description: "Invoice #" + x.n, amount, issuedDate: issued, paidDate: paid };
}).filter(Boolean).sort((a, b) => (a.issuedDate < b.issuedDate ? -1 : 1));
const staleTotal = staleInvoices.reduce((s, x) => s + x.amount, 0);

// ---------- callback cost: the average filter-change ticket (the paid stop a free trip replaces) ----------
const fcDone = inWindowDone.filter((j) => j.bucket === "Filter change" && j.total > 0);
const avgFc = fcDone.length ? Math.round(fcDone.reduce((s, j) => s + j.total, 0) / fcDone.length) : 0;

const company = {
  id: "nova",
  name: "Nova Filters",
  trade: "Water Treatment",
  serviceArea: "Wildwood & The Villages, FL",
  sourceName: "Jobber",
  revenueBasis: "completed",
  quoteTracking: "viewed",
  closeRateBasis: "decided", // won ÷ (won + lost) over the last 4 weeks, by decision date
  callbackCostEstimate: avgFc,
  avgAddOnValue: 0,
  scorecard: ["revenue", "jobs", "avgTicket", "closeRate", "booked", "unpaid30", "callbacks", "systems"],
  features: { reviews: false, addOnCoaching: false, rampPlans: false },
  labels: {
    tile_jobs: "Jobs Done",
    addOns: "Installs", addOn: "install or upgrade", addOnPlural: "installs or upgrades", addOnRate: "of jobs were installs or upgrades",
    redoVisit: "free return visit", callback: "callback",
    callbackLeakDetail: "{n} within " + CALLBACK_WINDOW_DAYS + " days of our own visit × ~{cost} each. Each free trip back takes a paid route slot.",
    callbackCostNote: "A callback here is a leak call booked within " + CALLBACK_WINDOW_DAYS + " days of a completed Nova visit at the same customer, credited to the tech who did that visit. Each free trip back is valued at {cost}, your average filter-change ticket: the paid stop that slot could have been.",
    checklistTitle: "Add a leak check to every install and upgrade",
    checklistAfter: "an install or upgrade",
    savingsPhrase: "in free return trips you stop making", savingsShort: "in return trips avoided", savedWord: "avoided",
    followupTitle: "Work the quotes the automatic texts miss",
  },
  notes: {
    revenue: "Revenue = the total of jobs completed that week in Jobber (job totals include sales tax). Parts pickups at the counter are left out.",
    booked: "Counted by the day the job was booked in Jobber, done or not. Test and internal jobs are left out.",
    systems: "Systems on new installs booked that week (whole-house filter, softener, RO, UV). Bypasses, faucets, salt and upgrades don't count.",
    closeRate: "Quotes come from Jobber. Options sent as separate quotes within " + OPTION_DAYS + " days count as one. Won = approved or converted, or the customer booked an install or upgrade within " + BOUGHT_DAYS + " days of the quote (or already had it booked for about the same amount); lost = archived. A quote replaced by a newer one the customer accepted isn't counted as lost. Jobber only keeps the latest send, so a quote re-sent in a later batch counts from the day it was made.",
    unpaid30: "Open balances on Jobber invoices 30 to 365 days old." + (staleInvoices.length
      ? " Left out: " + staleInvoices.length + " balances more than a year old (" + "$" + staleTotal.toLocaleString("en-US") + ", oldest from " + staleInvoices.map((x) => x.issued).sort()[0].slice(0, 4) + "). Write them off or close them in Jobber so they stop showing as owed."
      : ""),
  },
  playbook: {
    followupSteps,
    checklistFrom: ["New install", "Upgrade"],
    checklistSteps: [
      "Before leaving every install or upgrade: pressurize, wait 5 minutes, and dry-check every fitting, canister, the bypass and the softener head with a paper towel. Take a photo in Jobber.",
      "Lube and seat each O-ring and tighten each canister the way the housing maker specifies. The lead installer signs off in Jobber before the job can close.",
      "Text the customer the next day to ask about drips, so a small leak is a quick stop instead of a callback.",
      "Tag every leak call with its cause (canister, O-ring, salt overflow, gauge, regulator) and go over the week's callbacks at the Monday huddle.",
    ],
    coachSteps: [
      "Pull {first}'s callback list and look for a pattern: canisters, O-rings, or one kind of system.",
      "Ride a full route with {first} and watch every closeout: O-rings, tightening, and the 2-minute dry check.",
      "Cap {first}'s daily stops at the {peer} until the callbacks drop.",
      "Call every callback customer personally within 24 hours.",
    ],
  },
  weekToDate,
  techs,
  weeks,
  quotes,
  invoices,
  callbacks,
  reviews: [],
};

const data = {
  meta: { asOf: ASOF, through: DATA_END, today: TODAY, source: "jobber", note: "Real Nova Filters data from Jobber. Customer names shortened to first name + last initial." },
  companies: [company],
};

// ---------- output ----------
function line(o) { return JSON.stringify(o); }
const LISTS = ["techs", "weeks", "quotes", "invoices", "callbacks", "reviews"]; // one record per line
const body =
  "/* Monday Owner Report data for Nova Filters, built from Jobber by tools/build-jobber-data.js.\n" +
  " * PRIVATE: real customer data. Do not commit or publish publicly. */\n" +
  "window.REPORT_DATA = {\n meta: " + line(data.meta) + ",\n companies: [{\n" +
  Object.keys(company).filter((k) => !LISTS.includes(k)).map((k) => "  " + k + ": " + line(company[k])).join(",\n") + ",\n" +
  LISTS.map((k) => "  " + k + ": [" + (company[k].length ? "\n" + company[k].map((x) => "   " + line(x)).join(",\n") + "\n  " : "") + "]").join(",\n") +
  "\n }],\n};\n";
fs.writeFileSync(OUT, body);

// ---------- report to the console ----------
const W = (i) => weeks[i];
console.log("files:", jobsAll.files.length, "job files,", visitsAll.files.length, "visit files,", invAll.files.length, "invoice files,", techRows.length, "tech-job rows for", FIELD.size - 1, "techs");
console.log("jobs:", jobs.length, "real,", dropped.length, "dropped (" + dropped.filter((d) => d.why === "old job closed out").length + " old jobs closed out, the rest test/internal); completed in window:", inWindowDone.length, "; techs:", techs.map((t) => t.name + " (" + t.role + ")").join(", "));
console.log("unassigned completed jobs in window:", inWindowDone.filter((j) => j.techId === "unassigned").length, "; office:", inWindowDone.filter((j) => j.techId === "office").length, "; office staff:", [...OFFICE].join(", "));
console.log("leak calls in window:", leakJobs.length, "; traced callbacks:", callbacks.length, "; avg FC ticket:", avgFc);
console.log("quote stats:", JSON.stringify(quoteStats), "\nfollow-up steps:\n  " + followupSteps.join("\n  "));
console.log("quotes:", quoteRecs.length, "records ->", quotes.length, "opportunities (open", quotes.filter((q) => q.status === "open").length + ", won via a booked job", quoteStats.bought + ")", "; invoices kept:", invoices.length, "(unpaid now", invoices.filter((x) => !x.paidDate).length + ")", "; left out as over a year old:", staleInvoices.length, "$" + staleTotal);
if (weekToDate) console.log("this week so far:", weekToDate.start, "to", weekToDate.through, JSON.stringify(weekToDate.now), "| same days last week:", JSON.stringify(weekToDate.lastWeek), "| 4-wk avg:", JSON.stringify(weekToDate.avg4));
weeks.forEach((w) => console.log(" ", w.weekStart, "rev", w.revenue, "jobs", w.jobsCompleted, "booked", w.metrics.booked, "systems", w.metrics.systems, "leaks", w.metrics.leakCalls, "FCs", w.metrics.fcsBooked, JSON.stringify(w.breakdown.booked)));
if (CHECK) {
  // Reference week from the weekly-totals playbook: Sep 21-27, 2026.
  const i = weekStarts.indexOf("2026-09-21");
  if (i >= 0) {
    const w = W(i);
    const booked = jobs.filter((j) => weekIndex(j.created) === i);
    console.log("\nCHECK Sep 21-27 (expected: 325 jobs; 50 installs = 66 systems (41 WHF, 23 softeners, 2 RO); 19 upgrades; 166 FCs + 16 bundled; 39 leaks: 24 canister, 6 softener/salt, 4 O-ring, 2 gauge, 1 PR, 1 RO, 1 unknown)");
    console.log("  got:", w.metrics.booked, "jobs;", w.breakdown.booked["New install"], "installs =", w.metrics.systems, "systems", JSON.stringify(w.breakdown.systems), ";", w.breakdown.booked.Upgrade, "upgrades;",
      w.breakdown.booked["Filter change"], "FCs +", booked.filter((j) => bundledFC(j.title, j.bucket)).length, "bundled;", w.metrics.leakCalls, "leaks", JSON.stringify(w.breakdown.callbacks));
    const other = booked.filter((j) => j.bucket === "Other");
    if (other.length) console.log("  Other titles:", other.map((j) => "#" + j.n + " " + j.title).join(" | "));
  }
  console.log("dropped:", dropped.slice(0, 40).map((d) => "#" + d.n + " " + d.t + " [" + d.cn + "] " + d.why).join(" | "));
}
