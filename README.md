# messenger-ai-bot

AI sales assistant for a Facebook Page's Messenger inbox. It answers in seconds, qualifies the lead, quotes, collects details, saves the lead to a Google Sheet and emails the owner.

| File | What it does |
| --- | --- |
| `index.js` | Messenger webhook: security check, fast replies, one answer per message, lead saving, alerts |
| `ai.js` | Prompt, today's date, Claude API call with structured output |
| `business.js` | Everything about one business: prices, ZIPs, lead fields, sales script |
| `apps-script/Code.gs` | Google Sheet script: saves leads, emails the owner, emails you alerts |

## Setup

1. **Environment variables.** Copy `.env.example` and fill it in. The server refuses to start if a required one is missing.
2. **Google Sheet.** Paste `apps-script/Code.gs` into the sheet's Apps Script, fill in the settings at the top, run `testEmail` once, then deploy a new version.
3. **Meta webhook.** Callback URL `https://YOUR-HOST/webhook`, verify token = `VERIFY_TOKEN`. Subscribe to `messages` and `messaging_postbacks`. Also subscribe to `message_echoes` and set `META_APP_ID` if you want the bot to step back when someone replies from the inbox.
4. **Hosting.** Use an always-on instance. A free instance that sleeps when idle makes the first reply after a quiet period slow.

## If Facebook's automatic replies show up instead of the bot

Check these in order:

1. **App access.** Until the app has Advanced Access for `pages_messaging` (App Review), the bot only answers people who have a role on the app. Everyone else gets nothing from the bot, only the Page's own automated replies.
2. **Conversation Routing.** If the logs say `Got "standby" events`, the bot isn't the Page's default app and can't reply. Set it as the default app in the Page's Conversation Routing settings.
3. **Meta Business Suite automations.** Instant reply, away messages and FAQ replies fire on their own. Turn them off once the bot is live, or customers get both. With `META_APP_ID` set, an automated reply also pauses the bot for that customer.
4. **Slow server.** Check that the host isn't sleeping.

## AI model

The bot uses Claude Haiku 5.5 (`claude-haiku-5-5`) through the Claude API. Settings:

- `AI_EFFORT`: `low` (default, fastest) or `medium` if the bot slips on the script.
- `AI_THINKING=off`: skips thinking before each reply for the fastest answers.
- `AI_MODEL`: switch models, for example `claude-sonnet-5-5` if Haiku isn't good enough. Sonnet costs more.

The fixed part of the prompt (the sales script and rules) is cached, so replies in the same conversation are faster and cheaper. The first reply after a schema change is slower while Claude prepares the format.

## Tests

`npm test` runs the bot against fake Meta, Claude and Sheet servers. No real messages are sent.

## Known limits

- Conversations are kept in memory. A restart or deploy forgets open conversations, but saved leads are safe in the sheet. Next step: a small database.
- One Page per server for now (`PAGE_ACCESS_TOKEN`). Multi-client support comes next.
- No calendar booking. The owner confirms each appointment from the email.
