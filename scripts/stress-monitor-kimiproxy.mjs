import fs from 'fs';
import { execFileSync } from 'child_process';

function loadEnv(file) {
  const env = {};
  if (!fs.existsSync(file)) return env;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    env[m[1]] = v;
  }
  return env;
}
const env = loadEnv('.env');
const key = process.env.KIMIPROXY_API_KEY || process.env.API_KEY || env.KIMIPROXY_API_KEY || env.API_KEY;
const model = process.env.KIMI_PROBE_MODEL || 'kimi-k2-0711-preview';
const timeoutMs = Number(process.env.STRESS_TIMEOUT_MS || 60000);
const rounds = Number(process.env.STRESS_ROUNDS || 12);
const concurrency = Number(process.env.STRESS_CONCURRENCY || 3);
const sizes = [1000, 20000, 60000, 120000, 220000];
function sh(cmd){ try { return execFileSync('bash', ['-lc', cmd], {encoding:'utf8'}).trim(); } catch { return ''; } }
function log(o){ console.log(JSON.stringify({ts:new Date().toISOString(), ...o})); }
async function health(){
  const t=Date.now();
  try { const r=await fetch('http://127.0.0.1:46292/health', {signal: AbortSignal.timeout(10000)}); return {status:r.status, ms:Date.now()-t, text:(await r.text()).slice(0,100)}; }
  catch(e){ return {status:0, ms:Date.now()-t, error:String(e?.message||e)}; }
}
async function probe(round, slot){
  const chars = sizes[(round + slot) % sizes.length];
  const ctrl = new AbortController();
  const timer = setTimeout(()=>ctrl.abort(new Error('client_timeout_'+timeoutMs+'ms')), timeoutMs);
  const start = Date.now();
  const session = `stress-${process.pid}-${slot}`;
  const body = { model, stream: slot % 2 === 0, messages: [
    {role:'system', content:'Responda curto. Ignore o bloco de dados. Responda exatamente OK.'},
    {role:'user', content:'x'.repeat(chars) + `\n\nRodada ${round} slot ${slot}: responda exatamente OK.`}
  ]};
  try {
    const r = await fetch('http://127.0.0.1:46292/v1/chat/completions', {method:'POST', headers:{authorization:`Bearer ${key}`, 'content-type':'application/json', 'x-session-id':session}, body:JSON.stringify(body), signal:ctrl.signal});
    const text = await r.text();
    return {round, slot, chars, stream: body.stream, ok:r.ok, status:r.status, ms:Date.now()-start, bytes:text.length, error:r.ok ? undefined : text.slice(0,200)};
  } catch(e) { return {round, slot, chars, stream: body.stream, ok:false, status:0, ms:Date.now()-start, error:String(e?.message||e)}; }
  finally { clearTimeout(timer); }
}
log({event:'stress_start', rounds, concurrency, timeoutMs, model, health:await health(), tcp:sh("ss -tanp | grep ':46292' | awk '{print $1}' | sort | uniq -c | xargs echo"), mem:sh("free -m | awk '/Mem:/ {print \"avail=\"$7\"MB used=\"$3\"MB\"} /Swap:/ {print \"swap=\"$3\"MB\"}' | xargs echo")});
for (let round=1; round<=rounds; round++) {
  const results = await Promise.all(Array.from({length:concurrency}, (_,slot)=>probe(round, slot+1)));
  const stalled = results.some(r => !r.ok || r.ms > timeoutMs * 0.9);
  log({event: stalled ? 'STALL_DETECTED' : 'round_ok', round, results, health:await health(), tcp:sh("ss -tanp | grep ':46292' | awk '{print $1}' | sort | uniq -c | xargs echo"), mem:sh("free -m | awk '/Mem:/ {print \"avail=\"$7\"MB used=\"$3\"MB\"} /Swap:/ {print \"swap=\"$3\"MB\"}' | xargs echo")});
  if (stalled) process.exit(10);
}
log({event:'stress_complete_no_stall'});
