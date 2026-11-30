// ai.js: builds the prompt and asks Claude for the next reply.
// Claude answers in structured JSON (reply + details collected so far), so
// saving a lead never depends on fishing a JSON block out of a chat message.

const API_URL = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2026-10-21";
// Claude Haiku 5.5: Anthropic's fastest model. Change with the AI_MODEL env var.
const MODEL = process.env.AI_MODEL || "claude-haiku-5-5";
// Effort: low = fastest, recommended for chat. Raise to medium if it slips on the script.
const EFFORT = process.env.AI_EFFORT || "low";
// Thinking: Haiku 5.5 thinks a little before replying when it decides to.
// Set AI_THINKING=off for the fastest replies.
const THINKING_OFF = process.env.AI_THINKING === "off";
const TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS || 20000);

// Today's date in the business's time zone, plus a helper for "N days from today".
function localDate(timeZone, now = new Date()) {
  const parts = {};
  for (const p of new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "numeric", day: "numeric",
  }).formatToParts(now)) parts[p.type] = p.value;

  const noonUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), 12);
  const label = (ms, withYear) => new Date(ms).toLocaleDateString("en-US", {
    timeZone: "UTC", weekday: "long", month: "long", day: "numeric", ...(withYear ? { year: "numeric" } : {}),
  });

  return {
    weekday: new Date(noonUtc).getUTCDay(), // 0 = Sunday ... 5 = Friday
    label: label(noonUtc, true), // "Monday, November 30, 2026"
    time: new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).format(now),
    addDays: (n) => label(noonUtc + n * 86400000, false), // "Friday, December 4"
  };
}

// Names of the button sets in business.js, plus "none".
const buttonSetNames = (business) => ["none", ...Object.keys(business.quickReplies || {})];

function describeButtons(business) {
  const sets = Object.entries(business.quickReplies || {});
  if (!sets.length) return 'Always set "buttons" to "none".';
  const lines = sets.map(([name, titles]) => `- "${name}": ${titles.join(" | ")}`);
  return `"buttons" adds tappable buttons under your reply. Use a set only where the sales flow says to; otherwise "none". Don't type the button labels as a list in your reply. Sets:\n${lines.join("\n")}`;
}

// JSON schema Claude must follow (structured outputs). Every field is required;
// fields not known yet come back as null.
function buildSchema(business) {
  const fields = {};
  for (const [key, f] of Object.entries(business.leadFields)) {
    fields[key] = { type: [f.type, "null"], description: f.label };
  }
  fields.acceptedOffer = {
    type: "boolean",
    description: `True once the customer has clearly said yes to the ${business.offerName}`,
  };

  return {
    type: "object",
    additionalProperties: false,
    required: ["reply", "buttons", "asksToBook", "customerWantsToBook", "collected"],
    properties: {
      reply: { type: "string", description: "Next message to the customer, plain text" },
      asksToBook: {
        type: "boolean",
        description: "True if THIS reply offers or asks the customer to schedule or book",
      },
      customerWantsToBook: {
        type: "boolean",
        description:
          "True if the customer's latest message says they want to book: yes, asks to schedule or how to get started, asks what days are available, or taps Schedule appointment",
      },
      buttons: {
        type: "string",
        enum: buttonSetNames(business),
        description: 'Tappable buttons to show under this reply, or "none"',
      },
      collected: {
        type: "object",
        additionalProperties: false,
        required: Object.keys(fields),
        properties: fields,
      },
    },
  };
}

function describeKnown(business, collected) {
  const lines = Object.entries(business.leadFields).map(([key, f]) => {
    const v = collected[key];
    return `- ${f.label}: ${v === null || v === undefined || v === "" ? "not given yet" : v}`;
  });
  lines.push(`- Said yes to the ${business.offerName}: ${collected.acceptedOffer ? "yes" : "no"}`);
  lines.push(`- You've already asked them to book: ${collected.askedToBook ? "yes" : "no"}`);
  return lines.join("\n");
}

// Two parts: the part that never changes for a business (cached by Claude, so
// replies are faster and cheaper), and the part that changes every message.
function buildSystemParts(business, { collected = {}, leadSaved = false, now = new Date(), extraNote = "" } = {}) {
  const owner = business.ownerName;
  const fixed = `${business.salesScript}

---
ALWAYS
- You are an AI assistant and the customer has been told so. If asked whether you're a real person, say you're ${business.businessName}'s AI assistant and ${owner} can follow up personally.
- Only use the prices, policies and details above. Never offer discounts, change prices, or promise anything that isn't listed. If unsure, say ${owner} will follow up.
- Don't tell the customer an appointment is confirmed or guaranteed. ${owner} confirms every appointment.
- Stay on topic. Politely decline anything unrelated to ${business.businessName}.
- Offer to book at most once. If WHAT YOU KNOW says you've already asked, don't offer or ask again unless the customer's latest message says they want to book.
- A message like "[Customer sent a photo...]" means they sent something you can't see or hear. Thank them and ask them to type what they need.
- Plain text only: no markdown, no bullet symbols.

OUTPUT
Respond with JSON only. "reply" is your next message to the customer. "asksToBook": does this reply offer or ask to schedule? "customerWantsToBook": does the customer's latest message say they want to book? "collected" repeats every detail the customer has given in this conversation, with null for anything not given yet.
${describeButtons(business)}`;

  const today = localDate(business.timeZone, now);
  const changing = `TODAY
It is ${today.label}, ${today.time} (${business.timeZone} time).
${business.dateNotes ? business.dateNotes(today) : ""}

WHAT YOU KNOW SO FAR
${describeKnown(business, collected)}
${leadSaved ? `The customer's request has already been sent to ${owner}. Don't collect their details again; just help with any other questions.` : ""}${extraNote ? `\n\nIMPORTANT\n${extraNote}` : ""}`;

  return [fixed, changing];
}

const buildSystemPrompt = (business, state) => buildSystemParts(business, state).join("\n\n");

// Claude needs the conversation to start with the customer, and works best when
// turns alternate. Back-to-back customer messages are joined into one turn.
function toClaudeMessages(history) {
  const out = [];
  for (const m of history) {
    if (!out.length && m.role !== "user") continue;
    const last = out[out.length - 1];
    if (last && last.role === m.role) last.content += `\n${m.content}`;
    else out.push({ role: m.role, content: m.content });
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One retry for timeouts, rate limits (429), overload (529) and server errors.
async function callClaude(body) {
  let lastError;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(API_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": process.env.ANTHROPIC_API_KEY,
          "anthropic-version": API_VERSION,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.ok) return await res.json();
      const detail = (await res.text()).slice(0, 300);
      lastError = new Error(`Claude API HTTP ${res.status}: ${detail}`);
      if (res.status !== 429 && res.status < 500) break; // bad key or bad request: retrying won't help
    } catch (err) {
      lastError = err; // network error or timeout
    }
    if (attempt < 2) await sleep(1000);
  }
  throw lastError;
}

// Returns { reply, buttons, asksToBook, customerWantsToBook, collected }. Throws if Claude fails; the caller sends a fallback.
async function getAiTurn({ business, history, collected, leadSaved, now, extraNote }) {
  const [fixed, changing] = buildSystemParts(business, { collected, leadSaved, now, extraNote });
  const body = {
    model: MODEL,
    max_tokens: 2000, // includes any thinking, so leave room
    system: [
      { type: "text", text: fixed, cache_control: { type: "ephemeral" } },
      { type: "text", text: changing },
    ],
    messages: toClaudeMessages(history),
    output_config: { effort: EFFORT, format: { type: "json_schema", schema: buildSchema(business) } },
  };
  if (THINKING_OFF) body.thinking = { type: "disabled" };
  if (!body.messages.length) throw new Error("No customer message to answer");

  const data = await callClaude(body);
  if (data.stop_reason === "refusal") throw new Error("Claude declined to answer");
  if (data.stop_reason === "max_tokens") throw new Error("Claude reply was cut off (max_tokens)");

  const textBlock = (data.content || []).find((b) => b.type === "text");
  if (!textBlock) throw new Error("Claude returned no text");
  const parsed = JSON.parse(textBlock.text);
  const reply = typeof parsed.reply === "string" ? parsed.reply.trim() : "";
  if (!reply) throw new Error("Claude reply was empty");
  const buttons = buttonSetNames(business).includes(parsed.buttons) ? parsed.buttons : "none";
  return {
    reply,
    buttons,
    asksToBook: parsed.asksToBook === true,
    customerWantsToBook: parsed.customerWantsToBook === true,
    collected: parsed.collected || {},
  };
}

module.exports = { getAiTurn, buildSystemPrompt, buildSystemParts, buildSchema, localDate, toClaudeMessages, MODEL };
