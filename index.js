// messenger-ai-bot: AI sales assistant for a Facebook Page's Messenger inbox.
// This file handles Messenger: receiving messages, replying fast, saving leads,
// and staying up when an outside service fails. Business details: business.js.
// AI prompt and model: ai.js.

const express = require("express");
const crypto = require("crypto");
const business = require("./business");
const { getAiTurn } = require("./ai");

// ---------- Settings (environment variables; see .env.example) ----------
const env = process.env;
const REQUIRED = ["PAGE_ACCESS_TOKEN", "APP_SECRET", "VERIFY_TOKEN", "ANTHROPIC_API_KEY", "GOOGLE_SCRIPT_URL", "SHEET_SECRET"];
const missing = REQUIRED.filter((name) => !env[name]);
if (missing.length) {
  console.error(`Missing environment variables: ${missing.join(", ")}. See .env.example.`);
  process.exit(1);
}

const GRAPH_URL = `https://graph.facebook.com/${env.GRAPH_API_VERSION || "v25.0"}/me/messages`;
const META_APP_ID = env.META_APP_ID || "";
const ADMIN_PSIDS = new Set((env.ADMIN_PSIDS || "").split(",").map((s) => s.trim()).filter(Boolean));
const DEBOUNCE_MS = Number(env.DEBOUNCE_MS || 2500);
const SESSION_TTL_MS = Number(env.SESSION_TTL_HOURS || 48) * 3600 * 1000;
const OWNER_PAUSE_MS = Number(env.OWNER_PAUSE_HOURS || 12) * 3600 * 1000;
const LOG_TEXT = env.LOG_MESSAGE_TEXT === "true"; // only turn on while testing
const MAX_HISTORY = 30;
const MAX_LEAD_SAVE_TRIES = 3;
const MESSENGER_MAX_CHARS = 2000;

// ---------- Small helpers ----------
// Logs show only the last 4 digits of a customer's ID, unless LOG_MESSAGE_TEXT is on
// (handy for finding your own full ID for ADMIN_PSIDS).
const short = (psid) => (LOG_TEXT ? String(psid) : `…${String(psid).slice(-4)}`);
const normalizeZip = (z) => (String(z ?? "").match(/\d{5}/) || [null])[0];
const nowLocal = () => new Date().toLocaleString("en-US", { timeZone: business.timeZone });

function logError(where, err) {
  console.error(`[${where}]`, err && err.message ? err.message : err);
}

function fetchWithTimeout(url, options, ms) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(ms) });
}

// A rejected promise anywhere must never take the server down.
process.on("unhandledRejection", (err) => logError("unhandledRejection", err));

// ---------- Conversations (in memory for now; lost on restart) ----------
const sessions = new Map();

function newSession() {
  return {
    history: [], collected: {}, pending: [], timer: null, busy: false,
    disclosed: false, leadSaved: false, leadSaveTries: 0, areaInterestZip: null,
    pausedUntil: 0, pageId: null, lastActive: Date.now(),
  };
}

function getSession(psid) {
  let s = sessions.get(psid);
  if (!s || (!s.busy && Date.now() - s.lastActive > SESSION_TTL_MS)) {
    s = newSession(); // idle too long: start fresh so old details don't leak into a new visit
    sessions.set(psid, s);
  }
  s.lastActive = Date.now();
  return s;
}

// Message IDs already handled, so Meta's retries never get a second reply.
const seenMessageIds = new Map();
function alreadySeen(id) {
  if (seenMessageIds.has(id)) return true;
  seenMessageIds.set(id, Date.now());
  return false;
}

setInterval(() => {
  const cutoff = Date.now() - SESSION_TTL_MS;
  for (const [psid, s] of sessions) if (!s.busy && s.lastActive < cutoff) sessions.delete(psid);
  for (const [id, t] of seenMessageIds) if (t < cutoff) seenMessageIds.delete(id);
}, 3600 * 1000).unref();

// ---------- Messenger Send API ----------
async function callSendApi(payload) {
  const url = `${GRAPH_URL}?access_token=${encodeURIComponent(env.PAGE_ACCESS_TOKEN)}`;
  const res = await fetchWithTimeout(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }, 10000);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    throw new Error(`Send API HTTP ${res.status}: ${(data.error && data.error.message) || "unknown error"}`);
  }
  return data;
}

// Messenger quick replies: up to 13 buttons, 20 characters per title.
function toQuickReplies(titles) {
  return (titles || []).slice(0, 13).map((title) => ({
    content_type: "text",
    title: String(title).slice(0, 20),
    payload: `QR_${String(title).toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`,
  }));
}

async function sendText(psid, text, buttonTitles) {
  const message = { text };
  const quickReplies = toQuickReplies(buttonTitles);
  if (quickReplies.length) message.quick_replies = quickReplies;
  try {
    await callSendApi({ recipient: { id: psid }, messaging_type: "RESPONSE", message });
    return true;
  } catch (err) {
    logError("sendText", err);
    alertBotOwner("Messenger send failed", `${err.message}. If this says the token expired, generate a new Page access token.`);
    return false;
  }
}

// "Seen" and the typing dots show up right away, even while the AI is thinking.
function sendAction(psid, action) {
  callSendApi({ recipient: { id: psid }, sender_action: action }).catch(() => {});
}

// ---------- Google Sheet (via Apps Script; see apps-script/Code.gs) ----------
async function postToSheet(payload) {
  const res = await fetchWithTimeout(env.GOOGLE_SCRIPT_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ secret: env.SHEET_SECRET, ...payload }),
  }, 15000);
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  if (data && data.ok === true) return "ok";
  if (data && data.ok === false) throw new Error(`Sheet script error: ${data.error || "unknown"}`);
  if (res.ok) return "unconfirmed"; // old script that doesn't answer {ok:true}
  throw new Error(`Sheet script HTTP ${res.status}`);
}

// Error alerts to you (not the client), at most one per kind every 15 minutes.
const lastAlertAt = new Map();
async function alertBotOwner(subject, details) {
  const now = Date.now();
  if (now - (lastAlertAt.get(subject) || 0) < 15 * 60 * 1000) return;
  lastAlertAt.set(subject, now);
  try {
    await postToSheet({ type: "alert", subject: `${business.businessName}: ${subject}`, details });
  } catch (err) {
    logError("alert", err);
  }
}

function isLeadComplete(c) {
  if (c.acceptedOffer !== true) return false;
  const allKnown = Object.keys(business.leadFields).every((k) => c[k] !== null && c[k] !== undefined && c[k] !== "");
  if (!allKnown) return false;
  if (business.serviceZips && business.serviceZips.length && "zip" in business.leadFields) {
    return business.serviceZips.includes(normalizeZip(c.zip));
  }
  return true;
}

async function maybeSaveLead(psid, session) {
  if (session.leadSaved || session.leadSaveTries >= MAX_LEAD_SAVE_TRIES) return;
  if (!isLeadComplete(session.collected)) return;

  session.leadSaveTries++;
  const row = business.toSheetRow(session.collected, { psid, pageId: session.pageId, createdAt: nowLocal() });
  try {
    const result = await postToSheet({ type: "lead", row });
    session.leadSaved = true;
    console.log(`Lead saved for ${short(psid)}`);
    if (result === "unconfirmed") {
      alertBotOwner("Sheet script needs updating",
        "A lead was sent but the Apps Script didn't confirm it. Install apps-script/Code.gs so leads are confirmed and the owner gets an email.");
    }
  } catch (err) {
    logError("saveLead", err);
    if (session.leadSaveTries >= MAX_LEAD_SAVE_TRIES) {
      alertBotOwner("Lead could not be saved",
        `Messenger ID ${psid} (page ${session.pageId}). Find this conversation in the Page inbox. Error: ${err.message}`);
    }
  }
}

// Out-of-area ZIPs go to their own tab, so the bot's promise to note them is true.
async function maybeSaveAreaInterest(psid, session) {
  const zip = normalizeZip(session.collected.zip);
  if (!zip || !business.serviceZips || !business.serviceZips.length) return;
  if (business.serviceZips.includes(zip) || session.areaInterestZip === zip) return;
  session.areaInterestZip = zip;
  try {
    await postToSheet({
      type: "area_interest",
      row: { createdAt: nowLocal(), zip, source: "Facebook Messenger", messengerId: psid, pageId: session.pageId || "" },
    });
  } catch (err) {
    session.areaInterestZip = null; // try again next message
    logError("saveAreaInterest", err);
  }
}

// ---------- Conversation flow ----------
const REPEAT_OFFER_NOTE =
  "Your draft reply offered to schedule again, but you already offered and the customer hasn't said they want to book. " +
  "Rewrite it: answer their latest message and stop. No offer, special or scheduling question. Set asksToBook to false.";

// Once true, these stay true for the conversation even if the AI later says false.
const STICKY_FLAGS = new Set(["acceptedOffer", "askedToBook"]);

function mergeCollected(target, incoming) {
  for (const [key, value] of Object.entries(incoming || {})) {
    if (STICKY_FLAGS.has(key)) target[key] = target[key] === true || value === true;
    else if (value !== null && value !== undefined && value !== "") target[key] = value;
  }
}

function ensureDisclosure(session, reply) {
  if (session.disclosed) return reply;
  session.disclosed = true;
  return /\bAI\b/.test(reply) ? reply : `${business.disclosure} ${reply}`;
}

async function respond(psid, session) {
  if (session.pausedUntil > Date.now()) return;
  sendAction(psid, "typing_on");

  let reply;
  let buttons = "none";
  try {
    const args = { business, history: session.history, collected: session.collected, leadSaved: session.leadSaved };
    let turn = await getAiTurn(args);

    // Rule: offer to book once. A second offer goes out only if the customer
    // said they want to book; otherwise the AI rewrites the reply first.
    if (session.collected.askedToBook && turn.asksToBook && !turn.customerWantsToBook) {
      console.log(`Rewrote a repeat booking offer for ${short(psid)}`);
      turn = await getAiTurn({ ...args, extraNote: REPEAT_OFFER_NOTE });
    }

    mergeCollected(session.collected, turn.collected);
    if (turn.asksToBook) session.collected.askedToBook = true;
    reply = turn.reply;
    buttons = turn.buttons;
  } catch (err) {
    logError("ai", err);
    alertBotOwner("AI call failed", `${err.message}. Customers are getting the fallback message.`);
    reply = business.fallbackReply;
  }

  reply = ensureDisclosure(session, reply).slice(0, MESSENGER_MAX_CHARS);
  session.history.push({ role: "assistant", content: reply });
  if (session.history.length > MAX_HISTORY) session.history = session.history.slice(-MAX_HISTORY);
  if (LOG_TEXT) console.log(`BOT → ${short(psid)}: ${reply}`);

  await sendText(psid, reply, business.quickReplies && business.quickReplies[buttons]);
  await maybeSaveLead(psid, session);
  await maybeSaveAreaInterest(psid, session);
}

// Handles one customer at a time, in order. Messages that arrive while the bot
// is answering are picked up right after, in the same conversation.
async function drain(psid) {
  const session = sessions.get(psid);
  if (!session || session.busy) return;
  session.busy = true;
  try {
    while (session.pending.length) {
      const batch = session.pending.splice(0);
      for (const text of batch) session.history.push({ role: "user", content: text });
      await respond(psid, session);
    }
  } catch (err) {
    logError("drain", err);
  } finally {
    session.busy = false;
  }
}

// Waits a moment so "hi" + "how much?" sent back to back get one answer.
function enqueue(psid, text) {
  const session = getSession(psid);
  session.pending.push(text);
  clearTimeout(session.timer);
  session.timer = setTimeout(() => drain(psid), DEBOUNCE_MS);
}

function describeAttachment(attachments) {
  const type = attachments[0] && attachments[0].type;
  const what = { image: "a photo", audio: "a voice message", video: "a video", file: "a file" }[type] || "an attachment";
  return `[Customer sent ${what}. You can't see or hear it.]`;
}

async function handleEvent(event, pageId) {
  const message = event.message;

  // Echoes are copies of messages the Page sent. If one didn't come from this
  // bot, a person (or another app) replied from the inbox: step back.
  if (message && message.is_echo) {
    const customerId = event.recipient && event.recipient.id;
    if (META_APP_ID && customerId && String(message.app_id || "") !== META_APP_ID) {
      getSession(customerId).pausedUntil = Date.now() + OWNER_PAUSE_MS;
      console.log(`Paused bot for ${short(customerId)}: the Page replied from somewhere other than this bot`);
    }
    return;
  }

  const psid = event.sender && event.sender.id;
  if (!psid) return;

  let text = null;
  if (event.postback) {
    text = event.postback.title || "Get Started";
  } else if (message && message.text) {
    text = message.text;
  } else if (message && message.attachments && message.attachments.length) {
    if (message.sticker_id) return; // thumbs-up and stickers: no reply needed
    text = describeAttachment(message.attachments);
  } else {
    return; // read receipts, deliveries, reactions
  }

  const messageId = (message && message.mid) || (event.postback && event.postback.mid) || `${psid}:${event.timestamp}`;
  if (alreadySeen(messageId)) return;

  if (ADMIN_PSIDS.has(psid) && text.trim().toLowerCase() === "reset") {
    sessions.set(psid, newSession());
    await sendText(psid, "Conversation reset.");
    return;
  }

  const session = getSession(psid);
  if (pageId) session.pageId = pageId;
  if (session.pausedUntil > Date.now()) return; // the owner is handling this one

  if (LOG_TEXT) console.log(`CUSTOMER ${short(psid)}: ${text}`);
  sendAction(psid, "mark_seen");
  sendAction(psid, "typing_on");
  enqueue(psid, text);
}

function handleWebhook(body) {
  if (!body || body.object !== "page") return;
  for (const entry of body.entry || []) {
    if (entry.standby && entry.standby.length) {
      console.warn(
        `Got "standby" events for page ${entry.id}: this app is not the Page's default app, so it can't reply. ` +
        "Set it as the default app under the Page's Conversation Routing settings: https://www.facebook.com/settings?tab=msgr_conversation_routing"
      );
    }
    for (const event of entry.messaging || []) {
      handleEvent(event, entry.id).catch((err) => logError("handleEvent", err));
    }
  }
}

// ---------- Web server ----------
function hasValidSignature(req) {
  const header = req.get("x-hub-signature-256") || "";
  if (!header.startsWith("sha256=") || !req.rawBody) return false;
  const expected = crypto.createHmac("sha256", env.APP_SECRET).update(req.rawBody).digest();
  const given = Buffer.from(header.slice(7), "hex");
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

const app = express();
app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));

app.get("/", (_req, res) => res.send("Server is running v3"));

// Meta calls this once when you set up the webhook.
app.get("/webhook", (req, res) => {
  if (req.query["hub.mode"] === "subscribe" && req.query["hub.verify_token"] === env.VERIFY_TOKEN) {
    return res.status(200).send(req.query["hub.challenge"]);
  }
  return res.sendStatus(403);
});

app.post("/webhook", (req, res) => {
  if (!hasValidSignature(req)) {
    console.warn("Rejected webhook call with a missing or wrong signature");
    return res.sendStatus(403);
  }
  res.sendStatus(200); // tell Meta "got it" right away; the reply is sent after
  try {
    handleWebhook(req.body);
  } catch (err) {
    logError("handleWebhook", err);
  }
});

// Bad JSON and other request errors get a clean response instead of a crash.
app.use((err, _req, res, _next) => {
  logError("express", err);
  res.sendStatus(400);
});

if (require.main === module) {
  const PORT = env.PORT || 10000;
  app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
}

module.exports = { app, sessions, isLeadComplete, normalizeZip };
