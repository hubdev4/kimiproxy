/*
 * File: chat.ts
 * Project: kimiproxy
 * Author: Pedro Farias
 * Created: 2026-05-09
 */

import { Context } from 'hono';
import { stream as honoStream } from 'hono/streaming';
import { v4 as uuidv4 } from 'uuid';
import { createKimiStream, updateSessionParent, getActiveSessionId } from '../services/kimi.ts';
import { updateCachedChatSessionId } from '../services/playwright.ts';
import { OpenAIRequest } from '../utils/types.ts';
import { StreamingToolParser } from '../tools/parser.ts';
import { devLog, hashText, snippet } from '../utils/logger.ts';

const STREAM_IDLE_TIMEOUT_MS = parseInt(process.env.KIMIPROXY_STREAM_IDLE_TIMEOUT_MS || '180000', 10);
const MAX_TOOL_CALLS_PER_RESPONSE = parseInt(process.env.KIMIPROXY_MAX_TOOL_CALLS_PER_RESPONSE || '8', 10);

// Parser dedicated for Kimi's Connect/gRPC-Web stream format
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
      const length = (this.buffer[1] << 24) | (this.buffer[2] << 16) | (this.buffer[3] << 8) | this.buffer[4];

      if (this.buffer.length < 5 + length) {
        break; // Chunk not fully loaded yet
      }

      const payload = this.buffer.slice(5, 5 + length);
      this.buffer = this.buffer.slice(5 + length);

      if (flags === 0x00) {
        const jsonStr = textDecoder.decode(payload);
        try {
          messages.push(JSON.parse(jsonStr));
        } catch (e) {
          console.error("Failed to parse Connect JSON:", e, jsonStr);
        }
      } else if (flags === 0x02) {
        console.log("[ConnectStreamParser] End of stream trailers.");
      }
    }

    return messages;
  }
}

const PAUSE_PATTERNS = [
  /maximum number of tool calls/i,
  /reached the maximum number of tool/i,
  /Type [‘'"]continue[’'"] to resume/i,
  /número máximo de chamadas de ferramenta/i,
  /Digite [‘'"]continue[’'"] para retomar/i,
  /limite máximo de chamadas/i
];

function isPausedMessage(text: string): boolean {
  return PAUSE_PATTERNS.some(pattern => pattern.test(text));
}

function cleanPauseMessage(text: string): string {
  let cleaned = text;
  const phrasesToRemove = [
    /This task paused because Kimi reached the maximum number of tool calls for a single message\.\s*Type [‘'"]continue[’'"] to resume the task\./gi,
    /Esta tarefa foi pausada porque o Kimi atingiu o número máximo de chamadas de ferramenta para uma única mensagem\.\s*Digite [‘'"]continue[’'"] para retomar a tarefa\./gi,
    /This task paused because Kimi reached the maximum number of tool calls for a single message\.\s*Type [‘'"]continue[’'"] to resume\./gi,
    /This task paused because Kimi reached.*/gi,
    /Esta tarefa foi pausada porque.*/gi
  ];

  for (const regex of phrasesToRemove) {
    cleaned = cleaned.replace(regex, '');
  }

  return cleaned.trim();
}

interface StreamConsumptionResult {
  textBuffer: string;
  reasoningBuffer: string;
  toolCallsOut: any[];
  assistantMessageId: string;
  uiSessionId: string;
}

async function readWithTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs = STREAM_IDLE_TIMEOUT_MS,
  context: Record<string, unknown> = {}
): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<ReadableStreamReadResult<Uint8Array>>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Stream idle timeout (${timeoutMs}ms)`)), timeoutMs);
  });
  try {
    return await Promise.race([reader.read(), timeout]);
  } catch (err: any) {
    if (String(err?.message || err).includes('Stream idle timeout')) {
      devLog('chat.stream_idle_timeout', { timeoutMs, ...context });
      try { await reader.cancel(err); } catch {}
      try { reader.releaseLock(); } catch {}
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function consumeKimiStream(
  stream: ReadableStream,
  toolParser: StreamingToolParser,
  initialUiSessionId: string,
  logContext: Record<string, unknown> = {}
): Promise<StreamConsumptionResult> {
  const reader = stream.getReader();
  const parser = new ConnectStreamParser();
  const toolCallsOut: any[] = [];
  let reasoningBuffer = '';
  let textBuffer = '';
  let assistantMessageId = '';
  let uiSessionId = initialUiSessionId;

  while (true) {
    const { done, value } = await readWithTimeout(reader, STREAM_IDLE_TIMEOUT_MS, {
      path: 'non_streaming',
      ...logContext,
    });
    if (done) break;

    const chunks = parser.feed(value);
    for (const msg of chunks) {
      if (msg.op === 'set' && msg.mask === 'chat.lastRequest' && msg.chat?.id) {
        uiSessionId = msg.chat.id;
        updateCachedChatSessionId(uiSessionId, null);
      }

      if (msg.op === 'set' && msg.mask === 'message' && msg.message) {
        if (msg.message.role === 'assistant' && msg.message.id) {
          assistantMessageId = msg.message.id;
          updateSessionParent(uiSessionId, assistantMessageId);
          updateCachedChatSessionId(uiSessionId, assistantMessageId);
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
          if (toolCallsOut.length >= MAX_TOOL_CALLS_PER_RESPONSE) {
            devLog('chat.tool_call.dropped_non_streaming', { name: tc.name, reason: 'max_tool_calls_per_response', max: MAX_TOOL_CALLS_PER_RESPONSE, ...logContext });
            continue;
          }
          toolCallsOut.push({
            id: tc.id,
            type: 'function',
            function: {
              name: tc.name,
              arguments: JSON.stringify(tc.arguments)
            }
          });
        }
      }
    }
  }

  const { text: remainingText, toolCalls: remainingToolCalls } = toolParser.flush();
  if (remainingText) {
    textBuffer += remainingText;
  }
  for (const tc of remainingToolCalls) {
    if (toolCallsOut.length >= MAX_TOOL_CALLS_PER_RESPONSE) {
      devLog('chat.tool_call.dropped_non_streaming', { name: tc.name, reason: 'max_tool_calls_per_response', max: MAX_TOOL_CALLS_PER_RESPONSE, ...logContext });
      continue;
    }
    toolCallsOut.push({
      id: tc.id,
      type: 'function',
      function: {
        name: tc.name,
        arguments: JSON.stringify(tc.arguments)
      }
    });
  }

  return {
    textBuffer,
    reasoningBuffer,
    toolCallsOut,
    assistantMessageId,
    uiSessionId
  };
}

export async function chatCompletions(c: Context) {
  try {
    const body: OpenAIRequest = await c.req.json();
    const isStream = body.stream ?? false;
    
    // Extract the prompt
    let prompt = '';
    const messages = body.messages || [];
    let systemPrompt = '';

    // --- Diff-prompt optimization ---
    // If we have an active Kimi session (server-side history), we can send only
    // the latest user/tool message instead of the full conversation.
    // Kimi already has the previous messages, system prompt, and tool definitions
    // stored in the persistent chat session.
    const bodyAny = body as any;
    const activeSession = getActiveSessionId();
    const hasToolHistory = messages.some((m: any) =>
      m.role === 'tool' || m.role === 'function' ||
      (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0)
    );
    const canUseDiffPrompt = activeSession && hasToolHistory && messages.length > 2;

    // Extract only the last user/tool content for diff mode
    let lastUserContent = '';
    let lastToolName = '';
    if (canUseDiffPrompt) {
      // Walk backwards to find the last meaningful user/tool input
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i];
        let contentStr = '';
        if (msg.content === null || msg.content === undefined) {
          contentStr = '';
        } else if (Array.isArray(msg.content)) {
          contentStr = msg.content.map((c: any) => c.text || JSON.stringify(c)).join('\n');
        } else if (typeof msg.content === 'object') {
          contentStr = JSON.stringify(msg.content);
        } else {
          contentStr = String(msg.content);
        }

        if (msg.role === 'tool' || msg.role === 'function') {
          lastToolName = msg.name || 'tool';
          lastUserContent = `User: Here are the results from the ${lastToolName} tool you called:\n${contentStr}\n\nNow answer the user's original question using these results.\n\n`;
          break;
        } else if (msg.role === 'user') {
          lastUserContent = `User: ${contentStr}\n\n`;
          break;
        }
      }
    }

    if (canUseDiffPrompt && lastUserContent) {
      // DIFF MODE: Send only tool names + the latest message.
      // Kimi already has the full system prompt, tool definitions, and conversation
      // history from the first message in this persistent session.
      const toolNames = (bodyAny.tools || []).map((t: any) => {
        const fn = t.function || t;
        return fn.name;
      });

      systemPrompt = `CONTINUE this conversation. You have these tools: ${toolNames.join(', ')}. ` +
        `Call them using [TOOL_CALL]{"name":"...","arguments":{...}}[/TOOL_CALL] when needed. ` +
        `Use the tool definitions from earlier in this conversation.\n\n`;

      const hasTerminalTool = toolNames.includes('terminal');
      const looksLikeLocalAction = /\b(run|execute|executar|rode|rodar|script|helper|auxiliar|upload|envie|enviar|send|download|baixar|odysee|terminal|shell|command|comando)\b/i.test(lastUserContent);
      if (hasTerminalTool && looksLikeLocalAction) {
        systemPrompt += 'The user request requires using the terminal tool. Use terminal now. Do not answer in text before calling terminal. A helper script name in quotes means discover/run it with terminal.\n\n';
      }
      prompt = lastUserContent;

      devLog('chat.diff_prompt', {
        mode: 'diff',
        activeSession: activeSession ? '[present]' : '[none]',
        promptChars: (systemPrompt + prompt).length,
        lastToolName: lastToolName || '[none]',
      });
    } else {
      // FULL MODE: First message in session — send everything.
      for (let i = 0; i < messages.length; i++) {
        const msg = messages[i];

        // --- content extraction (handle null gracefully) ---
        let contentStr = '';
        if (msg.content === null || msg.content === undefined) {
          contentStr = '';  // tool_calls-only messages have null content
        } else if (Array.isArray(msg.content)) {
          contentStr = msg.content.map((c: any) => c.text || JSON.stringify(c)).join('\n');
        } else if (typeof msg.content === 'object') {
          contentStr = JSON.stringify(msg.content);
        } else {
          contentStr = String(msg.content);
        }

        if (msg.role === 'system') {
          systemPrompt += contentStr + '\n\n';
        } else if (msg.role === 'user') {
          prompt += `User: ${contentStr}\n\n`;
        } else if (msg.role === 'assistant') {
          // Build assistant content: text (if any) + tool calls
          let assistantContent = contentStr;
          if ((msg as any).reasoning_content) {
            assistantContent = `<think mode="reasoning">\n${(msg as any).reasoning_content}\n</think mode="reasoning">\n${assistantContent}`;
          }
          if (msg.tool_calls && Array.isArray(msg.tool_calls)) {
             for (const tc of msg.tool_calls) {
                let args = tc.function?.arguments || '{}';
                if (typeof args !== 'string') args = JSON.stringify(args);
                assistantContent += `\n[TOOL_CALL]\n{"name": "${tc.function?.name}", "arguments": ${args}}\n[/TOOL_CALL]`;
             }
          }
          prompt += `Assistant: ${assistantContent.trim()}\n\n`;
        } else if (msg.role === 'tool' || msg.role === 'function') {
          // CRITICAL: Add a clear "User:" role marker so Kimi knows
          // this is the user providing tool results, not a continuation
          // of the assistant's tool call. Without this, Kimi interprets
          // tool results as part of the assistant turn and re-invokes tools.
          prompt += `User: Here are the results from the ${msg.name || 'tool'} tool you called:\n${contentStr}\n\nNow answer the user's original question using these results.\n\n`;
        }
      }

      // Inject tools instructions (FULL mode: complete tool definitions)
      // IMPORTANT: Prepend tools BEFORE system prompt so model sees tools FIRST
      let toolsBlock = '';
      if (bodyAny.tools && Array.isArray(bodyAny.tools) && bodyAny.tools.length > 0) {
        const formattedTools = bodyAny.tools.map((t: any) => {
          if (t.type === 'function') {
            return {
              name: t.function.name,
              description: t.function.description || '',
              parameters: t.function.parameters
            };
          }
          return t;
        });
        const toolsJson = JSON.stringify(formattedTools);
        
        toolsBlock = `# TOOLS AVAILABLE\nYou have access to the following tools:\n${toolsJson}\n\n# TOOL CALLING FORMAT (MANDATORY)\nTo use a tool, you MUST output a JSON object wrapped EXACTLY in these tags:\n[TOOL_CALL]\n{"name": "tool_name", "arguments": {"param_name": "value"}}\n[/TOOL_CALL]\n\nEXAMPLE OF MULTIPLE TOOL CALLS:\n[TOOL_CALL]\n{"name": "read_file", "arguments": {"path": "file1.txt"}}\n[/TOOL_CALL]\n[TOOL_CALL]\n{"name": "read_file", "arguments": {"path": "file2.txt"}}\n[/TOOL_CALL]\n\nCRITICAL RULES:\n1. ONLY use the tags above for tool calling. NEVER output raw JSON without tags.\n2. You can call multiple tools by outputting multiple [TOOL_CALL] blocks consecutively.\n3. Do NOT output any other text after your [TOOL_CALL] blocks. Wait for the user to provide the tool response.\n4. The JSON inside the tags MUST be valid and include ALL required braces and the "arguments" field.\n5. If you need to use a tool, do it IMMEDIATELY without preamble.\n6. When the user provides tool results back, formulate a direct answer using them. Do NOT call the same tool again.\n7. NEVER say you cannot access the internet, cannot browse, or are offline. You have browser tools - USE THEM.\n8. When asked about a URL or website, USE browser_navigate to visit it FIRST.\n9. NEVER claim that you checked, verified, found, did not find, uploaded, downloaded, ran, executed, inspected, or accessed anything unless that information came from an actual tool result in this conversation.\n10. If the user asks you to do a local/system action (run a script, use an existing helper, upload/send/download a file or video, inspect the environment, check paths, list files, execute commands), and a terminal/shell/command tool is available, you MUST call that tool first instead of describing, guessing, or asking where things are.\n11. For unclear helper-script names, use terminal to discover them (for example: search/list relevant scripts) rather than inventing environment facts.\n\n`;
        
        if (bodyAny.tool_choice && typeof bodyAny.tool_choice === 'object' && bodyAny.tool_choice.function) {
          const forcedTool = bodyAny.tool_choice.function.name;
          toolsBlock += `CRITICAL: You MUST call the tool "${forcedTool}" in this response.\n\n`;
        }

        const toolNames = formattedTools.map((t: any) => t.name);
        const hasTerminalTool = toolNames.includes('terminal');
        const looksLikeLocalAction = /\b(run|execute|executar|rode|rodar|script|helper|auxiliar|upload|envie|enviar|send|download|baixar|odysee|terminal|shell|command|comando)\b/i.test(prompt);
        if (hasTerminalTool && looksLikeLocalAction) {
          toolsBlock += 'The user request requires using the terminal tool. Use terminal now. Do not answer in text before calling terminal. A helper script name in quotes means discover/run it with terminal.\n\n';
          devLog('chat.tool_routing_hint', { tool: 'terminal', reason: 'local_action_request' });
        }
      }
      systemPrompt = toolsBlock + systemPrompt;
    }

    const finalPrompt = systemPrompt ? `${systemPrompt}\n${prompt}` : prompt;
    devLog('chat.request.received', {
      model: body.model,
      stream: isStream,
      mode: canUseDiffPrompt && lastUserContent ? 'diff' : 'full',
      messageCount: messages.length,
      roles: messages.map((m: any) => m.role),
      toolCount: Array.isArray(bodyAny.tools) ? bodyAny.tools.length : 0,
      promptChars: finalPrompt.length,
      promptHash: hashText(finalPrompt),
      promptSnippet: snippet(finalPrompt, 500),
    });

    const isThinkingModel = body.model.includes('thinking');
    const isNewSession = !messages.some(m => m.role === 'assistant');

    // Extrai reasoning_effort e context_length opcionais do request OpenAI.
    // Chegam como campos top-level (padrão) ou via metadata para clientes que
    // usam SDKs mais restritivos.
    const reqReasoningEffort: string | null =
      (typeof bodyAny.reasoning_effort === 'string' && bodyAny.reasoning_effort) ||
      (typeof bodyAny.metadata?.reasoning_effort === 'string' && bodyAny.metadata.reasoning_effort) ||
      null;
    const reqContextLength: string | null =
      (typeof bodyAny.context_length === 'string' && bodyAny.context_length) ||
      (typeof bodyAny.metadata?.context_length === 'string' && bodyAny.metadata.context_length) ||
      null;

    // Empty response retry logic
    let stream: ReadableStream;
    let uiSessionId = '';
    let retries = 3;
    while (retries > 0) {
      try {
        devLog('chat.upstream.attempt', { model: body.model, attempt: 4 - retries, retriesRemaining: retries - 1 });
        const result = await createKimiStream(
          finalPrompt, isThinkingModel, body.model,
          isNewSession ? null : undefined,
          reqReasoningEffort, reqContextLength
        );
        stream = result.stream;
        uiSessionId = result.uiSessionId;
        devLog('chat.upstream.connected', { model: body.model, uiSessionId: uiSessionId ? '[present]' : '' });
        break; // Success
      } catch (err: any) {
        retries--;
        devLog('chat.upstream.attempt_failed', { model: body.model, retriesLeft: retries, message: err?.message || String(err) });
        if (retries === 0) throw err;
        await new Promise(r => setTimeout(r, 1000));
      }
    }

    const completionId = 'chatcmpl-' + uuidv4();

    // 1. Non-streaming completions
    if (!isStream) {
      const toolParser = new StreamingToolParser();
      let reasoningBuffer = '';
      let textBuffer = '';
      const toolCallsOut: any[] = [];
      let currentStream = stream!;
      let currentUiSessionId = uiSessionId;
      
      let autoContinueTurns = 0;
      const MAX_AUTO_CONTINUE_TURNS = 5;

      while (autoContinueTurns < MAX_AUTO_CONTINUE_TURNS) {
        const res = await consumeKimiStream(currentStream, toolParser, currentUiSessionId, {
          model: body.model,
          completionId,
          autoContinueTurns,
        });
        textBuffer += res.textBuffer;
        reasoningBuffer += res.reasoningBuffer;
        toolCallsOut.push(...res.toolCallsOut);
        currentUiSessionId = res.uiSessionId;
        
        if (isPausedMessage(res.textBuffer)) {
          // Clean the pause message from the buffer
          textBuffer = cleanPauseMessage(textBuffer);
          
          console.log(`[AutoContinue] Pause detected in non-streaming response. Auto-continuing turn ${autoContinueTurns + 1}...`);
          
          // Request "continue"
          let retries = 3;
          let nextStream: ReadableStream | null = null;
          while (retries > 0) {
            try {
              const result = await createKimiStream('continue', isThinkingModel, body.model, undefined, reqReasoningEffort, reqContextLength);
              nextStream = result.stream;
              currentUiSessionId = result.uiSessionId;
              break;
            } catch (err: any) {
              retries--;
              if (retries === 0) throw err;
              await new Promise(r => setTimeout(r, 1000));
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

      const usage = {
        prompt_tokens: Math.ceil(finalPrompt.length / 3.5),
        completion_tokens: Math.ceil((reasoningBuffer.length + textBuffer.length) / 3.5),
        total_tokens: Math.ceil((finalPrompt.length + reasoningBuffer.length + textBuffer.length) / 3.5),
      };

      const message: any = { role: 'assistant', content: toolCallsOut.length ? null : textBuffer };
      if (reasoningBuffer) message.reasoning_content = reasoningBuffer;
      if (toolCallsOut.length) toolCallsOut.forEach((tc, idx) => tc.index = idx);
      if (toolCallsOut.length) message.tool_calls = toolCallsOut;

      devLog('chat.response.complete', {
        model: body.model,
        stream: false,
        contentChars: textBuffer.length,
        reasoningChars: reasoningBuffer.length,
        toolCalls: toolCallsOut.length,
        finishReason: toolCallsOut.length ? 'tool_calls' : 'stop',
      });

      return c.json({
        id: completionId,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: body.model,
        choices: [{
          index: 0,
          message,
          logprobs: null,
          finish_reason: toolCallsOut.length ? 'tool_calls' : 'stop'
        }],
        usage
      });
    }

    // 2. Streaming completions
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
        finish_reason: finishReason
      });

      // Send initial chunk
      await writeEvent({
        id: completionId,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: body.model,
        choices: [makeChoice({ role: 'assistant', content: '' })]
      });

      let currentStream = stream;
      let currentUiSessionId = uiSessionId;
      let autoContinueTurns = 0;
      const MAX_AUTO_CONTINUE_TURNS = 5;

      let reasoningBuffer = '';
      let textBuffer = '';
      let assistantMessageId = '';
      let textStreamBuffer = '';
      const BUFFER_WINDOW = 200; // Hold back 200 chars to cover the pause message length
      let totalToolCallsEmitted = 0;
      let lastToolParserEmittedCount = 0;

      while (autoContinueTurns < MAX_AUTO_CONTINUE_TURNS) {
        const reader = currentStream.getReader();
        const parser = new ConnectStreamParser();
        const toolParser = new StreamingToolParser();
        let currentTurnHasPause = false;
        let streamedToolCallsThisTurn = 0;

        while (true) {
          const { done, value } = await readWithTimeout(reader, STREAM_IDLE_TIMEOUT_MS, {
            path: 'streaming',
            completionId,
            autoContinueTurns,
          });
          if (done) break;

          const chunks = parser.feed(value);
          for (const msg of chunks) {
            // Extract session chat ID if returned
            if (msg.op === 'set' && msg.mask === 'chat.lastRequest' && msg.chat?.id) {
              currentUiSessionId = msg.chat.id;
              updateCachedChatSessionId(currentUiSessionId, null);
            }

            // Track assistant message ID to update session parent
            if (msg.op === 'set' && msg.mask === 'message' && msg.message) {
              if (msg.message.role === 'assistant' && msg.message.id) {
                assistantMessageId = msg.message.id;
                updateSessionParent(currentUiSessionId, assistantMessageId);
                updateCachedChatSessionId(currentUiSessionId, assistantMessageId);
              }
            }

            // Extract and stream thinking block content
            if (msg.block?.think?.content) {
              const delta = msg.block.think.content;
              reasoningBuffer += delta;
              await writeEvent({
                id: completionId,
                object: 'chat.completion.chunk',
                created: Math.floor(Date.now() / 1000),
                model: body.model,
                choices: [makeChoice({ reasoning_content: delta })]
              });
            }

            // Extract and stream main answer content
            if (msg.block?.text?.content) {
              const delta = msg.block.text.content;
              const { text, toolCalls } = toolParser.feed(delta);

              if (text) {
                textStreamBuffer += text;
                // Emit everything beyond the buffer window
                if (textStreamBuffer.length > BUFFER_WINDOW) {
                  const toEmit = textStreamBuffer.substring(0, textStreamBuffer.length - BUFFER_WINDOW);
                  textStreamBuffer = textStreamBuffer.substring(textStreamBuffer.length - BUFFER_WINDOW);
                  textBuffer += toEmit;
                  await writeEvent({
                    id: completionId,
                    object: 'chat.completion.chunk',
                    created: Math.floor(Date.now() / 1000),
                    model: body.model,
                    choices: [makeChoice({ content: toEmit })]
                  });
                }
              }

              for (const tc of toolCalls) {
                if (totalToolCallsEmitted + streamedToolCallsThisTurn >= MAX_TOOL_CALLS_PER_RESPONSE) {
                  devLog('chat.tool_call.dropped_streaming', { name: tc.name, reason: 'max_tool_calls_per_response', max: MAX_TOOL_CALLS_PER_RESPONSE, completionId });
                  continue;
                }
                const toolIndex = totalToolCallsEmitted + streamedToolCallsThisTurn;
                streamedToolCallsThisTurn++;
                await writeEvent({
                  id: completionId,
                  object: 'chat.completion.chunk',
                  created: Math.floor(Date.now() / 1000),
                  model: body.model,
                  choices: [makeChoice({
                    tool_calls: [{
                      index: toolIndex,
                      id: tc.id,
                      type: 'function',
                      function: {
                        name: tc.name,
                        arguments: JSON.stringify(tc.arguments)
                      }
                    }]
                  })]
                });
              }
            }
          }
        }

        // Flush remaining tool call content
        const { text: remainingText, toolCalls: remainingToolCalls } = toolParser.flush();
        if (remainingText) {
          textStreamBuffer += remainingText;
        }
        for (const tc of remainingToolCalls) {
          if (totalToolCallsEmitted + streamedToolCallsThisTurn >= MAX_TOOL_CALLS_PER_RESPONSE) {
            devLog('chat.tool_call.dropped_streaming', { name: tc.name, reason: 'max_tool_calls_per_response', max: MAX_TOOL_CALLS_PER_RESPONSE, completionId });
            continue;
          }
          const toolIndex = totalToolCallsEmitted + streamedToolCallsThisTurn;
          streamedToolCallsThisTurn++;
          await writeEvent({
            id: completionId,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: body.model,
            choices: [makeChoice({
              tool_calls: [{
                index: toolIndex,
                id: tc.id,
                type: 'function',
                function: {
                  name: tc.name,
                  arguments: JSON.stringify(tc.arguments)
                }
              }]
            })]
          });
        }

        lastToolParserEmittedCount = streamedToolCallsThisTurn;

        // Check if currentTurn has the pause message
        if (isPausedMessage(textStreamBuffer)) {
          currentTurnHasPause = true;
          // Clean the pause message from the buffer
          textStreamBuffer = cleanPauseMessage(textStreamBuffer);
        }

        if (currentTurnHasPause) {
          console.log(`[AutoContinue] Pause detected in streaming response. Auto-continuing turn ${autoContinueTurns + 1}...`);
          
          totalToolCallsEmitted += lastToolParserEmittedCount;
          
          // Request "continue"
          let retries = 3;
          let nextStream: ReadableStream | null = null;
          while (retries > 0) {
            try {
              const result = await createKimiStream('continue', isThinkingModel, body.model, undefined, reqReasoningEffort, reqContextLength);
              nextStream = result.stream;
              currentUiSessionId = result.uiSessionId;
              break;
            } catch (err: any) {
              retries--;
              if (retries === 0) throw err;
              await new Promise(r => setTimeout(r, 1000));
            }
          }

          if (nextStream) {
            currentStream = nextStream;
            autoContinueTurns++;
            continue;
          }
        }

        // If we reach here, it means we don't have a pause (or continue failed).
        // Emit any remaining buffered text and exit the loop.
        if (textStreamBuffer) {
          textBuffer += textStreamBuffer;
          await writeEvent({
            id: completionId,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: body.model,
            choices: [makeChoice({ content: textStreamBuffer })]
          });
          textStreamBuffer = '';
        }
        totalToolCallsEmitted += lastToolParserEmittedCount;
        break;
      }

      const usage = {
        prompt_tokens: Math.ceil(finalPrompt.length / 3.5),
        completion_tokens: Math.ceil((reasoningBuffer.length + textBuffer.length) / 3.5),
        total_tokens: Math.ceil((finalPrompt.length + reasoningBuffer.length + textBuffer.length) / 3.5),
      };

      const finalFinishReason = totalToolCallsEmitted > 0 ? 'tool_calls' : 'stop';
      devLog('chat.response.complete', {
        model: body.model,
        stream: true,
        contentChars: textBuffer.length,
        reasoningChars: reasoningBuffer.length,
        toolCalls: totalToolCallsEmitted,
        finishReason: finalFinishReason,
      });

      // Send final finish reason and usage
      await writeEvent({
        id: completionId,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: body.model,
        choices: [makeChoice({}, finalFinishReason)],
        usage: usage
      });
      await streamWriter.write('data: [DONE]\n\n');
    });

  } catch (err: any) {
    devLog('chat.request.exception', { message: err?.message || String(err), stack: err?.stack });
    console.error('Error in chatCompletions:', err);
    return c.json({ error: { message: err.message } }, 500);
  }
}
