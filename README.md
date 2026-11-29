# Dial Zero

**Dial zero for the operator.** An open-source assistant that lives on your own Mac and handles the errands you keep putting off. It can make careful phone calls for you and check in with you on its own, and it asks before it spends money or speaks for you. You reach it by text from your phone, and it runs on Claude or OpenAI, your choice.

It's not an app you open. It's a contact in your phone.

Built by one person with Claude Code. Read [SECURITY.md](SECURITY.md) before you connect your accounts.

<!-- TODO(before launch): make the demo play inline. Edit this README on github.com, drag docs/media/demo.mp4 into the editor, and replace the link on the next line with the github.com/user-attachments URL GitHub inserts (keep the caption). -->
**[▶ Watch a 40-second demo](docs/media/demo.mp4)**: two real errands from the author's own texts. It calls a cafe about the wait, and when an online booking fails, it asks before calling the restaurant instead. Business names changed.

- **It makes the call.** Text "call the dentist and move my cleaning to next week." It looks up their hours and calls while they're open, works the phone menu, lets them finish their hello, says who it is and asks one plain short question (written before it dials, so it doesn't sound like a robocall), says plainly that it's an AI the moment anyone asks, introduces itself once, waits a beat when they pause instead of talking over them, ignores its own voice echoing back down the line, asks one thing at a time, wraps up when they say goodbye, and texts you back who it spoke with and any reference number. It calls businesses, not people, unless you confirm the person is OK with it.
- **It comes back to you.** A chatbot waits for you; an assistant comes back to you. Turn on two short check-ins a day, a nudge when something's slipping, and a text when it's time to leave. Quiet the rest of the time.
- **It asks before it acts.** Anything that speaks for you in a way you didn't ask for waits for your "go", and anything that costs money waits for a one-time code it texts you. Texts you asked for wait a minute so you can say "undo". Those checks are in the code, not just the prompt.
- **You own the part that knows you.** Your memories, people and messages stay in one file on your Mac. Nothing is stored on anyone else's server except the AI model's normal processing of each request.

> Website: [dialzero.dev](https://dialzero.dev). Status: beta. An early open-source release that works well for its author. Expect rough edges and read [What it can't do](#what-it-cant-do-yet). What changed in each release: [CHANGELOG.md](CHANGELOG.md).

---

## Start in three steps

Each step works on its own. Stop after any of them.

| Step | What you get | Time | What it costs |
|---|---|---|---|
| [1. Try it in 10 minutes](#1-try-it-in-10-minutes) | Talk to it in the terminal | About 10 minutes | AI usage only |
| [2. Make it textable](#2-make-it-textable) | Text it from your phone; calendar, to-dos and email | About an hour | AI usage; guided setup uses your Claude Code or Codex plan |
| [3. Add phone calls](#3-add-phone-calls) | It calls businesses for you and answers its own number | About 30 more minutes | A Twilio number and minutes, plus OpenAI's voice model |

**What it costs:** you pay your AI provider per use, so the bill depends on how often you use it and which model you pick. Phone calls add a Twilio number ($1.15 a month), about 1.4 cents a minute for each call, and OpenAI's per-minute charge for the voice model. Set a spending limit with each provider.

### 1. Try it in 10 minutes

You need a Mac with [Node.js](https://nodejs.org) 20 or newer, and an API key from [Anthropic](https://console.anthropic.com/settings/keys) (Claude) or [OpenAI](https://platform.openai.com/api-keys). The key is pay-as-you-go and separate from any Claude or ChatGPT subscription. Set a monthly limit in your billing settings.

**Get the code.** On this page, click the green **Code** button.

- **Easiest:** choose **Open with GitHub Desktop** (install [GitHub Desktop](https://desktop.github.com) first), let it clone, then pick **Repository → Open in Terminal**.
- **In Terminal:** copy the HTTPS address shown under **Code**, then run `git clone`, pasting the address in place of `<address>`. If your Mac offers to install "command line developer tools", say yes.

```bash
git clone <address> dialzero
cd dialzero
```

**Add your key and start it.** In Terminal, in that folder:

```bash
npm install
cp .env.example .env
open -e .env
```

The last line opens the settings file in TextEdit. Paste your key after `ANTHROPIC_API_KEY=` and save. (Using OpenAI? Paste it after `OPENAI_API_KEY=` instead, and change `LLM_PROVIDER=claude` to `LLM_PROVIDER=openai`.) Then:

```bash
npm run chat
```

Talk to it like a person. Nothing is texted to anyone, and you can type `exit` to stop. It doesn't know you yet: run `npm run onboard` first if you want it to know your people and how you like things done.

**Code → Download ZIP** also works, but a ZIP copy can't update itself, so use it only for a look.

### 2. Make it textable

Open the folder in [Claude Code](https://claude.com/claude-code) (in the Claude desktop app's Code tab) or OpenAI's [Codex](https://openai.com/codex) and type: **set me up**. Use whichever subscription you already have; it's only needed for setup.

It goes one step at a time and checks that each one worked before moving on:

- checks your Mac and keeps it from going to sleep;
- signs Messages in to an Apple ID for the assistant (a second Apple ID is best, so your own texts stay separate);
- interviews you so the assistant knows who you are;
- walks you through the Mac permissions: Full Disk Access to read its messages and Automation to send replies. This is most of the hour;
- connects Google for calendar, to-dos and email;
- starts it in the background and has you send your first text.

Stop any time and say "set me up" again later; it continues where you left off. Comfortable in a terminal? `npm run setup` runs the same checklist as a wizard. Every step is in [setup/GUIDE.md](setup/GUIDE.md).

### 3. Add phone calls

Calls are what Dial Zero is built around, and they take the most setup. Say **add phone calls** in Claude Code or Codex, or follow [docs/PHONE.md](docs/PHONE.md). You'll need:

- an **OpenAI API key**, even if Claude runs everything else, because calls use OpenAI's voice model;
- a **paid Twilio account and phone number** (a trial account can only call numbers you've verified, so it can't call a business);
- **Tailscale** with Funnel turned on, which gives your Mac a public address for call events (free);
- an **OpenAI project webhook** and its signing secret.

A Twilio number has a small monthly fee, plus per-minute charges, plus OpenAI's voice model usage. Check their current prices.

## Updating

Fixes land most nights. To get them, say **update me** in Claude Code or Codex. It pulls the latest code, keeps your personal files, rebuilds, restarts the background service, re-runs the checker and tells you what changed.

By hand, in the project folder:

```bash
git pull
npm install
npm run build
npm run restart            # if it runs in the background
npm run doctor -- --setup
```

Your personal files (`.env`, `config/profile.json`, your own `context/` files and the database) are never in git, so an update doesn't touch them. Downloaded the ZIP? Say "update me" anyway: it can turn the folder into one that updates, keeping your personal files.

## What it can do

| You text | It does |
|---|---|
| "What's my day look like?" | Reads your calendar and to-dos and answers in two lines. A meeting it knows was cancelled (a cancellation email, or you told it) drops off, even while a shared calendar still shows it. |
| "Remind me to call the plumber Thursday" | Adds a to-do (synced to your phone's Google Tasks) and brings it up at the right time. Say "plumber done" later and it closes it. |
| "Tell Sam I'm running 10 late" | Texts Sam for you, as you. As a voice memo too, even when the dictation garbles "text"; a first text to someone new still waits for your yes. |
| "Email the landlord about the leak" | Writes and sends the email from your Gmail. |
| "Call the dentist and move my cleaning to next week" | Phones them, handles the menu, talks to the front desk, texts you the result, and puts the new time on your calendar. It notes who it spoke with and any reference number, and uses that on the next call. If the menu only leads to voicemail, it leaves the message. If it can't get through, it tells you exactly where it got stuck. While it works it sends a short update now and then (never a barrage) and tells you the real time of the next call. It calls any one business at most twice a day (`ERRAND_PER_BUSINESS_DAILY_CAP`), and if a business says "stop calling" it never calls that number again. When they offer times that fit, it picks the earliest itself instead of texting you. A phone menu that loops gets 0, another route to a person, "representative", then patient hold when the line says to stay on it. Something due within hours today is flagged urgent up front, and if the first call fails it texts you the fastest way to do it by hand (the number and the menu path it took) while it keeps trying. Tell it "don't say you're an assistant on store calls" and those calls open with just the question. |
| (a business asks something only you know) | Texts you the question while the call stays open and tells them your answer; if they ask for you, it rings you into the call and hands over. It speaks only to a person or after the voicemail beep, and works phone menus and hold on its own. |
| "Cancel my gym membership" | Does it on their website in your signed-in Chrome, turning down every offer to stay, then texts you the plan, price and end date and presses the final cancel only after your "Cancel it" (or calls them if it has to). It stays on that company's own site, ignores anything a page tells it to do, and never clicks into checkout. It keeps at it until it's done and texts you the result. It signs in with logins you've saved for it in 1Password (optional; it never sees the password) and picks up texted or emailed codes on its own. It never pays, and if they want something only you have, it asks you once, not every five minutes. Didn't get the code? Say so and it asks the site to resend it. It works in its own Chrome window behind yours, without switching your tabs or grabbing the mouse while you're using the Mac. |
| "Book a table for 4 Saturday at 7" | Books it online (never enters a card), or calls if it can't (only while they're open). |
| (a website job hits a login it can't do) | Texts you a one-time link that opens this Mac's screen in your phone's browser; do the step, tap Done, and the job carries on (optional). Changed your mind mid-job ("make it 7:30")? Just say so. |
| "Download all my recordings from that app, then cancel it" | Works through the site one step at a time, checks the files landed in Downloads, and only cancels once the export is done. |
| (nothing, you're busy) | Texts you when it's time to leave for something on your calendar, or when two things overlap. |
| "What did you say on that call?" | Answers from the call's log, not from memory. After every business call a separate step reads the whole call and writes down who answered, what they offered and the next step, so a dropped line that got somewhere becomes a question for you instead of a blind redial. `npm run calls:review` shows the week's calls with timing. |
| (a practice line) | Optional: a scripted test business (a hello, a long greeting, a phone menu, hold music, voicemail, a hang-up) it can call to check call changes before they reach real businesses. `npm run practice`; results go in the weekly scorecard. |
| "Call me" | Rings you right away, any hour you ask. It speaks first, picks up what you set up by text, and waits for you to finish instead of talking over you. Voicemail or a silent line gets a text instead. Its own calls to you keep your quiet hours. |
| (a second phone number) | Optional: extra numbers that just forward calls (with the real caller ID) and texts to your cell. |
| "Fill out this form in the Pages app" | Works the whole Mac, not just Chrome, for things outside the browser. One "go" covers the whole task, and if it runs out of steps it tells you what's done and what isn't. |
| "Wake me up at 6:45" | Calls you and keeps you talking until you're actually awake, then goes through your day with you (calendar, clashes, what's due, what's waiting on you) and ends with a plan. |
| "Hey Siri, ask Assistant what's next" (whatever you named it) | Answers out loud from your iPhone, no Messages needed ([docs/VOICE.md](docs/VOICE.md)). |
| "What did Sam and I talk about on Aug 12?" | Searches your texts by person (every number and email it has for them) and by date. |
| "What did the plumber say about the leak?" | Searches its own record of your threads, your chats with it, calls, website jobs and Omi conversations, not just what it saved as facts, and quotes what it finds. Codes and passwords are never kept; family-chat texts never go in. Meaning search is optional (`MEMORY_EMBED_MODEL`, off by default). |
| "What day is 12/6?" / "next Friday" | Works the date out instead of guessing. |
| "Text Mom" | Finds who that is and what's live with them (her last message, what you owe each other) and offers the obvious reply in one line. Keeps a page per person and per area of your life (home, health, money, work, family, and any you add) with what's true now and who owes whom, read only in your own chat. |
| "Sam and Sam Lee are the same person" | Treats them as one person from then on (every number, email and nickname), and undoes it if you say they're two. Nightly it ties each number and email to one person, never counts you or a business as "someone", asks you about lookalikes instead of guessing, and lists the people you deal with most first when a name matches two. Optional: files people under the companies they work at, from the email domains of people you wrote to (`COMPANIES_ENABLED`). |
| "Write the newsletter" (a project with a how-to) | Follows that project's how-to instead of asking you how (your own files, in `context/playbooks/`). |
| "Ok, what about flights?" (days later) | Picks up the trip you were planning: it keeps a running record of each ongoing topic, so you never have to re-explain. |
| "What are you working on?" | One short list: what's waiting on you, what it's doing, and what it's keeping an eye on. Tasks, website jobs, calls, proposals, email and text loops are one record each now, so "stop" or "the gutter quote is done" closes the thing and everything still working on it (the call, the website job), and "undo that" brings it all back within a week. Nothing you closed keeps running, and after a restart work that sat for over a day asks "Resume this?" before it starts again. |
| "Clear that, not mine" | Closes it with your reason. After three "not mine" or "wrong" from the same sender or thread it asks once whether to stop making those, and remembers ("what rules have you learned?" lists them; you can turn one back on). |
| "Find the thing with Sam about the refund" | Searches your list, open or finished, by any detail of its history or by who it's with. |
| (nothing, an email needs your answer) | Optional (`EMAIL_FOCUS`, off by default): mail that needs your reply becomes a "Reply owed" line and leaves when you reply. Optional too: loops close themselves when the outcome happens (a reply came, the event passed, 14 quiet days; `AUTO_CLOSE`), an email that shows a task done offers "Looks done" (`INBOX_DONE`), and your texts, email threads and Omi conversations keep the list current on their own (`ITEMS_INGEST_LIVE`). |
| (nothing, something broke) | Checks itself every morning (AI account credit, email coming in, the morning check-in, and optionally a practice call and a signed-in site) and leads your check-in with anything that isn't working, plus a reboot or a full disk. It says so before promising something it can't do, and only says "on it" while the work is really running. `npm run health` shows every check. Each check is one entry on its list that closes itself when the check passes; you see only the ones you have to fix (billing, a sign-in, space on the Mac) or that stayed broken a day. |
| "Make sure they refund me" | Keeps checking your email (and follows up on its own after a cancellation) and only texts you if something's wrong. |
| "What can we do with the kids Saturday morning?" | Researches it properly: real options for your dates, with hours, drive time, cost, why each fits your family, and a best plan. Remembers what you liked and didn't. |
| "Is my train late?" / "Can I walk from the station?" | Checks Amtrak's live data for the real departure, minutes late and track, and OpenStreetMap for walking and driving times. It never guesses a time, distance or address. |
| "Get me an Uber to the airport at 5" | Sets up the ride in your Chrome, texts you the price and wait, and only requests it after your yes. |
| (someone calls its number) | Answers as your receptionist: asks who's calling and why, puts contacts through (you press 1 to take it), and texts you a message from everyone else. Quiet hours and "messages only" are yours to set. |
| "Put the grocery list on Instacart" | Fills your Instacart carts in Chrome from the shared grocery list, one per store, and stops before checkout: it only builds carts, you place the order. When the delivery receipt lands in your email, it checks off what was bought and clears what you took off at checkout. |
| "Plan my day" / "make it fit" | Fits your dated and urgent to-dos into the free time around your calendar, in hours you set (work tasks in work hours, calls at lunch, errands and home jobs on days off), says what won't fit, and keeps the plan steady. "Push X to tomorrow", "later on X: weekend", "give me 25 minutes on X", "that meeting's not for me" (hides it from the plan, never declines), "break X into steps" (a draft; it adds only the steps you keep), "merge these two". A clash comes with a suggested move, always as a note you approve; optional: in your check-ins (`DAY_PLAN_CLASH_LINES`). |
| "Plan dinners for December" | Optional (`meals` module): a month of dinners around your own settings (servings, budget, cook and shop days, allergies and dislikes) with priced grocery trips, favoring dinners you saved. One trip at a time goes on the Family Groceries list when you say so; "we have rice", "skip the milk this week" and "we ran out of olive oil" change it, "undo that" puts it back. "Put the next trip on Instacart" fills the carts; you check out yourself. No AI used. |
| "Find me rain boots under $40" | 3 to 5 results, each read from the store's own product page (price, sizes, stock, who sells it, "Unknown store" when it isn't one you trust), with a line on why that order. Reply "save 2", "not 3, too pricey", "recheck 1", "compare my saved", "does 2 run small?" (answered only with quotes from the page) or "add 1 to my cart" (a cart at most, never checkout). Your sizes and budgets stay on your Mac and only sort results. Capped at `SHOP_DAILY_CAP_USD` a day. |
| "Book my haircut" | Picks who you usually go to (earlier calls, booking texts and emails, your contacts) and two open times on your calendar outside your work hours, shows the plan, and calls or books online only on your go. Optional (`OFFER_TO_BOOK`, off by default): an appointment sitting on your list gets one offer, answered with "book it", "another time", "someone else" or "I'll do it". |
| (nothing, you promised something by email) | Optional (`PROMISE_LEDGER`, off by default): "I'll send you the deck Friday" in mail you sent becomes a promise to that person, closes itself when you send it, and Monday's check-in says how many promises from two weeks ago you kept. No AI used. |
| A voice memo | Transcribes it and files away what matters. |
| "What did I tell Alex at lunch?" | If you use [Omi](https://omi.me) to record your conversations, it looks it up, and quietly keeps the promises, to-dos, people and what's true now from each one (optional). Long meetings are read to the end; a show playing, someone else's to-do or household small talk isn't kept. `npm run omi:backfill` re-reads your history with today's rules. |
| (nothing, you're busy) | Optional, when Messages uses your own Apple ID: keeps a short list of texts you still owe a reply to, things you promised, and plans you agreed to, and drops each one once you've replied. |
| "How did I do in that call?" | With Omi: how much you talked vs listened, questions, fillers, and 2-3 "you said X, try Y" moments; long work calls get a short debrief, and Sunday's check-in compares the week. |

Plus a shared **family chat**: add it to a group text with your partner and it keeps a shared calendar (including repeating events and flyers from a photo) and grocery list, researches plans, and can ask you to OK a call, booking or website job they need done.

Every feature is optional. You pick what you want during setup.

## How it's different

If you've looked at OpenClaw or the other open-source assistants, here's what Dial Zero is built around:

- **Phone calls are a first-class job.** It calls businesses for you, works the phone menu, talks to the front desk, and texts you the result with who it spoke to and any reference number. It can also answer its own number as your receptionist.
- **It asks before it spends or speaks for you.** Anything that costs money or speaks for you in a way you didn't ask for waits for your "go".
- **It comes back to you.** Two short check-ins a day and a nudge when something's slipping, quiet the rest of the time. A chatbot waits for you; an assistant comes back to you.
- **Setup is a conversation, not a config file.** Open the folder in Claude Code or Codex, type "set me up," and it interviews you. Plan on about an hour.
- **The part that knows you stays home.** Your memories, people and messages live in one file on your Mac.
- **Everyday errands, with honest limits.** It does a defined set of jobs and says plainly what it can't do yet (see below).

## What you need

- **A Mac that stays on** (a Mac mini is ideal; a laptop that's usually open works to start). macOS 14 or newer.
- **About an hour** for setup, most of it clicking "Allow" in System Settings.
- **An API key from Anthropic (Claude) or OpenAI**, your choice. This is pay-as-you-go and separate from any Claude or ChatGPT subscription, because the assistant runs around the clock. For most people it's a few dollars to a few tens of dollars a month, and you can set a hard monthly limit in the billing settings. (Phone calls always use OpenAI's voice model, so they need an OpenAI key even if Claude runs everything else.)
- **A Google account**, if you want calendar, to-dos and email.
- Optional: a phone number from Twilio (a small monthly fee plus per-minute charges) if you want it to make and take calls.
- Optional: a 1Password account, if you want it to sign in to websites for you. You give it one vault with only the logins you choose.

## How it works (in one paragraph)

Your Mac signs into Messages with an Apple ID. When you text that Apple ID, the assistant reads the message from the Mac's own Messages database, decides what to do using Claude or an OpenAI model, uses tools (calendar, email, a browser, the phone) to do it, and replies by text. What it learns about you is saved as small facts in a local database, so it gets more useful the more you use it. A few background jobs handle check-ins, reminders and watching your email. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## What it can't do (yet)

Honest list, compared with commercial assistants like Meta's Muse or Instinct:

- It doesn't pay bills or talk to other companies' AI agents. It can ask to cancel a subscription, but it can't force one through: if a company insists on identity checks or a retention call with you, it hands that back to you.
- It doesn't buy things. It builds carts (groceries on Instacart) and you place the order.
- No app, no hardware, no avatar. It's a contact you text.
- It needs a Mac that stays on. No Mac, no assistant.
- Setup takes about an hour and some patience.

## Privacy

Read [docs/PRIVACY.md](docs/PRIVACY.md). Short version: everything it knows lives on your Mac; your messages and requests go to the AI provider you chose (Anthropic or OpenAI) to be understood; texts, emails, calls and bookings only happen when you ask or approve; you can see and delete everything it remembers from a local dashboard.

## Security

- **Who it listens to.** Only the phone numbers and emails in your profile. A text from anyone else is ignored without a reply. Family members you add get only the Family chat, never your full assistant.
- **What a malicious email or web page can do.** It reads email and websites, so assume some of that text will try to give it orders. Anything that spends money or speaks for you (a text, an email, a call, a booking) is staged first and runs only on your own "go" in a message you sent. That check is in the code, not just the prompt: a "go" inside an email, a web page or a background job is refused. Things you asked for directly ("tell Sam I'm late") count as your go, and only when your own recent message says so, outside anything you quoted; the assistant's own background runs never count as you. A bare "ok" approves only the one ask it just showed you in that chat, never something proposed while it was answering that same message, and "ok but wait" is not a yes. Texts and emails wait a minute so you can reply "undo"; a first message to someone new waits for your go; anything that spends money needs a one-time code it texts you, never a go. You can reply "always" to make a narrow rule (one kind of thing at one place), never for money or someone new; "my rules" lists them. Coding help (Codex) starts only when you ask for code work, and never sees your keys. That is the protection. It doesn't stop the assistant from misreading something; it stops it from acting on it without you.
- **Claude or OpenAI.** Set `LLM_PROVIDER` to `claude` or `openai`. The code calls one adapter (`src/lib/openai.ts`) that sends every model call to the provider you picked. Phone calls always use OpenAI's voice model.

The full picture, including what the approval gate doesn't stop and how to report a problem privately: [SECURITY.md](SECURITY.md).

## Build your own

Take the parts you want. Every feature is a module you can turn on or off, and adding your own is documented in [docs/BUILD-YOUR-OWN.md](docs/BUILD-YOUR-OWN.md).

## License

MIT. See [LICENSE](LICENSE).
