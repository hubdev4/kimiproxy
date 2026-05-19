import test from 'node:test';
import assert from 'node:assert';

process.env.TEST_MOCK_PLAYWRIGHT = 'true';
// Ensure API_KEY is empty by default for existing tests
process.env.API_KEY = '';

import { app } from '../index.ts';
import { initPlaywright, closePlaywright } from '../services/playwright.ts';
import { encodeConnectRequest } from '../services/kimi.ts';

test('Health check endpoint returns status ok', async () => {
  const req = new Request('http://localhost/health');
  const res = await app.fetch(req);
  
  assert.strictEqual(res.status, 200);
  
  const body = await res.json();
  assert.strictEqual(body.status, 'ok');
  assert.strictEqual(body.name, 'kimiproxy');
  assert.strictEqual(typeof body.version, 'string');
  assert.strictEqual(typeof body.startedAt, 'string');
  assert.strictEqual(typeof body.pid, 'number');
  assert.strictEqual(typeof body.cwd, 'string');
  assert.ok(body.git);
  assert.strictEqual(typeof body.git.dirty, 'boolean');
});

test('Models endpoint returns k2d6 and fallback models', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: any) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.includes('/GetAvailableModels')) {
      return new Response(JSON.stringify({ availableModels: [{ key: 'k2d6' }] }), { status: 200 });
    }
    return originalFetch(input);
  };

  try {
    const req = new Request('http://localhost/v1/models');
    const res = await app.fetch(req);
    
    assert.strictEqual(res.status, 200);
    
    const body = await res.json();
    assert.strictEqual(body.object, 'list');
    assert.ok(Array.isArray(body.data));
    assert.ok(body.data.some((m: any) => m.id === 'k2d6'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Chat Completions endpoint with k2d6 (thinking enabled)', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: any) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.includes('/GetAvailableModels')) {
      return new Response(JSON.stringify({ availableModels: [{ key: 'k2d6' }] }), { status: 200 });
    }
    if (url.includes('/Chat')) {
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(encodeConnectRequest({
            op: 'set',
            mask: 'block.think',
            block: { think: { content: 'Thinking...' } }
          }));
          c.enqueue(encodeConnectRequest({
            op: 'set',
            mask: 'block.text',
            block: { text: { content: 'Hello' } }
          }));
          c.close();
        }
      });
      return new Response(stream, { status: 200 });
    }
    return originalFetch(input);
  };

  // Initialize playwright for this test
  await initPlaywright(false);

  try {
    const payload = {
      model: 'k2d6-thinking',
      messages: [{ role: 'user', content: 'What is 99 * 182? Please think step by step.' }],
      stream: true
    };

    const req = new Request('http://localhost/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const res = await app.fetch(req);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers.get('Content-Type'), 'text/event-stream');

    const reader = res.body?.getReader();
    assert.ok(reader, 'Response should have a readable body');

    const decoder = new TextDecoder();
    let hasReasoning = false;
    let hasContent = false;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      const chunk = decoder.decode(value);
      const lines = chunk.split('\n');
      
      for (const line of lines) {
        if (line.trim() === 'data: [DONE]') {
          break;
        }
        if (line.startsWith('data: ')) {
          try {
            const dataStr = line.slice(6);
            if (dataStr !== '[DONE]') {
              const data = JSON.parse(dataStr);
              
              if (data.choices && data.choices[0] && data.choices[0].delta) {
                const delta = data.choices[0].delta;
                if (delta.content) {
                  hasContent = true;
                }
                if (delta.reasoning_content) {
                  hasReasoning = true;
                }
              }
            }
          } catch (err) {
            // Ignore parsing error
          }
        }
      }
    }

    assert.ok(hasReasoning, 'Should have received streamed chunks with reasoning_content (Thinking enabled)');
    assert.ok(hasContent, 'Should have received streamed chunks with content');
  } finally {
    globalThis.fetch = originalFetch;
    await closePlaywright();
  }
});

test('Chat Completions returns a JSON chat.completion object for non-streaming requests', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: any) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.includes('/Chat')) {
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(encodeConnectRequest({
            op: 'set',
            mask: 'block.text',
            block: { text: { content: 'Hello' } }
          }));
          c.close();
        }
      });
      return new Response(stream, { status: 200 });
    }
    return originalFetch(input);
  };

  await initPlaywright(false);

  try {
    const req = new Request('http://localhost/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'k2d6',
        messages: [{ role: 'user', content: 'hello' }],
        stream: false
      })
    });

    const res = await app.fetch(req);
    assert.strictEqual(res.status, 200);

    const body = await res.json();
    assert.strictEqual(body.object, 'chat.completion');
    assert.strictEqual(body.choices[0].message.role, 'assistant');
    assert.strictEqual(body.choices[0].message.content, 'Hello');
  } finally {
    globalThis.fetch = originalFetch;
    await closePlaywright();
  }
});

test('API Key protection', async () => {
  const originalApiKey = process.env.API_KEY;
  process.env.API_KEY = 'test-api-key';

  try {
    // 1. Test request without API Key
    const req1 = new Request('http://localhost/v1/models');
    const res1 = await app.fetch(req1);
    assert.strictEqual(res1.status, 401, 'Should return 401 Unauthorized without API Key');

    // 2. Test request with wrong API Key
    const req2 = new Request('http://localhost/v1/models', {
      headers: { 'Authorization': 'Bearer wrong-key' }
    });
    const res2 = await app.fetch(req2);
    assert.strictEqual(res2.status, 401, 'Should return 401 Unauthorized with wrong API Key');

    // 3. Test request with correct API Key
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({ availableModels: [] }), { status: 200 });

    try {
      const req3 = new Request('http://localhost/v1/models', {
        headers: { 'Authorization': 'Bearer test-api-key' }
      });
      const res3 = await app.fetch(req3);
      assert.strictEqual(res3.status, 200, 'Should return 200 OK with correct API Key');
    } finally {
      globalThis.fetch = originalFetch;
    }
  } finally {
    process.env.API_KEY = originalApiKey;
  }
});

test('Chat Completions endpoint - Non-streaming (stream: false)', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: any) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.includes('/GetAvailableModels')) {
      return new Response(JSON.stringify({ availableModels: [{ key: 'k2d6' }] }), { status: 200 });
    }
    if (url.includes('/Chat')) {
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(encodeConnectRequest({
            op: 'set',
            mask: 'block.think',
            block: { think: { content: 'Thinking non-stream...' } }
          }));
          c.enqueue(encodeConnectRequest({
            op: 'set',
            mask: 'block.text',
            block: { text: { content: 'Hello non-stream' } }
          }));
          c.close();
        }
      });
      return new Response(stream, { status: 200 });
    }
    return originalFetch(input);
  };

  // Initialize playwright for this test
  await initPlaywright(false);

  try {
    const payload = {
      model: 'k2d6',
      messages: [{ role: 'user', content: 'Hello' }],
      stream: false
    };

    const req = new Request('http://localhost/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const res = await app.fetch(req);
    assert.strictEqual(res.status, 200);
    assert.ok(res.headers.get('Content-Type')?.includes('application/json'));

    const body = await res.json();
    assert.strictEqual(body.object, 'chat.completion');
    assert.strictEqual(body.model, 'k2d6');
    assert.ok(body.choices);
    assert.strictEqual(body.choices.length, 1);
    
    const choice = body.choices[0];
    assert.strictEqual(choice.message.role, 'assistant');
    assert.strictEqual(choice.message.content, 'Hello non-stream');
    assert.strictEqual(choice.message.reasoning_content, 'Thinking non-stream...');
    assert.strictEqual(choice.finish_reason, 'stop');
    
    assert.ok(body.usage);
    assert.ok(body.usage.prompt_tokens > 0);
    assert.ok(body.usage.completion_tokens >= 0);
  } finally {
    globalThis.fetch = originalFetch;
    await closePlaywright();
  }
});


test('Chat Completions caps tool calls in non-streaming responses', async () => {
  const originalFetch = globalThis.fetch;
  const originalLimit = process.env.KIMIPROXY_MAX_TOOL_CALLS_PER_RESPONSE;
  process.env.KIMIPROXY_MAX_TOOL_CALLS_PER_RESPONSE = '3';

  const toolBlocks = Array.from({ length: 5 }, (_, i) =>
    `<tool_call>{"name":"tool_${i}","arguments":{"i":${i}}}</tool_call>`
  ).join('');

  globalThis.fetch = async (input: any) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.includes('/Chat')) {
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(encodeConnectRequest({ op: 'set', mask: 'chat.lastRequest', chat: { id: 'cap-chat' } }));
          c.enqueue(encodeConnectRequest({ op: 'set', mask: 'message', message: { role: 'assistant', id: 'cap-msg' } }));
          c.enqueue(encodeConnectRequest({ op: 'set', mask: 'block.text', block: { text: { content: toolBlocks } } }));
          c.close();
        }
      });
      return new Response(stream, { status: 200 });
    }
    return originalFetch(input);
  };

  await initPlaywright(false);
  try {
    const res = await app.fetch(new Request('http://localhost/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'k2d6',
        messages: [{ role: 'user', content: 'cap non-streaming tool calls' }],
        stream: false
      })
    }));

    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.choices[0].finish_reason, 'tool_calls');
    assert.strictEqual(body.choices[0].message.tool_calls.length, 3);
    assert.deepStrictEqual(
      body.choices[0].message.tool_calls.map((tc: any) => tc.function.name),
      ['tool_0', 'tool_1', 'tool_2']
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (originalLimit === undefined) delete process.env.KIMIPROXY_MAX_TOOL_CALLS_PER_RESPONSE;
    else process.env.KIMIPROXY_MAX_TOOL_CALLS_PER_RESPONSE = originalLimit;
    await closePlaywright();
  }
});

test('Chat Completions loop guard stops after consecutive tool-only responses', async () => {
  const originalFetch = globalThis.fetch;
  const originalToolOnlyLimit = process.env.KIMIPROXY_MAX_CONSECUTIVE_TOOL_ONLY_RESPONSES;
  process.env.KIMIPROXY_MAX_CONSECUTIVE_TOOL_ONLY_RESPONSES = '2';
  let chatFetches = 0;

  globalThis.fetch = async (input: any) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.includes('/Chat')) {
      chatFetches++;
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(encodeConnectRequest({ op: 'set', mask: 'chat.lastRequest', chat: { id: 'guard-chat' } }));
          c.enqueue(encodeConnectRequest({ op: 'set', mask: 'message', message: { role: 'assistant', id: `guard-msg-${chatFetches}` } }));
          c.enqueue(encodeConnectRequest({ op: 'set', mask: 'block.text', block: { text: { content: '<tool_call>{"name":"repeat_tool","arguments":{}}</tool_call>' } } }));
          c.close();
        }
      });
      return new Response(stream, { status: 200 });
    }
    return originalFetch(input);
  };

  await initPlaywright(false);
  try {
    const firstUser = { role: 'user', content: 'loop guard same conversation seed' };
    const assistantToolCall = {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'repeat_tool', arguments: '{}' } }]
    };
    const toolResult = { role: 'tool', tool_call_id: 'call_1', name: 'repeat_tool', content: '{}' };

    async function post(messages: any[]) {
      return app.fetch(new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'k2d6', messages, stream: false })
      }));
    }

    const res1 = await post([firstUser]);
    assert.strictEqual(res1.status, 200);
    assert.strictEqual((await res1.json()).choices[0].finish_reason, 'tool_calls');

    const res2 = await post([firstUser, assistantToolCall, toolResult]);
    assert.strictEqual(res2.status, 200);
    assert.strictEqual((await res2.json()).choices[0].finish_reason, 'tool_calls');

    const res3 = await post([firstUser, assistantToolCall, toolResult, assistantToolCall, toolResult]);
    assert.strictEqual(res3.status, 200);
    const body3 = await res3.json();
    assert.strictEqual(body3.choices[0].finish_reason, 'stop');
    assert.match(body3.choices[0].message.content, /loop guard stopped/i);
    assert.strictEqual(chatFetches, 2, 'preflight guard should block before a third upstream request');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToolOnlyLimit === undefined) delete process.env.KIMIPROXY_MAX_CONSECUTIVE_TOOL_ONLY_RESPONSES;
    else process.env.KIMIPROXY_MAX_CONSECUTIVE_TOOL_ONLY_RESPONSES = originalToolOnlyLimit;
    await closePlaywright();
  }
});
