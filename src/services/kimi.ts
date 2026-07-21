/*
 * File: kimi.ts
 * Project: kimiproxy
 * Author: Pedro Farias
 * Created: 2026-05-19
 */

import { getKimiHeaders, updateCachedChatSessionId } from './playwright.ts';
import { v4 as uuidv4 } from 'uuid';
import { devLog, hashText } from '../utils/logger.ts';

const sessionStates: Record<string, string | null> = (globalThis as any)._sessionStates || {};
(globalThis as any)._sessionStates = sessionStates;

// Per-session upstream lock: requests targeting different chat_ids run in parallel.
// Only requests sharing the same sessionKey are serialized.
const sessionLocks: Record<string, { tail: Promise<void> }> = (globalThis as any)._sessionLocks || {};
(globalThis as any)._sessionLocks = sessionLocks;

function getSessionLock(sessionKey: string): { tail: Promise<void> } {
  if (!sessionLocks[sessionKey]) {
    sessionLocks[sessionKey] = { tail: Promise.resolve() };
  }
  return sessionLocks[sessionKey];
}

const LOCK_TIMEOUT_MS = parseInt(process.env.KIMIPROXY_LOCK_TIMEOUT_MS || '120000', 10); // 2 min default

async function acquireUpstreamChatLock(requestId: string, sessionKey: string): Promise<() => void> {
  const lock = getSessionLock(sessionKey);
  let releaseCurrent!: () => void;
  const current = new Promise<void>(resolve => {
    releaseCurrent = resolve;
  });
  const previous = lock.tail;
  lock.tail = previous.catch(() => {}).then(() => current);
  const waitStart = Date.now();
  devLog('upstream.lock.wait', { requestId, sessionKey });

  // Race: either acquire the lock or timeout
  const acquired = await Promise.race([
    previous.catch(() => {}),
    new Promise<'timeout'>((resolve) =>
      setTimeout(() => resolve('timeout'), LOCK_TIMEOUT_MS)
    )
  ]);

  if (acquired === 'timeout') {
    devLog('upstream.lock.timeout', { requestId, sessionKey, waitedMs: Date.now() - waitStart, timeoutMs: LOCK_TIMEOUT_MS });
    throw new Error(`Upstream lock timeout after ${LOCK_TIMEOUT_MS}ms for session ${sessionKey}. Request: ${requestId}`);
  }

  devLog('upstream.lock.acquired', { requestId, sessionKey, waitedMs: Date.now() - waitStart });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    devLog('upstream.lock.released', { requestId, sessionKey });
    releaseCurrent();
  };
}

export function updateSessionParent(sessionId: string, parentId: string | null) {
  if (sessionId) {
    sessionStates[sessionId] = parentId;
  }
}

/**
 * Check if there is an active persistent Kimi chat session with history.
 * Returns the chatId if a reusable session exists, or null otherwise.
 * Used by chat.ts to decide between full-prompt and diff-prompt modes.
 */
export function getActiveSessionId(): string | null {
  // A session is "active" if we have a chatId with a known parentMessageId
  // (meaning at least one successful exchange happened on it).
  const entries = Object.entries(sessionStates);
  for (const [chatId, parentId] of entries) {
    if (chatId && parentId !== undefined && parentId !== null) {
      return chatId;
    }
  }
  return null;
}

// Mapeia modelos recebidos do front para os cenários internos da Kimi
export function getModelScenario(modelId: string) {
  const cleanModel = modelId.replace('-no-thinking', '');
  if (cleanModel === 'k2d6') {
    return { scenario: 'SCENARIO_K2D5', thinking: false };
  } else if (cleanModel === 'k2d6-thinking') {
    return { scenario: 'SCENARIO_K2D5', thinking: true };
  } else if (cleanModel === 'k2d6-agent') {
    return { scenario: 'SCENARIO_OK_COMPUTER', kimiPlusId: 'ok-computer', agentMode: 'TYPE_NORMAL' };
  } else if (cleanModel === 'k2d6-agent-ultra') {
    return { scenario: 'SCENARIO_OK_COMPUTER', kimiPlusId: 'ok-computer', agentMode: 'TYPE_ULTRA' };
  }
  // Default fallback
  return { scenario: 'SCENARIO_K2D5', thinking: modelId.includes('thinking') };
}

// Cria a moldura (envelope de 5 bytes) do Connect Protocol
export function encodeConnectRequest(payload: any): Uint8Array {
  const jsonStr = JSON.stringify(payload);
  const encoder = new TextEncoder();
  const jsonBytes = encoder.encode(jsonStr);
  const length = jsonBytes.length;

  const framed = new Uint8Array(5 + length);
  framed[0] = 0x00; // Flag: uncompressed data
  framed[1] = (length >> 24) & 0xff;
  framed[2] = (length >> 16) & 0xff;
  framed[3] = (length >> 8) & 0xff;
  framed[4] = length & 0xff;
  framed.set(jsonBytes, 5);

  return framed;
}

export async function fetchKimiModels(): Promise<any[]> {
  // Return only the two allowed models
  return [
    { id: 'k2d6', object: 'model', created: Math.floor(Date.now() / 1000), owned_by: 'kimi' },
    { id: 'k2d6-thinking', object: 'model', created: Math.floor(Date.now() / 1000), owned_by: 'kimi' }
  ];
}

export async function createKimiStream(
  prompt: string,
  enableThinking: boolean,
  modelId: string,
  forcedParentId?: string | null
): Promise<{ stream: ReadableStream, headers: Record<string, string>, uiSessionId: string }> {
  const requestId = uuidv4();

  // Phase 1 (no lock): Determine if chat rotation is needed.
  // This is a pure computation — no shared state mutation.
  const CHAT_ROTATION_THRESHOLD = parseInt(process.env.KIMI_CHAT_ROTATION_THRESHOLD || '30000', 10);
  const shouldRotateChatId = prompt.length > CHAT_ROTATION_THRESHOLD;
  const forceNewSession = (forcedParentId === null) || shouldRotateChatId;

  // Phase 2 (uiMutex): Acquire headers + session info.
  // getKimiHeaders internally uses uiMutex with timeout, so Playwright
  // interactions are serialized without blocking unrelated sessions.
  const { headers, chatSessionId, parentMessageId } = await getKimiHeaders(forceNewSession);

  if (shouldRotateChatId) {
    devLog('chat.rotation', { requestId, reason: 'prompt_exceeds_threshold', promptChars: prompt.length, threshold: CHAT_ROTATION_THRESHOLD, rotatedChatId: chatSessionId ? '[present]' : '[missing]' });
  }

  // Phase 3 (per-session lock): Serialize state resolution + API call per session.
  // Different sessions proceed in parallel; only same-session requests wait.
  const sessionKey = chatSessionId || `new:${requestId}`;
  const releaseLock = await acquireUpstreamChatLock(requestId, sessionKey);

  try {
    let actualParentId: string | null = parentMessageId;
    let activeChatId = chatSessionId;

    if (forcedParentId !== undefined) {
      actualParentId = forcedParentId;
    } else if (activeChatId && sessionStates[activeChatId] !== undefined) {
      actualParentId = sessionStates[activeChatId];
    }

    const modelConfig = getModelScenario(modelId);
    
    const payload: any = {
      scenario: modelConfig.scenario,
      message: {
        parent_id: actualParentId || "",
        role: 'user',
        blocks: [
          {
            message_id: '',
            text: {
              content: prompt
            }
          }
        ],
        scenario: modelConfig.scenario
      },
      options: {
        thinking: enableThinking || modelConfig.thinking || false
      }
    };

    if (activeChatId) {
      payload.chat_id = activeChatId;
    }

    if (modelConfig.kimiPlusId) {
      payload.kimi_plus_id = modelConfig.kimiPlusId;
    }
    if (modelConfig.agentMode) {
      payload.options.agent_mode = modelConfig.agentMode;
    }

    // Connect protocol framing
    const framedPayload = encodeConnectRequest(payload);

    devLog('upstream.request', {
      requestId,
      sessionKey,
      model: modelId,
      enableThinking,
      chatSessionId: activeChatId ? '[present]' : '[new]',
      parentId: actualParentId ? '[present]' : null,
      promptChars: prompt.length,
      promptHash: hashText(prompt)
    });

    const response = await fetch('https://www.kimi.com/apiv2/kimi.gateway.chat.v1.ChatService/Chat', {
      method: 'POST',
      headers: {
        'accept': '*/*',
        'accept-language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
        'authorization': headers['authorization'],
        'connect-protocol-version': '1',
        'content-type': 'application/connect+json',
        'cookie': headers['cookie'],
        'origin': 'https://www.kimi.com',
        'referer': activeChatId ? `https://www.kimi.com/chat/${activeChatId}` : 'https://www.kimi.com/',
        'user-agent': headers['user-agent'],
        'x-msh-device-id': headers['x-msh-device-id'],
        'x-msh-platform': 'web',
        'x-msh-session-id': headers['x-msh-session-id'],
        'x-msh-version': '1.0.0',
        'x-traffic-id': headers['x-traffic-id'],
        'r-timezone': headers['r-timezone']
      },
      body: framedPayload as any
    });

    if (!response.ok || !response.body) {
      const errText = await response.text().catch(() => '');
      devLog('upstream.response.error', { requestId, sessionKey, status: response.status, body: errText.slice(0, 200) });
      throw new Error(`Failed to fetch from Kimi: ${response.status} ${response.statusText} - ${errText}`);
    }

    devLog('upstream.response.success', { requestId, sessionKey, chatId: activeChatId });
    return { stream: response.body, headers, uiSessionId: activeChatId };
  } catch (err: any) {
    devLog('upstream.request.exception', { requestId, sessionKey, message: err?.message || String(err) });
    throw err;
  } finally {
    releaseLock();
  }
}