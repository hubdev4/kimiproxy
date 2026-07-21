import fs from 'fs';
import path from 'path';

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

const root = process.cwd();
const env = {...loadEnv(path.join(root, '.env')), ...process.env};
const key = env.KIMIPROXY_API_KEY || env.API_KEY;
if (!key) {
  console.log(JSON.stringify({ok:false, error:'missing_api_key'}));
  process.exit(2);
}
const started = Date.now();
const body = {
  model: process.argv[2] || 'kimi-k2-0711-preview',
  stream: false,
  messages: [{role:'user', content:'Responda somente OK.'}],
};
const ctrl = new AbortController();
const timeout = setTimeout(()=>ctrl.abort(new Error('client_timeout')), Number(process.env.PROBE_TIMEOUT_MS || 60000));
try {
  const res = await fetch('http://127.0.0.1:46292/v1/chat/completions', {
    method:'POST',
    headers: {'Authorization': `Bearer ${key}`, 'Content-Type':'application/json'},
    body: JSON.stringify(body),
    signal: ctrl.signal,
  });
  const text = await res.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch {}
  console.log(JSON.stringify({
    ok: res.ok,
    status: res.status,
    ms: Date.now()-started,
    content: parsed?.choices?.[0]?.message?.content?.slice(0,200),
    finish_reason: parsed?.choices?.[0]?.finish_reason,
    error: parsed?.error?.message || (!parsed ? text.slice(0,200) : undefined),
  }));
} catch (e) {
  console.log(JSON.stringify({ok:false, ms:Date.now()-started, error:String(e?.message || e)}));
  process.exit(1);
} finally {
  clearTimeout(timeout);
}
