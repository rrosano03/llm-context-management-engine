import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConfigError, loadConfig } from '../src/config';

const base = { provider: 'mock' as const, dbPath: ':memory:' };

describe('validação cruzada da configuração (C-30/R3-04)', () => {
  it('os padrões são válidos e o alvo de compressão padrão é metade do gatilho', () => {
    const config = loadConfig({}, base);
    assert.equal(config.compressTargetTokens, Math.floor(config.compressThresholdTokens / 2));
  });

  const invalid: [string, Record<string, number>, RegExp][] = [
    ['reserva maior que a janela', { maxContextTokens: 1000, responseReserveTokens: 1000 }, /RESPONSE_RESERVE_TOKENS precisa ser menor que MAX_CONTEXT_TOKENS/],
    ['gatilho acima do orçamento de entrada', { responseReserveTokens: 1700, compressThresholdTokens: 2400 }, /COMPRESS_THRESHOLD_TOKENS precisa ser menor que MAX_CONTEXT_TOKENS - RESPONSE_RESERVE_TOKENS/],
    ['alvo não menor que o gatilho', { compressTargetTokens: 2500 }, /COMPRESS_TARGET_TOKENS precisa ser menor que COMPRESS_THRESHOLD_TOKENS/],
    ['resumo máximo não menor que o alvo', { summaryMaxTokens: 600, compressTargetTokens: 600 }, /SUMMARY_MAX_TOKENS precisa ser menor que COMPRESS_TARGET_TOKENS/],
    ['saída máxima acima da reserva', { maxOutputTokens: 600 }, /MAX_OUTPUT_TOKENS não pode passar de RESPONSE_RESERVE_TOKENS/],
    ['sumarização não cabe na janela (N4)', { maxContextTokens: 600, responseReserveTokens: 100, compressThresholdTokens: 400, summaryMaxTokens: 150 }, /A janela não comporta a sumarização/],
  ];
  for (const [name, overrides, message] of invalid) {
    it(`recusa: ${name}`, () => {
      assert.throws(() => loadConfig({}, { ...base, ...overrides }), (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.match(error.message, message);
        return true;
      });
    });
  }

  it('valida variáveis de ambiente com zod (tipo e mínimo)', () => {
    assert.throws(() => loadConfig({ MAX_CONTEXT_TOKENS: 'muito' }), ConfigError);
    assert.throws(() => loadConfig({ MAX_CONTEXT_TOKENS: '100' }), ConfigError);
  });
});

describe('.env.example (regressão M3)', () => {
  it('copiar o .env.example sem alterar produz uma configuração válida (valores vazios = não definidos)', async () => {
    const { readFileSync } = await import('node:fs');
    const env: Record<string, string> = {};
    for (const line of readFileSync(new URL('../.env.example', import.meta.url), 'utf8').split('\n')) {
      const match = line.match(/^([A-Z_]+)=(.*)$/);
      if (match) env[match[1]] = match[2];
    }
    assert.ok('COMPRESS_TARGET_TOKENS' in env && env.COMPRESS_TARGET_TOKENS === '');
    const config = loadConfig(env);
    assert.equal(config.compressTargetTokens, Math.floor(config.compressThresholdTokens / 2));
    assert.equal(config.maxOutputTokens, undefined);
    assert.equal(config.maxContextTokens, 4096);
  });

  it('valores vazios em campos com padrão usam o padrão', () => {
    assert.equal(loadConfig({ MAX_CONTEXT_TOKENS: '', SUMMARY_MAX_TOKENS: ' ' }).maxContextTokens, 4096);
  });
});
