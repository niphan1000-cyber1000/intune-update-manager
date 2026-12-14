// Boots the built server.mjs in mock mode (no database, no Azure) and checks that it stays up.
import { spawn } from 'node:child_process';

const port = process.env.SMOKE_PORT || '3999';
const env = { ...process.env, NODE_ENV: 'development', INTUNE_DATA_SOURCE: 'mock', DISABLE_HMR: 'true', PORT: port };
delete env.DATABASE_URL; // never touch a real database from a smoke test

const server = spawn(process.execPath, ['server.mjs'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
server.stdout.on('data', (d) => (log += d));
server.stderr.on('data', (d) => (log += d));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const healthy = async () => {
  try {
    return (await fetch(`http://127.0.0.1:${port}/api/health/live`)).ok;
  } catch {
    return false;
  }
};

let ok = false;
for (let i = 0; i < 30 && server.exitCode === null && !ok; i++) {
  await sleep(500);
  ok = await healthy();
}
if (ok) {
  await sleep(3000); // the old bug exited shortly after start
  ok = server.exitCode === null && (await healthy());
}
server.kill();
console.log(ok ? 'SMOKE PASS: server.mjs is up and answering' : `SMOKE FAIL (exit code ${server.exitCode})\n${log}`);
process.exit(ok ? 0 : 1);
