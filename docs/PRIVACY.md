# Privacy

Plain answers to "where does my stuff go?"

## What stays on your Mac

- **Everything it remembers**: facts about you and your people, your to-do list, reminders, conversation history, the log of what it did. One SQLite file in the project folder (`assistant.db` by default).
- **Your profile and prompts**: `config/profile.json` and the files in `context/`.
- **Your keys**: `.env`.
- **No sign-in codes in saved texts.** A code in a text is masked ("••••••") before the text is stored; the code itself is kept in memory for 15 minutes only, so a website job can use it. `npx tsx scripts/mask-stored-codes.ts` masks codes in texts saved before this (counts only; `--apply` backs them up to `backups/` first).
- **The record.** Every few minutes the assistant copies into `assistant.db` (tables `episodes`, `memory_docs`, `memory_fts`) the texts in your own threads, your chats with it (your lines and its replies), its calls, website-job steps and the email it's tracking, and Omi conversations, so it can search them later. Sign-in codes, passwords and PINs are masked first. Texts marked for the Family chat, the Family chat itself, and other people's chats with it never go in. Health, money and children's lines are tagged private. Older history goes in only if you run `npm run memory:backfill`. `EPISODES_ENABLED=false` stops it. With `MEMORY_EMBED_MODEL` set, vectors of the same text are made on this Mac (`memory_vec_*` tables); nothing is sent anywhere for that.
- **Pages, statements and things.** Pages (table `context_pages`) sum up each person and area from the facts, contacts, texts and calls already stored; the nightly rebuild sends that evidence to your AI provider (redacted) to write the lines. Pages are read only in your own chat. Statements (`statements`) are facts with the exact quote they came from. Things (`entities`) are the people, projects and areas it knows by name. `context/shared/areas.json`, `context/shared/projects.md`, `context/playbooks/` and `context/shared/profile.proposed.md` are your own files and gitignored.
- **Who is who.** To tell people apart, the assistant keeps in `assistant.db` each person's phones, emails and handles, the names and nicknames they go by, how they relate (from your profile's people: "mother", "wife"), and a Zelle sender's name when a bank text names one of your contacts (tables `person_identifiers`, `person_aliases`, `person_edges`, `person_nodes`, `person_attributes`, `person_status`). Each text, call or email it records keeps the raw number or address it came from (`episode_handles`), so a number you save later still links to that person. Your contact list itself is never changed. Merges ("these two are one person") are a log with a snapshot (`merge_events`), so each can be undone: text "those are two different people", or `npm run people:identity -- --merges` then `--undo <id>`. Questions it couldn't settle are in `identity_asks` (`npm run people:identity -- --asks`). Contacts the rule calls a business are marked only when you run `npm run people:link -- --businesses --apply`; `--undo-businesses` takes those marks back. Nothing here calls an AI; `PEOPLE_LINKING_ENABLED=false` stops the nightly pass.
- **Who you asked about.** For 90 days it keeps which person you reached for ("text Sam", "prep me for Sam") so the one you deal with most comes first next time (`frecency_opens`). `FRECENCY_ENABLED=false` stops it.
- **Companies (only if you set `COMPANIES_ENABLED=true`).** People are filed under the company their email domain belongs to, but only where you wrote to someone there in the last year; personal mail (Gmail, iCloud…), platforms, banks, schools and your own domains (`OWNER_DOMAINS`) never are. A company is a record with its domain, the date of the newest email with it, and the name its homepage gives itself. "Sam doesn't work there" takes them off for good.
- **Call transcripts.** Business calls are kept in the call log for 30 days (`CALL_LOG_KEEP_DAYS`) so they can be reviewed, then cleared; the numbers (how long, who answered, the outcome) stay. Say "keep transcript" on an errand to keep that one.
- **Omi live lines (only if you set `OMI_LIVE_SECRET`).** While the Omi app is listening, Omi's cloud sends each new transcript line to this Mac; the words, Omi's speaker label, whether it was you, and the times go in `assistant.db` (table `omi_live_segments`), with sign-in codes and passwords masked first. Lines older than 48 hours (`OMI_LIVE_KEEP_H`) are deleted each time new ones arrive; nothing is sent on from them. Delete them now with `npm run -s omi-live -- clear`; unset `OMI_LIVE_SECRET` to stop receiving.

None of these are in the project's git history, and they're listed in `.gitignore` so you can't commit them by accident.

## What leaves your Mac

- **To your AI provider (Anthropic for Claude, or OpenAI):** each message you send it, plus the relevant memories it pulls in to answer, and the results of tools it uses (for example, the calendar events it read). That's how the model understands and answers. Secrets are taken out first, on every call: sign-in codes, passwords and PINs, card, account and routing numbers, SSNs and ID numbers (`src/lib/redact.ts`). Names, amounts, dates and order or tracking numbers stay. The one exception is an account or member number you gave a website job yourself, which that job's model may see. Your provider's API data policy applies; both Anthropic and OpenAI state that API data isn't used to train their models by default. If you turn on a local model (Ollama), background work like reading your messages for facts happens on your Mac instead.
- **To Google:** calendar, to-do and email requests, when you've connected Google.
- **To Twilio and OpenAI's voice model:** call audio, when you've set up phone calls. The audio goes straight from Twilio to OpenAI; it doesn't pass through your Mac. Passwords, PINs, codes and SSNs are taken out of everything sent to a live call, and stored call transcripts are redacted. After a business call ends, its text transcript goes to your AI provider once more for the call review.
- **To Amtraker and OpenStreetMap:** when you ask about a train or a travel time, the train number goes to Amtraker (a free service that re-serves Amtrak's live data), and the two places (an address, or your saved home or work address) go to OpenStreetMap's Nominatim and routing servers. Nothing else about you is sent.
- **To a company's own website (only with `COMPANIES_ENABLED=true`):** one plain request for its homepage, to read the company's name. No cookies and nothing about you are sent; it never follows a link off that site and never connects to an address on your own network.
- **To the people and businesses you ask it to contact:** the texts, emails and calls you asked for, with only the details you approved.

## What it does without asking

- Reads new messages sent to it (and, if you turn on memory extraction, messages in your Messages app on this Mac) to remember things.
- Sends you check-ins and urgent nudges, if you turned those features on.
- Watches your email for deliveries, bills and failed payments, if you turned that on.

## What it never does without you

- Spend money. Purchases wait for your "go", with daily and weekly caps.
- Text, email or call someone you didn't ask it to contact. When it's its own idea, it asks first.
- Enter card, bank, ID or password details anywhere.
- Call a person (not a business) without their OK.

## See and delete what it knows

- Local dashboard: `http://127.0.0.1:4000` (only reachable from your Mac) shows facts, people, tasks and messages, with search.
- Text it: "what do you know about me?", "forget that", "delete what you know about Sam", "forget that text about the surprise party". It shows what it would delete, with counts (facts, statements, record entries, pages, things, people entries), and deletes on your yes. A person or company record by that name or domain goes with its numbers, names, links and merges; the name as a nickname goes from anyone; questions that mention it go; and who you asked about, for that person. Your contact list itself stays as it is. Forgotten record entries are blanked and never copied back. A forgotten page, thing, nickname or company stays gone: the nightly rebuilds skip its name (table `forgotten`), even though the contact or the line in `projects.md` is still there.
- Find something: `npm run memory:pack -- "a question"` prints what its memory finds for it.
- Delete everything: stop the service (`npm run uninstall:service`) and delete the database file.
