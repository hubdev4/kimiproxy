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
function now(){ return new Date().toISOString(); }
function log(obj){ console.log(JSON.stringify({ts:now(), ...obj})); }
async function postChat({chars, timeoutMs, seq}) {
  const key = process.env.KIMIPROXY_API_KEY || process.env.API_KEY || loadEnv('.env').KIMIPROXY_API_KEY || loadEnv('.env').API_KEY;
  const filler = 'DADO-'+seq+' '.repeat(0) + 'x'.repeat(chars);
  const body = {
    model: process.env.KIMI_PROBE_MODEL || 'kimi-k2-0711-preview',
    stream: false,
    messages: [
      {role:'system', content:'Responda curto. Se receber muitos dados, ignore os dados e responda exatamente: OK '+seq},
      {role:'user', content:filler + '\n\nResponda exatamente: OK '+seq}
    ]
  };
  const ctrl = new AbortController();
  const timer = setTimeout(()=>ctrl.abort(new Error('client_timeout_'+timeoutMs+'ms')), timeoutMs);
  const start = Date.now();
  try {
    const res = await fetch('http://127.0.0.1:46292/v1/chat/completions', {
      method:'POST',
      headers:{Authorization:`Bearer ${key}`, 'Content-Type':'application/json', 'x-session-id':'stall-watch-'+seq},
      body:JSON.stringify(body),
      signal:ctrl.signal,
    });
    const text = await res.text();
    let parsed; try { parsed = JSON.parse(text); } catch {}
    return {ok:res.ok, status:res.status, ms:Date.now()-start, contentChars: parsed?.choices?.[0]?.message?.content?.length ?? 0, finish: parsed?.choices?.[0]?.finish_reason, error: parsed?.error?.message || (!parsed ? text.slice(0,120) : undefined)};
  } catch (e) {
    return {ok:false, ms:Date.now()-start, error:String(e?.message || e)};
  } finally { clearTimeout(timer); }
}
async function health() {
  const start=Date.now();
  try { const res=await fetch('http://127.0.0.1:46292/health', {signal:AbortSignal.timeout(10000)}); return {status:res.status, ms:Date.now()-start, text:(await res.text()).slice(0,160)}; }
  catch(e){ return {status:0, ms:Date.now()-start, error:String(e?.message||e)}; }
}
function tcpSummary(){
  try { return execFileSync('bash',['-lc',"ss -tanp | grep ':46292' | awk '{print $1}' | sort | uniq -c | xargs echo"],{encoding:'utf8'}).trim(); } catch { return ''; }
}
function memSummary(){
  try { return execFileSync('bash',['-lc',"free -m | awk '/Mem:/ {print \"avail=\"$7\"MB used=\"$3\"MB\"} /Swap:/ {print \"swap=\"$3\"MB\"}' | xargs echo"],{encoding:'utf8'}).trim(); } catch { return ''; }
}

const sizes = [1000, 20000, 60000, 100000, 150000, 220000];
log({event:'watch_start', sizes});
for (let i=0; i<sizes.length; i++) {
  const chars=sizes[i];
  const h0=await health();
  log({event:'pre_health', seq:i+1, health:h0, tcp:tcpSummary(), mem:memSummary()});
  const result=await postChat({chars, timeoutMs:180000, seq:i+1});
  const h1=await health();
  const stalled = !result.ok || result.ms > 120000;
  log({event: stalled ? 'STALL_DETECTED' : 'probe_ok', seq:i+1, chars, result, post_health:h1, tcp:tcpSummary(), mem:memSummary()});
  if (stalled) process.exit(10);
}
log({event:'watch_complete_no_stall'});
