import { existsSync } from 'fs';
import { execFileSync } from 'child_process';
import { homedir } from 'os';
import { join } from 'path';
import { getProfileConfig } from './config.js';

// ─────────────────────────────────────────────────────────────────────────────
// Module switchboard: the list of features a user can turn on or off.
//
// Each module owns:
//   - tools:   toolRegistry keys it adds to the owner's (admin/DM) toolset
//   - groups:  group keys it registers (group-resolver.ts)
//   - start:   start functions it owns in src/index.ts
//   - daemons: scripts/*-daemon.ts processes it owns (they exit quietly when off)
//   - launchd: launchd/templates/<name>.plist.tmpl files installed for it
//   - env / deps / setupChecks: what `npm run doctor -- --setup` verifies
//
// Selection, highest precedence first:
//   1. env MODULES_OFF / MODULES_ON (comma lists of module ids; OFF wins a tie)
//   2. config/profile.json `modules: { "<id>": true|false }`
//   3. implied by the profile: a module whose group is listed in
//      profile.groupsEnabled, or whose own settings are already filled in
//      (`autoEnable`), counts as chosen
//   4. the module's defaultEnabled
// `alwaysOn` modules ignore all of the above.
//
// Keep this file light: it is imported by group-resolver, index, the daemons,
// transcribe and local-llm, so it must not import the DB or the agent.
// ─────────────────────────────────────────────────────────────────────────────

export type SetupStatus = 'ok' | 'warn' | 'fail' | 'disabled';

export interface SetupCheck {
  name: string;
  status: SetupStatus;
  detail: string;
  /** One plain-English instruction that fixes a warn/fail. */
  fix?: string;
}

export interface EnvSpec {
  key: string;
  description: string;
  /** Must be set for this module to work. */
  required?: boolean;
  /** Never print the value. */
  secret?: boolean;
  /** Value written into the generated .env.example (default: empty). */
  example?: string;
  /** This key is an inner on/off switch; the module does nothing while it is off. */
  featureSwitch?: { defaultOn: boolean };
  /** A required key counts as present when this returns true (e.g. a renamed equivalent). */
  satisfiedBy?: (env: NodeJS.ProcessEnv) => boolean;
}

export interface DepSpec {
  name: string;
  check: (env: NodeJS.ProcessEnv) => boolean;
  installHint: string;
}

export interface ModuleSpec {
  id: string;
  title: string;
  /** One plain-English sentence for a non-technical person. */
  description: string;
  defaultEnabled: boolean;
  alwaysOn?: boolean;
  groups?: string[];
  tools?: string[];
  start?: string[];
  daemons?: string[];
  launchd?: string[];
  env: EnvSpec[];
  deps: DepSpec[];
  setupChecks?: (env: NodeJS.ProcessEnv) => SetupCheck[];
  /** Counts as chosen when its settings are already present. */
  autoEnable?: (env: NodeJS.ProcessEnv) => boolean;
}

const HOME = homedir();
const has = (env: NodeJS.ProcessEnv, key: string) => Boolean(env[key]?.trim());
const bin = (env: NodeJS.ProcessEnv, key: string, fallback: string) => env[key]?.trim() || fallback;
const whisperModel = (env: NodeJS.ProcessEnv) =>
  bin(env, 'WHISPER_MODEL', join(HOME, '.cache/whisper/ggml-small.en.bin'));

function ollamaReachable(env: NodeJS.ProcessEnv): boolean {
  const base = (env.LOCAL_LLM_BASE_URL || '').trim().replace(/\/+$/, '');
  if (!base) return false;
  try {
    execFileSync('/usr/bin/curl', ['-sf', '--max-time', '3', `${base}/api/version`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// Shared env blocks -----------------------------------------------------------

/** A model key for whichever provider was chosen (Claude or OpenAI). */
const modelKeySet = (env: NodeJS.ProcessEnv): boolean => {
  const choice = (env.LLM_PROVIDER || '').trim().toLowerCase();
  if (choice === 'claude' || choice === 'anthropic') return Boolean(env.ANTHROPIC_API_KEY?.trim());
  if (choice === 'openai') return Boolean(env.OPENAI_API_KEY?.trim());
  return Boolean(env.OPENAI_API_KEY?.trim() || env.ANTHROPIC_API_KEY?.trim());
};

const OPENAI_ENV: EnvSpec[] = [
  { key: 'LLM_PROVIDER', example: 'claude', description: 'Which AI runs the assistant: claude or openai. Blank = whichever key is set (OpenAI if both).' },
  { key: 'ANTHROPIC_API_KEY', required: true, satisfiedBy: modelKeySet, secret: true, description: 'Your Claude API key (console.anthropic.com > API keys), if you chose Claude. A Claude subscription does not cover this; it is billed separately.' },
  { key: 'CLAUDE_MODEL', example: 'claude-opus-5', description: 'Main Claude model. claude-sonnet-5 costs less.' },
  { key: 'CLAUDE_FAST_MODEL', example: 'claude-haiku-4-5', description: 'Quick Claude model for sorting, lookups and web search.' },
  { key: 'ANTHROPIC_TIMEOUT_MS', example: '120000', description: 'How long one Claude call may take, in milliseconds.' },
  { key: 'ANTHROPIC_MAX_RETRIES', example: '3', description: 'Retries per Claude call on rate limits and network errors.' },
  { key: 'OPENAI_API_KEY', required: true, satisfiedBy: modelKeySet, secret: true, description: 'Your OpenAI API key (platform.openai.com > API keys), if you chose OpenAI. Also needed for phone calls either way.' },
  { key: 'OPENAI_MODEL', example: 'gpt-5.6-terra', description: 'Main model that writes replies.' },
  { key: 'OPENAI_ROUTER_MODEL', example: 'gpt-5.6-luna', description: 'Small, cheap model for quick sorting decisions.' },
  { key: 'OPENAI_RETRIEVAL_MODEL', description: 'Model that decides what to look up in memory. Defaults to OPENAI_ROUTER_MODEL.' },
  { key: 'OPENAI_SEARCH_MODEL', description: 'Model used for web search. Defaults to OPENAI_ROUTER_MODEL.' },
  { key: 'HISTORY_LIMIT', example: '40', description: 'Past messages sent with each reply. Fewer = cheaper; ongoing topics carry longer arcs.' },
  { key: 'TOOL_OUTPUT_MAX_CHARS', example: '30000', description: 'Longest single tool result the model sees (head and tail kept).' },
  { key: 'FOLLOWUP_WATCH_MODEL', description: 'Model for read-only follow-up checks. Defaults to OPENAI_ROUTER_MODEL.' },
      { key: 'DONE_CHECK_MODEL', example: 'gpt-5.6-luna', description: 'Model that checks a call\'s or website job\'s evidence before it is reported done (defaults to the router model).' },
      { key: 'DONE_CHECK_LIVE', description: 'Tests only: true = isolated test runs still call the real done-checker.' },
  { key: 'OPENAI_BASE_URL', description: 'Only for an OpenAI-compatible proxy. Leave blank.' },
  { key: 'OPENAI_TIMEOUT_MS', example: '120000', description: 'How long one model call may take, in milliseconds.' },
  { key: 'OPENAI_MAX_ATTEMPTS', example: '4', description: 'Retries per model call on rate limits and network errors.' },
];

const BUDGET_ENV: EnvSpec[] = [
  { key: 'LLM_DAILY_CAP_USD', example: '8', description: 'Daily model spend cap in dollars. Replies are never refused; background work pauses.' },
  { key: 'LLM_WEEKLY_CAP_USD', example: '40', description: 'Weekly model spend cap in dollars.' },
  { key: 'LLM_AMBIENT_DAILY_CAP_USD', example: '4', description: 'Daily cap for background work only.' },
  { key: 'LLM_FALLBACK_DAILY_CAP_USD', example: '1', description: 'Tighter background cap while the local model is down.' },
  { key: 'LLM_BUDGET_ENFORCED', example: 'true', description: 'false = log budget breaches but keep going.' },
  {
    key: 'LLM_PRICES_JSON',
    description: 'Per-model prices, USD per 1M tokens. Keep the outer single quotes. Unknown models are priced high on purpose, so check these against the provider pricing page.',
    example: `'{"gpt-5.6-terra":{"input":2.0,"cachedInput":0.2,"output":12.0},"gpt-5.6-luna":{"input":0.2,"cachedInput":0.02,"output":1.2},"gpt-5.6-sol":{"input":5.0,"cachedInput":0.5,"output":30.0}}'`,
  },
];

// Probes shared by the core module's setup checks ------------------------------

export const CHAT_DB_PATH = join(HOME, 'Library', 'Messages', 'chat.db');

function probeChatDb(): SetupCheck {
  const fix = 'Open System Settings > Privacy & Security > Full Disk Access and turn on Terminal (and node, for the background service).';
  if (!existsSync(CHAT_DB_PATH)) {
    return { name: 'messages database', status: 'fail', detail: `${CHAT_DB_PATH} not found (or hidden without Full Disk Access)`, fix: `Sign in to Messages on this Mac, then: ${fix}` };
  }
  try {
    execFileSync('/usr/bin/sqlite3', ['-readonly', CHAT_DB_PATH, 'SELECT 1 FROM message LIMIT 1;'], { stdio: 'pipe', timeout: 5000 });
    return { name: 'messages database', status: 'ok', detail: 'chat.db is readable (Full Disk Access granted)' };
  } catch {
    return { name: 'messages database', status: 'fail', detail: 'chat.db exists but cannot be read — Full Disk Access is missing', fix };
  }
}

function probeMessagesAutomation(): SetupCheck {
  try {
    execFileSync('/usr/bin/osascript', ['-e', 'tell application "Messages" to get name'], { stdio: 'pipe', timeout: 8000 });
    return { name: 'messages automation', status: 'ok', detail: 'allowed to control Messages' };
  } catch (err) {
    const timedOut = (err as { code?: string; signal?: string }).signal === 'SIGTERM';
    return {
      name: 'messages automation',
      status: 'fail',
      detail: timedOut ? 'timed out waiting for permission to control Messages' : 'not allowed to control Messages',
      fix: 'Open System Settings > Privacy & Security > Automation and allow Terminal (and node) to control Messages.',
    };
  }
}

function ownerHandleSet(env: NodeJS.ProcessEnv): boolean {
  const owner = getProfileConfig().owner;
  return has(env, owner.phoneEnv || 'USER_OWNER') || has(env, owner.emailEnv || 'USER_OWNER_EMAIL');
}

function ownerHandleCheck(env: NodeJS.ProcessEnv): SetupCheck {
  const owner = getProfileConfig().owner;
  const phoneKey = owner.phoneEnv || 'USER_OWNER';
  const emailKey = owner.emailEnv || 'USER_OWNER_EMAIL';
  if (has(env, phoneKey) || has(env, emailKey)) {
    return { name: 'owner handle', status: 'ok', detail: `${has(env, phoneKey) ? phoneKey : emailKey} is set` };
  }
  return {
    name: 'owner handle',
    status: 'fail',
    detail: `neither ${phoneKey} nor ${emailKey} is set, so nobody is allowed to text the assistant`,
    fix: `Put your iMessage phone number in .env as ${phoneKey}=+15551234567 (or run npm run onboard).`,
  };
}

function adminChatCheck(env: NodeJS.ProcessEnv): SetupCheck {
  const owner = getProfileConfig().owner;
  const group = env.GROUP_ADMIN?.trim();
  const dm = env.DM_RECIPIENT?.trim() || env[owner.phoneEnv || 'USER_OWNER']?.trim();
  if (!group && !dm) {
    return { name: 'admin chat', status: 'fail', detail: 'nowhere to send your private messages', fix: 'Set USER_OWNER (your phone number) in .env; the assistant will text you directly.' };
  }
  if (!group) return { name: 'admin chat', status: 'ok', detail: 'private messages go to your own number' };
  try {
    const out = execFileSync('/usr/bin/sqlite3', ['-readonly', CHAT_DB_PATH,
      `SELECT COUNT(*) FROM chat WHERE chat_identifier = '${group.replace(/'/g, "''")}' OR guid = '${group.replace(/'/g, "''")}';`,
    ], { stdio: 'pipe', timeout: 5000 }).toString().trim();
    return out !== '0'
      ? { name: 'admin chat', status: 'ok', detail: 'GROUP_ADMIN matches a chat in Messages' }
      : { name: 'admin chat', status: 'warn', detail: 'GROUP_ADMIN does not match any chat in Messages', fix: 'Start the assistant, send a message in the chat you want, and copy the chat ID it logs into GROUP_ADMIN.' };
  } catch {
    return { name: 'admin chat', status: 'warn', detail: 'could not look up GROUP_ADMIN (Messages database unreadable)', fix: 'Fix the "messages database" check first.' };
  }
}

// The module list ---------------------------------------------------------------

export const MODULES: ModuleSpec[] = [
  {
    id: 'core',
    title: 'Core chat',
    description: 'Text the assistant over iMessage and it texts you back, can search the web, and keeps a household notes file.',
    defaultEnabled: true,
    alwaysOn: true,
    groups: ['admin', 'home', 'health'],
    tools: ['web', 'household', 'shop'],
    launchd: ['agent', 'backup'],
    start: ['watchdog', 'stall-watch', 'disk-watch', 'reboot-watch', 'items'],
    env: [
      { key: 'SHOP_DAILY_CAP_USD', example: '1', description: 'Most a day that shopping searches ("find me rain boots under $40") and reading a result\'s page may spend on AI web search, in dollars. Only on the owner\'s ask, never in the background. 0 = shopping search off.' },
      { key: 'SHOP_SEARCH_MODEL', description: 'Model for shopping web searches. Defaults to OPENAI_SEARCH_MODEL, then the router model.' },
      { key: 'SHOP_KNOWN_STORES', description: 'Stores you trust, so results from them are not marked "Unknown store": comma list of domain=Name, e.g. example.com=Example Store, shop.example.org. A few big marketplaces are known already.' },
      { key: 'ITEMS_ENABLED', example: 'true', description: 'The one list: tasks, website jobs, calls, proposals, email loops and text loops become one record each, which "what are you working on?", the check-ins and "X done" / "stop" read and close (the work under a thing stops with it). false = each list on its own, exactly as before.' },
      { key: 'ACTOR_GUARD', example: 'on', description: 'off = calls, website jobs, follow-up emails and job resumes no longer check the list just before they act. On by default: something the owner closed (done, stopped, cleared) never dials, emails or runs afterwards.' },
      { key: 'SELF_ALERT_ITEMS', example: 'on', description: 'off = the assistant\'s own checks (the watchdog, the disk watch, the daily AI and email checks) make no list entries. On by default: each check is one entry, closed when it passes again; it waits on the owner only for billing, a sign-in or a fix on this Mac, or after 24 hours red. Texts are unchanged.' },
      { key: 'STALE_RESUME_HOURS', example: '24', description: 'After a restart, work with no progress for longer than this many hours (a website job, a due call, an email thread) does not pick itself back up: it asks the owner "Resume this?" once. 0 = off (everything resumes as before).' },
      { key: 'AUTO_CLOSE', example: 'off', description: 'Loops on the list close themselves when the outcome happens (no AI): the person it waited on replied on its thread, the owner replied to an email they owed, the event it was for ended 2+ hours ago, or nothing new for 14 days and nothing waits on the owner. Never money, health or kids. off (default) | log (write what it would close to logs/auto-close/, change nothing) | on (close it; "undo that" brings it back for 7 days).' },
      { key: 'AUTO_CLOSE_RULES', example: 'reply,replied,event,idle', description: 'Which of the auto-close rules may close things when AUTO_CLOSE=on (comma list of reply, replied, event, idle). Default all four.' },
      { key: 'STALE_ASK_WAIT_HOURS', example: '24', description: 'How long a "Resume this?" question waits for the owner\'s resume or stop before the work stops on its own.' },
      { key: 'DISK_WATCH_ENABLED', example: 'true', description: 'false = no disk watch. On by default: every 10 minutes it checks free space, texts once when it drops below DISK_WATCH_LOW_GB (louder below DISK_WATCH_CRITICAL_GB), and clears leftover downloads a failed update left in this folder.' },
      { key: 'DISK_WATCH_LOW_GB', example: '20', description: 'Free space (GB) below which the disk watch gives you a heads-up at the next check-in.' },
      { key: 'DISK_WATCH_CRITICAL_GB', example: '3', description: 'Free space (GB) below which the disk watch texts at once, even in quiet hours.' },
      { key: 'OPENAI_PROBE_MODEL', example: 'gpt-4o-mini', description: 'Model for the daily one-token check that the OpenAI account answers and has credit.' },
      { key: 'ANTHROPIC_PROBE_MODEL', description: 'Model for the daily one-token check that the Anthropic account answers and has credit. Defaults to CLAUDE_FAST_MODEL.' },
      { key: 'HEALTH_CHECK_LIVE', description: 'Tests only: true = isolated test runs still make the real daily AI account checks.' },
      { key: 'WATCHDOG_ENABLED', example: 'true', description: 'false = no health watchdog. On by default: every 10 minutes it checks disk, the phone link, the AI service and the background jobs, and texts once (with the fix) when something stays broken 30 minutes.' },
      { key: 'WATCHDOG_INTERVAL_MS', example: '600000', description: 'How often the watchdog checks.' },
      { key: 'STALL_LOG_MS', example: '750', description: 'A freeze of the assistant\'s thread longer than this is logged with what ran just before it (`npm run stalls`).' },
      ...OPENAI_ENV,
      { key: 'USER_OWNER', required: true, satisfiedBy: ownerHandleSet, description: 'Your own iMessage phone number, with country code (+15551234567). Only listed people can talk to the assistant.' },
      { key: 'USER_OWNER_EMAIL', description: 'Your iMessage email address, if you text from one.' },
      { key: 'ASSISTANT_TIMEZONE', example: 'America/Chicago', description: 'Your timezone, if different from this Mac\'s. Usually set by the setup interview.' },
      { key: 'DIALZERO_DENYLIST', description: 'Maintainers only: path to a private list of words that must never be committed (npm run check:portable).' },
      { key: 'THREADS_ENABLED', example: 'true', description: 'Ongoing topics: remember where each multi-day conversation (a trip, a billing problem) stands, so a later "what about flights" picks it up. false turns it off.' },
      { key: 'OPENAI_THREADS_MODEL', description: 'Model that matches messages to ongoing topics and updates them. Defaults to OPENAI_ROUTER_MODEL.' },
      { key: 'OPENAI_RESEARCH_MODEL', description: 'Model for the deep research tool (things to do, trips, where to eat). Defaults to OPENAI_MODEL.' },
      { key: 'TRIGGER_WORD', example: '@assistant', description: 'Word that wakes the assistant in group chats. DMs never need it.' },
      { key: 'GROUP_ADMIN', description: 'Optional chat ID for a private group with the assistant. Blank = it texts your number directly.' },
      { key: 'GROUP_HOME', description: 'Optional chat ID for a household group chat.' },
      { key: 'GROUP_HEALTH', description: 'Optional chat ID for a health-tracking chat.' },
      { key: 'DM_RECIPIENT', description: 'Where scheduled messages go when no group is set. Defaults to USER_OWNER.' },
      { key: 'ASSISTANT_DEFAULT_RECIPIENT', description: 'Legacy alias for DM_RECIPIENT.' },
      { key: 'ASSISTANT_DB_PATH', description: 'Where the SQLite database lives. Default: assistant.db in this folder.' },
      { key: 'ASSISTANT_PROFILE_PATH', description: 'Where the profile lives. Default: config/profile.json.' },
      { key: 'ASSISTANT_CONTEXT_ROOT', description: 'Where the context/ prompt files live. Default: context/ in this folder.' },
      { key: 'ASSISTANT_ROUTER_TIMEOUT_MS', description: 'Time limit for the quick "reply now or work in background" decision.' },
      { key: 'ASSISTANT_SMART_RETRIEVAL', example: 'true', description: 'false = simpler keyword memory lookups.' },
      { key: 'ASSISTANT_RETRIEVAL_TIMEOUT_MS', example: '2000', description: 'Time limit for deciding what to look up in memory.' },
      { key: 'IMESSAGE_APPLESCRIPT_TIMEOUT_MS', description: 'Time limit for sending one iMessage.' },
      { key: 'IMESSAGE_RECOVERY_WINDOW_MIN', description: 'After a restart, how far back to catch up on missed messages.' },
      { key: 'SIPS_BIN', description: 'Path to macOS sips (converts iPhone photos). Default /usr/bin/sips.' },
      { key: 'INSTACART_API_KEY', secret: true, description: 'Optional Instacart connector key used by mcp-servers.json.' },
      { key: 'AUTOMATIONS_ON', description: 'While paused (npm run pause), comma list of background parts that still run, e.g. family-scheduler.' },
      { key: 'MODULES_ON', description: 'Comma list of module ids to force on (overrides config/profile.json).' },
      { key: 'MODULES_OFF', description: 'Comma list of module ids to force off (overrides config/profile.json).' },
      { key: 'LAUNCHD_LABEL_PREFIX', example: 'dev.dialzero', description: 'Prefix for the background service names.' },
      ...BUDGET_ENV,
    ],
    deps: [],
    setupChecks: (env) => [probeChatDb(), probeMessagesAutomation(), ownerHandleCheck(env), adminChatCheck(env)],
  },
  {
    id: 'memory',
    title: 'Memory',
    description: 'Remembers facts, people and past conversations, and quietly picks up promises and deadlines from your texts.',
    defaultEnabled: true,
    tools: ['memory', 'people', 'relationships', 'messages', 'recall'],
    start: ['episodes', 'entities', 'context-pages', 'people-linking', 'items-ingest'],
    daemons: ['imessage-daemon'],
    launchd: ['imessage-daemon', 'contacts-sync'],
    env: [
      { key: 'IMESSAGE_DAEMON_INTERVAL_MS', example: '600000', description: 'How often texts are read for facts, in milliseconds.' },
      { key: 'IMESSAGE_EXTRACT_BATCH', example: '100', description: 'Messages read per pass.' },
      { key: 'IMESSAGE_EXTRACT_MODE', example: 'write', description: 'write = save what it learns; shadow = drafts for review only (needs the local model).' },
      { key: 'IMESSAGE_EXTRACT_NOT_BEFORE', description: 'Ignore messages before this ISO date. Required in shadow mode.' },
      { key: 'IMESSAGE_HISTORY_ENABLED', example: 'false', description: 'Also mine old message history (needs the local model).' },
      { key: 'IMESSAGE_HISTORY_BEFORE', description: 'ISO date; history mining reads messages before it.' },
      { key: 'IMESSAGE_HISTORY_AFTER', description: 'Optional ISO date; history mining skips messages before it (newest first).' },
      { key: 'IMESSAGE_HISTORY_MODEL', description: 'Run history mining on this cloud model instead of the local one. Empty = local only, never a paid model.' },
      { key: 'IMESSAGE_HISTORY_BATCH', example: '75', description: 'Old messages read per pass.' },
      { key: 'IMESSAGE_HISTORY_INTERVAL_MS', example: '600000', description: 'How often history mining runs.' },
      { key: 'IMESSAGE_HISTORY_MAX_OBSERVATIONS', example: '12', description: 'Most facts saved per history pass.' },
      { key: 'EPISODES_ENABLED', example: 'true', featureSwitch: { defaultOn: true }, description: 'false = stop keeping the record (every text in your own threads, your chats with the assistant, calls, jobs, Omi conversations) that recall searches. Codes and passwords are never kept.' },
      { key: 'EPISODES_INTERVAL_MIN', example: '5', description: 'How often new rows go into the record and its search index, in minutes.' },
      { key: 'MEMORY_EMBED_MODEL', description: 'Turn on meaning search for the record with a local embedding model (e.g. Xenova/bge-small-en-v1.5). Empty = keyword search only (the default). Then run `npm run memory:embed`.' },
      { key: 'MEMORY_EMBED_DIR', description: 'Where transformers.js and its models live (default ~/.cache/assistant-embed). Not a dependency of this repo.' },
      { key: 'MEMORY_EMBED_MIN_FREE_PCT', example: '25', description: 'memory:embed waits when less than this much memory is free (one heavy job at a time).' },
      { key: 'STATEMENTS_MODEL', description: 'Model for `npm run memory:statements` (checked facts with a quote). Default OPENAI_MODEL.' },
      { key: 'CONTEXT_PAGES_ENABLED', example: 'true', featureSwitch: { defaultOn: false }, description: 'true = rebuild the person and area pages each night (what is true now, who owes what, with sources), up to CONTEXT_PAGES_NIGHT_USD of AI usage a night. Off by default. Pages are read only in your own chat with the assistant.' },
      { key: 'CONTEXT_PAGES_CRON', example: '20 3 * * *', description: 'When the pages rebuild (only pages whose inputs changed), in your time zone.' },
      { key: 'CONTEXT_PAGES_MODEL', description: 'Model that writes the pages. Default OPENAI_MODEL.' },
      { key: 'CONTEXT_PAGES_NIGHT_USD', example: '1', description: 'Most the nightly rebuild may spend; the rest wait for the next night.' },
      { key: 'CONTEXT_PAGES_FULL_USD', example: '5', description: 'Most `npm run pages:build` may spend on the first full build.' },
      { key: 'ENTITIES_ENABLED', example: 'true', featureSwitch: { defaultOn: true }, description: 'false = no nightly rebuild of the things index (people, projects, businesses and areas, and how they link) and the playbooks under them. Projects come from context/shared/projects.md; how-to files from context/playbooks/.' },
      { key: 'ENTITIES_CRON', example: '10 3 * * *', description: 'When the things index and playbooks rebuild, in your time zone. It also runs once shortly after start.' },
      { key: 'ASSISTANT_PLAYBOOKS_DIR', description: 'Extra folders of your own how-to files (comma list), on top of context/playbooks/. Each *.md, or each folder with a SKILL.md, is one playbook.' },
      { key: 'OWNER_EMAILS', description: 'Your other email addresses (comma list), so your own mail is never filed as someone else\'s. Your connected email account\'s own addresses count already.' },
      { key: 'OWNER_DOMAINS', description: 'Your own company or work domains (comma list, e.g. example.com): never turned into a company, and people there count as your side.' },
      { key: 'FRECENCY_ENABLED', example: 'true', featureSwitch: { defaultOn: true }, description: 'false = stop ordering people by how often and how lately you deal with them (which Sam comes first). Order only; no AI usage. It keeps a 90-day log of the people you asked about.' },
      { key: 'PEOPLE_LINKING_ENABLED', example: 'true', featureSwitch: { defaultOn: true }, description: 'false = no nightly people pass (each phone, email and nickname to one person, new record entries linked to who they are with, stale links repaired). No AI usage; it never merges people on its own.' },
      { key: 'PEOPLE_LINKING_CRON', example: '40 3 * * *', description: 'When the nightly people pass runs, in your time zone.' },
      { key: 'PEOPLE_AT_SEND', example: 'true', featureSwitch: { defaultOn: true }, description: 'When your go (or your own "text Sam…") sends a first text or email to someone not in your contacts, they are saved as a person with that number or address and the name you gave. Never a business or a shared mailbox. false turns it off.' },
      { key: 'ITEMS_INGEST_LIVE', example: 'off', description: 'Your texts, your chat lines with the assistant, email threads and Omi conversations, matched to the one list every 5 minutes: off (default) | log (record what it would do in the ingest log, change nothing: `npm run items:ingest-log`) | on (close duties on proof, attach updates, make new items). Uses AI, capped per day below; health, money and children\'s messages are read by rules only, never by the AI.' },
      { key: 'ITEMS_INGEST_MODEL', description: 'Model that reads each message and picks the open item it belongs to. Default OPENAI_MODEL.' },
      { key: 'ITEMS_INGEST_EXTRACT_PER_DAY', example: '150', description: 'Most messages the AI reads for the list in a day; past it the rest wait for tomorrow (nothing is skipped).' },
      { key: 'ITEMS_INGEST_LINK_PER_DAY', example: '150', description: 'Most AI picks between open items in a day; past it the rest wait for tomorrow.' },
      { key: 'ITEMS_LINK_VOTES', example: '1', description: 'How many times the AI is asked to pick an item for one message (the majority wins). More is steadier and costs more.' },
      { key: 'COMPANIES_ENABLED', example: 'false', featureSwitch: { defaultOn: false }, description: 'true = the nightly people pass also files people under the companies they work at, from their email domain, but only where you wrote to someone there in the last year (it reads your sent mail). It reads each new company\'s homepage once for its name (no AI usage). Off by default.' },
      { key: 'COMPANIES_LOOKUPS_PER_NIGHT', example: '20', description: 'Most company homepages read for a name in one night.' },
      { key: 'CLEANUP_VOTES', example: '5', description: 'memory:statements --cleanup reads each set this many times and applies only what most runs agree on.' },
    ],
    deps: [],
    setupChecks: (env) => {
      const mode = (env.IMESSAGE_EXTRACT_MODE || 'write').trim().toLowerCase();
      if (mode === 'shadow' && !has(env, 'IMESSAGE_EXTRACT_NOT_BEFORE')) {
        return [{ name: 'message reading mode', status: 'fail', detail: 'shadow mode needs a start date', fix: 'Set IMESSAGE_EXTRACT_NOT_BEFORE to today, e.g. 2026-01-01T00:00:00.000Z, or set IMESSAGE_EXTRACT_MODE=write.' }];
      }
      return [{ name: 'message reading mode', status: 'ok', detail: mode }];
    },
  },
  {
    id: 'calendar',
    title: 'Calendar and tasks',
    description: 'Reads and adds Google Calendar events and keeps a to-do list that shows up in Google Tasks on your phone.',
    defaultEnabled: true,
    tools: ['calendar', 'tasks', 'day-plan'],
    start: ['clash-fix'],
    env: [
      { key: 'DAY_PLAN_WORK_HOURS', example: '9:00-17:00', description: 'The fitted day (plan_my_day): work hours on work days; only work tasks (the work chat, or "Work: ...") and quick phone things go there. none = no work block, every day is personal time.' },
      { key: 'DAY_PLAN_WORK_DAYS', example: 'mon-fri', description: 'Which days are work days, e.g. mon-fri or mon,tue,thu.' },
      { key: 'DAY_PLAN_LUNCH', example: '12:00-13:00', description: 'A break inside work hours where calls, short errands and quick phone things go. none = no break.' },
      { key: 'DAY_PLAN_EVENING', example: '19:30-21:30', description: 'Personal time on work days, for desk tasks.' },
      { key: 'DAY_PLAN_WEEKEND', example: '9:30-12:00,14:00-17:00,19:30-21:30', description: 'Personal blocks on days that are not work days (errands, calls on Saturday, home jobs in daytime).' },
      { key: 'DAY_PLAN_BUFFER_MIN', example: '10', description: 'Minutes kept clear before and after every event when placing tasks.' },
      { key: 'DAY_PLAN_CLASH_LINES', example: 'off', description: 'on = calendar clashes, each with a suggested move, are added to the morning (today) and evening (tomorrow) check-ins. Off by default. Plain code, no AI; the chat always knows today\'s clashes when you ask.' },
      { key: 'DAY_PLAN_CLASH_MORNING_CRON', example: '15 8 * * *', description: 'When today\'s clashes are staged for the morning check-in (local time).' },
      { key: 'DAY_PLAN_CLASH_EVENING_CRON', example: '45 17 * * *', description: 'When tomorrow\'s clashes are staged for the evening check-in (local time).' },
      { key: 'TASK_FIT_MODEL', example: 'off', description: 'on = a background AI pass sizes tasks the rules can\'t (where and how long), on the router model, at most TASK_FIT_DAILY_CALLS calls a day. Off by default: rules only, no AI spend.' },
      { key: 'TASK_FIT_DAILY_CALLS', example: '4', description: 'Most task-sizing AI calls a day (25 tasks a call) when TASK_FIT_MODEL=on.' },
      { key: 'LOOP_STEPS_MODEL', description: 'Model that drafts steps for "break X into steps" (one call when the owner asks). Defaults to the router model.' },
      { key: 'GOOGLE_CALENDAR_CLIENT_ID', required: true, description: 'Google OAuth client ID (Google Cloud console > Credentials, type Desktop app).' },
      { key: 'GOOGLE_CALENDAR_CLIENT_SECRET', required: true, secret: true, description: 'Google OAuth client secret.' },
      { key: 'GOOGLE_CALENDAR_REFRESH_TOKEN', required: true, secret: true, description: 'Written by npm run auth:google.' },
      { key: 'GOOGLE_AUTH_REDIRECT', description: 'Only to finish npm run auth:google from another device. Default http://localhost:3333/callback.' },
      { key: 'EVENT_CANCELS_LIVE', example: '', description: 'Testing only: true = scan email for cancellations even against an isolated test database.' },
      { key: 'HOME_AUTO_ATTENDEE', description: 'Email invited to events created from the household chat. Blank = nobody.' },
    ],
    deps: [],
    setupChecks: (env) => [has(env, 'GOOGLE_CALENDAR_REFRESH_TOKEN')
      ? { name: 'google sign-in', status: 'ok', detail: 'refresh token present' }
      : { name: 'google sign-in', status: 'fail', detail: 'not signed in to Google yet', fix: 'Run npm run auth:google and follow the browser prompt.' }],
  },
  {
    id: 'email',
    title: 'Email',
    description: 'Reads, searches, archives and drafts your email (Gmail, or the Spark app) and tracks which emails still need a reply.',
    defaultEnabled: true,
    tools: ['email', 'spark', 'email-reconciliation'],
    start: ['email-reconciliation', 'promise-ledger'],
    env: [
      { key: 'PROMISE_LEDGER', example: 'off', description: 'on = "I\'ll send you the deck Friday" in mail you sent becomes a promise to that person, closed by itself when you later email or text them the thing (logged, undo with scripts/hygiene-revert.ts), and Monday\'s morning check-in says how many promises from two weeks ago you kept. Off by default. Plain code, no AI.' },
      { key: 'PROMISE_SKIP_DOMAINS', description: 'Comma list of domains whose mail is templated outreach, not your word to one person (e.g. a mailing tool\'s domain). Mail to or from them files no promises.' },
      { key: 'PROMISE_LEDGER_CRON', example: '20 8-22/2 * * *', description: 'When the promise ledger reads your sent mail (local time).' },
      { key: 'PROMISE_LEDGER_LINE_CRON', example: '10 8 * * 1', description: 'When the weekly "promises kept" line is staged (before the morning check-in, local time).' },
      { key: 'EMAIL_SOURCE', example: 'gmail', description: 'gmail (default when Google is connected), spark, or none.' },
      { key: 'SPARK_BIN', example: '/usr/local/bin/spark', description: 'Path to the Spark command-line tool (only if EMAIL_SOURCE=spark).' },
      { key: 'EMAIL_RECONCILIATION_ENABLED', example: 'true', featureSwitch: { defaultOn: true }, description: 'true (default) = every 15 minutes, check tracked emails for replies and RSVPs (read-only).' },
      { key: 'EMAIL_RECONCILIATION_INTERVAL_MS', example: '900000', description: 'How often tracked emails are rechecked.' },
      { key: 'EMAIL_RECONCILIATION_BATCH', example: '25', description: 'Tracked emails checked per pass.' },
    ],
    deps: [{ name: 'email connection', check: (env) => (env.EMAIL_SOURCE === 'spark' ? existsSync(bin(env, 'SPARK_BIN', '/usr/local/bin/spark')) : env.EMAIL_SOURCE !== 'none' && has(env, 'GOOGLE_CALENDAR_REFRESH_TOKEN')), installHint: 'Connect Google (npm run auth:google) for Gmail, or set EMAIL_SOURCE=spark and turn on the Spark app\'s command-line tool.' }],
  },
  {
    id: 'email-watcher',
    title: 'Email watcher',
    description: 'Watches new email for deliveries, bills and failed payments and adds them to your calendar and to-dos.',
    defaultEnabled: false,
    daemons: ['inbox-signal-daemon'],
    launchd: ['inbox-signal-daemon'],
    env: [
      { key: 'INBOX_SIGNAL_ENABLED', example: 'true', featureSwitch: { defaultOn: false }, description: 'Must be true for the watcher to act.' },
      { key: 'INBOX_SIGNAL_INTERVAL_MS', example: '900000', description: 'How often new email is checked.' },
      { key: 'INBOX_SIGNAL_BATCH', example: '50', description: 'Emails read per pass.' },
      { key: 'INBOX_SIGNAL_WINDOW', example: '2d', description: 'How far back each pass looks.' },
      { key: 'EMAIL_FOCUS', example: 'off', description: 'Mail a person sent you that needs your reply becomes a "Reply owed" line on your list, and closes itself when you reply on the thread. Never no-reply senders, newsletters, receipts or your own mail; it never sends anything. off (default) | log (judge and record, write what it would add to logs/email-focus/, add nothing) | on. Uses AI, capped per day below.' },
      { key: 'EMAIL_FOCUS_DAILY_CAP', example: '60', description: 'Most AI reads a day for email focus (each email takes two, three when they disagree); past it the rest wait. A message already judged is never judged again.' },
      { key: 'EMAIL_FOCUS_DAYS', example: '3', description: 'How old an email may be and still be checked for a reply owed.' },
      { key: 'INBOX_DONE', example: 'off', description: 'An email from a task\'s company that shows it done (paid, confirmed, received; nothing saying it isn\'t; amounts agree). off (default) = nothing | log = a "Looks done: ..." line in the next check-in, and "mark it done" closes it | on = it closes the task by itself (undo works), and shows the line when less sure. No AI.' },
    ],
    deps: [{ name: 'email connection', check: (env) => (env.EMAIL_SOURCE === 'spark' ? existsSync(bin(env, 'SPARK_BIN', '/usr/local/bin/spark')) : env.EMAIL_SOURCE !== 'none' && has(env, 'GOOGLE_CALENDAR_REFRESH_TOKEN')), installHint: 'Connect Google (npm run auth:google) for Gmail, or set EMAIL_SOURCE=spark and turn on the Spark app\'s command-line tool.' }],
  },
  {
    id: 'checkins',
    title: 'Daily check-ins',
    description: 'Sends one short morning and one evening message with what needs you, plus urgent heads-ups like "time to leave".',
    defaultEnabled: false,
    start: ['scheduler', 'checkins', 'heartbeat', 'scorecard'],
    env: [
      { key: 'SCORECARD_ENABLED', example: 'true', description: 'false = no weekly scorecard in Sunday\'s morning check-in (jobs finished, calls that worked, top reasons things failed, cost).' },
      { key: 'SCORECARD_CRON', example: '45 6 * * 0', description: 'When the weekly scorecard is built (before Sunday\'s morning check-in).' },
      { key: 'SCORECARD_DIR', example: '~/assistant-scorecards', description: 'Where the full weekly report is saved as a dated .md file.' },
      { key: 'SCORECARD_MODEL', description: 'Model that groups the week\'s failures by cause. Defaults to OPENAI_MODEL.' },
      { key: 'COS_CHECKIN_MORNING_CRON', example: '30 8 * * *', description: 'When the morning check-in goes out (cron, your local time).' },
      { key: 'COS_CHECKIN_EVENING_CRON', example: '0 18 * * *', description: 'When the evening check-in goes out.' },
      { key: 'COS_ARBITER_MODE', example: 'enforce', description: 'enforce = hold back non-urgent texts; observe = log but send everything.' },
      { key: 'COS_DAILY_INTERRUPT_BUDGET', example: '3', description: 'Most unprompted texts per day.' },
      { key: 'COS_INTERRUPT_BUDGET_OVERDRAFT', example: '2', description: 'Extra texts allowed for truly time-critical things.' },
      { key: 'HEARTBEAT_BACKOFF_HOURS', example: '24,48,96,168', description: 'Growing gaps between reminders about the same task.' },
      { key: 'HEARTBEAT_RETIRE_AFTER', example: '4', description: 'Reminders before a task becomes a "keep or drop it?" question.' },
      { key: 'HEARTBEAT_RESURFACE_HOURS', description: 'Old setting, no longer used.' },
    ],
    deps: [],
  },
  {
    id: 'nudges',
    title: 'Proactive nudges',
    description: 'Occasionally reminds you of promises you made, people you have not talked to lately, and ideas it could help with, and tidies its own memory weekly.',
    defaultEnabled: false,
    start: ['brain-pulse', 'relationship-pulse', 'idea-pulse', 'hygiene'],
    env: [
      { key: 'PULSE_RESURFACE_HOURS', example: '18', description: 'Minimum hours before the same reminder repeats.' },
      { key: 'IDEA_PULSE_ENABLED', example: 'false', featureSwitch: { defaultOn: false }, description: 'true = afternoon "here is how I could help" ideas.' },
      { key: 'RELATIONSHIP_PULSE_ENABLED', example: 'false', featureSwitch: { defaultOn: false }, description: 'true = weekly "you have not talked to these people lately".' },
      { key: 'RELATIONSHIP_PULSE_CRON', example: '15 11 * * 5', description: 'When the people reminder goes out.' },
      { key: 'RELATIONSHIP_PULSE_MAX', example: '5', description: 'Most people per reminder.' },
      { key: 'HYGIENE_ENABLED', example: 'false', featureSwitch: { defaultOn: false }, description: 'true = Monday memory cleanup (merges duplicates, drops expired facts).' },
      { key: 'HYGIENE_CONFIDENCE_THRESHOLD', example: '0.4', description: 'Cleanup: facts below this confidence are candidates to drop.' },
      { key: 'HYGIENE_DEMOTE_MIN_AGE_DAYS', example: '30', description: 'Cleanup: minimum age before a fact is demoted.' },
      { key: 'HYGIENE_STALE_COMMITMENT_DAYS', example: '90', description: 'Cleanup: promises older than this are closed.' },
      { key: 'HYGIENE_MIN_SURFACE_BEFORE_EXPIRE', example: '3', description: 'Cleanup: times a fact is shown before it may expire.' },
      { key: 'MEMORY_AUDIT_ENABLED', example: 'false', description: 'true = during cleanup, also merge facts that mean the same thing.' },
      { key: 'MEMORY_AUDIT_MIN_ROWS_PER_SUBJECT', example: '3', description: 'Audit only subjects with at least this many facts.' },
      { key: 'MEMORY_AUDIT_MAX_SUBJECTS_PER_RUN', example: '10', description: 'Most subjects audited per week.' },
      { key: 'MEMORY_AUDIT_MODEL', description: 'Model for the audit. Defaults to OPENAI_MODEL.' },
    ],
    deps: [],
  },
  {
    id: 'journal',
    title: 'Journal',
    description: 'Asks you a few reflection questions each morning and evening and saves your answers to Notion.',
    defaultEnabled: false,
    start: ['journal'],
    env: [
      { key: 'JOURNAL_ENABLED', example: 'true', featureSwitch: { defaultOn: false }, description: 'Must be true for journal prompts to go out.' },
      { key: 'JOURNAL_MORNING_CRON', example: '45 7 * * *', description: 'When the morning questions start.' },
      { key: 'JOURNAL_EVENING_CRON', example: '30 20 * * *', description: 'When the evening questions start.' },
      { key: 'JOURNAL_SESSION_EXPIRY_H', example: '4', description: 'Hours before an unanswered session is dropped.' },
      { key: 'NOTION_TOKEN', required: true, secret: true, description: 'Notion integration secret (notion.so/profile/integrations).' },
      { key: 'NOTION_JOURNAL_DB', required: true, description: 'ID of the Notion database that holds one page per day.' },
    ],
    deps: [],
  },
  {
    id: 'meetings',
    title: 'Meeting prep',
    description: 'Before meetings it sends you a short brief: with outside people (and afterwards asks how it went), and with friends and other personal contacts, from what it knows about them.',
    defaultEnabled: false,
    daemons: ['meeting-daemon'],
    launchd: ['meeting-daemon'],
    env: [
      { key: 'INTERNAL_DOMAINS', example: 'gmail.com', description: 'Comma list of email domains that count as "your own people"; others get a brief.' },
    ],
    deps: [],
  },
  {
    id: 'actions',
    title: 'Actions with approval',
    description: 'Lets the assistant text or email people for you, but only after you reply "go" to approve each one.',
    defaultEnabled: true,
    tools: ['actions', 'followup-tools'],
    start: ['followups', 'held-sends', 'offer-to-book'],
    env: [
      { key: 'PROGRESS_UPDATES', example: 'false', description: 'true = text a progress line for every step while it works (noisy; off by default).' },
      { key: 'SEND_HOLD_SECONDS', example: '60', description: 'A text or email you asked for (or said go to) waits this many seconds before it goes, so you can reply "undo" to stop it ("Sending to Sam in 60s, reply undo"). 0 = send at once, as before.' },
      { key: 'GO_REPLY_MINUTES', example: '30', description: 'A bare "go" or "yes" approves a proposal only when it answers an ask shown in the same chat within this many minutes, and only one ask is open there. Older or two at once: it asks again, or asks which.' },
      { key: 'APPROVAL_CODE_MINUTES', example: '30', description: 'Anything that spends money needs the one-time code the assistant texts you (never a plain "go"); the code works this many minutes, once, for that exact amount.' },
      { key: 'ACTIONS_ENABLED', example: 'true', featureSwitch: { defaultOn: true }, description: 'false = the assistant cannot propose or carry out any action.' },
      { key: 'ACTIONS_DAILY_CAP_USD', example: '100', description: 'Most real money actions may spend per day.' },
      { key: 'ACTIONS_WEEKLY_CAP_USD', example: '400', description: 'Most real money actions may spend per week.' },
      { key: 'OFFER_TO_BOOK', example: 'off', description: 'on = an open task that is an appointment (a haircut, a dentist cleaning, a car service) gets one offer in the check-in: who (from your own calls, booking texts and emails, contacts), two open times from your calendar, and "Reply book it". "Book it" shows the plan and only your go runs it. off (default) = no offers; "book my haircut" still works any time.' },
      { key: 'OFFER_TO_BOOK_PARK_DAYS', example: '3', description: 'An offer left unanswered this many days is dropped quietly and never asked again.' },
      { key: 'HOME_AREA_CODES', description: 'Optional comma list of area codes near home (e.g. 555,556): a place to book with outside them is never offered. Blank = no area-code check.' },
      { key: 'HOME_STATE', description: 'Optional two-letter state you live in; a place with an address in another state is never offered. Blank = read from your saved home address.' },
    ],
    deps: [],
  },
  {
    id: 'text-loops',
    title: 'Texts you owe',
    description: "If Messages on this Mac uses your own Apple ID, keeps track of texts you still owe a reply to, things you said you'd do, and plans you agreed to, and lists them with your other open items.",
    defaultEnabled: false,
    start: ['text-loops'],
    env: [
      { key: 'TEXT_LOOPS_INTERVAL_MIN', example: '10', description: 'How often new texts are read for open loops, in minutes.' },
      { key: 'TEXT_LOOPS_LOG', description: 'Log file for the tracker. Default logs/text-loops.log.' },
    ],
    deps: [],
  },
  {
    id: 'phone',
    title: 'Phone calls',
    description: 'Gives the assistant a phone number so you can call it, it can call businesses for you, and it can wake you up with a call.',
    defaultEnabled: false,
    tools: ['errands'],
    start: ['phone', 'errands', 'wakeup', 'canary'],
    env: [
      { key: 'CANARY_ENABLED', example: 'false', description: 'true = a morning check: one silent practice call to a recorded time line (and, with CANARY_SITES, one read-only signed-in site visit); you\'re texted only when it fails. Costs one short call a day.' },
      { key: 'CANARY_CRON', example: '20 8 * * *', description: 'When the morning check runs.' },
      { key: 'CANARY_CALL_NUMBER', example: '+13034997111', description: 'Number the practice call dials (default: the NIST time announcement).' },
      { key: 'CANARY_SITES', example: 'Example|https://example.com/account|the account page shows your name', description: 'Sites to check you\'re still signed in to, one a day: Name|URL|what signed in looks like, separated by ;. Add |live to one you keep signed in on purpose; the rest rotate in once they have passed (last 14 days).' },
      { key: 'PRACTICE_LINE_ENABLED', example: 'false', description: 'true = the morning check also runs one practice-line scene a day (a scripted business: hello, greeting, phone menu, hold, voicemail, hang-up), graded from the call log into the weekly scorecard. `npm run practice` runs scenes on demand.' },
      { key: 'PRACTICE_LINE_NUMBER', example: '', description: 'The practice line\'s number (a second Twilio number). Empty = the assistant calls its own TWILIO_NUMBER.' },
      { key: 'CALL_LOG_KEEP_DAYS', example: '30', description: 'Days business-call transcripts are kept in the call log for review (the numbers stay; "keep transcript" errands keep theirs). `npm run calls:review` prints the log.' },
      { key: 'CALL_REVIEW_MODEL', example: '', description: 'Model that reads each finished business call and writes down who answered, what was learned and the next step (default: the router model).' },
      { key: 'CALL_REVIEW_LIVE', example: '', description: 'Testing only: true = run the call review model even against an isolated test database.' },
      { key: 'PRACTICE_DAILY_CALL_CAP', example: '40', description: 'Most practice and test calls a day. They have their own cap, so practice never uses up the real calls.' },
      { key: 'PHONE_CALL_STAGES', example: 'true', description: 'true (default) = on business calls the call code tracks what is on the line (a person, a phone menu, hold, voicemail): the assistant speaks only to a person or after the voicemail beep, works menus itself and waits out hold in silence.' },
      { key: 'PHONE_BUSINESS_AMD', example: 'true', description: 'true (default) = Twilio answering-machine detection on business calls, so the assistant knows when the voicemail beep has sounded.' },
      { key: 'PHONE_FAST_FIRST_LISTEN', example: 'true', description: 'true (default) = quick silence-based turns until a person is on, so a voicemail greeting or menu is heard in time.' },
      { key: 'PHONE_FAST_SILENCE_MS', example: '500', description: 'Silence that ends a turn while listening quickly.' },
      { key: 'PHONE_PERSON_LISTEN', example: 'fast', description: 'fast (default) = keep quick turns with a person too, so their goodbye is heard; semantic = the patient setting.' },
      { key: 'PHONE_VOICEMAIL_CUE_MS', example: '400', description: 'With no beep reported, how long the voicemail greeting must be quiet before the assistant leaves its message.' },
      { key: 'MENU_NAV_MODEL', example: '', description: 'Model that picks the key to press on a phone menu (default: the router model).' },
      { key: 'MENU_NAV_LIVE', example: '', description: 'Testing only: true = run the menu model even against an isolated test database.' },
      { key: 'PHONE_SAFETY_NET', example: 'true', description: 'true (default) = on business calls the assistant can text you a question and wait for your answer, or ring you into the call when they ask for you.' },
      { key: 'PHONE_ASK_WAIT_MS', example: '150000', description: 'How long a call waits for your texted answer before saying it will get back to them.' },
      { key: 'PHONE_PUBLIC_URL', required: true, description: 'Public https address that reaches this Mac (e.g. from tailscale funnel).' },
      { key: 'TWILIO_ACCOUNT_SID', required: true, description: 'Twilio account ID.' },
      { key: 'TWILIO_AUTH_TOKEN', required: true, secret: true, description: 'Twilio auth token.' },
      { key: 'TWILIO_NUMBER', required: true, description: 'The Twilio phone number the assistant uses.' },
      { key: 'OPENAI_API_KEY', required: true, secret: true, description: 'OpenAI API key. Phone calls use OpenAI\'s voice model even if Claude runs the assistant.' },
      { key: 'OPENAI_PROJECT_ID', required: true, description: 'OpenAI project that receives the calls.' },
      { key: 'OPENAI_WEBHOOK_SECRET', required: true, secret: true, description: 'Secret of the OpenAI webhook pointed at <PHONE_PUBLIC_URL>/openai/webhook.' },
      { key: 'OPENAI_REALTIME_MODEL', example: 'gpt-realtime', description: 'Voice model for calls.' },
      { key: 'PHONE_TRANSCRIBE_MODEL', description: 'Model that transcribes calls.' },
      { key: 'PHONE_TRANSCRIBE_LANGUAGE', example: 'en', description: 'Language calls are transcribed in (a child on speakerphone came out as other languages). Empty = auto-detect.' },
      { key: 'PHONE_VOICE', example: 'marin', description: 'Voice the assistant speaks with.' },
      { key: 'PHONE_HOST', description: 'Address the call server listens on. Default 127.0.0.1.' },
      { key: 'PHONE_PORT', example: '4011', description: 'Port the call server listens on.' },
      { key: 'PHONE_REQUIRE_VERIFIED_CALLER', example: 'true', description: 'Only accept your calls when the carrier verifies caller ID.' },
      { key: 'PHONE_OWNER_NUMBERS', description: 'Extra numbers of yours, comma separated.' },
      { key: 'PHONE_CALLBACK_NUMBER', description: 'Number left in voicemails. Blank = none.' },
      { key: 'PHONE_MAX_CALL_MIN', example: '15', description: 'Longest call, in minutes.' },
      { key: 'PHONE_TOOL_TIMEOUT_MS', description: 'How long a call waits for an answer before saying it will text you.' },
      { key: 'PHONE_RING_ON_CRITICAL', example: 'false', description: 'true = ring your phone for time-critical alerts (never at night).' },
      { key: 'PHONE_RING_DAILY_CAP', example: '3', description: 'Most alert calls per day.' },
      { key: 'PHONE_CALL_ME_DAILY_CAP', example: '12', description: 'Most "call me" calls per day. These are your own asks, so they ring at any hour; this only stops a runaway loop.' },
      { key: 'PHONE_OWNER_SPEAK_MS', example: '1500', description: 'When the assistant calls you, it speaks this soon after you pick up.' },
      { key: 'PHONE_OWNER_DEAD_AIR_MS', example: '45000', description: 'When the assistant calls you and hears nothing for this long, it hangs up and texts you.' },
      { key: 'PHONE_CONFERENCE', example: 'true', description: 'true (default) = business calls run in a Twilio conference, so pressing phone-menu keys never drops the assistant\'s voice. false = the older redirect-and-reconnect way.' },
      { key: 'PHONE_HOLD_LINE', example: 'Hi there, one moment please.', description: 'What the business hears while the assistant\'s voice connects on an errand call (fills the few seconds of silence people hang up on).' },
      { key: 'PHONE_HOLD_VOICE', example: 'Polly.Joanna-Neural', description: 'Twilio voice for PHONE_HOLD_LINE.' },
      { key: 'PHONE_RECORD_CALLS', example: 'false', description: 'true = record errand calls on Twilio (two channels, plus the whole conference mixed, so you hear what the business heard; for diagnosing calls that drop). The assistant then says "on a recorded line" in its opener, except to numbers in one-party-consent area codes (NJ, NY, DC), and says yes if asked. Off by default; check your local recording-consent law first.' },
      { key: 'PHONE_OPENER_AI', example: 'false', description: 'true = the opener itself says "AI assistant". Off by default: the assistant says it is an AI whenever asked, plainly and at once.' },
      { key: 'CALL_OPENER_MODEL', example: '', description: 'Model that writes the short first question before each business call (default: the router model). If it fails or is slow, the prompt rule writes the opener instead.' },
      { key: 'CALL_OPENER_TIMEOUT_MS', example: '6000', description: 'How long to wait for the first question to be written before dialing anyway.' },
      { key: 'CALL_OPENER_LIVE', example: '', description: 'Testing only: true = write the opener with the model even against an isolated test database.' },
      { key: 'PHONE_BARGE_IN', example: 'false', description: 'true = the business can cut the assistant off mid-sentence on errand calls. Off by default: line noise or an echo used to cut it off mid-word.' },
      { key: 'PHONE_ECHO_GUARD', example: 'true', description: 'false = business calls answer every heard turn. On by default: a turn that is mostly the assistant\'s own voice coming back down the line is dropped instead of answered.' },
      { key: 'PHONE_YIELD_MS', example: '700', description: 'On business calls, how long the assistant waits after the other side pauses before it answers; if they keep talking inside it, it waits for their next pause. 0 = answer at once.' },
      { key: 'PHONE_TURN_EAGERNESS', example: 'low', description: 'How quickly business calls decide the other side finished talking (low, medium, high, auto).' },
      { key: 'PHONE_NOISE_REDUCTION', example: 'near_field', description: 'Noise reduction on business calls (near_field for a handset line, far_field, off).' },
      { key: 'PHONE_OWNER_BARGE_IN', example: 'false', description: 'true = the owner can cut the assistant off mid-sentence on their own calls. Off by default: a kid, a TV or its own echo on speakerphone cut it off.' },
      { key: 'PHONE_OWNER_NOISE_REDUCTION', example: 'far_field', description: 'Noise reduction on owner calls (far_field for speakerphone, near_field for a handset, empty = off). Dropped automatically if OpenAI rejects it.' },
      { key: 'PHONE_FORWARD_NUMBERS', description: 'Extra Twilio numbers that are plain forwarding lines, comma separated: calls ring your cell with the real caller ID, texts are forwarded to you. The assistant never answers these.' },
      { key: 'PHONE_ASSISTANT_FIRST', example: 'true', description: 'true (default) = on errand calls the assistant joins a silent conference first and the business is dialed in after, so there is no dead air when they pick up. false = dial the business first.' },
      { key: 'PHONE_TRANSCRIBE_THEM', example: 'true', description: 'true (default) = also transcribe the business\'s side of errand calls, so a dropped call can say why (only the last few lines are kept unless you ask for a transcript).' },
      { key: 'TAILSCALE_BIN', example: '/Applications/Tailscale.app/Contents/MacOS/Tailscale', description: 'Path to the Tailscale command, used to notice when the tunnel carrying PHONE_PUBLIC_URL is off (calls pause and you get one text).' },
      { key: 'RECEPTION_ENABLED', example: 'true', description: 'true (default) = the assistant answers calls from anyone else as your receptionist: puts contacts through, takes messages from everyone else. false = other callers hear a refusal.' },
      { key: 'RECEPTION_QUIET', example: '19-8', description: 'Hours (start-end, 24h, local) when only your always-ring people get put through; everyone else leaves a message.' },
      { key: 'ERRANDS_ENABLED', example: 'true', featureSwitch: { defaultOn: true }, description: 'false = no calls to businesses for you.' },
      { key: 'ERRAND_CALL_START', example: '9', description: 'Earliest hour to call businesses.' },
      { key: 'ERRAND_CALL_END', example: '18', description: 'Latest hour to call businesses.' },
      { key: 'ERRAND_RETRY_GAP_MIN', example: '120', description: 'Minutes between retries of the same number.' },
      { key: 'ERRAND_DAILY_CALL_CAP', example: '10', description: 'Most errand calls per day.' },
      { key: 'ERRAND_PER_BUSINESS_DAILY_CAP', example: '2', description: 'Most calls a day to any one business, across all errands.' },
      { key: 'WAKEUP_CALLS_ENABLED', example: 'true', featureSwitch: { defaultOn: true }, description: 'false = no wake-up calls.' },
      { key: 'WAKEUP_MAX_ATTEMPTS', example: '7', description: 'Wake-up call tries before giving up and texting.' },
      { key: 'WAKEUP_RETRY_MIN', example: '3', description: 'Minutes between wake-up tries.' },
      { key: 'WAKEUP_GRACE_MIN', example: '60', description: 'Minutes late a wake-up call may still go out after a restart.' },
      { key: 'WAKEUP_MAX_CALL_MIN', example: '15', description: 'Longest wake-up call, in minutes (it wakes you, then goes through your day).' },
    ],
    deps: [],
  },
  {
    id: 'browser',
    title: 'Web browsing, booking and website jobs',
    description: 'Lets the assistant use Chrome on this Mac to read pages, book appointments, cancel subscriptions, export your data and change account settings. It never pays without your approval.',
    defaultEnabled: false,
    tools: ['browser', 'web-booking', 'booking-browser'],
    start: ['browser-bridge', 'web-task', 'chrome-health', 'takeover', 'instacart-receipts'],
    launchd: ['chrome'],
    env: [
      { key: 'BROWSER_BRIDGE_TOKEN', secret: true, description: 'Shared secret the Chrome extension must send. Strongly recommended.' },
      { key: 'BROWSER_EXTENSION_ID', description: 'Only accept this Chrome extension ID.' },
      { key: 'BROWSER_BRIDGE_HOST', example: '127.0.0.1', description: 'Address the extension connects to.' },
      { key: 'BROWSER_BRIDGE_PORT', example: '9222', description: 'Port the extension connects to.' },
      { key: 'BOOKING_TIMEOUT_MS', description: 'Time limit for one online booking.' },
      { key: 'WEB_TASK_TIMEOUT_MS', example: '1800000', description: 'Time limit for one browser run of a website job (it keeps going run after run).' },
      { key: 'WEB_TASK_MAX_RUNS', example: '20', description: 'Browser runs a website job may take before it gives up and texts you.' },
      { key: 'BROWSER_MAX_TURNS', example: '60', description: 'Steps one browser run may take (clicks, snapshots, screenshots) before it reports.' },
      { key: 'DOWNLOADS_DIR', description: 'Where Chrome saves downloads, so website jobs can confirm an export landed. Default ~/Downloads.' },
      { key: 'WEB_TASK_RETRY_GAP_MS', example: '180000', description: 'Wait after a run that did not work, before trying another way.' },
      { key: 'WEB_TASK_INFRA_WAIT_MS', example: '600000', description: 'Wait between retries when a website job paused because the AI service failed (out of credit, outage).' },
      { key: 'WEB_TASK_CHECK_STOP', example: '3', description: 'A website job that says done this many runs in a row while the checker can\'t confirm it stops and tells the owner it\'s unconfirmed.' },
      { key: 'INSTACART_RECEIPTS', example: 'on', description: 'off = don\'t read delivered Instacart receipts. On by default: every 20 minutes (8 AM-10 PM) a receipt in your email checks off the Groceries lines it bought and clears what you took off at checkout.' },
      { key: 'INSTACART_STORES', example: 'Example Market, Example Club', description: 'Optional comma list of the stores you shop at on Instacart. A Groceries line whose notes name one (or say "store: <name>") goes in that store\'s cart.' },
      { key: 'INSTACART_ACCOUNT_EMAIL', description: 'Optional: the Instacart account email. Cart jobs check they are signed in as it before adding anything.' },
      { key: 'BROWSER_UPLOAD_ROOTS', description: 'Comma list of folders the browser may upload files from. Blank = uploads off.' },
      { key: 'OP_SERVICE_ACCOUNT_TOKEN', secret: true, description: 'Optional: a read-only 1Password service account token, so website jobs can sign in with logins you put in one vault (the model never sees them). Blank = jobs ask you to log in.' },
      { key: 'OP_VAULT', example: 'Assistant', description: 'The one 1Password vault website jobs may read logins from.' },
      { key: 'OP_BIN', example: '/opt/homebrew/bin/op', description: 'Path to the 1Password CLI (brew install 1password-cli).' },
      { key: 'TAKEOVER_BASE_URL', description: 'Optional: https address of the take-over page (this Mac\'s screen in your phone browser, for a login a job can\'t do), e.g. from `tailscale serve --bg --https=8443 http://127.0.0.1:4013`. Needs Screen Sharing on. Blank = off.' },
      { key: 'TAKEOVER_WEB', example: 'true', description: 'false = don\'t serve the take-over page even if TAKEOVER_BASE_URL is set.' },
      { key: 'TAKEOVER_PORT', example: '4013', description: 'Port the take-over page listens on (127.0.0.1 only).' },
      { key: 'TAKEOVER_VNC_PORT', example: '5900', description: 'Screen Sharing port the take-over page relays to.' },
      { key: 'TAKEOVER_URL', description: 'Fallback when the take-over page is off: a link sent with a login request, e.g. vnc://<this Mac\'s tailnet address> for a VNC app.' },
    ],
    deps: [{ name: 'Google Chrome', check: () => existsSync('/Applications/Google Chrome.app'), installHint: 'Install Google Chrome, then load the extension in browser-extension/ (see browser-extension/SETUP.md).' }],
  },
  {
    id: 'desktop',
    title: 'Desktop control',
    description: 'Lets the assistant see this Mac\'s screen and, after you approve, click and type for you.',
    defaultEnabled: false,
    tools: ['computer-use'],
    env: [
      { key: 'CLICLICK_BIN', example: '/opt/homebrew/bin/cliclick', description: 'Path to cliclick (clicks and typing).' },
      { key: 'COMPUTER_USE_SCREENSHOT_PX', example: '1280', description: 'Screenshot size the model sees.' },
      { key: 'COMPUTER_USE_GATE_ALL', example: 'false', description: 'true = even opening apps needs your approval.' },
      { key: 'COMPUTER_USE_TASK_WINDOW_MS', description: 'How long one desktop task may run.' },
      { key: 'COMPUTER_USE_TASK_RESUME_MS', example: '1800000', description: 'Within this long of your go, "keep going" re-opens a desktop task without asking again.' },
      { key: 'DESKTOP_TASK_MAX_TURNS', example: '40', description: 'Steps one message gets while an approved desktop task is running (normal messages get 12).' },
      { key: 'SCREENCAPTURE_BIN', description: 'Path to macOS screencapture.' },
      { key: 'OPEN_BIN', description: 'Path to macOS open.' },
      { key: 'SYSTEM_PROFILER_BIN', description: 'Path to macOS system_profiler.' },
    ],
    deps: [{ name: 'cliclick', check: (env) => existsSync(bin(env, 'CLICLICK_BIN', '/opt/homebrew/bin/cliclick')), installHint: 'Run brew install cliclick, then allow node in System Settings > Privacy & Security > Accessibility and Screen Recording.' }],
  },
  {
    id: 'voice-notes',
    title: 'Voice notes',
    description: 'Understands voice memos you send over iMessage by transcribing them on this Mac.',
    defaultEnabled: false,
    env: [
      { key: 'WHISPER_BIN', example: '/opt/homebrew/bin/whisper-cli', description: 'Path to whisper-cli.' },
      { key: 'FFMPEG_BIN', example: '/opt/homebrew/bin/ffmpeg', description: 'Path to ffmpeg.' },
      { key: 'WHISPER_MODEL', description: 'Path to the speech model file. Default ~/.cache/whisper/ggml-small.en.bin.' },
    ],
    deps: [
      { name: 'whisper-cli', check: (env) => existsSync(bin(env, 'WHISPER_BIN', '/opt/homebrew/bin/whisper-cli')), installHint: 'Run brew install whisper-cpp.' },
      { name: 'ffmpeg', check: (env) => existsSync(bin(env, 'FFMPEG_BIN', '/opt/homebrew/bin/ffmpeg')), installHint: 'Run brew install ffmpeg.' },
      { name: 'whisper model', check: (env) => existsSync(whisperModel(env)), installHint: 'Download ggml-small.en.bin from huggingface.co/ggerganov/whisper.cpp into ~/.cache/whisper/.' },
    ],
    autoEnable: (env) => existsSync(bin(env, 'WHISPER_BIN', '/opt/homebrew/bin/whisper-cli'))
      && existsSync(bin(env, 'FFMPEG_BIN', '/opt/homebrew/bin/ffmpeg'))
      && existsSync(whisperModel(env)),
  },
  {
    id: 'siri',
    title: 'Ask from Siri',
    description: 'Lets you ask the assistant by voice from an iPhone Shortcut and hear the answer.',
    defaultEnabled: false,
    start: ['voice'],
    env: [
      { key: 'VOICE_TOKEN', required: true, secret: true, description: 'Password the Shortcut sends. Make it long and random.' },
      { key: 'VOICE_PORT', example: '4010', description: 'Port the Shortcut endpoint listens on.' },
      { key: 'VOICE_HOSTS', description: 'Addresses to listen on, comma separated. Default 127.0.0.1.' },
      { key: 'VOICE_SYNC_TIMEOUT_MS', example: '25000', description: 'Slower answers arrive by text instead.' },
    ],
    deps: [],
  },
  {
    id: 'family',
    title: 'Family chat',
    description: 'Joins one family group chat to keep a shared calendar and lists, without ever seeing your private stuff.',
    defaultEnabled: false,
    groups: ['family'],
    tools: ['family-calendar', 'family-lists', 'family-memory', 'family-web', 'family-errands'],
    start: ['family-scheduler', 'family-requests'],
    env: [
      { key: 'GROUP_FAMILY', required: true, description: 'Chat ID of a new group with only you, your family and the assistant.' },
      { key: 'FAMILY_CALENDAR_ID', required: true, description: 'Written by npm run family:configure. Never "primary".' },
      { key: 'FAMILY_CALENDAR_ACCOUNT', required: true, description: 'Google account that owns the Family calendar.' },
      { key: 'USER_PARTNER', description: 'Your partner\'s iMessage phone number.' },
      { key: 'USER_PARTNER_EMAIL', description: 'Your partner\'s iMessage email.' },
      { key: 'FAMILY_WEATHER_LOCATION', description: 'Town for the daily weather line.' },
      { key: 'FAMILY_DAILY_CRON', example: '"0 7 * * *"', description: 'When the daily family update goes out.' },
      { key: 'FAMILY_WEEKLY_CRON', example: '"30 19 * * 0"', description: 'When the weekly family update goes out.' },
      { key: 'FAMILY_MESSAGE_SETTLE_MS', description: 'Wait for a burst of family texts to finish before answering.' },
      { key: 'FAMILY_INBOX_MAX_AGE_HOURS', description: 'Family texts older than this are not answered after downtime.' },
    ],
    deps: [],
  },
  {
    id: 'meals',
    title: 'Meal plans',
    description: 'Plans a month of dinners with priced grocery trips, puts one trip at a time on the Groceries list, and can fill your Instacart carts for it (you check out yourself).',
    defaultEnabled: false,
    tools: ['meals'],
    env: [
      { key: 'MEAL_PLAN_SERVINGS', example: '4', description: 'How many people dinners are for, to start with. Change it later by text ("plan for 2").' },
      { key: 'MEAL_PLAN_STORE', description: 'The store the weekly trips are for, to start with (blank = the first of INSTACART_STORES, else none). Change it later by text.' },
      { key: 'MEAL_PLAN_SHOP_DAY', example: 'sat', description: 'Shopping day to start with (sun, mon, ... sat). Change it later by text.' },
      { key: 'MEAL_PLAN_FAMILY_LINE', example: 'on', description: 'off = the daily Family update no longer says tonight\'s dinner and what to thaw. Only shows once a meal plan covers the day.' },
    ],
    deps: [],
  },
  {
    id: 'builder',
    title: 'Builder extras',
    description: 'For programmers: lets the assistant work in your code folders, check GitHub, search LinkedIn and read Notion.',
    defaultEnabled: false,
    groups: ['work'],
    tools: ['codex', 'github', 'linkedin', 'notion'],
    env: [
      { key: 'GROUP_WORK', description: 'Optional chat ID for a work group chat.' },
      { key: 'CODEX_BIN', example: '/opt/homebrew/bin/codex', description: 'Path to the Codex command-line tool.' },
      { key: 'CODEX_MODEL', example: 'gpt-5.6-terra', description: 'Model Codex uses.' },
      { key: 'CODEX_SANDBOX', example: 'workspace-write', description: 'What Codex may touch. Keep workspace-write.' },
      { key: 'ASSISTANT_GH_ROOT', description: 'Folder your code folders live in. Default ~/Documents/GitHub.' },
      { key: 'ASSISTANT_ALLOWED_REPOS', description: 'Comma list of code folders the assistant may use.' },
      { key: 'ASSISTANT_DRAFTS_ROOT', description: 'Where drafts are saved. Default ~/assistant-drafts.' },
      { key: 'NOTION_OTHER_BRAIN_DB', description: 'Optional Notion database where "save this to Notion" captures go.' },
      { key: 'NOTION_TOKEN', secret: true, description: 'Notion integration secret (notion.so/profile/integrations).' },
      { key: 'NOTION_APPROVE_DB', description: 'Optional Notion database for approvals.' },
      { key: 'NOTION_PIPELINES_DB', description: 'Optional Notion database for pipelines.' },
    ],
    deps: [{ name: 'codex', check: (env) => existsSync(bin(env, 'CODEX_BIN', '/opt/homebrew/bin/codex')), installHint: 'Run brew install codex (or npm i -g @openai/codex) and set CODEX_BIN to its path.' }],
  },
  {
    id: 'omi',
    title: 'Omi recordings',
    description: 'If you use the Omi app or wearable, the assistant can look up what you said in conversations and keeps your promises, to-dos and the people you talked with.',
    defaultEnabled: false,
    tools: ['omi', 'speaking'],
    start: ['omi-sync', 'speech-coach'],
    env: [
      { key: 'OMI_MCP_KEY', required: true, secret: true, description: 'Omi developer key (Omi app > Settings > Developer > MCP). Used by mcp-servers.json and the sync.' },
      { key: 'OMI_SYNC_ENABLED', example: 'true', featureSwitch: { defaultOn: true }, description: 'false = lookups only; do not read new conversations into memory.' },
      { key: 'OMI_SYNC_INTERVAL_MIN', example: '15', description: 'How often new Omi conversations are read, in minutes.' },
      { key: 'OMI_SYNC_LOG', description: 'Log file for the sync. Default logs/omi-sync.log.' },
      { key: 'OMI_SETTLE_MIN', example: '45', description: 'A conversation is read only once it has been finished this many minutes (Omi keeps merging and re-titling for a while).' },
      { key: 'OMI_REST_TRANSCRIPTS', example: 'true', description: 'false = read transcripts only through the connector (which stops at 500 lines, about 45 minutes). On by default: the whole transcript over Omi\'s REST API with the same key.' },
      { key: 'OMI_MAX_READS_PER_PASS', example: '12', description: 'Most conversations read in one pass; the rest wait for the next pass.' },
      { key: 'OMI_AWAIT_MAX_TRIES', example: '8', description: 'A conversation Omi has no transcript for yet is retried this many times (spaced out, up to 48 hours), then given up.' },
      { key: 'OMI_BACKFILL_PACE_MS', example: '2000', description: '`npm run omi:backfill` waits this long between conversations, so it stays under Omi\'s rate limit.' },
      { key: 'OMI_LIVE_SECRET', secret: true, description: 'Optional live feed: a long random string (24+ characters) that becomes the secret path Omi\'s real-time transcript webhook posts to. Unset = off. Needs the Siri module\'s voice server running and a public HTTPS path to this Mac (e.g. Tailscale Funnel or another tunnel). Lines are only logged, for 48 hours.' },
      { key: 'OMI_LIVE_KEEP_H', example: '48', description: 'Live feed: hours its lines are kept before they are deleted.' },
      { key: 'OMI_LIVE_BASE_URL', description: 'Live feed: the public HTTPS address that reaches the voice server, e.g. https://your-mac.example.com. Only used to print the URL for Omi (npm run -s omi-live -- url).' },
      { key: 'SPEECH_COACH_ENABLED', example: 'true', featureSwitch: { defaultOn: true }, description: 'false = no weekly "how you talked" summary in Sunday\'s morning check-in.' },
      { key: 'SPEECH_COACH_CRON', example: '50 6 * * 0', description: 'When the weekly speaking summary is built (before Sunday\'s morning check-in).' },
      { key: 'SPEECH_DEBRIEF', example: 'true', description: 'false = no debrief after long work conversations.' },
      { key: 'OMI_DEBRIEF_MIN', example: '15', description: 'Work conversations at least this many minutes long get a short debrief in the next check-in.' },
      { key: 'SPEECH_DEBRIEFS_PER_DAY', example: '3', description: 'Most debriefs in one day.' },
    ],
    deps: [],
    autoEnable: (env) => has(env, 'OMI_MCP_KEY'),
  },
  {
    id: 'local-model',
    title: 'Local model',
    description: 'Runs background reading of your messages on a free model on this Mac (Ollama) instead of paying OpenAI.',
    defaultEnabled: false,
    env: [
      { key: 'LOCAL_LLM_BASE_URL', required: true, example: 'http://127.0.0.1:11434', description: 'Address of Ollama.' },
      { key: 'LOCAL_LLM_MODEL', required: true, example: 'qwen3:8b', description: 'Model name in Ollama (ollama pull <name>).' },
      { key: 'LOCAL_LLM_KEEP_ALIVE', example: '30m', description: 'How long Ollama keeps the model loaded.' },
      { key: 'LOCAL_LLM_TIMEOUT_MS', example: '120000', description: 'Time limit per local call.' },
      { key: 'LOCAL_LLM_NUM_CTX', example: '16384', description: 'How much text the model reads at once.' },
      { key: 'LOCAL_LLM_PREFILTER', example: 'false', description: 'true = also run the quick sorting step locally.' },
      { key: 'LOCAL_LLM_BREAKER_THRESHOLD', example: '3', description: 'Failures in a row before the local model is skipped for a while.' },
      { key: 'LOCAL_LLM_BREAKER_COOLDOWN_MIN', example: '15', description: 'Minutes to skip it after that.' },
      { key: 'SYSCTL_BIN', description: 'Path to sysctl, used by npm run model:fit.' },
    ],
    deps: [{ name: 'ollama', check: ollamaReachable, installHint: 'Run brew install ollama && brew services start ollama && ollama pull qwen3:8b.' }],
    autoEnable: (env) => has(env, 'LOCAL_LLM_BASE_URL') && has(env, 'LOCAL_LLM_MODEL'),
  },
  {
    id: 'dashboard',
    title: 'Dashboard',
    description: 'A private web page on this Mac showing what the assistant knows and is tracking.',
    defaultEnabled: true,
    start: ['dashboard'],
    env: [
      { key: 'ASSISTANT_DASH_PORT', example: '4000', description: 'Port for http://127.0.0.1:<port>.' },
    ],
    deps: [],
  },
];

// Selection ---------------------------------------------------------------------

export type ModuleSource = 'always' | 'env-off' | 'env-on' | 'profile' | 'profile-groups' | 'configured' | 'default';

export interface ModuleState {
  id: string;
  title: string;
  on: boolean;
  source: ModuleSource;
}

export interface SelectionInput {
  env?: NodeJS.ProcessEnv;
  profile?: { modules?: Record<string, boolean>; groupsEnabled?: string[] };
  modules?: ModuleSpec[];
}

function envList(raw: string | undefined): string[] {
  return (raw || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

export function resolveModule(spec: ModuleSpec, input: SelectionInput = {}): ModuleState {
  const env = input.env ?? process.env;
  const profile = input.profile ?? getProfileConfig();
  const base = { id: spec.id, title: spec.title };
  if (spec.alwaysOn) return { ...base, on: true, source: 'always' };
  const id = spec.id.toLowerCase();
  if (envList(env.MODULES_OFF).includes(id)) return { ...base, on: false, source: 'env-off' };
  if (envList(env.MODULES_ON).includes(id)) return { ...base, on: true, source: 'env-on' };
  const chosen = profile.modules?.[spec.id];
  if (typeof chosen === 'boolean') return { ...base, on: chosen, source: 'profile' };
  if (spec.groups?.some((g) => profile.groupsEnabled?.includes(g))) return { ...base, on: true, source: 'profile-groups' };
  if (spec.autoEnable?.(env)) return { ...base, on: true, source: 'configured' };
  return { ...base, on: spec.defaultEnabled, source: 'default' };
}

export function resolveModules(input: SelectionInput = {}): ModuleState[] {
  return (input.modules ?? MODULES).map((spec) => resolveModule(spec, input));
}

export function getModule(id: string, modules: ModuleSpec[] = MODULES): ModuleSpec | undefined {
  return modules.find((m) => m.id === id);
}

/** Is this module switched on? Unknown ids are off. */
export function isModuleOn(id: string, input: SelectionInput = {}): boolean {
  const spec = getModule(id, input.modules);
  return spec ? resolveModule(spec, input).on : false;
}

/** Module ids named in MODULES_ON/MODULES_OFF/profile.modules that do not exist. */
export function unknownModuleIds(input: SelectionInput = {}): string[] {
  const env = input.env ?? process.env;
  const profile = input.profile ?? getProfileConfig();
  const known = new Set((input.modules ?? MODULES).map((m) => m.id.toLowerCase()));
  const named = [...envList(env.MODULES_ON), ...envList(env.MODULES_OFF), ...Object.keys(profile.modules ?? {}).map((k) => k.toLowerCase())];
  return [...new Set(named.filter((id) => !known.has(id)))];
}

function ownerOf(kind: 'tools' | 'groups' | 'start' | 'daemons' | 'launchd', key: string, modules: ModuleSpec[]): ModuleSpec | undefined {
  return modules.find((m) => m[kind]?.includes(key));
}

/** Module that owns a start function / daemon / launchd template / group / tool key. */
export function moduleFor(kind: 'tools' | 'groups' | 'start' | 'daemons' | 'launchd', key: string, modules: ModuleSpec[] = MODULES): string | undefined {
  return ownerOf(kind, key, modules)?.id;
}

/**
 * Is the thing identified by (kind, key) switched on? Keys no module claims
 * (e.g. MCP servers from mcp-servers.json) are left alone and count as on.
 */
export function isOwnedOn(kind: 'tools' | 'groups' | 'start' | 'daemons' | 'launchd', key: string, input: SelectionInput = {}): boolean {
  const owner = ownerOf(kind, key, input.modules ?? MODULES);
  return owner ? resolveModule(owner, input).on : true;
}

/** Drop tool registry keys that belong to a switched-off module. */
export function enabledToolKeys(keys: readonly string[], input: SelectionInput = {}): string[] {
  return keys.filter((key) => isOwnedOn('tools', key, input));
}

/** launchd label prefix, e.g. dev.dialzero -> dev.dialzero.agent. */
export function launchdLabelPrefix(env: NodeJS.ProcessEnv = process.env): string {
  return env.LAUNCHD_LABEL_PREFIX?.trim() || 'dev.dialzero';
}

/** Evaluate an env feature switch the same way lib/env.ts parseBoolEnv does. */
export function featureSwitchOn(spec: EnvSpec, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[spec.key];
  if (raw === undefined || raw === '') return spec.featureSwitch?.defaultOn ?? true;
  return !['false', '0', 'no', 'off'].includes(raw.trim().toLowerCase());
}
