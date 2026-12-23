// ICC Dashboard shared-sync backend, ported from the Netlify Function
// (netlify/functions/data.js) to a Cloudflare Worker + Workers KV.
//
// Bind a KV namespace to this Worker named ICC_SYNC_KV (Settings > Variables
// > KV Namespace Bindings). Same additive edits/additions/deletions/logs
// merge behaviour as the Netlify version, with backward-compat for older
// stored shapes (flat edits-only, or missing "logs").
//
// agendaItems / agendaItemDeletions (added for the "Add Agenda Items for
// Review" feature) follow the exact same pattern as logs/deletions: agendaItems
// is purely additive, deduped by its own "id" field (never edited in place —
// removing one is done via agendaItemDeletions, mirroring how the work
// register's deletions list works for edits/additions above), and
// agendaItemDeletions is a union Set of ids that also purges any matching
// entries out of the stored agendaItems array so a re-synced older client
// doesn't resurrect something another user removed.
//
// eaNames (added 05-Sep-2026 for the Engineering-Assistant-wise tiles /
// assignment feature) is purely additive and deduped by the string value
// itself (there's no separate id — the name IS the identity). No deletions
// list for this one yet — removing an Engineering Assistant name isn't
// supported server-side; that's a deliberate scope call for now (existing
// work assignments to a name aren't cleaned up automatically), documented
// in the dashboard methodology notes.

const HEADERS = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const STORE_KEY = "state";

// ---- Site photos (added for the "upload photos with today's update" feature) ----
// Each photo is its own KV entry "photo:<id>" holding the browser-compressed JPEG as a data URL
// (~200 KB), kept OUT of the shared "state" blob so syncing stays small. Photos are write-once:
// POST <endpoint>/photo/<id> stores it (an existing id is never overwritten); GET returns the
// image bytes with long-lived caching so thumbnails load once per device.
const PHOTO_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const PHOTO_MAX_CHARS = 700000; // data-URL length cap (~500 KB image)

async function handlePhoto(request, env, id) {
  if (!PHOTO_ID_RE.test(id)) {
    return new Response(JSON.stringify({ ok: false, error: "Bad photo id" }), { status: 400, headers: HEADERS });
  }
  const kvKey = "photo:" + id;
  if (request.method === "POST") {
    const text = await request.text();
    if (!/^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/.test(text) || text.length > PHOTO_MAX_CHARS) {
      return new Response(JSON.stringify({ ok: false, error: "Expected a JPEG data URL under " + PHOTO_MAX_CHARS + " chars" }), { status: 400, headers: HEADERS });
    }
    const existing = await env.ICC_SYNC_KV.get(kvKey);
    if (existing === null) await env.ICC_SYNC_KV.put(kvKey, text);
    return new Response(JSON.stringify({ ok: true, id }), { status: 200, headers: HEADERS });
  }
  if (request.method === "GET") {
    const text = await env.ICC_SYNC_KV.get(kvKey);
    if (text === null) {
      return new Response(JSON.stringify({ ok: false, error: "Photo not found" }), { status: 404, headers: HEADERS });
    }
    const b64 = text.slice(text.indexOf(",") + 1);
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Response(bytes, {
      status: 200,
      headers: {
        "Content-Type": "image/jpeg",
        "Cache-Control": "public, max-age=31536000, immutable",
        "Access-Control-Allow-Origin": "*",
      },
    });
  }
  return new Response(JSON.stringify({ ok: false, error: "Method not allowed" }), { status: 405, headers: HEADERS });
}

// ---- Engineering Assistant PIN login (added for the EA "My Works" screen) ----
// A soft gate for the dashboard's EA screen, NOT bank-grade security: the shared sync endpoint itself
// stays open as before. Each EA's 4-digit PIN is stored as a salted SHA-256 hash in KV key
// "eapin:<name lowercased>". The first time an EA logs in with no PIN set, they create one ("setup").
// A Collector master PIN ("eapin:__master__", set once by the first person to claim it) can reset an EA's PIN.
// 5 wrong PINs for a name lock that name for 15 minutes ("eafail:<name>").
const EA_MAX_FAILS = 5;
const EA_LOCK_MS = 15 * 60 * 1000;

function eaKeyName(name) { return String(name || "").trim().toLowerCase().replace(/\s+/g, " ").slice(0, 60); }
async function eaHash(salt, name, pin) {
  const data = new TextEncoder().encode(salt + ":" + name + ":" + pin);
  const buf = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("");
}
function eaSalt() {
  const a = new Uint8Array(12); crypto.getRandomValues(a);
  return Array.from(a).map(b => b.toString(16).padStart(2, "0")).join("");
}
function eaJson(obj, status) { return new Response(JSON.stringify(obj), { status: status || 200, headers: HEADERS }); }

async function eaCheckAndCount(kv, name, record, pin) {
  // returns {ok:true} | {ok:false, locked:true, minutes} | {ok:false, left}
  const failKey = "eafail:" + name;
  const f = (await kv.get(failKey, { type: "json" })) || { n: 0, until: 0 };
  const now = Date.now();
  if (f.until && f.until > now) return { ok: false, locked: true, minutes: Math.ceil((f.until - now) / 60000) };
  const good = (await eaHash(record.salt, name, pin)) === record.hash;
  if (good) { if (f.n) await kv.put(failKey, JSON.stringify({ n: 0, until: 0 })); return { ok: true }; }
  const n = (f.until && f.until <= now ? 0 : f.n) + 1;
  if (n >= EA_MAX_FAILS) { await kv.put(failKey, JSON.stringify({ n: 0, until: now + EA_LOCK_MS })); return { ok: false, locked: true, minutes: 15 }; }
  await kv.put(failKey, JSON.stringify({ n, until: 0 }));
  return { ok: false, left: EA_MAX_FAILS - n };
}

async function handleEaAuth(request, env) {
  if (request.method !== "POST") return eaJson({ ok: false, error: "Method not allowed" }, 405);
  let body;
  try { body = JSON.parse((await request.text()) || "{}"); } catch (e) { return eaJson({ ok: false, error: "Invalid JSON body" }, 400); }
  const kv = env.ICC_SYNC_KV;
  const action = String(body.action || "");
  const rawName = String(body.name || "").trim();
  const name = eaKeyName(rawName);
  const pin = String(body.pin || "");
  const PIN_RE = /^[0-9]{4}$/;
  const MASTER_RE = /^[0-9]{4,8}$/;

  if (action === "masterstatus") {
    return eaJson({ ok: true, hasMaster: (await kv.get("eapin:__master__")) !== null });
  }
  if (action === "mastercheck") {
    // Verifies the Collector master PIN (with the same 5-strikes lockout). Never returns the PIN or hash.
    const mrec = await kv.get("eapin:__master__", { type: "json" });
    if (!mrec) return eaJson({ ok: false, noMaster: true });
    const r = await eaCheckAndCount(kv, "__master__", mrec, String(body.master || ""));
    if (r.ok) return eaJson({ ok: true });
    if (r.locked) return eaJson({ ok: false, locked: true, minutes: r.minutes }, 429);
    return eaJson({ ok: false, wrong: true, left: r.left }, 401);
  }
  if (action === "setmaster") {
    if (!MASTER_RE.test(String(body.master || ""))) return eaJson({ ok: false, error: "Master PIN must be 4 to 8 digits" }, 400);
    if ((await kv.get("eapin:__master__")) !== null) return eaJson({ ok: false, error: "A master PIN is already set" }, 409);
    const salt = eaSalt();
    await kv.put("eapin:__master__", JSON.stringify({ salt, hash: await eaHash(salt, "__master__", String(body.master)) }));
    return eaJson({ ok: true });
  }
  if (!name) return eaJson({ ok: false, error: "Name required" }, 400);
  if (name === "__master__") return eaJson({ ok: false, error: "Bad name" }, 400);
  const key = "eapin:" + name;

  if (action === "status") {
    return eaJson({ ok: true, hasPin: (await kv.get(key)) !== null });
  }
  if (action === "setup") {
    if (!PIN_RE.test(pin)) return eaJson({ ok: false, error: "PIN must be exactly 4 digits" }, 400);
    if ((await kv.get(key)) !== null) return eaJson({ ok: false, error: "PIN already set — log in, or ask the Collector to reset it" }, 409);
    const salt = eaSalt();
    await kv.put(key, JSON.stringify({ salt, hash: await eaHash(salt, name, pin) }));
    return eaJson({ ok: true });
  }
  if (action === "login") {
    const rec = await kv.get(key, { type: "json" });
    if (!rec) return eaJson({ ok: false, needsSetup: true });
    if (!PIN_RE.test(pin)) return eaJson({ ok: false, error: "PIN must be exactly 4 digits" }, 400);
    const r = await eaCheckAndCount(kv, name, rec, pin);
    if (r.ok) return eaJson({ ok: true });
    if (r.locked) return eaJson({ ok: false, locked: true, minutes: r.minutes }, 429);
    return eaJson({ ok: false, wrong: true, left: r.left }, 401);
  }
  if (action === "reset") {
    const master = String(body.master || "");
    const mrec = await kv.get("eapin:__master__", { type: "json" });
    if (!mrec) return eaJson({ ok: false, error: "No master PIN has been set yet" }, 400);
    if (!PIN_RE.test(pin)) return eaJson({ ok: false, error: "New PIN must be exactly 4 digits" }, 400);
    const r = await eaCheckAndCount(kv, "__master__", mrec, master);
    if (!r.ok) return eaJson(r.locked ? { ok: false, locked: true, minutes: r.minutes } : { ok: false, wrong: true, left: r.left }, r.locked ? 429 : 401);
    const salt = eaSalt();
    await kv.put(key, JSON.stringify({ salt, hash: await eaHash(salt, name, pin) }));
    return eaJson({ ok: true });
  }
  return eaJson({ ok: false, error: "Unknown action" }, 400);
}

function normalize(raw) {
  if (!raw || typeof raw !== "object") return { edits: {}, additions: [], deletions: [], logs: [], agendaItems: [], agendaItemDeletions: [], eaNames: [] };
  if (raw.edits || raw.additions || raw.deletions || raw.logs || raw.agendaItems || raw.agendaItemDeletions || raw.eaNames) {
    return {
      edits: raw.edits || {},
      additions: Array.isArray(raw.additions) ? raw.additions : [],
      deletions: Array.isArray(raw.deletions) ? raw.deletions : [],
      logs: Array.isArray(raw.logs) ? raw.logs : [],
      agendaItems: Array.isArray(raw.agendaItems) ? raw.agendaItems : [],
      agendaItemDeletions: Array.isArray(raw.agendaItemDeletions) ? raw.agendaItemDeletions : [],
      eaNames: Array.isArray(raw.eaNames) ? raw.eaNames : [],
    };
  }
  return { edits: raw, additions: [], deletions: [], logs: [], agendaItems: [], agendaItemDeletions: [], eaNames: [] };
}

function itemKeyOf(it) {
  return `${it.source || ""}|||${it.area || ""}|||${it.item || ""}`;
}

async function readState(kv) {
  const val = await kv.get(STORE_KEY, { type: "json" });
  return val || {};
}


// ---- AI photo checking + auto-assignment (added 18-Dec-2026) ----
// POST /ai  (JSON sent as text/plain). Actions:
//   status     -> which AI is active (public, never returns the key)
//   setconfig  -> Collector only (master PIN): choose "workers" (default, Cloudflare Workers AI binding "AI")
//                 or "claude" (Anthropic API key stored in KV key "cfg:ai", never sent back to any browser)
//   analyze    -> photos of one work: same-angle opinion, does it match the work, a status summary
//   classify   -> new work item: title/area/department/status and which Engineering Assistant should own it
// Photos arrive as the same compressed JPEG data URLs the app already makes. A daily cap limits cost/abuse.
const AI_DAILY_CAP = 800;
const VISION_MODEL = "@cf/meta/llama-3.2-11b-vision-instruct";
const TEXT_MODEL = "@cf/meta/llama-3.1-8b-instruct";
const CLAUDE_DEFAULT_MODEL = "claude-sonnet-5-5";
const AI_PHOTO_RE = /^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/;

async function aiGetConfig(kv) {
  const c = (await kv.get("cfg:ai", { type: "json" })) || {};
  const hasKey = !!c.apiKey;
  return { provider: (c.provider === "claude" && hasKey) ? "claude" : "workers", hasKey, apiKey: c.apiKey || "", model: c.model || CLAUDE_DEFAULT_MODEL };
}
function aiParseJson(text) {
  if (text && typeof text === "object") return text;
  const s = String(text || "").replace(/```json|```/gi, "");
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch (e) { return null; }
}
function aiClean(v, n) { return String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, n || 300); }
function aiYesNo(v) { const s = String(v || "").toLowerCase(); return s.startsWith("y") ? "yes" : s.startsWith("n") ? "no" : "unclear"; }

async function aiUseCount(kv) {
  const key = "aiuse:" + new Date().toISOString().slice(0, 10);
  const n = parseInt((await kv.get(key)) || "0", 10) || 0;
  if (n >= AI_DAILY_CAP) return false;
  await kv.put(key, String(n + 1), { expirationTtl: 172800 });
  return true;
}

async function aiWorkersVision(env, prompt, dataUrl) {
  const run = () => env.AI.run(VISION_MODEL, { messages: [{ role: "system", content: "You inspect construction-site photos. Reply with ONLY a JSON object, no other text." }, { role: "user", content: prompt }], image: dataUrl, max_tokens: 400 });
  let out;
  try { out = await run(); }
  catch (e) {
    if (/agree|5016|licen[sc]e/i.test(String(e && e.message))) { try { await env.AI.run(VISION_MODEL, { prompt: "agree" }); } catch (e2) {} out = await run(); }
    else throw e;
  }
  return out && (out.response !== undefined ? out.response : out);
}
async function aiWorkersText(env, system, user, maxTokens) {
  const out = await env.AI.run(TEXT_MODEL, { messages: [{ role: "system", content: system }, { role: "user", content: user }], max_tokens: maxTokens || 500 });
  return out && (out.response !== undefined ? out.response : out);
}
async function aiClaude(cfg, imagesDataUrls, prompt, maxTokens) {
  const content = [];
  for (const d of imagesDataUrls) content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: d.slice(d.indexOf(",") + 1) } });
  content.push({ type: "text", text: prompt });
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": cfg.apiKey, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: cfg.model, max_tokens: maxTokens || 900, messages: [{ role: "user", content }] }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error("Claude API " + res.status + ": " + aiClean((data.error && data.error.message) || "", 160));
  return (data.content || []).map(c => c.text || "").join("");
}

function aiAnalyzePrompt(work, n) {
  return `You review ${n} photo${n === 1 ? "" : "s"} submitted by a field engineer as proof of progress on one construction work.\n` +
    `Work: "${aiClean(work.name, 160)}"${work.area ? `, area: ${aiClean(work.area, 80)}` : ""}.\n` +
    `Engineer's remarks: "${aiClean(work.description, 400)}".\n` +
    `Reply with ONLY this JSON: {"photos":[{"view":"camera position and direction in a few words","visible":"what is visible, one sentence","matches":"yes|no|unclear"}],` +
    `"same_angle":true|false,"match":"yes|no|unclear","match_reason":"one short sentence","summary":"2-3 sentences: the present status of the work as seen in the photos (stage, what is done, what looks pending)"}.\n` +
    `"matches"/"match": does the photo show THIS work (not something unrelated such as a person, a selfie, the sky or a different structure)? ` +
    `"same_angle": true only if two or more photos are taken from essentially the same position and direction.`;
}

async function aiAnalyze(env, cfg, body) {
  const work = body.work || {};
  const photos = (Array.isArray(body.photos) ? body.photos : []).filter(p => typeof p === "string" && AI_PHOTO_RE.test(p) && p.length <= 700000).slice(0, 4);
  if (!photos.length) return { ok: false, error: "No valid photos" };
  if (cfg.provider === "claude") {
    const j = aiParseJson(await aiClaude(cfg, photos, aiAnalyzePrompt(work, photos.length), 900));
    if (!j) throw new Error("Claude gave an unreadable answer");
    const arr = Array.isArray(j.photos) ? j.photos : [];
    return { ok: true, provider: "claude", photos: photos.map((_, i) => ({ view: aiClean(arr[i] && arr[i].view, 120), visible: aiClean(arr[i] && arr[i].visible, 240), matches: aiYesNo(arr[i] && arr[i].matches) })),
      sameAngle: photos.length > 1 ? j.same_angle === true : false, match: aiYesNo(j.match), matchReason: aiClean(j.match_reason, 240), summary: aiClean(j.summary, 600) };
  }
  if (!env.AI) return { ok: false, unavailable: true, error: "Workers AI is not connected to this Worker (add an AI binding named AI)" };
  const per = await Promise.all(photos.map(async (p) => {
    const prompt = `Photo submitted for the construction work "${aiClean(work.name, 160)}"${work.area ? ` (area: ${aiClean(work.area, 80)})` : ""}. Engineer's remarks: "${aiClean(work.description, 300)}". ` +
      `Reply with ONLY this JSON: {"visible":"what the photo shows, one sentence","view":"camera position and direction in a few words","matches":"yes|no|unclear","stage":"present stage of the work shown, one short sentence"}. ` +
      `"matches" = does the photo show THIS kind of construction work (not a person, selfie, sky or unrelated object)?`;
    const j = aiParseJson(await aiWorkersVision(env, prompt, p)) || {};
    return { view: aiClean(j.view, 120), visible: aiClean(j.visible, 240), matches: aiYesNo(j.matches), stage: aiClean(j.stage, 200) };
  }));
  const yes = per.filter(x => x.matches === "yes").length, no = per.filter(x => x.matches === "no").length;
  const match = yes > 0 ? "yes" : no > 0 ? "no" : "unclear";
  let summary = "";
  try {
    summary = aiClean(await aiWorkersText(env, "You write short status notes for a district engineering dashboard. Plain text only, 2 or 3 sentences, no lists.",
      `Work: ${aiClean(work.name, 160)}. Engineer's remarks: ${aiClean(work.description, 300)}.\nWhat the photos show:\n` + per.map((x, i) => `Photo ${i + 1}: ${x.visible} Stage: ${x.stage}`).join("\n") +
      `\nWrite the present status of this work as seen in the photos.`, 220), 600);
  } catch (e) { /* fall back below */ }
  if (!summary) summary = aiClean(per.map(x => x.stage || x.visible).filter(Boolean).join(" "), 600);
  return { ok: true, provider: "workers", photos: per.map(x => ({ view: x.view, visible: x.visible, matches: x.matches })), sameAngle: null, match, matchReason: match === "no" ? "The photos do not appear to show this work." : "", summary };
}

async function aiClassify(env, cfg, body) {
  const roster = (Array.isArray(body.roster) ? body.roster : []).slice(0, 8).map(r => ({ name: aiClean(r.name, 60), areas: aiClean(r.areas, 400), works: (Array.isArray(r.works) ? r.works : []).slice(0, 30).map(w => aiClean(w, 90)) })).filter(r => r.name);
  if (!roster.length) return { ok: false, error: "No Engineering Assistants supplied" };
  const areas = (Array.isArray(body.areas) ? body.areas : []).slice(0, 60).map(a => aiClean(a, 60)).filter(Boolean);
  const depts = (Array.isArray(body.depts) ? body.depts : []).slice(0, 12).map(a => aiClean(a, 40)).filter(Boolean);
  const statuses = (Array.isArray(body.statuses) ? body.statuses : []).slice(0, 20).map(a => aiClean(a, 40)).filter(Boolean);
  const photos = (Array.isArray(body.photos) ? body.photos : []).filter(p => typeof p === "string" && AI_PHOTO_RE.test(p) && p.length <= 700000).slice(0, 3);
  const desc = aiClean(body.description, 800);
  const ask = (captions) =>
    `A new work item is being added to the Integrated Collectorate Complex (ICC) building project dashboard.\nEngineer's description: "${desc}"\n` + (body.title ? `Title given: "${aiClean(body.title, 120)}"\n` : "") +
    (captions ? `What its photos show: ${captions}\n` : "") +
    `\nThe ${roster.length} Engineering Assistants (EAs) monitoring works, with the works each one already handles:\n` +
    roster.map(r => `- ${r.name}${r.areas ? ` [areas worked in: ${r.areas}]` : ""}: ${r.works.length ? r.works.join("; ") : "(none yet)"}`).join("\n") +
    `\n\nExisting areas: ${areas.join(" | ") || "(none)"}\nDepartments: ${depts.join(", ")}\nStatus categories: ${statuses.join(", ")}\n\n` +
    `Choose the EA by this order of priority: (1) the EA who is ALREADY WORKING in the same area / location as this new work (see each EA's areas below) because that person is on site there and owns that area; (2) otherwise the EA whose existing works are most similar in type or trade; (3) only if neither applies, the EA with the fewest works. ` +
    `Reply with ONLY this JSON: {"title":"short work item name","area":"best existing area, or a short new area name","dept":"one of the departments or empty","status_cat":"one of the status categories","ea":"exact EA name","reason":"one short sentence why this EA"}`;
  let j;
  if (cfg.provider === "claude") {
    j = aiParseJson(await aiClaude(cfg, photos, ask(""), 500));
  } else {
    if (!env.AI) return { ok: false, unavailable: true, error: "Workers AI is not connected to this Worker (add an AI binding named AI)" };
    let captions = "";
    if (photos.length) {
      const caps = await Promise.all(photos.map(async (p) => {
        try { const v = aiParseJson(await aiWorkersVision(env, `Describe what this construction-site photo shows. Reply with ONLY this JSON: {"visible":"one sentence"}`, p)) || {}; return aiClean(v.visible, 200); } catch (e) { return ""; }
      }));
      captions = caps.filter(Boolean).map((c, i) => `Photo ${i + 1}: ${c}`).join(" ");
    }
    j = aiParseJson(await aiWorkersText(env, "You route construction work items to the right site engineer. Reply with ONLY a JSON object.", ask(captions), 400));
  }
  if (!j) throw new Error("The AI gave an unreadable answer");
  const eaName = roster.find(r => r.name.toLowerCase() === aiClean(j.ea, 60).toLowerCase());
  const dept = depts.find(d => d.toLowerCase() === aiClean(j.dept, 40).toLowerCase()) || "";
  const status = statuses.find(s => s.toLowerCase() === aiClean(j.status_cat, 40).toLowerCase()) || "";
  return { ok: true, provider: cfg.provider, title: aiClean(j.title, 120), area: aiClean(j.area, 60), dept, status_cat: status, ea: eaName ? eaName.name : "", reason: aiClean(j.reason, 240) };
}

async function handleAi(request, env) {
  if (request.method !== "POST") return eaJson({ ok: false, error: "Method not allowed" }, 405);
  let body;
  try { body = JSON.parse((await request.text()) || "{}"); } catch (e) { return eaJson({ ok: false, error: "Invalid JSON body" }, 400); }
  const kv = env.ICC_SYNC_KV;
  const action = String(body.action || "");
  const cfg = await aiGetConfig(kv);

  if (action === "status") {
    return eaJson({ ok: true, provider: cfg.provider, claudeKeySet: cfg.hasKey, workersAvailable: !!env.AI, model: cfg.model });
  }
  if (action === "setconfig") {
    const mrec = await kv.get("eapin:__master__", { type: "json" });
    if (!mrec) return eaJson({ ok: false, error: "Set the Collector master PIN first" }, 400);
    const r = await eaCheckAndCount(kv, "__master__", mrec, String(body.master || ""));
    if (!r.ok) return eaJson(r.locked ? { ok: false, locked: true, minutes: r.minutes } : { ok: false, wrong: true, left: r.left }, r.locked ? 429 : 401);
    const cur = (await kv.get("cfg:ai", { type: "json" })) || {};
    const next = { provider: body.provider === "claude" ? "claude" : "workers", apiKey: cur.apiKey || "", model: cur.model || CLAUDE_DEFAULT_MODEL };
    if (body.clearKey) next.apiKey = "";
    if (typeof body.apiKey === "string" && body.apiKey.trim()) {
      if (!/^sk-ant-[A-Za-z0-9_\-]{20,300}$/.test(body.apiKey.trim())) return eaJson({ ok: false, error: "That does not look like an Anthropic API key (it starts with sk-ant-)" }, 400);
      next.apiKey = body.apiKey.trim();
    }
    if (typeof body.model === "string" && /^[A-Za-z0-9._\-]{3,60}$/.test(body.model.trim())) next.model = body.model.trim();
    if (next.provider === "claude" && !next.apiKey) return eaJson({ ok: false, error: "Paste the Anthropic API key to use Claude" }, 400);
    await kv.put("cfg:ai", JSON.stringify(next));
    return eaJson({ ok: true, provider: next.provider, claudeKeySet: !!next.apiKey });
  }
  if (action === "analyze" || action === "classify") {
    if (!(await aiUseCount(kv))) return eaJson({ ok: false, limit: true, error: "Daily AI limit reached" }, 429);
    try {
      return eaJson(action === "analyze" ? await aiAnalyze(env, cfg, body) : await aiClassify(env, cfg, body));
    } catch (e) {
      return eaJson({ ok: false, error: aiClean(e && e.message, 200) || "AI error" }, 502);
    }
  }
  return eaJson({ ok: false, error: "Unknown action" }, 400);
}


// ---- Collector remarks + WhatsApp queue (added 23-Dec-2026) ----
// The Collector (master PIN checked here on every write) adds a remark against an EA's update (or a
// "reassigned" notice). Remarks live in their own KV key "remarks" (a small list), NOT in the shared "state",
// so nobody without the PIN can forge a Collector remark. Each remark starts with wa:"pending" = not yet
// posted to the ICC building WhatsApp group; Claude (WhatsApp connector) or the Collector marks it "sent".
//   GET  /remarks            -> { ok, remarks:[...] } (all, newest 400)
//   GET  /remarks?pending=1  -> only wa:"pending", each with a ready-to-post "message"
//   POST {action:"add", master, remark:{...}}       Collector only
//   POST {action:"delete", master, id}              Collector only
//   POST {action:"requeue", master, id}             Collector only (post again)
//   POST {action:"ack", id, name, reply}            the concerned EA marks it seen / action taken
//   POST {action:"markSent", ids:[...]}             after posting to WhatsApp (idempotent, low-risk, no PIN)
const REMARKS_KEY = "remarks";
const REMARKS_MAX = 400;
const DASH_URL = "https://collectorsklm-pixel.github.io/ICC-dashboard-/";

async function remarksRead(kv) {
  const v = await kv.get(REMARKS_KEY, { type: "json" });
  return Array.isArray(v) ? v : [];
}
function remarkMessage(r) {
  const lines = ["🏛️ *ICC Building – Collector's remark*"];
  if (r.type === "reassign") {
    lines.push("🔁 *Works reassigned*" + (r.ea ? " to *" + r.ea + "*" : ""));
    if (r.label) lines.push(r.label);
  } else {
    if (r.area) lines.push("📍 " + r.area);
    if (r.label) lines.push("🔨 " + r.label);
    if (r.ea) lines.push("👷 " + r.ea + (r.date ? " (update of " + r.date + ")" : ""));
    if (r.context) lines.push("_" + r.context + "_");
  }
  lines.push("💬 *Collector:* " + r.text);
  lines.push("Concerned staff: please act and confirm on the dashboard.");
  lines.push(DASH_URL + "#photos");
  return lines.join("\n");
}
function remarkClean(v, n) { return String(v == null ? "" : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim().slice(0, n); }

async function handleRemarks(request, env) {
  const kv = env.ICC_SYNC_KV;
  const url = new URL(request.url);
  if (request.method === "GET") {
    const all = await remarksRead(kv);
    if (url.searchParams.get("pending")) {
      const pending = all.filter(r => r.wa === "pending").map(r => ({ ...r, message: remarkMessage(r) }));
      return eaJson({ ok: true, count: pending.length, remarks: pending });
    }
    return eaJson({ ok: true, remarks: all.slice(-REMARKS_MAX) });
  }
  if (request.method !== "POST") return eaJson({ ok: false, error: "Method not allowed" }, 405);
  let body;
  try { body = JSON.parse((await request.text()) || "{}"); } catch (e) { return eaJson({ ok: false, error: "Invalid JSON body" }, 400); }
  const action = String(body.action || "");
  const all = await remarksRead(kv);

  async function needMaster() {
    const mrec = await kv.get("eapin:__master__", { type: "json" });
    if (!mrec) return eaJson({ ok: false, error: "Set the Collector master PIN first" }, 400);
    const r = await eaCheckAndCount(kv, "__master__", mrec, String(body.master || ""));
    if (r.ok) return null;
    return eaJson(r.locked ? { ok: false, locked: true, minutes: r.minutes } : { ok: false, wrong: true, left: r.left }, r.locked ? 429 : 401);
  }

  if (action === "add") {
    const bad = await needMaster(); if (bad) return bad;
    const x = body.remark || {};
    const text = remarkClean(x.text, 600);
    if (text.length < 2) return eaJson({ ok: false, error: "Remark is empty" }, 400);
    const id = /^[A-Za-z0-9_-]{6,48}$/.test(String(x.id || "")) ? String(x.id) : "R" + Date.now() + Math.random().toString(36).slice(2, 8);
    if (all.some(r => r.id === id)) return eaJson({ ok: true, duplicate: true, id });
    const rec = {
      id, type: x.type === "reassign" ? "reassign" : "remark",
      logId: remarkClean(x.logId, 60), key: remarkClean(x.key, 300), label: remarkClean(x.label, 300), area: remarkClean(x.area, 120),
      ea: remarkClean(x.ea, 60), keys: Array.isArray(x.keys) ? x.keys.slice(0, 60).map(k => remarkClean(k, 300)) : undefined,
      date: remarkClean(x.date, 12), context: remarkClean(x.context, 240), text,
      by: "Collector", ts: Date.now(), wa: "pending", ack: null,
    };
    all.push(rec);
    await kv.put(REMARKS_KEY, JSON.stringify(all.slice(-REMARKS_MAX)));
    return eaJson({ ok: true, id, remark: rec });
  }
  if (action === "delete" || action === "requeue") {
    const bad = await needMaster(); if (bad) return bad;
    const id = String(body.id || "");
    const i = all.findIndex(r => r.id === id);
    if (i < 0) return eaJson({ ok: false, error: "Remark not found" }, 404);
    if (action === "delete") all.splice(i, 1); else { all[i].wa = "pending"; delete all[i].waAt; }
    await kv.put(REMARKS_KEY, JSON.stringify(all));
    return eaJson({ ok: true });
  }
  if (action === "ack") {
    const id = String(body.id || "");
    const r = all.find(x => x.id === id);
    if (!r) return eaJson({ ok: false, error: "Remark not found" }, 404);
    r.ack = { by: remarkClean(body.name, 60), at: Date.now(), reply: remarkClean(body.reply, 400) };
    await kv.put(REMARKS_KEY, JSON.stringify(all));
    return eaJson({ ok: true, ack: r.ack });
  }
  if (action === "markSent") {
    const ids = new Set((Array.isArray(body.ids) ? body.ids : []).map(String));
    let n = 0;
    all.forEach(r => { if (ids.has(r.id) && r.wa !== "sent") { r.wa = "sent"; r.waAt = Date.now(); n++; } });
    if (n) await kv.put(REMARKS_KEY, JSON.stringify(all));
    return eaJson({ ok: true, marked: n });
  }
  return eaJson({ ok: false, error: "Unknown action" }, 400);
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response("", { status: 204, headers: HEADERS });
    }

    try {
      const kv = env.ICC_SYNC_KV;

      // Photo routes: /photo/<id>. Everything else falls through to the unchanged state sync below.
      const photoMatch = new URL(request.url).pathname.match(/^\/photo\/([^\/]+)$/);
      if (photoMatch) return await handlePhoto(request, env, decodeURIComponent(photoMatch[1]));
      if (new URL(request.url).pathname === "/ea-auth") return await handleEaAuth(request, env);
      if (new URL(request.url).pathname === "/ai") return await handleAi(request, env);
      if (new URL(request.url).pathname === "/remarks") return await handleRemarks(request, env);

      if (request.method === "GET") {
        const data = await readState(kv);
        return new Response(JSON.stringify(data), { status: 200, headers: HEADERS });
      }

      if (request.method === "POST") {
        const bodyText = await request.text();
        let rawIncoming;
        try {
          rawIncoming = JSON.parse(bodyText || "{}");
        } catch (e) {
          return new Response(JSON.stringify({ ok: false, error: "Invalid JSON body" }), { status: 400, headers: HEADERS });
        }

        const incoming = (rawIncoming.edits || rawIncoming.additions || rawIncoming.deletions || rawIncoming.logs || rawIncoming.agendaItems || rawIncoming.agendaItemDeletions || rawIncoming.eaNames)
          ? rawIncoming
          : { edits: rawIncoming };
        const current = normalize(await readState(kv));

        // Merge deletions first (union of key sets).
        const deletionSet = new Set(current.deletions);
        (incoming.deletions || []).forEach((k) => deletionSet.add(k));

        // Merge additions, deduped by item key — later addition with same key wins.
        const additionsMap = new Map(current.additions.map((a) => [itemKeyOf(a), a]));
        (incoming.additions || []).forEach((a) => additionsMap.set(itemKeyOf(a), a));

        // Merge edits (simple spread).
        const edits = { ...current.edits, ...(incoming.edits || {}) };

        // Merge day-wise work-log entries, dedup by id.
        const logsMap = new Map(current.logs.map((l) => [l.id, l]));
        (incoming.logs || []).forEach((l) => { if (l && l.id) logsMap.set(l.id, l); });

        // Merge My Agenda deletions (union of id sets), then agenda items, deduped by id,
        // purging anything on the deletion list — same additive pattern as logs/deletions above.
        const agendaDeletionSet = new Set(current.agendaItemDeletions);
        (incoming.agendaItemDeletions || []).forEach((id) => agendaDeletionSet.add(id));

        const agendaItemsMap = new Map(current.agendaItems.filter((a) => a && a.id).map((a) => [a.id, a]));
        (incoming.agendaItems || []).forEach((a) => { if (a && a.id) agendaItemsMap.set(a.id, a); });
        agendaDeletionSet.forEach((id) => agendaItemsMap.delete(id));

        // Merge Engineering Assistant names — additive, deduped by the trimmed string itself.
        const eaSet = new Set((current.eaNames || []).map((n) => String(n).trim()).filter(Boolean));
        (incoming.eaNames || []).forEach((n) => { const t = String(n).trim(); if (t) eaSet.add(t); });

        // Purge deleted items from edits/additions (logs stay as permanent audit trail).
        deletionSet.forEach((key) => {
          delete edits[key];
          additionsMap.delete(key);
        });

        const merged = {
          edits,
          additions: Array.from(additionsMap.values()),
          deletions: Array.from(deletionSet),
          logs: Array.from(logsMap.values()),
          agendaItems: Array.from(agendaItemsMap.values()),
          agendaItemDeletions: Array.from(agendaDeletionSet),
          eaNames: Array.from(eaSet),
        };

        await kv.put(STORE_KEY, JSON.stringify(merged));

        return new Response(JSON.stringify({
          ok: true,
          totalEditedItems: Object.keys(merged.edits).length,
          totalAdditions: merged.additions.length,
          totalDeletions: merged.deletions.length,
          totalLogs: merged.logs.length,
          totalAgendaItems: merged.agendaItems.length,
          totalEaNames: merged.eaNames.length,
        }), { status: 200, headers: HEADERS });
      }

      return new Response(JSON.stringify({ ok: false, error: "Method not allowed" }), { status: 405, headers: HEADERS });
    } catch (err) {
      return new Response(JSON.stringify({ ok: false, error: err.message }), { status: 500, headers: HEADERS });
    }
  },
};
