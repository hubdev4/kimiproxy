import test from 'node:test';
import assert from 'node:assert';

import {
  getModelScenario,
  fetchKimiModels,
  normalizeReasoningEffort,
  normalizeContextLength,
} from '../services/kimi.ts';

// --- getModelScenario: lineup atual ---

test('getModelScenario: k2d6 mapeia para SCENARIO_K2D5 sem thinking', () => {
  const m = getModelScenario('k2d6');
  assert.strictEqual(m.scenario, 'SCENARIO_K2D5');
  assert.strictEqual(m.defaultReasoningEffort, 'REASONING_EFFORT_NONE');
  assert.deepStrictEqual(m.reasoningEffortOptions, ['REASONING_EFFORT_NONE', 'REASONING_EFFORT_LOW']);
  assert.strictEqual(m.kimiPlusId, undefined);
  assert.strictEqual(m.agentMode, undefined);
});

test('getModelScenario: k3 mapeia para SCENARIO_OK_COMPUTER com agentMode TYPE_NORMAL', () => {
  const m = getModelScenario('k3');
  assert.strictEqual(m.scenario, 'SCENARIO_OK_COMPUTER');
  assert.strictEqual(m.kimiPlusId, 'ok-computer');
  assert.strictEqual(m.agentMode, 'TYPE_NORMAL');
  assert.strictEqual(m.defaultReasoningEffort, 'REASONING_EFFORT_HIGH');
  assert.ok(m.reasoningEffortOptions.includes('REASONING_EFFORT_MAX'));
  assert.ok(m.contextLengthOptions.includes('CONTEXT_LENGTH_XL'));
});

test('getModelScenario: k3-agent-ultra mapeia para SCENARIO_OK_COMPUTER com agentMode TYPE_ULTRA', () => {
  const m = getModelScenario('k3-agent-ultra');
  assert.strictEqual(m.scenario, 'SCENARIO_OK_COMPUTER');
  assert.strictEqual(m.kimiPlusId, 'ok-computer');
  assert.strictEqual(m.agentMode, 'TYPE_ULTRA');
});

// --- getModelScenario: aliases legacy ---

test('getModelScenario: k2d6-thinking legacy alias mantém thinking=true', () => {
  const m = getModelScenario('k2d6-thinking');
  assert.strictEqual(m.scenario, 'SCENARIO_K2D5');
  assert.strictEqual(m.thinking, true);
  assert.strictEqual(m.legacy, true);
});

test('getModelScenario: alias silencioso k2d6-agent resolve como k3 (back-compat)', () => {
  const aliasResult = getModelScenario('k2d6-agent');
  const canonicalResult = getModelScenario('k3');
  assert.strictEqual(aliasResult.scenario, canonicalResult.scenario);
  assert.strictEqual(aliasResult.kimiPlusId, canonicalResult.kimiPlusId);
  assert.strictEqual(aliasResult.agentMode, canonicalResult.agentMode);
});

test('getModelScenario: alias silencioso k2d6-agent-ultra resolve como k3-agent-ultra', () => {
  const aliasResult = getModelScenario('k2d6-agent-ultra');
  const canonicalResult = getModelScenario('k3-agent-ultra');
  assert.strictEqual(aliasResult.scenario, canonicalResult.scenario);
  assert.strictEqual(aliasResult.agentMode, canonicalResult.agentMode);
});

test('getModelScenario: sufixo -no-thinking é removido', () => {
  const m = getModelScenario('k3-no-thinking');
  assert.strictEqual(m.scenario, 'SCENARIO_OK_COMPUTER');
  assert.strictEqual(m.kimiPlusId, 'ok-computer');
});

test('getModelScenario: ID desconhecido cai no fallback K2.6', () => {
  const m = getModelScenario('qualquer-coisa');
  assert.strictEqual(m.scenario, 'SCENARIO_K2D5');
});

// --- fetchKimiModels ---

test('fetchKimiModels: anuncia k3 e k3-agent-ultra', async () => {
  const models = await fetchKimiModels();
  const ids = models.map((m: any) => m.id);
  assert.ok(ids.includes('k3'), 'k3 deve aparecer na lista');
  assert.ok(ids.includes('k3-agent-ultra'), 'k3-agent-ultra deve aparecer');
  assert.ok(ids.includes('k2d6'), 'k2d6 ainda presente');
});

test('fetchKimiModels: não lista aliases redundantes k2d6-agent*', async () => {
  const models = await fetchKimiModels();
  const ids = models.map((m: any) => m.id);
  // k2d6-agent e k2d6-agent-ultra foram removidos do catálogo (redundantes de k3)
  assert.ok(!ids.includes('k2d6-agent'), 'k2d6-agent nao deve aparecer (redundante)');
  assert.ok(!ids.includes('k2d6-agent-ultra'), 'k2d6-agent-ultra nao deve aparecer');
  // k2d6-thinking continua (alias util: ativa reasoning no K2.6 free)
  assert.ok(ids.includes('k2d6-thinking'), 'k2d6-thinking continua presente');
});

test('fetchKimiModels: modelos legacy marcados com legacy=true', async () => {
  const models = await fetchKimiModels();
  const byId = Object.fromEntries(models.map((m: any) => [m.id, m]));
  assert.strictEqual(byId['k2d6-thinking'].legacy, true);
  assert.strictEqual(byId['k3'].legacy, false);
  assert.strictEqual(byId['k2d6'].legacy, false);
});

test('fetchKimiModels: cada modelo expõe reasoning_effort_options e context_length_options', async () => {
  const models = await fetchKimiModels();
  for (const m of models) {
    assert.ok(Array.isArray(m.reasoning_effort_options) && m.reasoning_effort_options.length > 0,
      `${m.id} deve ter reasoning_effort_options`);
    assert.ok(Array.isArray(m.context_length_options) && m.context_length_options.length > 0,
      `${m.id} deve ter context_length_options`);
  }
});

// --- normalizeReasoningEffort ---

test('normalizeReasoningEffort: aceita enum bruto do kimi', () => {
  assert.strictEqual(normalizeReasoningEffort('REASONING_EFFORT_HIGH'), 'REASONING_EFFORT_HIGH');
  assert.strictEqual(normalizeReasoningEffort('REASONING_EFFORT_MAX'), 'REASONING_EFFORT_MAX');
});

test('normalizeReasoningEffort: mapeia valores OpenAI', () => {
  assert.strictEqual(normalizeReasoningEffort('low'), 'REASONING_EFFORT_LOW');
  assert.strictEqual(normalizeReasoningEffort('medium'), 'REASONING_EFFORT_HIGH');
  assert.strictEqual(normalizeReasoningEffort('high'), 'REASONING_EFFORT_HIGH');
});

test('normalizeReasoningEffort: fallback prefixa com REASONING_EFFORT_', () => {
  assert.strictEqual(normalizeReasoningEffort('weird'), 'REASONING_EFFORT_WEIRD');
});

// --- normalizeContextLength ---

test('normalizeContextLength: aceita enum bruto', () => {
  assert.strictEqual(normalizeContextLength('CONTEXT_LENGTH_L'), 'CONTEXT_LENGTH_L');
  assert.strictEqual(normalizeContextLength('CONTEXT_LENGTH_XL'), 'CONTEXT_LENGTH_XL');
});

test('normalizeContextLength: mapeia aliases curtos', () => {
  assert.strictEqual(normalizeContextLength('L'), 'CONTEXT_LENGTH_L');
  assert.strictEqual(normalizeContextLength('XL'), 'CONTEXT_LENGTH_XL');
  assert.strictEqual(normalizeContextLength('standard'), 'CONTEXT_LENGTH_L');
  assert.strictEqual(normalizeContextLength('extra_long'), 'CONTEXT_LENGTH_XL');
  assert.strictEqual(normalizeContextLength('1m'), 'CONTEXT_LENGTH_XL');
});
