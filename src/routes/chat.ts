/*
 * File: chat.ts
 * Project: kimiproxy
 * Author: Pedro Farias
 * Created: 2026-05-09
 *
 * Persistent-session mode: reuses the same Kimi chat across requests,
 * sending only the new (delta) message instead of the full history.
 */

import { Context } from 'hono';
import { stream as honoStream } from 'hono/streaming';
import { v4 as uuidv4 } from 'uuid';
import {
  createKimiStream,
  updateSessionParent,
  deriveConversationKey,
  getChatState,
  setChatState,
  clearChatState,
} from '../services/kimi.ts';
import { OpenAIRequest } from '../utils/types.ts';
import { StreamingToolParser } from '../tools/parser.ts';
import { devLog, hashText, snippet } from '../utils/logger.ts';

// ---------------------------------------------------------------------------
// Connect/gRPC-Web stream parser
// ---------------------------------------------------------------------------
class ConnectStreamParser {
  private buffer: Uint8Array = new Uint8Array(0);

  feed(chunk: Uint8Array): any[] {
    const newBuffer = new Uint8Array(this.buffer.length + chunk.length);
    newBuffer.set(this.buffer);
    newBuffer.set(chunk, this.buffer.length);
    this.buffer = newBuffer;

    const messages: any[] = [];
    const textDecoder = new TextDecoder();

    while (this.buffer.length >= 5) {
      const flags = this.buffer[0];
      const length =
        (this.buffer[1] << 24) |
        (this.buffer[2] << 16) |
        (this.buffer[3] << 8) |
        this.buffer[4];

      if (this.buffer.length < 5 + length) break;

      const payload = this.buffer.slice(5, 5 + length);
      this.buffer = this.buffer.slice(5 + length);

      if (flags === 0x00) {
        const jsonStr = textDecoder.decode(payload);
        try {
          messages.push(JSON.parse(jsonStr));
        } catch (e) {
          console.error('Failed to parse Connect JSON:', e, jsonStr);
        }
      } else if (flags === 0x02) {
        console.log('[ConnectStreamParser] End of stream trailers.');
      }
    }
    return messages;
  }
}

// ---------------------------------------------------------------------------
// Pause detection (Kimi tool-call limit)
// ---------------------------------------------------------------------------
const PAUSE_PATTERNS = [
  /maximum number of tool calls/i,
  /reached the maximum number of tool/i,
  /Type ['"]continue['"] to resume/i,
  /número máximo de chamadas de ferramenta/i,
  /Digite ['"]continue['"] para retomar/i,
  /limite máximo de chamadas/i,
];

function isPausedMessage(text: string): boolean {
  return PAUSE_PATTERNS.some((p) => p.test(text));
}

function cleanPauseMessage(text: string): string {
  let cleaned = text;
  const phrasesToRemove = [
    /This task paused because Kimi reached the maximum number of tool calls for a single message\.\s*Type ['"]continue['"] to resume the task\./gi,
    /Esta tarefa foi pausada porque o Kimi atingiu o número máximo de chamadas de ferramenta para uma única mensagem\.\s*Digite ['"]continue['"] para retomar a tarefa\./gi,
    /This task paused because Kimi reached the maximum number of tool calls for a single message\.\s*Type ['"]continue['"] to resume\./gi,
    /This task paused because Kimi reached.*/gi,
    /Esta tarefa foi pausada porque.*/gi,
  ];
  for (const regex of phrasesToRemove) cleaned = cleaned.replace(regex, '');
  return cleaned.trim();
}

function getPositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function maxConsecutiveToolOnlyResponses(): number {
  return getPositiveIntEnv('KIMIPROXY_MAX_CONSECUTIVE_TOOL_ONLY_RESPONSES', 8);
}

function maxToolCallsPerResponse(): number {
  return getPositiveIntEnv('KIMIPROXY_MAX_TOOL_CALLS_PER_RESPONSE', 8);
}

function isToolOnlyResponse(toolCallCount: number, text: string, reasoning: string): boolean {
  return toolCallCount > 0 && text.trim().length === 0 && reasoning.trim().length === 0;
}

function loopGuardMessage(limit: number): string {
  return `KimiProxy loop guard stopped the response after ${limit} consecutive tool-only responses. Please retry with a smaller step or inspect the tool-call loop.`;
}

// ---------------------------------------------------------------------------
// Helpers to extract content from OpenAI messages
// ---------------------------------------------------------------------------
function extractContent(msg: any): string {
  if (Array.isArray(msg.content)) {
    return msg.content.map((c: any) => c.text || JSON.stringify(c)).join('\n');
  }
  if (typeof msg.content === 'object' && msg.content !== null) {
    return JSON.stringify(msg.content);
  }
  return msg.content || '';
}

// ---------------------------------------------------------------------------
// Delta builder — figures out what's NEW in the message list since last request
// ---------------------------------------------------------------------------

/**
 * Build a prompt to send to Kimi in persistent-session mode.
 *
 * - First request (no prior state): sends system prompt + first user message.
 * - Subsequent requests: sends ONLY the new messages since the last response.
 *   - If last was a tool_calls response: sends tool results + any new user msg.
 *   - If last was a stop response: sends only the new user message.
 *
 * Returns { prompt, isFirstMessage, systemPrompt }
 */
function buildPersistentPrompt(
  messages: any[],
  tools: any[],
  toolChoice: any,
  convKey: string,
): { prompt: string; isFirstMessage: boolean; systemPrompt: string } {
  const state = getChatState(convKey);

  // No prior state → first message in this conversation
  if (!state) {
    const result = buildFullPrompt(messages, tools, toolChoice);
    devLog('session.first_message', { convKey, promptChars: result.prompt.length, systemChars: result.systemPrompt.length });
    return { ...result, isFirstMessage: true };
  }

  // We have prior state — find the delta
  const prevCount = state.lastSeenMessageCount;

  // If message count hasn't grown, or shrunk (new conversation), start fresh
  if (messages.length <= prevCount) {
    devLog('session.message_count_unchanged', { convKey, prevCount, currentCount: messages.length });
    clearChatState(convKey);
    const result = buildFullPrompt(messages, tools, toolChoice);
    return { ...result, isFirstMessage: true };
  }

  // Extract only the new messages
  const newMessages = messages.slice(prevCount);

  let prompt = '';
  for (const msg of newMessages) {
    const contentStr = extractContent(msg);
    if (msg.role === 'user') {
      prompt += `User: ${contentStr}\n\n`;
    } else if (msg.role === 'tool' || msg.role === 'function') {
      prompt += `Tool Response (${msg.name || 'tool'}): ${contentStr}\n\n`;
    } else if (msg.role === 'assistant') {
      // Usually shouldn't have new assistant messages from Hermes,
      // but handle gracefully
      let assistantContent = contentStr;
      if ((msg as any).reasoning_content) {
        assistantContent = `Thinking:\n${(msg as any).reasoning_content}\n\n${assistantContent}`;
      }
      prompt += `Assistant: ${assistantContent.trim()}\n\n`;
    }
  }

  // On delta turns, do NOT re-send tool definitions — Kimi already has them
  // from the first message in the persistent session. Re-sending 59K of tool
  // JSON every turn is wasteful and can confuse the model.
  let systemPrompt = '';

  devLog('session.delta_prompt', {
    convKey,
    prevCount,
    newCount: newMessages.length,
    newRoles: newMessages.map((m: any) => m.role),
    promptChars: prompt.length,
    chatId: state.chatId ? '[present]' : '[none]',
  });

  return { prompt, isFirstMessage: false, systemPrompt };
}

/**
 * Build a full concatenated prompt (used for first messages and fallback).
 */
function buildFullPrompt(
  messages: any[],
  tools: any[],
  toolChoice: any,
): { prompt: string; systemPrompt: string } {
  let prompt = '';
  let systemPrompt = '';

  for (const msg of messages) {
    const contentStr = extractContent(msg);
    if (msg.role === 'system') {
      systemPrompt += contentStr + '\n\n';
    } else if (msg.role === 'user') {
      prompt += `User: ${contentStr}\n\n`;
    } else if (msg.role === 'assistant') {
      let assistantContent = contentStr;
      if ((msg as any).reasoning_content) {
        assistantContent = `Thinking:\n${(msg as any).reasoning_content}\n\n${assistantContent}`;
      }
      if (msg.tool_calls && Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          let args = tc.function?.arguments || '{}';
          if (typeof args !== 'string') args = JSON.stringify(args);
          assistantContent += '\n<' + 'tool_call>\n{"name": "' + (tc.function?.name || '') + '", "arguments": ' + args + '}\n</' + 'tool_call>';
        }
      }
      prompt += `Assistant: ${assistantContent.trim()}\n\n`;
    } else if (msg.role === 'tool' || msg.role === 'function') {
      prompt += `Tool Response (${msg.name || 'tool'}): ${contentStr}\n\n`;
    }
  }

  if (tools && tools.length > 0) {
    systemPrompt += buildToolSystemPrompt(tools, toolChoice);
  }

  return { prompt, systemPrompt };
}

function buildToolSystemPrompt(tools: any[], toolChoice: any): string {
  const formattedTools = tools.map((t: any) => {
    if (t.type === 'function') {
      return {
        name: t.function.name,
        description: t.function.description || '',
        parameters: t.function.parameters,
      };
    }
    return t;
  });
  const toolsJson = JSON.stringify(formattedTools, null, 2);

  let result = '\n\n# TOOLS AVAILABLE\nYou have access to the following tools:\n' + toolsJson + '\n\n# TOOL CALLING FORMAT (MANDATORY)\nTo use a tool, you MUST output a JSON object wrapped EXACTLY in these tags:\n<' + 'tool_call>\n{"name": "tool_name", "arguments": {"param_name": "value"}}\n</' + 'tool_call>\n\nEXAMPLE OF MULTIPLE TOOL CALLS:\n<' + 'tool_call>\n{"name": "read_file", "arguments": {"path": "file1.txt"}}\n</' + 'tool_call>\n<' + 'tool_call>\n{"name": "read_file", "arguments": {"path": "file2.txt"}}\n</' + 'tool_call>\n\nCRITICAL RULES:\n1. ONLY use the tags above for tool calling. NEVER output raw JSON without tags.\n2. You can call multiple tools by outputting multiple <' + 'tool_call> blocks consecutively.\n3. Do NOT output any other text (explanations, chat, etc.) after your <' + 'tool_call> blocks. Wait for the user to provide the tool response.\n4. The JSON inside the tags MUST be valid and include ALL required braces and the "arguments" field.\n5. If you need to use a tool, do it IMMEDIATELY without preamble.\n\n';

  if (toolChoice && typeof toolChoice === 'object' && toolChoice.function) {
    result += `CRITICAL: You MUST call the tool "${toolChoice.function.name}" in this response.\n\n`;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Stream consumer (reused by non-streaming path and auto-continue)
// ---------------------------------------------------------------------------
interface StreamConsumptionResult {
  textBuffer: string;
  reasoningBuffer: string;
  toolCallsOut: any[];
  assistantMessageId: string;
  uiSessionId: string;
}

async function consumeKimiStream(
  stream: ReadableStream,
  toolParser: StreamingToolParser,
  initialUiSessionId: string,
): Promise<StreamConsumptionResult> {
  const reader = stream.getReader();
  const parser = new ConnectStreamParser();
  const toolCallsOut: any[] = [];
  let reasoningBuffer = '';
  let textBuffer = '';
  let assistantMessageId = '';
  let uiSessionId = initialUiSessionId;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    const chunks = parser.feed(value);
    for (const msg of chunks) {
      if (msg.op === 'set' && msg.mask === 'chat.lastRequest' && msg.chat?.id) {
        uiSessionId = msg.chat.id;
      }
      if (msg.op === 'set' && msg.mask === 'message' && msg.message) {
        if (msg.message.role === 'assistant' && msg.message.id) {
          assistantMessageId = msg.message.id;
          updateSessionParent(uiSessionId, assistantMessageId);
        }
      }
      if (msg.block?.think?.content) {
        reasoningBuffer += msg.block.think.content;
      }
      if (msg.block?.text?.content) {
        const textChunk = msg.block.text.content;
        const { text, toolCalls } = toolParser.feed(textChunk);
        if (text) textBuffer += text;
        for (const tc of toolCalls) {
          toolCallsOut.push({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
          });
        }
      }
    }
  }

  const { text: remainingText, toolCalls: remainingToolCalls } = toolParser.flush();
  if (remainingText) textBuffer += remainingText;
  for (const tc of remainingToolCalls) {
    toolCallsOut.push({
      id: tc.id,
      type: 'function',
      function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
    });
  }

  return { textBuffer, reasoningBuffer, toolCallsOut, assistantMessageId, uiSessionId };
}

// ---------------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------------
export async function chatCompletions(c: Context) {
  const requestId = uuidv4();
  try {
    const body: OpenAIRequest = await c.req.json();
    const isStream = body.stream ?? false;
    const messages = body.messages || [];
    const bodyAny = body as any;
    const tools = Array.isArray(bodyAny.tools) ? bodyAny.tools : [];
    const toolChoice = bodyAny.tool_choice || null;
    const isThinkingModel = body.model.includes('thinking');
    const isNewSession = !messages.some((m) => m.role === 'assistant');

    // Derive conversation key from first user message
    const convKey = deriveConversationKey(messages);

    // Build prompt — delta if session exists, full if first message
    const { prompt: rawPrompt, isFirstMessage, systemPrompt } = buildPersistentPrompt(
      messages,
      tools,
      toolChoice,
      convKey,
    );

    // Combine system + user prompt (on first message, include full context;
    // on subsequent, only the delta + tool definitions)
    const finalPrompt = systemPrompt ? `${systemPrompt}\n${rawPrompt}` : rawPrompt;
    const promptHash = hashText(finalPrompt);
    const toolCallLimit = maxToolCallsPerResponse();
    const toolOnlyLimit = maxConsecutiveToolOnlyResponses();
    const state = getChatState(convKey);
    const existingConsecutiveToolOnlyResponses = state?.consecutiveToolOnlyResponses || 0;

    if (existingConsecutiveToolOnlyResponses >= toolOnlyLimit) {
      const guardText = loopGuardMessage(toolOnlyLimit);
      devLog('chat.loop_guard.preflight_blocked', {
        requestId,
        convKey,
        promptHash,
        previousPromptHash: state?.lastPromptHash || null,
        consecutiveToolOnlyResponses: existingConsecutiveToolOnlyResponses,
        limit: toolOnlyLimit,
      });

      if (!isStream) {
        return c.json({
          id: 'chatcmpl-' + uuidv4(),
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: body.model,
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: guardText },
              logprobs: null,
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: Math.ceil(finalPrompt.length / 3.5),
            completion_tokens: Math.ceil(guardText.length / 3.5),
            total_tokens: Math.ceil((finalPrompt.length + guardText.length) / 3.5),
          },
        });
      }

      c.header('Content-Type', 'text/event-stream');
      c.header('Cache-Control', 'no-cache');
      c.header('Connection', 'keep-alive');
      return honoStream(c, async (streamWriter: any) => {
        const completionId = 'chatcmpl-' + uuidv4();
        const writeEvent = async (data: any) => {
          await streamWriter.write(`data: ${JSON.stringify(data)}\n\n`);
        };
        const makeChoice = (delta: any, finishReason: string | null = null) => ({
          index: 0,
          delta,
          logprobs: null,
          finish_reason: finishReason,
        });
        await writeEvent({
          id: completionId,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: body.model,
          choices: [makeChoice({ role: 'assistant', content: '' })],
        });
        await writeEvent({
          id: completionId,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: body.model,
          choices: [makeChoice({ content: guardText })],
        });
        await writeEvent({
          id: completionId,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: body.model,
          choices: [makeChoice({}, 'stop')],
          usage: {
            prompt_tokens: Math.ceil(finalPrompt.length / 3.5),
            completion_tokens: Math.ceil(guardText.length / 3.5),
            total_tokens: Math.ceil((finalPrompt.length + guardText.length) / 3.5),
          },
        });
        await streamWriter.write('data: [DONE]\n\n');
      });
    }

    devLog('chat.request.received', {
      requestId,
      model: body.model,
      stream: isStream,
      messageCount: messages.length,
      roles: messages.map((m: any) => m.role),
      toolCount: tools.length,
      isThinkingModel,
      isNewSession,
      isFirstMessage,
      convKey,
      promptChars: finalPrompt.length,
      promptHash,
      toolCallLimit,
      maxConsecutiveToolOnlyResponses: toolOnlyLimit,
      existingConsecutiveToolOnlyResponses,
      promptSnippet: snippet(finalPrompt, 500),
    });

    // --- Determine which chat to use ---
    let chatId: string | null | undefined = undefined; // undefined = let getKimiHeaders decide
    let parentId: string | null | undefined = undefined;

    if (state && !isFirstMessage) {
      // Reuse existing chat session
      chatId = state.chatId;
      parentId = state.parentMessageId;
    } else if (isFirstMessage && isNewSession) {
      // Brand new conversation — force new chat
      chatId = null;
      parentId = null;
    }

    // --- Connect to upstream ---
    let stream: ReadableStream;
    let uiSessionId = '';
    let retries = 3;
    while (retries > 0) {
      try {
        devLog('chat.upstream.attempt', { requestId, attempt: 4 - retries, retriesRemaining: retries - 1, chatId: chatId ? '[present]' : '[new]' });
        const result = await createKimiStream(finalPrompt, isThinkingModel, body.model, parentId, chatId);
        stream = result.stream;
        uiSessionId = result.uiSessionId;
        devLog('chat.upstream.connected', { requestId, uiSessionId: uiSessionId ? '[present]' : '[empty]' });
        break;
      } catch (err: any) {
        retries--;
        devLog('chat.upstream.attempt_failed', { requestId, message: err?.message || String(err), retriesLeft: retries });
        if (retries === 0) {
          // Session might be stale — clear it so next request starts fresh
          clearChatState(convKey);
          throw err;
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
    }

    const completionId = 'chatcmpl-' + uuidv4();

    // =======================================================================
    // 1. NON-STREAMING
    // =======================================================================
    if (!isStream) {
      const toolParser = new StreamingToolParser();
      let reasoningBuffer = '';
      let textBuffer = '';
      const toolCallsOut: any[] = [];
      let currentStream = stream!;
      let currentUiSessionId = uiSessionId;

      let autoContinueTurns = 0;
      const MAX_AUTO_CONTINUE_TURNS = 5;
      let lastAssistantMessageId = '';

      while (autoContinueTurns < MAX_AUTO_CONTINUE_TURNS) {
        const res = await consumeKimiStream(currentStream, toolParser, currentUiSessionId);
        textBuffer += res.textBuffer;
        reasoningBuffer += res.reasoningBuffer;
        toolCallsOut.push(...res.toolCallsOut);
        currentUiSessionId = res.uiSessionId;
        lastAssistantMessageId = res.assistantMessageId || lastAssistantMessageId;

        devLog('chat.tool_calls.non_streaming_turn', {
          requestId,
          turn: autoContinueTurns,
          toolCallCount: res.toolCallsOut.length,
          toolCallNames: res.toolCallsOut.map((tc) => tc.function?.name || '[unknown]'),
        });

        if (toolCallsOut.length > toolCallLimit) {
          devLog('chat.tool_calls.limit_reached_non_streaming', {
            requestId,
            limit: toolCallLimit,
            totalParsed: toolCallsOut.length,
            emittedToolNames: toolCallsOut.slice(0, toolCallLimit).map((tc) => tc.function?.name || '[unknown]'),
            droppedToolNames: toolCallsOut.slice(toolCallLimit).map((tc) => tc.function?.name || '[unknown]'),
          });
          break;
        }

        if (isPausedMessage(res.textBuffer)) {
          textBuffer = cleanPauseMessage(textBuffer);
          console.log(`[AutoContinue] Pause detected (non-streaming). Turn ${autoContinueTurns + 1}...`);

          let retries = 3;
          let nextStream: ReadableStream | null = null;
          while (retries > 0) {
            try {
              const result = await createKimiStream('continue', isThinkingModel, body.model, undefined, currentUiSessionId);
              nextStream = result.stream;
              currentUiSessionId = result.uiSessionId;
              break;
            } catch (err: any) {
              retries--;
              if (retries === 0) throw err;
              await new Promise((r) => setTimeout(r, 1000));
            }
          }
          if (nextStream) {
            currentStream = nextStream;
            autoContinueTurns++;
            continue;
          }
        }
        break;
      }

      const parsedToolCallNames = toolCallsOut.map((tc) => tc.function?.name || '[unknown]');
      const droppedToolCalls = toolCallsOut.length > toolCallLimit ? toolCallsOut.slice(toolCallLimit) : [];
      if (droppedToolCalls.length > 0) {
        toolCallsOut.length = toolCallLimit;
      }
      const emittedToolCallNames = toolCallsOut.map((tc) => tc.function?.name || '[unknown]');
      const toolOnly = isToolOnlyResponse(toolCallsOut.length, textBuffer, reasoningBuffer);
      const consecutiveToolOnlyResponses = toolOnly
        ? (state?.consecutiveToolOnlyResponses || 0) + 1
        : 0;
      const loopGuardTriggered = toolOnly && consecutiveToolOnlyResponses > toolOnlyLimit;

      if (currentUiSessionId) {
        setChatState(convKey, {
          chatId: currentUiSessionId,
          parentMessageId: lastAssistantMessageId || null,
          lastSeenMessageCount: messages.length,
          lastSeenRoles: messages.map((m: any) => m.role),
          consecutiveToolOnlyResponses,
          lastPromptHash: promptHash,
        });
      }

      if (loopGuardTriggered) {
        const guardText = loopGuardMessage(toolOnlyLimit);
        devLog('chat.loop_guard.triggered', {
          requestId,
          convKey,
          promptHash,
          consecutiveToolOnlyResponses,
          limit: toolOnlyLimit,
          toolCallNames: parsedToolCallNames,
        });
        toolCallsOut.length = 0;
        textBuffer = guardText;
      }

      const usage = {
        prompt_tokens: Math.ceil(finalPrompt.length / 3.5),
        completion_tokens: Math.ceil((reasoningBuffer.length + textBuffer.length) / 3.5),
        total_tokens: Math.ceil((finalPrompt.length + reasoningBuffer.length + textBuffer.length) / 3.5),
      };

      const message: any = { role: 'assistant', content: toolCallsOut.length ? null : textBuffer };
      if (reasoningBuffer) message.reasoning_content = reasoningBuffer;
      if (toolCallsOut.length) toolCallsOut.forEach((tc, idx) => (tc.index = idx));
      if (toolCallsOut.length) message.tool_calls = toolCallsOut;

      devLog('chat.response.complete', {
        requestId,
        stream: false,
        contentChars: textBuffer.length,
        reasoningChars: reasoningBuffer.length,
        toolCalls: emittedToolCallNames,
        droppedToolCalls: droppedToolCalls.map((tc) => tc.function?.name || '[unknown]'),
        parsedToolCalls: parsedToolCallNames,
        consecutiveToolOnlyResponses,
        loopGuardTriggered,
        finishReason: toolCallsOut.length ? 'tool_calls' : 'stop',
      });

      return c.json({
        id: completionId,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: body.model,
        choices: [
          {
            index: 0,
            message,
            logprobs: null,
            finish_reason: toolCallsOut.length ? 'tool_calls' : 'stop',
          },
        ],
        usage,
      });
    }

    // =======================================================================
    // 2. STREAMING
    // =======================================================================
    c.header('Content-Type', 'text/event-stream');
    c.header('Cache-Control', 'no-cache');
    c.header('Connection', 'keep-alive');

    return honoStream(c, async (streamWriter: any) => {
      const writeEvent = async (data: any) => {
        await streamWriter.write(`data: ${JSON.stringify(data)}\n\n`);
      };

      const makeChoice = (delta: any, finishReason: string | null = null) => ({
        index: 0,
        delta,
        logprobs: null,
        finish_reason: finishReason,
      });

      // Send initial chunk
      await writeEvent({
        id: completionId,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: body.model,
        choices: [makeChoice({ role: 'assistant', content: '' })],
      });

      let currentStream = stream!;
      let currentUiSessionId = uiSessionId;
      let autoContinueTurns = 0;
      const MAX_AUTO_CONTINUE_TURNS = 5;

      let reasoningBuffer = '';
      let textBuffer = '';
      let assistantMessageId = '';
      let textStreamBuffer = '';
      const BUFFER_WINDOW = 200;
      let totalToolCallsEmitted = 0;
      let totalToolCallsParsed = 0;
      let lastToolParserEmittedCount = 0;
      const streamedToolCallNames: string[] = [];
      const droppedStreamToolCallNames: string[] = [];

      while (autoContinueTurns < MAX_AUTO_CONTINUE_TURNS) {
        const reader = currentStream.getReader();
        const parser = new ConnectStreamParser();
        const toolParser = new StreamingToolParser();
        let currentTurnHasPause = false;
        let currentTurnToolCallsParsed = 0;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          const chunks = parser.feed(value);
          for (const msg of chunks) {
            if (msg.op === 'set' && msg.mask === 'chat.lastRequest' && msg.chat?.id) {
              currentUiSessionId = msg.chat.id;
            }
            if (msg.op === 'set' && msg.mask === 'message' && msg.message) {
              if (msg.message.role === 'assistant' && msg.message.id) {
                assistantMessageId = msg.message.id;
                updateSessionParent(currentUiSessionId, assistantMessageId);
              }
            }

            if (msg.block?.think?.content) {
              const delta = msg.block.think.content;
              reasoningBuffer += delta;
              await writeEvent({
                id: completionId,
                object: 'chat.completion.chunk',
                created: Math.floor(Date.now() / 1000),
                model: body.model,
                choices: [makeChoice({ reasoning_content: delta })],
              });
            }

            if (msg.block?.text?.content) {
              const delta = msg.block.text.content;
              const { text, toolCalls } = toolParser.feed(delta);

              if (text) {
                textStreamBuffer += text;
                if (textStreamBuffer.length > BUFFER_WINDOW) {
                  const toEmit = textStreamBuffer.substring(0, textStreamBuffer.length - BUFFER_WINDOW);
                  textStreamBuffer = textStreamBuffer.substring(textStreamBuffer.length - BUFFER_WINDOW);
                  textBuffer += toEmit;
                  await writeEvent({
                    id: completionId,
                    object: 'chat.completion.chunk',
                    created: Math.floor(Date.now() / 1000),
                    model: body.model,
                    choices: [makeChoice({ content: toEmit })],
                  });
                }
              }

              for (const tc of toolCalls) {
                currentTurnToolCallsParsed++;
                totalToolCallsParsed++;
                const toolName = tc.name || '[unknown]';
                if (totalToolCallsEmitted >= toolCallLimit) {
                  droppedStreamToolCallNames.push(toolName);
                  devLog('chat.tool_call.dropped_streaming', {
                    requestId,
                    name: toolName,
                    parsedIndex: totalToolCallsParsed - 1,
                    limit: toolCallLimit,
                  });
                  continue;
                }

                const toolIndex = totalToolCallsEmitted;
                totalToolCallsEmitted++;
                streamedToolCallNames.push(toolName);
                devLog('chat.tool_call.streamed', {
                  requestId,
                  name: toolName,
                  index: toolIndex,
                  parsedIndex: totalToolCallsParsed - 1,
                });

                await writeEvent({
                  id: completionId,
                  object: 'chat.completion.chunk',
                  created: Math.floor(Date.now() / 1000),
                  model: body.model,
                  choices: [
                    makeChoice({
                      tool_calls: [
                        {
                          index: toolIndex,
                          id: tc.id,
                          type: 'function',
                          function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                        },
                      ],
                    }),
                  ],
                });
              }
            }
          }
        }

        // Flush remaining tool call content
        const { text: remainingText, toolCalls: remainingToolCalls } = toolParser.flush();
        if (remainingText) textStreamBuffer += remainingText;
        for (const tc of remainingToolCalls) {
          currentTurnToolCallsParsed++;
          totalToolCallsParsed++;
          const toolName = tc.name || '[unknown]';
          if (totalToolCallsEmitted >= toolCallLimit) {
            droppedStreamToolCallNames.push(toolName);
            devLog('chat.tool_call.dropped_streaming', {
              requestId,
              name: toolName,
              parsedIndex: totalToolCallsParsed - 1,
              limit: toolCallLimit,
              fromFlush: true,
            });
            continue;
          }

          const toolIndex = totalToolCallsEmitted;
          totalToolCallsEmitted++;
          streamedToolCallNames.push(toolName);
          devLog('chat.tool_call.streamed', {
            requestId,
            name: toolName,
            index: toolIndex,
            parsedIndex: totalToolCallsParsed - 1,
            fromFlush: true,
          });

          await writeEvent({
            id: completionId,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: body.model,
            choices: [
              makeChoice({
                tool_calls: [
                  {
                    index: toolIndex,
                    id: tc.id,
                    type: 'function',
                    function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                  },
                ],
              }),
            ],
          });
        }

        lastToolParserEmittedCount = currentTurnToolCallsParsed;

        if (isPausedMessage(textStreamBuffer)) {
          currentTurnHasPause = true;
          textStreamBuffer = cleanPauseMessage(textStreamBuffer);
        }

        if (currentTurnHasPause) {
          console.log(`[AutoContinue] Pause detected (streaming). Turn ${autoContinueTurns + 1}...`);

          let retries = 3;
          let nextStream: ReadableStream | null = null;
          while (retries > 0) {
            try {
              const result = await createKimiStream('continue', isThinkingModel, body.model, undefined, currentUiSessionId);
              nextStream = result.stream;
              currentUiSessionId = result.uiSessionId;
              break;
            } catch (err: any) {
              retries--;
              if (retries === 0) throw err;
              await new Promise((r) => setTimeout(r, 1000));
            }
          }
          if (nextStream) {
            currentStream = nextStream;
            autoContinueTurns++;
            continue;
          }
        }

        // Emit remaining buffered text and exit
        if (textStreamBuffer) {
          textBuffer += textStreamBuffer;
          await writeEvent({
            id: completionId,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: body.model,
            choices: [makeChoice({ content: textStreamBuffer })],
          });
          textStreamBuffer = '';
        }
        break;
      }

      const streamingToolOnly = isToolOnlyResponse(totalToolCallsEmitted, textBuffer, reasoningBuffer);
      const streamingConsecutiveToolOnlyResponses = streamingToolOnly
        ? (state?.consecutiveToolOnlyResponses || 0) + 1
        : 0;
      if (streamingToolOnly && streamingConsecutiveToolOnlyResponses >= toolOnlyLimit) {
        devLog('chat.loop_guard.threshold_reached_streaming', {
          requestId,
          convKey,
          promptHash,
          consecutiveToolOnlyResponses: streamingConsecutiveToolOnlyResponses,
          limit: toolOnlyLimit,
          toolCallNames: streamedToolCallNames,
        });
      }

      // Update persistent session state with chat ID and message count
      if (currentUiSessionId) {
        setChatState(convKey, {
          chatId: currentUiSessionId,
          parentMessageId: assistantMessageId || null,
          lastSeenMessageCount: messages.length,
          lastSeenRoles: messages.map((m: any) => m.role),
          consecutiveToolOnlyResponses: streamingConsecutiveToolOnlyResponses,
          lastPromptHash: promptHash,
        });
      }

      const usage = {
        prompt_tokens: Math.ceil(finalPrompt.length / 3.5),
        completion_tokens: Math.ceil((reasoningBuffer.length + textBuffer.length) / 3.5),
        total_tokens: Math.ceil((finalPrompt.length + reasoningBuffer.length + textBuffer.length) / 3.5),
      };

      const finalFinishReason = totalToolCallsEmitted > 0 ? 'tool_calls' : 'stop';

      devLog('chat.response.complete', {
        requestId,
        stream: true,
        contentChars: textBuffer.length,
        reasoningChars: reasoningBuffer.length,
        totalToolCallsEmitted,
        totalToolCallsParsed,
        toolCallNames: streamedToolCallNames,
        droppedToolCallNames: droppedStreamToolCallNames,
        toolCallLimit,
        consecutiveToolOnlyResponses: streamingConsecutiveToolOnlyResponses,
        finishReason: finalFinishReason,
        chatId: currentUiSessionId || '[none]',
      });

      await writeEvent({
        id: completionId,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: body.model,
        choices: [makeChoice({}, finalFinishReason)],
        usage,
      });
      await streamWriter.write('data: [DONE]\n\n');
    });
  } catch (err: any) {
    console.error('Error in chatCompletions:', err);
    devLog('chat.request.exception', { requestId, message: err?.message || String(err), stack: err?.stack || '' });
    return c.json({ error: { message: err.message } }, 500);
  }
}
