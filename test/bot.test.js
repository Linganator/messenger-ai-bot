// Runs the real server against fake Meta, Claude and Google Sheet endpoints.
// Nothing leaves this machine. Run with: npm test

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const APP_SECRET = "test-app-secret";
Object.assign(process.env, {
  PAGE_ACCESS_TOKEN: "test-page-token",
  APP_SECRET,
  VERIFY_TOKEN: "test-verify-token",
  ANTHROPIC_API_KEY: "test-anthropic-key",
  GOOGLE_SCRIPT_URL: "https://script.google.com/macros/s/TEST/exec",
  SHEET_SECRET: "test-sheet-secret",
  META_APP_ID: "APP1",
  ADMIN_PSIDS: "ADMIN1",
  DEBOUNCE_MS: "200",
});

// ---------- Fake outside services ----------
const realFetch = globalThis.fetch;
let calls;
let aiHandler;
let sheetHandler;
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });

const EMPTY = { zip: null, dogs: null, preferredDay: null, firstName: null, lastName: null, streetAddress: null, phone: null, acceptedOffer: false };
const aiSays = (reply, collected = {}, buttons = "none", flags = {}) =>
  json({
    type: "message", role: "assistant", stop_reason: "end_turn",
    content: [
      { type: "thinking", thinking: "", signature: "x" }, // Haiku 5.5 may think first
      { type: "text", text: JSON.stringify({ reply, buttons, asksToBook: false, customerWantsToBook: false, ...flags, collected: { ...EMPTY, ...collected } }) },
    ],
  });
const systemText = (body) => body.system.map((b) => b.text).join("\n\n");

function resetFakes() {
  calls = { ai: [], aiHeaders: [], send: [], sheet: [] };
  aiHandler = async () => aiSays("Hi, I'm The Scoop Crew's AI scheduling assistant. How can I help?");
  sheetHandler = async () => json({ ok: true });
}

globalThis.fetch = async (url, opts = {}) => {
  url = String(url);
  if (url.startsWith("http://127.0.0.1")) return realFetch(url, opts);
  const body = opts.body ? JSON.parse(opts.body) : null;
  if (url.startsWith("https://api.anthropic.com/")) { calls.ai.push(body); calls.aiHeaders.push(opts.headers); return aiHandler(body); }
  if (url.startsWith("https://graph.facebook.com/")) { calls.send.push(body); return json({ recipient_id: body.recipient.id }); }
  if (url.startsWith("https://script.google.com/")) { calls.sheet.push(body); return sheetHandler(body); }
  throw new Error(`Unexpected fetch to ${url}`);
};

const { app, sessions } = require("../index.js");
const business = require("../business.js");
const { localDate, buildSchema, toClaudeMessages } = require("../ai.js");

let server, base;
test.before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());
test.beforeEach(resetFakes);

// ---------- Helpers ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(check, ms = 3000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (check()) return;
    await sleep(20);
  }
  throw new Error("Timed out waiting for condition");
}
let midCounter = 0;
const newMid = () => `mid.${++midCounter}`;
const messagesSentTo = (psid) => calls.send.filter((b) => b.message && b.recipient.id === psid).map((b) => b.message);
const textsSentTo = (psid) => calls.send.filter((b) => b.message && b.recipient.id === psid).map((b) => b.message.text);

function messageEvent(psid, message) {
  return { object: "page", entry: [{ id: "PAGE1", time: Date.now(), messaging: [
    { sender: { id: psid }, recipient: { id: "PAGE1" }, timestamp: Date.now(), message },
  ] }] };
}

async function post(body, { secret = APP_SECRET, raw } = {}) {
  const payload = raw ?? JSON.stringify(body);
  const headers = { "Content-Type": "application/json" };
  if (secret) headers["X-Hub-Signature-256"] = "sha256=" + crypto.createHmac("sha256", secret).update(payload).digest("hex");
  return realFetch(`${base}/webhook`, { method: "POST", headers, body: payload });
}
const say = (psid, text, mid = newMid()) => post(messageEvent(psid, { mid, text }));

// ---------- Security ----------
test("webhook verification only accepts the right token", async () => {
  const ok = await realFetch(`${base}/webhook?hub.mode=subscribe&hub.verify_token=test-verify-token&hub.challenge=abc`);
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), "abc");
  const bad = await realFetch(`${base}/webhook?hub.mode=subscribe&hub.verify_token=12345&hub.challenge=abc`);
  assert.equal(bad.status, 403);
});

test("unsigned or wrongly signed messages are rejected and never reach the AI", async () => {
  const body = messageEvent("U-SEC", { mid: newMid(), text: "hi" });
  assert.equal((await post(body, { secret: null })).status, 403);
  assert.equal((await post(body, { secret: "wrong-secret" })).status, 403);
  await sleep(400);
  assert.equal(calls.ai.length, 0);
});

test("malformed JSON gets a 400 and the server stays up", async () => {
  const res = await post(null, { raw: "{not json" });
  assert.equal(res.status, 400);
  assert.equal((await realFetch(base)).status, 200);
});

// ---------- Speed and duplicates ----------
test("Meta gets 200 right away, even when the AI is slow", async () => {
  aiHandler = async () => { await sleep(1500); return aiSays("I'm the AI assistant. How can I help?"); };
  const start = Date.now();
  const res = await say("U-FAST", "hi");
  assert.equal(res.status, 200);
  assert.ok(Date.now() - start < 300, `took ${Date.now() - start} ms`);
  // Seen + typing indicator go out immediately
  await waitFor(() => calls.send.some((b) => b.recipient.id === "U-FAST" && b.sender_action === "typing_on"), 300);
  await waitFor(() => textsSentTo("U-FAST").length === 1, 3000);
});

test("Meta retrying the same message does not produce a second reply", async () => {
  const mid = newMid();
  await say("U-DUP", "how much?", mid);
  await say("U-DUP", "how much?", mid);
  await say("U-DUP", "how much?", mid);
  await waitFor(() => textsSentTo("U-DUP").length >= 1);
  await sleep(400);
  assert.equal(calls.ai.length, 1);
  assert.equal(textsSentTo("U-DUP").length, 1);
});

test("two quick messages get one combined answer", async () => {
  await say("U-BURST", "hi");
  await sleep(50);
  await say("U-BURST", "how much for 2 dogs?");
  await waitFor(() => textsSentTo("U-BURST").length === 1);
  await sleep(400);
  assert.equal(calls.ai.length, 1);
  // Back-to-back customer messages become one turn for Claude
  assert.deepEqual(calls.ai[0].messages, [{ role: "user", content: "hi\nhow much for 2 dogs?" }]);
});

test("a message sent while the bot is answering is handled next, in order", async () => {
  aiHandler = async (body) => {
    await sleep(600);
    return aiSays(`AI answer ${body.messages.filter((m) => m.role === "user").length}`);
  };
  await say("U-ORDER", "first");
  await sleep(350); // AI is now busy with "first"
  await say("U-ORDER", "second");
  await waitFor(() => textsSentTo("U-ORDER").length === 2, 4000);
  assert.deepEqual(textsSentTo("U-ORDER"), ["AI answer 1", "AI answer 2"]);
  const roles = calls.ai[1].messages.map((m) => `${m.role}:${m.content}`);
  assert.deepEqual(roles, ["user:first", "assistant:AI answer 1", "user:second"]);
});

// ---------- Failures ----------
test("a Claude network failure sends the fallback, alerts you, and doesn't crash", async () => {
  aiHandler = async () => { throw new TypeError("fetch failed"); };
  await say("U-DOWN", "hello?");
  await waitFor(() => textsSentTo("U-DOWN").length === 1, 5000);
  assert.match(textsSentTo("U-DOWN")[0], /technical issue/);
  assert.match(textsSentTo("U-DOWN")[0], /AI scheduling assistant/); // disclosure still added
  await waitFor(() => calls.sheet.some((c) => c.type === "alert"));
  assert.equal(calls.ai.length, 2); // retried once
  assert.equal((await realFetch(base)).status, 200);
});

test("a Claude error page (non-JSON) doesn't crash the server", async () => {
  aiHandler = async () => new Response("<html>502 Bad Gateway</html>", { status: 502 });
  await say("U-502", "hi");
  await waitFor(() => textsSentTo("U-502").length === 1, 5000);
  assert.equal((await realFetch(base)).status, 200);
});

// ---------- Leads ----------
const FULL = { zip: "68118", dogs: 2, preferredDay: "Friday, December 4", firstName: "Pat", lastName: "Lee", streetAddress: "123 Main St", phone: "402-555-0100", acceptedOffer: true };

test("a complete lead is saved once, with the Messenger ID, and not saved again", async () => {
  aiHandler = async () => aiSays("Thanks Pat! Greg will text you to confirm.", FULL);
  await say("U-LEAD", "402-555-0100");
  await waitFor(() => calls.sheet.some((c) => c.type === "lead"));
  const lead = calls.sheet.find((c) => c.type === "lead");
  assert.equal(lead.secret, "test-sheet-secret");
  assert.equal(lead.row.messengerId, "U-LEAD");
  assert.equal(lead.row.pageId, "PAGE1");
  assert.equal(lead.row.weeklyQuote, "$30/week");
  assert.equal(lead.row.firstName, "Pat");

  await say("U-LEAD", "thanks!");
  await waitFor(() => calls.ai.length === 2);
  await sleep(300);
  assert.equal(calls.sheet.filter((c) => c.type === "lead").length, 1);
  assert.match(systemText(calls.ai[1]), /already been sent to Greg/);
});

test("no lead is saved until the customer says yes and every detail is known", async () => {
  aiHandler = async () => aiSays("What's your phone number?", { ...FULL, phone: null });
  await say("U-PARTIAL", "123 Main St");
  await waitFor(() => textsSentTo("U-PARTIAL").length === 1);
  await sleep(200);
  assert.equal(calls.sheet.filter((c) => c.type === "lead").length, 0);
});

test("details from earlier turns are kept even if the AI forgets them later", async () => {
  aiHandler = async () => aiSays("How many dogs?", { zip: "68118" });
  await say("U-MEM", "68118");
  await waitFor(() => calls.ai.length === 1);
  aiHandler = async () => aiSays("Got it.", { dogs: 1 }); // AI returns null for zip this time
  await say("U-MEM", "1 dog");
  await waitFor(() => textsSentTo("U-MEM").length === 2);
  assert.equal(sessions.get("U-MEM").collected.zip, "68118");
  assert.match(systemText(calls.ai[1]), /ZIP code: 68118/);
});

test("an out-of-area ZIP is saved to Area interest once", async () => {
  aiHandler = async () => aiSays("Thanks for reaching out! I've noted your ZIP code.", { zip: "68022" });
  await say("U-AREA", "68022");
  await waitFor(() => calls.sheet.some((c) => c.type === "area_interest"));
  await say("U-AREA", "ok thanks");
  await waitFor(() => calls.ai.length === 2);
  await sleep(300);
  const rows = calls.sheet.filter((c) => c.type === "area_interest");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].row.zip, "68022");
  assert.equal(calls.sheet.filter((c) => c.type === "lead").length, 0);
});

test("an out-of-area customer who says yes is not saved as a lead", async () => {
  aiHandler = async () => aiSays("Thanks!", { ...FULL, zip: "68022" });
  await say("U-AREA2", "yes");
  await waitFor(() => textsSentTo("U-AREA2").length === 1);
  await sleep(200);
  assert.equal(calls.sheet.filter((c) => c.type === "lead").length, 0);
});

test("an old Apps Script that doesn't confirm still saves once and alerts you to update it", async () => {
  sheetHandler = async () => new Response("<html>Saved</html>", { status: 200 });
  aiHandler = async () => aiSays("Thanks!", FULL);
  await say("U-OLDSCRIPT", "402-555-0100");
  await waitFor(() => calls.sheet.some((c) => c.type === "alert" && /needs updating/.test(c.subject)));
  await say("U-OLDSCRIPT", "thanks");
  await waitFor(() => calls.ai.length === 2);
  await sleep(300);
  assert.equal(calls.sheet.filter((c) => c.type === "lead").length, 1);
});

test("a failing sheet is retried on later messages, then you're alerted", async () => {
  sheetHandler = async (b) => (b.type === "lead" ? json({ ok: false, error: "quota" }) : json({ ok: true }));
  aiHandler = async () => aiSays("Thanks!", FULL);
  for (let i = 0; i < 4; i++) {
    await say("U-SHEETFAIL", `msg ${i}`);
    await waitFor(() => textsSentTo("U-SHEETFAIL").length === i + 1);
    await sleep(100);
  }
  assert.equal(calls.sheet.filter((c) => c.type === "lead").length, 3);
  assert.ok(calls.sheet.some((c) => c.type === "alert" && /could not be saved/.test(c.subject)));
});

// ---------- Honesty and handoff ----------
test("the first reply always discloses AI, even if the model forgets", async () => {
  aiHandler = async () => aiSays("Sure, how many dogs do you have?");
  await say("U-DISC", "quote please");
  await waitFor(() => textsSentTo("U-DISC").length === 1);
  assert.match(textsSentTo("U-DISC")[0], /^Hi! I'm The Scoop Crew's AI scheduling assistant\. Sure/);
  await say("U-DISC", "2");
  await waitFor(() => textsSentTo("U-DISC").length === 2);
  assert.equal(textsSentTo("U-DISC")[1], "Sure, how many dogs do you have?");
});

test("when a person replies from the inbox, the bot stays quiet for that customer", async () => {
  await post({ object: "page", entry: [{ id: "PAGE1", messaging: [{
    sender: { id: "PAGE1" }, recipient: { id: "U-HUMAN" }, timestamp: Date.now(),
    message: { mid: newMid(), is_echo: true, app_id: 263902037430900, text: "Hi, this is the owner" },
  }] }] });
  await say("U-HUMAN", "great, thanks!");
  await sleep(500);
  assert.equal(calls.ai.length, 0);
  assert.equal(textsSentTo("U-HUMAN").length, 0);
});

test("the bot's own echoes don't pause it", async () => {
  await post({ object: "page", entry: [{ id: "PAGE1", messaging: [{
    sender: { id: "PAGE1" }, recipient: { id: "U-OWNECHO" }, timestamp: Date.now(),
    message: { mid: newMid(), is_echo: true, app_id: "APP1", text: "bot text" },
  }] }] });
  await say("U-OWNECHO", "hi");
  await waitFor(() => textsSentTo("U-OWNECHO").length === 1);
});

// ---------- Other message types ----------
test("photos reach the AI as a note it can respond to", async () => {
  await post(messageEvent("U-PHOTO", { mid: newMid(), attachments: [{ type: "image", payload: { url: "https://x" } }] }));
  await waitFor(() => calls.ai.length === 1);
  const last = calls.ai[0].messages.at(-1);
  assert.match(last.content, /\[Customer sent a photo/);
});

test("thumbs-up stickers get no reply", async () => {
  await post(messageEvent("U-STICKER", { mid: newMid(), sticker_id: 369239263222822, attachments: [{ type: "image", payload: {} }] }));
  await sleep(500);
  assert.equal(calls.ai.length, 0);
});

test("the Get Started button gets an answer", async () => {
  await post({ object: "page", entry: [{ id: "PAGE1", messaging: [{
    sender: { id: "U-POSTBACK" }, recipient: { id: "PAGE1" }, timestamp: Date.now(),
    postback: { mid: newMid(), title: "Get Started", payload: "GET_STARTED" },
  }] }] });
  await waitFor(() => textsSentTo("U-POSTBACK").length === 1);
});

test("only admins can use reset", async () => {
  await say("U-CUSTOMER", "reset");
  await waitFor(() => calls.ai.length === 1); // treated as a normal message
  await say("ADMIN1", "reset");
  await waitFor(() => textsSentTo("ADMIN1").length === 1);
  assert.equal(textsSentTo("ADMIN1")[0], "Conversation reset.");
  assert.equal(calls.ai.length, 1);
});

// ---------- AI request ----------
test("the Claude request uses Haiku 5.5, structured output, caching and today's date", async () => {
  await say("U-REQ", "hi");
  await waitFor(() => calls.ai.length === 1);
  const body = calls.ai[0];
  const headers = calls.aiHeaders[0];
  assert.equal(headers["x-api-key"], "test-anthropic-key");
  assert.equal(headers["anthropic-version"], "2026-10-21");
  assert.equal(body.model, "claude-haiku-5-5");
  assert.equal(body.output_config.effort, "low");
  assert.equal(body.output_config.format.type, "json_schema");
  assert.ok(body.max_tokens >= 1000);
  for (const banned of ["temperature", "top_p", "top_k", "response_format"]) assert.equal(body[banned], undefined);
  // The fixed part is cached; the date lives only in the changing part so the cache stays valid
  assert.deepEqual(body.system[0].cache_control, { type: "ephemeral" });
  assert.equal(body.system[1].cache_control, undefined);
  assert.doesNotMatch(body.system[0].text, /It is \w+day/);
  assert.match(body.system[1].text, /It is \w+day, \w+ \d+, \d{4}/);
  assert.match(body.system[1].text, /Next available Friday: Friday,/);
  assert.match(body.system[0].text, /SALES FLOW/);
});

test("schema fits Claude's structured-output rules", () => {
  const s = buildSchema(business);
  assert.deepEqual(s.required.sort(), Object.keys(s.properties).sort());
  assert.equal(s.additionalProperties, false);
  const c = s.properties.collected;
  assert.deepEqual(c.required.sort(), Object.keys(c.properties).sort()); // 0 optional params
  assert.equal(c.additionalProperties, false);
  const unions = Object.values(c.properties).filter((p) => Array.isArray(p.type)).length;
  assert.ok(unions <= 16, `${unions} union-type fields (limit 16)`);
});

test("trimmed history that starts with the bot's reply is fixed before sending", () => {
  const msgs = toClaudeMessages([
    { role: "assistant", content: "old bot line" },
    { role: "user", content: "a" },
    { role: "user", content: "b" },
    { role: "assistant", content: "c" },
  ]);
  assert.deepEqual(msgs, [{ role: "user", content: "a\nb" }, { role: "assistant", content: "c" }]);
});

test("a Claude refusal or cut-off reply sends the fallback instead of breaking", async () => {
  aiHandler = async () => json({ type: "message", stop_reason: "refusal", content: [{ type: "text", text: "I can't help with that." }] });
  await say("U-REFUSE", "something odd");
  await waitFor(() => textsSentTo("U-REFUSE").length === 1);
  assert.match(textsSentTo("U-REFUSE")[0], /technical issue/);

  aiHandler = async () => json({ type: "message", stop_reason: "max_tokens", content: [{ type: "text", text: '{"reply":"cut' }] });
  await say("U-CUTOFF", "hi");
  await waitFor(() => textsSentTo("U-CUTOFF").length === 1);
  assert.match(textsSentTo("U-CUTOFF")[0], /technical issue/);
});

test("Claude overloaded (529) is retried once", async () => {
  let n = 0;
  aiHandler = async () => (++n === 1 ? json({ type: "error", error: { type: "overloaded_error" } }, 529) : aiSays("I'm the AI assistant. Hi!"));
  await say("U-529", "hi");
  await waitFor(() => textsSentTo("U-529").length === 1, 5000);
  assert.equal(textsSentTo("U-529")[0], "I'm the AI assistant. Hi!");
  assert.equal(calls.ai.length, 2);
});

// ---------- Dates ----------
const notesFor = (iso) => business.dateNotes(localDate("America/Chicago", new Date(iso)));

test("Sunday: next Friday is this week's", () => {
  assert.match(notesFor("2026-11-29T17:48:00Z"), /Next available Friday: Friday, December 4\./);
});
test("Friday: no same-day, so next Friday", () => {
  assert.match(notesFor("2026-12-04T16:00:00Z"), /Next available Friday: Friday, December 11\./);
});
test("Thursday 11:30pm in Omaha (already Friday in UTC) still counts as Thursday", () => {
  const today = localDate("America/Chicago", new Date("2026-12-04T05:30:00Z"));
  assert.equal(today.weekday, 4);
  assert.match(business.dateNotes(today), /Next available Friday: Friday, December 4\./);
});

// ---------- Buttons and asking once ----------
test("the menu reply comes with three tappable buttons", async () => {
  aiHandler = async () => aiSays("Hi, I'm The Scoop Crew's AI scheduling assistant. How would you like to proceed?", {}, "menu");
  await say("U-MENU", "hi");
  await waitFor(() => messagesSentTo("U-MENU").length === 1);
  const qr = messagesSentTo("U-MENU")[0].quick_replies;
  assert.deepEqual(qr.map((q) => q.title), ["Get a quote", "Learn about services", "Schedule appointment"]);
  for (const q of qr) {
    assert.equal(q.content_type, "text");
    assert.ok(q.title.length <= 20, `${q.title} is over 20 characters`);
    assert.match(q.payload, /^QR_[A-Z0-9_]+$/);
  }
});

test("replies without buttons don't send any", async () => {
  await say("U-NOBTN", "hi");
  await waitFor(() => messagesSentTo("U-NOBTN").length === 1);
  assert.equal(messagesSentTo("U-NOBTN")[0].quick_replies, undefined);
});

test("tapping a button reaches the AI as that text", async () => {
  await post(messageEvent("U-TAP", { mid: newMid(), text: "Get a quote", quick_reply: { payload: "QR_GET_A_QUOTE" } }));
  await waitFor(() => calls.ai.length === 1);
  assert.deepEqual(calls.ai[0].messages, [{ role: "user", content: "Get a quote" }]);
});

test("every button title in business.js fits Messenger's 20-character limit", () => {
  for (const [set, titles] of Object.entries(business.quickReplies)) {
    assert.ok(titles.length <= 13, `${set} has more than 13 buttons`);
    for (const t of titles) assert.ok(t.length <= 20, `"${t}" is ${t.length} characters`);
  }
});

test("the prompt no longer forces a question in every reply", () => {
  const { buildSystemPrompt } = require("../ai.js");
  const prompt = buildSystemPrompt(business);
  assert.doesNotMatch(prompt, /exactly one question/i);
  assert.match(prompt, /at most one question/i);
  assert.match(prompt, /Offer to book at most once/);
  assert.match(prompt, /"menu": Get a quote \| Learn about services \| Schedule appointment/);
});

test("schema offers only real button sets", () => {
  const s = buildSchema(business);
  assert.deepEqual(s.properties.buttons.enum, ["none", "menu"]);
  assert.ok(s.required.includes("buttons"));
  assert.ok(s.required.includes("asksToBook") && s.required.includes("customerWantsToBook"));
  assert.equal(s.properties.collected.properties.askedToBook, undefined); // the code tracks this now
});

// ---------- Offer to book once (Greg's 2026-11-30 test conversation) ----------
const QUOTE = "Your price for weekly cleaning would be $20 per week, but we're offering a new customer cleanup special, which is only $20 for your first cleanup with no subscription. Would you like to schedule your $20 first cleanup for Friday, December 4?";

test("replay: after the quote, a question about rain gets an answer with no second offer", async () => {
  aiHandler = async () => aiSays(QUOTE, { zip: "68118", dogs: 1 }, "none", { asksToBook: true });
  await say("U-RAIN", "68118, 1 dog");
  await waitFor(() => textsSentTo("U-RAIN").length === 1);

  // The model tries to re-offer, like it did in the real test; the rewrite drops it
  const draft = "We try to complete Friday service as scheduled. Would you still like to go ahead with your first cleanup on Friday, December 4?";
  const fixed = "Good question! We try to complete Friday service as scheduled, even with weather. If service is delayed, Greg will follow up with you personally.";
  aiHandler = async (body) =>
    systemText(body).includes("Your draft reply offered to schedule again")
      ? aiSays(fixed, { zip: "68118", dogs: 1 })
      : aiSays(draft, { zip: "68118", dogs: 1 }, "none", { asksToBook: true });
  await say("U-RAIN", "What if it rains?");
  await waitFor(() => textsSentTo("U-RAIN").length === 2);
  assert.equal(textsSentTo("U-RAIN")[1], fixed);
  assert.equal(calls.ai.length, 3); // quote, draft, rewrite
  assert.match(systemText(calls.ai[1]), /already asked them to book: yes/);
});

test("the offer is allowed again when the customer says they want to book", async () => {
  aiHandler = async () => aiSays(QUOTE, { zip: "68118", dogs: 1 }, "none", { asksToBook: true });
  await say("U-WANTS", "68118, 1 dog");
  await waitFor(() => textsSentTo("U-WANTS").length === 1);
  aiHandler = async () => aiSays("Great! Would Friday, December 4 work for your first cleanup?", {}, "none", { asksToBook: true, customerWantsToBook: true });
  await say("U-WANTS", "ok how do I get started?");
  await waitFor(() => textsSentTo("U-WANTS").length === 2);
  assert.equal(calls.ai.length, 2); // no rewrite
  assert.match(textsSentTo("U-WANTS")[1], /December 4/);
});

test("the first offer (with the quote) is never blocked", async () => {
  aiHandler = async () => aiSays(QUOTE, { zip: "68118", dogs: 1 }, "none", { asksToBook: true });
  await say("U-FIRST", "68118, 1 dog");
  await waitFor(() => textsSentTo("U-FIRST").length === 1);
  assert.equal(calls.ai.length, 1);
  assert.equal(textsSentTo("U-FIRST")[0].endsWith("Friday, December 4?"), true);
});

test("dates read 'Friday, December 4', so the reply can't say 'Friday, Friday'", () => {
  const { buildSystemPrompt } = require("../ai.js");
  const prompt = buildSystemPrompt(business, { now: new Date("2026-11-30T19:00:00Z") });
  assert.match(prompt, /Next available Friday: Friday, December 4\. The Friday after that: Friday, December 11\./);
  assert.doesNotMatch(prompt, /this Friday, \[date\]/);
  assert.match(prompt, /for Friday, December 4\?/);
});
