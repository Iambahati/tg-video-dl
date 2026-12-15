// Creates the R2 bucket, D1 database and queue if they don't exist yet, writes the D1
// database_id into wrangler.toml, and applies migrations. Safe to run on every deploy.
// Needs CLOUDFLARE_API_TOKEN (+ CLOUDFLARE_ACCOUNT_ID) in the environment, or `wrangler login`.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const tomlPath = join(root, 'wrangler.toml');
const toml = readFileSync(tomlPath, 'utf8');
const pick = (re) => toml.match(re)?.[1];
const bucket = pick(/bucket_name\s*=\s*"([^"]+)"/);
const dbName = pick(/database_name\s*=\s*"([^"]+)"/);
const queue = pick(/\[\[queues\.producers\]\][^[]*?queue\s*=\s*"([^"]+)"/s);

const wrangler = (args, { allowFail = false } = {}) => {
  try {
    return execFileSync('npx', ['--no-install', 'wrangler', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    if (allowFail) return e.stdout + e.stderr;
    process.stderr.write(e.stdout + e.stderr);
    throw e;
  }
};

// R2 bucket
const r2 = wrangler(['r2', 'bucket', 'create', bucket], { allowFail: true });
console.log(/already exists|already own/i.test(r2) ? `R2 bucket ${bucket}: exists` : `R2 bucket ${bucket}: created`);

// Queue
const q = wrangler(['queues', 'create', queue], { allowFail: true });
console.log(/already (exists|taken)/i.test(q) ? `Queue ${queue}: exists` : `Queue ${queue}: created`);

// D1
let list = JSON.parse(wrangler(['d1', 'list', '--json']));
let db = list.find((d) => d.name === dbName);
if (!db) {
  wrangler(['d1', 'create', dbName]);
  list = JSON.parse(wrangler(['d1', 'list', '--json']));
  db = list.find((d) => d.name === dbName);
  console.log(`D1 ${dbName}: created`);
} else console.log(`D1 ${dbName}: exists`);
const id = db.uuid || db.id || db.database_id;
if (!id) throw new Error('Could not read the D1 database id from `wrangler d1 list --json`');
writeFileSync(tomlPath, toml.replace(/database_id\s*=\s*"[^"]*"/, `database_id = "${id}"`));
console.log(`wrangler.toml: database_id = ${id}`);

wrangler(['d1', 'migrations', 'apply', dbName, '--remote']);
console.log('D1 migrations applied');
