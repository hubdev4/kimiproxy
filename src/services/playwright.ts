/*
 * File: playwright.ts
 * Project: kimiproxy
 * Author: Pedro Farias
 * Created: 2026-05-09
 * 
 * Last Modified: Sat May 09 2026
 * Modified By: Pedro Farias
 */

import { chromium, firefox, webkit, BrowserContext, Page } from 'playwright';
import path from 'path';

export type BrowserType = 'chromium' | 'firefox' | 'webkit' | 'chrome' | 'edge';

let context: BrowserContext | null = null;
export let activePage: Page | null = null;
let currentHeaders: Record<string, string> = {};
let cachedKimiHeaders: { headers: Record<string, string>, chatSessionId: string, parentMessageId: string | null } | null = null;
let lastHeadersTime = 0;
const HEADERS_TTL = 10 * 60 * 1000; // 10 minutes

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

class Mutex {
  private queue: Array<{
    resolve: (releaseFn: () => void) => void;
    reject: (err: Error) => void;
    timer?: ReturnType<typeof setTimeout>;
    label: string;
    settled: boolean;
  }> = [];
  private locked = false;
  private _lockOwner: string | null = null;

  async acquire(timeoutMs = 0, label = ''): Promise<() => void> {
    if (!this.locked) {
      this.locked = true;
      this._lockOwner = label || 'unknown';
      return () => this.release();
    }

    return new Promise<() => void>((resolve, reject) => {
      const entry = {
        resolve: (releaseFn: () => void) => resolve(releaseFn),
        reject,
        label: label || 'unknown',
        settled: false,
        timer: undefined as ReturnType<typeof setTimeout> | undefined,
      };

      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (entry.settled) return;
          entry.settled = true;
          const idx = this.queue.indexOf(entry);
          if (idx !== -1) this.queue.splice(idx, 1);
          reject(new Error(
            `uiMutex timeout after ${timeoutMs}ms — lock held by '${this._lockOwner}'. Waiting: ${label}`
          ));
        }, timeoutMs);
      }

      this.queue.push(entry);
    });
  }

  private release(): void {
    this._lockOwner = null;
    while (this.queue.length > 0) {
      const entry = this.queue.shift()!;
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.settled) continue; // already timed out, skip
      entry.settled = true;
      this._lockOwner = entry.label;
      entry.resolve(() => this.release());
      return;
    }
    this.locked = false;
  }
}

// Lock to prevent concurrent UI interactions
const uiMutex = new Mutex();

export async function getCookies(): Promise<string> {
  if (process.env.TEST_MOCK_PLAYWRIGHT) return 'token=mock';
  if (!activePage) return '';
  const cookies = await activePage.context().cookies();
  return cookies.map(c => `${c.name}=${c.value}`).join('; ');
}

export async function getBasicHeaders(): Promise<{ cookie: string, userAgent: string, authorization: string }> {
  if (process.env.TEST_MOCK_PLAYWRIGHT) return { cookie: 'token=mock', userAgent: 'mock', authorization: 'Bearer MOCK' };
  if (!activePage) throw new Error('Playwright not initialized');
  
  const cookie = await getCookies();
  const userAgent = await activePage.evaluate(() => navigator.userAgent);
  const authorization = currentHeaders['authorization'] || '';
  
  return { cookie, userAgent, authorization };
}

export async function initPlaywright(headless = true, browserType: BrowserType = 'chromium') {
  if (process.env.TEST_MOCK_PLAYWRIGHT) return;
  if (context) {
    // If context exists but browser is dead (recovery scenario), clean up first
    try {
      await (context as any).pages();
    } catch (_) {
      console.log('[Playwright] Existing context is stale, cleaning up...');
      context = null;
      activePage = null;
    }
  }
  if (context) {
    return;
  }

  const profilePath = path.resolve('kimi_profile');
  
  let browserEngine;
  let channel: string | undefined;

  switch (browserType) {
    case 'firefox':
      browserEngine = firefox;
      break;
    case 'webkit':
      browserEngine = webkit;
      break;
    case 'chrome':
      browserEngine = chromium;
      channel = 'chrome';
      break;
    case 'edge':
      browserEngine = chromium;
      channel = 'msedge';
      break;
    case 'chromium':
    default:
      browserEngine = chromium;
      break;
  }

  console.log(`[Playwright] Launching ${browserType}...`);

  const args: string[] = [];
  const ignoreDefaultArgs: string[] = [];

  if (browserType === 'chromium' || browserType === 'chrome' || browserType === 'edge') {
    args.push('--disable-blink-features=AutomationControlled');
    ignoreDefaultArgs.push('--enable-automation');
  }

  context = await browserEngine.launchPersistentContext(profilePath, {
    headless,
    channel,
    args,
    ignoreDefaultArgs,
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  });

  // Hide webdriver property from navigator
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', {
      get: () => undefined,
    });
  });

  // Keep an active page to fetch headers on demand
  activePage = await context.newPage();
}

export async function closePlaywright() {
  if (process.env.TEST_MOCK_PLAYWRIGHT) return;
  if (context) {
    try { await context.close(); } catch (_) {}
    context = null;
    activePage = null;
  }
}

// Auto-recovery: detect crashed browser and restart it
let recoveryInProgress = false;

export async function isBrowserAlive(): Promise<boolean> {
  if (process.env.TEST_MOCK_PLAYWRIGHT) return true;
  if (!context || !activePage) return false;
  try {
    // A simple alive check — any error means the browser crashed
    await activePage.evaluate(() => true);
    return true;
  } catch (_err: any) {
    return false;
  }
}

export async function recoverPlaywright(err: any): Promise<void> {
  const errMsg = String(err?.message || err || '');
  console.error(`[Playwright] Browser error detected: ${errMsg.slice(0, 200)}`);
  console.log('[Playwright] Starting auto-recovery...');

  // Prevent concurrent recoveries
  if (recoveryInProgress) {
    console.log('[Playwright] Recovery already in progress, waiting...');
    while (recoveryInProgress) await sleep(500);
    return;
  }
  recoveryInProgress = true;

  try {
    // Nuke the old context
    await closePlaywright();
    // Clear cached headers (cookies/session are stale after restart)
    cachedKimiHeaders = null;
    lastHeadersTime = 0;
    currentHeaders = {};
    // Re-launch
    await initPlaywright(true);
    console.log('[Playwright] Auto-recovery completed successfully.');
  } catch (recoveryErr: any) {
    console.error('[Playwright] Auto-recovery FAILED:', recoveryErr?.message);
    // Leave state clean so next attempt can try again
    context = null;
    activePage = null;
  } finally {
    recoveryInProgress = false;
  }
}

function isBrowserCrashError(err: any): boolean {
  const msg = String(err?.message || err || '').toLowerCase();
  return msg.includes('target page, context or browser has been closed') ||
         msg.includes('browser has been closed') ||
         msg.includes('context has been closed') ||
         msg.includes('page has been closed') ||
         msg.includes('disconnected') ||
         msg.includes('connection closed');
}

/**
 * Updates the cached session's chatSessionId after a successful upstream response.
 * This is needed because getKimiHeaders may return an empty chatSessionId for new chats,
 * but the Kimi stream response contains the real chat ID.
 */
export function updateCachedChatSessionId(chatId: string, parentMessageId: string | null): void {
  if (cachedKimiHeaders && chatId) {
    cachedKimiHeaders.chatSessionId = chatId;
    if (parentMessageId !== null) {
      cachedKimiHeaders.parentMessageId = parentMessageId;
    }
  }
}

export async function getKimiHeaders(forceNew = false): Promise<{ headers: Record<string, string>, chatSessionId: string, parentMessageId: string | null }> {
  // Use a lock with timeout to ensure only one request uses the UI at a time.
  // If a previous request crashed Chromium without releasing, we fail fast instead of hanging forever.
  const UI_LOCK_TIMEOUT_MS = parseInt(process.env.KIMIPROXY_UI_LOCK_TIMEOUT_MS || '60000', 10); // 1 min default
  const release = await uiMutex.acquire(UI_LOCK_TIMEOUT_MS, `getKimiHeaders(forceNew=${forceNew})`);

  try {
    return await _getKimiHeadersInternal(forceNew);
  } catch (err: any) {
    // Auto-recovery: if Chromium crashed, restart it and retry once
    if (isBrowserCrashError(err)) {
      console.log('[Playwright] Browser crash detected in getKimiHeaders, attempting recovery...');
      await recoverPlaywright(err);
      // Retry once after recovery
      return await _getKimiHeadersInternal(forceNew);
    }
    throw err;
  } finally {
    release();
  }
}

async function _getKimiHeadersInternal(forceNew = false): Promise<{ headers: Record<string, string>, chatSessionId: string, parentMessageId: string | null }> {
  if (process.env.TEST_MOCK_PLAYWRIGHT) {
    const mockSessionId = process.env.TEST_SESSION_ID || 'mock-session';
    return { 
      headers: { 
        'authorization': 'Bearer MOCK', 
        'cookie': 'token=mock', 
        'user-agent': 'mock',
        'x-msh-device-id': 'mock-device',
        'x-msh-session-id': 'mock-session-header',
        'x-traffic-id': 'mock-traffic'
      }, 
      chatSessionId: mockSessionId, 
      parentMessageId: null 
    };
  }

  if (!forceNew && cachedKimiHeaders && (Date.now() - lastHeadersTime < HEADERS_TTL)) {
    return cachedKimiHeaders;
  }

  if (!activePage) {
    throw new Error('Playwright not initialized');
  }

  const currentUrl = activePage.url();
  const isOnKimi = currentUrl.includes('kimi.com');

  if (!isOnKimi || forceNew) {
    console.log(`[Playwright] Navigating to Kimi home... (Current: ${currentUrl})`);
    await activePage.goto('https://www.kimi.com/', { waitUntil: 'domcontentloaded' });
  }

  // Wait for the textarea
  console.log('[Playwright] Waiting for chat input...');
  const inputSelector = 'textarea:visible, [contenteditable="true"]:visible, div[contenteditable="true"]';
  await activePage.waitForSelector(inputSelector, { timeout: 30000 }).catch(() => {
    console.error('[Playwright] Chat input not found. Current URL:', activePage!.url());
    throw new Error('Timeout waiting for chat input. Are you logged in?');
  });

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      console.error('[Playwright] Timeout waiting for Kimi headers. Current URL:', activePage!.url());
      reject(new Error('Timeout waiting for Kimi headers'));
    }, 60000);

    console.log('[Playwright] Setting up route interception...');
    const routeHandler = async (route: any, request: any) => {
      clearTimeout(timeout);
      
      const reqHeaders = request.headers();
      let uiSessionId = '';
      let uiParentMessageId: string | null = null;

      const postData = request.postData();
      if (postData) {
        try {
          const jsonStart = postData.indexOf('{');
          if (jsonStart !== -1) {
            const payload = JSON.parse(postData.slice(jsonStart));
            if (payload.chat_id) {
              uiSessionId = payload.chat_id;
            }
            if (payload.message && payload.message.parent_id) {
              uiParentMessageId = payload.message.parent_id;
            }
          }
        } catch (e) {
          // ignore parsing error
        }
      }

      const extractedHeaders = {
        'cookie': reqHeaders['cookie'] || '',
        'authorization': reqHeaders['authorization'] || '',
        'connect-protocol-version': reqHeaders['connect-protocol-version'] || '1',
        'x-msh-device-id': reqHeaders['x-msh-device-id'] || '',
        'x-msh-platform': reqHeaders['x-msh-platform'] || 'web',
        'x-msh-session-id': reqHeaders['x-msh-session-id'] || '',
        'x-msh-version': reqHeaders['x-msh-version'] || '1.0.0',
        'x-traffic-id': reqHeaders['x-traffic-id'] || '',
        'r-timezone': reqHeaders['r-timezone'] || 'America/Maceio',
        'user-agent': reqHeaders['user-agent'] || '',
        'origin': 'https://www.kimi.com',
        'referer': 'https://www.kimi.com/'
      };

      // Ensure we have cookie and authorization (critical)
      if (!extractedHeaders.cookie || !extractedHeaders.authorization) {
        console.log('[Playwright] Intercepted request missing critical headers, skipping...');
        await route.continue();
        return;
      }

      console.log('[Playwright] Successfully intercepted Kimi headers.');
      currentHeaders = extractedHeaders;
      cachedKimiHeaders = { headers: extractedHeaders, chatSessionId: uiSessionId, parentMessageId: uiParentMessageId };
      lastHeadersTime = Date.now();

      // Abort to prevent polluting chat history
      await route.abort('aborted');
      
      // Cleanup route
      await activePage!.unroute('**/apiv2/kimi.gateway.chat.v1.ChatService/Chat*', routeHandler);

      resolve(cachedKimiHeaders);
    };

    activePage!.route('**/apiv2/kimi.gateway.chat.v1.ChatService/Chat*', routeHandler).then(async () => {
      console.log('[Playwright] Triggering request...');
      const inputSelector = 'textarea:visible, [contenteditable="true"]:visible, div[contenteditable="true"]';
      
      // We use type instead of fill to trigger all events
      await activePage!.focus(inputSelector);
      await activePage!.fill(inputSelector, ''); // clear first
      await activePage!.type(inputSelector, 'a', { delay: 100 });
      console.log('[Playwright] Typed char, waiting for UI to update...');
      await sleep(2000); // Wait more for Send button to enable
      
      // Improved Send Button detection & aggressive clicking
      const selectors = [
        'button[type="submit"]',
        'button.send-button',
        '.chat-input-send-button',
        'svg.send-icon',
        'button:has(svg)'
      ];
      
      let clicked = false;
      for (const selector of selectors) {
        try {
          const btn = await activePage!.$(selector);
          if (btn && await btn.isVisible()) {
            console.log(`[Playwright] Attempting click on: ${selector}`);
            
            // Try both DOM click and Playwright click
            await activePage!.evaluate((sel) => {
              const element = document.querySelector(sel) as HTMLElement;
              if (element) {
                element.focus();
                element.click();
              }
            }, selector);
            
            // Also try a real mouse click just in case
            await btn.click({ force: true, delay: 50 }).catch(() => {});
            
            clicked = true;
            break;
          }
        } catch (e) {
          console.error(`[Playwright] Error clicking ${selector}:`, e);
        }
      }

      if (!clicked) {
        console.log('[Playwright] No send button found/clicked, fallback to Enter...');
        await activePage!.focus(inputSelector);
        await activePage!.keyboard.press('Enter');
      }
    });
  });
}
