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

// Catálogo de modelos refletindo o GetAvailableModels do kimi.com (jul/2026).
// Cada entrada espelha { scenario, kimiPlusId?, agentMode?, defaultReasoningEffort,
// reasoningEffortOptions, contextLengthOptions } para validação em runtime.
interface ModelCatalogEntry {
  scenario: string;
  thinking?: boolean;                    // back-compat: toggle binário legacy
  kimiPlusId?: string;
  agentMode?: string;
  defaultReasoningEffort: string;        // REASONING_EFFORT_*
  reasoningEffortOptions: string[];      // REASONING_EFFORT_* permitidos
  contextLengthOptions: string[];        // CONTEXT_LENGTH_* permitidos
  displayName: string;
  description: string;
  legacy?: boolean;                      // alias mantido para back-compat
}

const MODEL_CATALOG: Record<string, ModelCatalogEntry> = {
  // --- Lineup atual (jul/2026) ---
  k2d6: {
    scenario: 'SCENARIO_K2D5',
    defaultReasoningEffort: 'REASONING_EFFORT_NONE',
    reasoningEffortOptions: ['REASONING_EFFORT_NONE', 'REASONING_EFFORT_LOW'],
    contextLengthOptions: ['CONTEXT_LENGTH_L'],
    displayName: 'K2.6',
    description: 'Fast chat, quick replies',
  },
  k3: {
    scenario: 'SCENARIO_OK_COMPUTER',
    kimiPlusId: 'ok-computer',
    agentMode: 'TYPE_NORMAL',
    defaultReasoningEffort: 'REASONING_EFFORT_HIGH',
    reasoningEffortOptions: ['REASONING_EFFORT_LOW', 'REASONING_EFFORT_HIGH', 'REASONING_EFFORT_MAX'],
    contextLengthOptions: ['CONTEXT_LENGTH_L', 'CONTEXT_LENGTH_XL'],
    displayName: 'K3',
    description: 'Chat & Agent, flagship all-rounder',
  },
  'k3-agent-ultra': {
    scenario: 'SCENARIO_OK_COMPUTER',
    kimiPlusId: 'ok-computer',
    agentMode: 'TYPE_ULTRA',
    defaultReasoningEffort: 'REASONING_EFFORT_HIGH',
    reasoningEffortOptions: ['REASONING_EFFORT_LOW', 'REASONING_EFFORT_HIGH', 'REASONING_EFFORT_MAX'],
    contextLengthOptions: ['CONTEXT_LENGTH_L', 'CONTEXT_LENGTH_XL'],
    displayName: 'K3 Swarm',
    description: 'Massive search, batch processing, and more in one go',
  },

  // --- Alias legacy util (back-compat com clientes que ainda usam k2d6-thinking) ---
  'k2d6-thinking': {
    scenario: 'SCENARIO_K2D5',
    thinking: true,
    defaultReasoningEffort: 'REASONING_EFFORT_LOW',
    reasoningEffortOptions: ['REASONING_EFFORT_NONE', 'REASONING_EFFORT_LOW'],
    contextLengthOptions: ['CONTEXT_LENGTH_L'],
    displayName: 'K2.6 (thinking)',
    description: 'Legacy alias for K2.6 with reasoning enabled',
    legacy: true,
  },
};

// Aliases removidos do catálogo (redudantes: k2d6-agent == k3,
// k2d6-agent-ultra == k3-agent-ultra). Mapeados silenciosamente aqui
// para nao quebrar clientes antigos, mas sem poluir /v1/models.
const SILENT_ALIASES: Record<string, string> = {
  'k2d6-agent': 'k3',
  'k2d6-agent-ultra': 'k3-agent-ultra',
};

// Mapeia modelos recebidos do front para os cenários internos da Kimi.
// Resolve aliases (-no-thinking sufixo, k2d6-agent legacy) e retorna a entrada
// do catálogo. IDs desconhecidos caem no default K2.6.
export function getModelScenario(modelId: string): ModelCatalogEntry {
  let cleanModel = modelId.replace('-no-thinking', '');
  // Resolve aliases silenciosos (não listados no catálogo)
  if (SILENT_ALIASES[cleanModel]) {
    cleanModel = SILENT_ALIASES[cleanModel];
  }
  const entry = MODEL_CATALOG[cleanModel];
  if (entry) return entry;
  // Default fallback: K2.6 sem thinking.
  return { ...MODEL_CATALOG['k2d6'], thinking: modelId.includes('thinking') };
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
  // Anuncia a lineup atual do kimi.com (jul/2026) mais os aliases legacy.
  // Legacy models ficam visíveis para back-compat mas marcados no description.
  const now = Math.floor(Date.now() / 1000);
  return Object.entries(MODEL_CATALOG).map(([id, entry]) => ({
    id,
    object: 'model',
    created: now,
    owned_by: 'kimi',
    // Metadados extras (não-padrão OpenAI) para clientes que quiserem usar
    reasoning_effort_options: entry.reasoningEffortOptions,
    default_reasoning_effort: entry.defaultReasoningEffort,
    context_length_options: entry.contextLengthOptions,
    display_name: entry.displayName,
    description: entry.description,
    legacy: entry.legacy ?? false,
  }));
}

// Normaliza strings de reasoning effort para o enum REASONING_EFFORT_* do kimi.com.
// Aceita: o enum bruto, o OpenAI reasoning_effort ("low"/"medium"/"high"),
// e os displayNames ("Standard"/"High"/"Max").
export function normalizeReasoningEffort(input: string): string {
  const s = input.trim().toUpperCase();
  if (s.startsWith('REASONING_EFFORT_')) return s;
  // Mapeamento OpenAI -> Kimi
  // (OpenAI não tem "MAX"; Kimi não tem "MEDIUM" — medium mapeia para HIGH)
  const OAI_MAP: Record<string, string> = {
    NONE: 'REASONING_EFFORT_NONE',
    LOW: 'REASONING_EFFORT_LOW',
    MEDIUM: 'REASONING_EFFORT_HIGH',
    HIGH: 'REASONING_EFFORT_HIGH',
    MAX: 'REASONING_EFFORT_MAX',
  };
  return OAI_MAP[s] || `REASONING_EFFORT_${s}`;
}

// Normaliza strings de context length para o enum CONTEXT_LENGTH_* do kimi.com.
// Aceita: o enum bruto, "L"/"XL", "standard"/"extra_long", "1m"/"long".
export function normalizeContextLength(input: string): string {
  const s = input.trim().toUpperCase();
  if (s.startsWith('CONTEXT_LENGTH_')) return s;
  const MAP: Record<string, string> = {
    L: 'CONTEXT_LENGTH_L',
    XL: 'CONTEXT_LENGTH_XL',
    STANDARD: 'CONTEXT_LENGTH_L',
    EXTRA_LONG: 'CONTEXT_LENGTH_XL',
    EXTRALONG: 'CONTEXT_LENGTH_XL',
    LONG: 'CONTEXT_LENGTH_XL',
    '1M': 'CONTEXT_LENGTH_XL',
  };
  return MAP[s] || `CONTEXT_LENGTH_${s}`;
}

export async function createKimiStream(
  prompt: string,
  enableThinking: boolean,
  modelId: string,
  forcedParentId?: string | null,
  reasoningEffort?: string | null,
  contextLength?: string | null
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

    // --- Resolução de reasoningEffort ---
    // Prioridade:
    //   1. reasoningEffort explícito do cliente (normalizado REASONING_EFFORT_*)
    //   2. para modelos legacy com toggle thinking=true, mapear para LOW
    //   3. default do catálogo do modelo
    let resolvedReasoningEffort: string;
    if (reasoningEffort) {
      const normalized = normalizeReasoningEffort(reasoningEffort);
      resolvedReasoningEffort = modelConfig.reasoningEffortOptions.includes(normalized)
        ? normalized
        : modelConfig.defaultReasoningEffort;
    } else if (enableThinking || modelConfig.thinking) {
      // back-compat: toggle thinking binário legacy -> REASONING_EFFORT_LOW
      // (o nível mais baixo acima de NONE disponível no modelo)
      resolvedReasoningEffort = modelConfig.reasoningEffortOptions.includes('REASONING_EFFORT_LOW')
        ? 'REASONING_EFFORT_LOW'
        : modelConfig.defaultReasoningEffort;
    } else {
      resolvedReasoningEffort = modelConfig.defaultReasoningEffort;
    }

    // --- Resolução de contextLength ---
    let resolvedContextLength: string | null = null;
    if (contextLength) {
      const normalized = normalizeContextLength(contextLength);
      resolvedContextLength = modelConfig.contextLengthOptions.includes(normalized)
        ? normalized
        : null;
    }

    // Payload base. options.reasoning_effort é o campo canônico do kimi.com (jul/2026).
    // Mantemos options.thinking para back-compat com versões antigas do front Kimi.
    const isReasoningActive = resolvedReasoningEffort !== 'REASONING_EFFORT_NONE';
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
        thinking: isReasoningActive,
        reasoning_effort: resolvedReasoningEffort,
      }
    };

    if (resolvedContextLength) {
      payload.options.context_length = resolvedContextLength;
    }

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
      reasoningEffort: resolvedReasoningEffort,
      contextLength: resolvedContextLength,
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