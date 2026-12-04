import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ValidationError, parseProfile, parseSessionId, parseStrategy, sanitize, validateInput, validateOutput } from '../src/validation/validators';

describe('validateInput', () => {
  it('aceita mensagem comum', () => {
    assert.deepEqual(validateInput('Como funciona o sliding window?'), { isValid: true, errors: [] });
  });

  it('rejeita vazio, termos bloqueados e excesso de tamanho', () => {
    assert.equal(validateInput('   ').isValid, false);
    assert.equal(validateInput('meu PIX é esse').isValid, false);
    assert.equal(validateInput('número do cartão de crédito').isValid, false);
    assert.equal(validateInput('a'.repeat(11), undefined, 10).isValid, false);
  });

  it('não confunde termo bloqueado com parte de outra palavra', () => {
    assert.equal(validateInput('o pixel da tela queimou').isValid, true);
  });

  it('casa termos bloqueados sem acento, com acento decomposto e no plural', () => {
    assert.equal(validateInput('meu cartao de credito').isValid, false);
    assert.equal(validateInput('meu carta\u0303o de cre\u0301dito').isValid, false);
    assert.equal(validateInput('anotei as senhas').isValid, false);
  });

  it('acumula todos os erros encontrados', () => {
    const result = validateInput(`senha ${'a'.repeat(20)}`, undefined, 10);
    assert.equal(result.errors.length, 2);
  });
});

describe('validateOutput', () => {
  it('aceita resposta comum e rejeita vazia ou que viola a política de saída', () => {
    assert.equal(validateOutput('Sliding window mantém as últimas mensagens.').isValid, true);
    assert.equal(validateOutput('  ').isValid, false);
    assert.equal(validateOutput('Você deve fazer isso agora.').isValid, false);
  });
});

describe('sanitize', () => {
  it('remove caracteres de controle, zero-width e de direção bidirecional', () => {
    assert.equal(sanitize('se\u200bnha\u202e ok\u0007'), 'senha ok');
    assert.equal(validateInput('se\u200bnha').isValid, false);
  });
});

describe('parsers', () => {
  it('perfil passa pela mesma política de entrada', () => {
    assert.throws(() => parseProfile('minha senha é 123'), ValidationError);
    assert.equal(parseProfile('   '), null);
    assert.equal(parseProfile('Professora de física'), 'Professora de física');
  });

  it('valida identificador de sessão e estratégia', () => {
    assert.equal(parseSessionId(' ABCDEF12 '), 'abcdef12');
    assert.throws(() => parseSessionId('x%'));
    assert.equal(parseStrategy('SUMMARY'), 'summary');
    assert.throws(() => parseStrategy('infinita'));
  });
});
