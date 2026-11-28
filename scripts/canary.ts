// Ask the running bot to do the morning check now (it owns the browser + phone).
// `npm run canary -- --web` runs just the signed-in website check.
import 'dotenv/config';
import { setMemory, getMemory } from '../src/db.js';
const webOnly = process.argv.includes('--web');
setMemory('canary', webOnly ? 'web_now' : 'run_now', '1');
console.log(`Asked the bot to run the ${webOnly ? 'signed-in website check' : 'morning check'} (within a minute). Last result:`, getMemory('canary', 'last') ?? 'none');
