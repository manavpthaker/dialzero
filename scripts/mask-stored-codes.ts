// Mask sign-in codes in texts stored before code masking (new texts are masked as they're saved, src/db.ts).
//   npx tsx scripts/mask-stored-codes.ts            count what would change
//   npx tsx scripts/mask-stored-codes.ts --apply    back the changed rows up (mode 600), then mask them in one go
import 'dotenv/config';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import db from '../src/db.js';
import { maskCode } from '../src/lib/redact.js';

const apply = process.argv.includes('--apply');
const texts = (db.prepare("SELECT id, text FROM imessage_log WHERE direction = 'in' AND text GLOB '*[0-9][0-9][0-9][0-9]*'").all() as Array<{ id: number; text: string }>)
  .map((r) => ({ ...r, masked: maskCode(r.text) })).filter((r) => r.masked !== r.text);

console.log(JSON.stringify({ imessage_log: texts.length, apply }));
if (!apply) { console.log('Nothing changed. Add --apply to mask them.'); process.exit(0); }

const dir = join(process.cwd(), 'backups');
mkdirSync(dir, { recursive: true });
const file = join(dir, `codes-before-mask-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '')}.json`);
writeFileSync(file, JSON.stringify(texts.map(({ id, text }) => ({ id, text }))));
chmodSync(file, 0o600);
db.transaction(() => {
  const up = db.prepare('UPDATE imessage_log SET text = ? WHERE id = ?');
  for (const r of texts) up.run(r.masked, r.id);
})();
console.log(JSON.stringify({ backup: file, changed: texts.length }));
process.exit(0);
