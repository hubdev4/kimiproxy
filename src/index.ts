/*
 * File: index.ts
 * Project: kimiproxy
 * Author: Pedro Farias
 * Created: 2026-05-09
 * 
 * Last Modified: Sat May 09 2026
 * Modified By: Pedro Farias
 */

import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { bearerAuth } from 'hono/bearer-auth';
import { chatCompletions } from './routes/chat.ts';
import { fetchKimiModels } from './services/kimi.ts';
import * as dotenv from 'dotenv';
import { initPlaywright, BrowserType } from './services/playwright.ts';
import { networkInterfaces } from 'os';
import { execSync } from 'child_process';
import { readFileSync } from 'fs';

dotenv.config();

export const app = new Hono();

const startedAt = new Date().toISOString();

function safeExec(command: string): string | null {
  try {
    return execSync(command, { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() || null;
  } catch {
    return null;
  }
}

function readPackageVersion(): string {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    return JSON.parse(raw).version || 'unknown';
  } catch {
    return 'unknown';
  }
}

function getRuntimeInfo() {
  const gitCommit = process.env.KIMIPROXY_BUILD_SHA || safeExec('git rev-parse --short HEAD');
  const dirty = safeExec('git status --short');
  return {
    name: 'kimiproxy',
    version: readPackageVersion(),
    startedAt,
    pid: process.pid,
    cwd: process.cwd(),
    git: {
      commit: gitCommit,
      dirty: Boolean(dirty),
    },
  };
}

app.use('*', cors());

// Helper to get local network IPs
function getNetworkAddress() {
  const interfaces = networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]!) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return null;
}

// API Key protection middleware
app.use('/v1/*', async (c, next) => {
  const apiKey = process.env.API_KEY;
  if (!apiKey) {
    return await next();
  }
  return bearerAuth({ token: apiKey })(c, next);
});

// Basic health/version checks. Include runtime metadata so restart verification
// can distinguish the current listener from a stale process that survived a
// failed restart.
app.get('/health', (c) => c.json({ status: 'ok', ...getRuntimeInfo() }));
app.get('/version', (c) => c.json(getRuntimeInfo()));

// OpenAI compatible routes
app.post('/v1/chat/completions', chatCompletions);

app.get('/v1/models', async (c) => {
  try {
    const models = await fetchKimiModels();
    return c.json({
      object: 'list',
      data: models
    });
  } catch (err: any) {
    return c.json({ error: { message: err.message } }, 500);
  }
});

// Initialize playwright when server starts
import { fileURLToPath } from 'url';

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Parse browser type from args or env
  let browserType: BrowserType = 'chromium';
  const browserArg = process.argv.find(arg => arg.startsWith('--browser='));
  if (browserArg) {
    browserType = browserArg.split('=')[1] as BrowserType;
  } else if (process.env.BROWSER) {
    browserType = process.env.BROWSER as BrowserType;
  }

  initPlaywright(true, browserType).then(() => {
    console.log(`Playwright initialized (${browserType}).`);
    const port = process.env.PORT ? parseInt(process.env.PORT) : 3000;
    
    const networkIP = getNetworkAddress();
    
    console.log('\n🚀 KimiProxy started!');
    console.log(`- Local:   http://localhost:${port}`);
    if (networkIP) {
      console.log(`- Network: http://${networkIP}:${port}`);
    }

    console.log('\nAvailable Routes:');
    app.routes.forEach(route => {
      console.log(`- [${route.method}] ${route.path}`);
    });
    console.log('');

    serve({
      fetch: app.fetch,
      port
    });
  }).catch((err: any) => {
    console.error('Failed to initialize playwright:', err);
    process.exit(1);
  });
}
