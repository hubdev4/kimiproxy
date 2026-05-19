/*
 * File: kimi.ts
 * Project: kimiproxy
 * Author: Pedro Farias
 * Created: 2026-05-19
 */

import crypto from 'crypto';
import { getKimiHeaders } from './playwright.ts';
import { devLog, hashText, snippet } from '../utils/logger.ts';

// --- Persistent session state ---
// Maps a "conversation key" (derived from Hermes session) to Kimi chat state.
// This allows reusing the same Kimi chat_id across multiple requests.
interface KimiChatState {
  chatId: string;
  parentMessageId: string | null;
  lastSeenMessageCount: number;
  lastSeenRoles: string[];
  consecutiveToolOnlyResponses?: number;
  lastPromptHash?: string;
}

const chatStates: Record<string, KimiChatState> = (globalThis as any)._kimiChatStates || {};
(globalThis as any)._kimiChatStates = chatStates;

export function updateSessionParent(chatId: string, parentId: string | null) {
  if (!chatId) return;
  // Update all states that reference this chatId
  for (const state of Object.values(chatStates)) {
    if (state.chatId === chatId) {
      state.parentMessageId = parentId;
    }
  }
}

export function getChatState(convKey: string): KimiChatState | undefined {
  return chatStates[convKey];
}

export function setChatState(convKey: string, state: KimiChatState) {
  chatStates[convKey] = state;
  devLog('session.state_updated', {
    convKey,
    chatId: state.chatId ? '[present]' : '[none]',
    parentMsgId: state.parentMessageId ? '[present]' : null,
    lastMsgCount: state.lastSeenMessageCount,
    consecutiveToolOnlyResponses: state.consecutiveToolOnlyResponses || 0,
    lastPromptHash: state.lastPromptHash || null,
  });
}

export function clearChatState(convKey: string) {
  delete chatStates[convKey];
  devLog('session.state_cleared', { convKey });
}

/**
 * Derives a stable conversation key from the message list.
 * Uses a hash of the first user message to identify the conversation.
 */
export function deriveConversationKey(messages: any[]): string {
  // Use the first user message content as the conversation identifier
  for (const msg of messages) {
    if (msg.role === 'user') {
      const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
      return hashText(content);
    }
  }
  // Fallback: hash all message roles
  return hashText(messages.map((m: any) => m.role).join(','));
}

// Maps models to internal Kimi scenarios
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
  return { scenario: 'SCENARIO_K2D5', thinking: modelId.includes('thinking') };
}

// Connect Protocol framing (5-byte envelope)
export function encodeConnectRequest(payload: any): Uint8Array {
  const jsonStr = JSON.stringify(payload);
  const encoder = new TextEncoder();
  const jsonBytes = encoder.encode(jsonStr);
  const length = jsonBytes.length;

  const framed = new Uint8Array(5 + length);
  framed[0] = 0x00;
  framed[1] = (length >> 24) & 0xff;
  framed[2] = (length >> 16) & 0xff;
  framed[3] = (length >> 8) & 0xff;
  framed[4] = length & 0xff;
  framed.set(jsonBytes, 5);

  return framed;
}

export async function fetchKimiModels(): Promise<any[]> {
  return [
    { id: 'k2d6', object: 'model', created: Math.floor(Date.now() / 1000), owned_by: 'kimi' },
    { id: 'k2d6-thinking', object: 'model', created: Math.floor(Date.now() / 1000), owned_by: 'kimi' },
    { id: 'k2d6-agent', object: 'model', created: Math.floor(Date.now() / 1000), owned_by: 'kimi' },
    { id: 'k2d6-agent-ultra', object: 'model', created: Math.floor(Date.now() / 1000), owned_by: 'kimi' }
  ];
}

/**
 * Send a message to Kimi. In persistent-session mode:
 * - First message: creates a new chat, sends system + user prompt
 * - Subsequent messages: reuses chat_id, sends only the new message
 */
export async function createKimiStream(
  prompt: string,
  enableThinking: boolean,
  modelId: string,
  forcedParentId?: string | null,
  existingChatId?: string | null
): Promise<{ stream: ReadableStream, headers: Record<string, string>, uiSessionId: string }> {
  const requestId = crypto.randomUUID();
  const forceNew = (existingChatId === null || existingChatId === undefined) && forcedParentId === null;
  const { headers, chatSessionId, parentMessageId } = await getKimiHeaders(forceNew);

  // Determine which chat to use
  let activeChatId = existingChatId || chatSessionId;
  let actualParentId: string | null = forcedParentId !== undefined ? forcedParentId : parentMessageId;

  const modelConfig = getModelScenario(modelId);

  const payload: any = {
    scenario: modelConfig.scenario,
    message: {
      parent_id: actualParentId || '',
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

  // Active search tool
  payload.tools = [{ type: 'TOOL_TYPE_SEARCH', search: {} }];

  if (modelConfig.kimiPlusId) {
    payload.kimi_plus_id = modelConfig.kimiPlusId;
  }
  if (modelConfig.agentMode) {
    payload.options.agent_mode = modelConfig.agentMode;
  }

  devLog('upstream.request', {
    requestId,
    model: modelId,
    scenario: modelConfig.scenario,
    enableThinking,
    chatId: activeChatId || '[new]',
    parentId: actualParentId ? '[present]' : '[empty]',
    promptChars: prompt.length,
    promptHash: hashText(prompt),
    promptSnippet: snippet(prompt, 500)
  });

  // Connect protocol framing
  const framedPayload = encodeConnectRequest(payload);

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

  devLog('upstream.response.headers', {
    requestId,
    status: response.status,
    statusText: response.statusText,
    contentType: response.headers.get('content-type') || '',
  });

  if (!response.ok || !response.body) {
    const errText = await response.text().catch(() => '');
    devLog('upstream.response.error_body', {
      requestId,
      status: response.status,
      statusText: response.statusText,
      body: snippet(errText, 2000)
    });
    throw new Error(`Failed to fetch from Kimi: ${response.status} ${response.statusText} - ${errText}`);
  }

  return { stream: response.body, headers, uiSessionId: activeChatId || '' };
}
