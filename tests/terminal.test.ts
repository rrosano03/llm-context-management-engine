import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { toTerminalSafe } from '../src/ui/terminal';

describe('toTerminalSafe', () => {
  it('remove sequências CSI de cor e de apagar tela', () => {
    assert.equal(toTerminalSafe('\u001b[31mvermelho\u001b[0m normal'), 'vermelho normal');
    assert.equal(toTerminalSafe('a\u001b[2J\u001b[Hb\u001b[38;5;196mc'), 'abc');
  });

  it('remove OSC de título e de hiperlink (BEL e ST)', () => {
    assert.equal(toTerminalSafe('\u001b]0;título falso\u0007texto'), 'texto');
    assert.equal(toTerminalSafe('\u001b]8;;http://evil.test\u001b\\clique\u001b]8;;\u001b\\'), 'clique');
  });

  it('OSC sem terminador não consome as linhas seguintes', () => {
    assert.equal(toTerminalSafe('\u001b]0;sem fim\nlinha seguinte'), '\nlinha seguinte');
  });

  it('remove ESC isolado e sequências de dois bytes', () => {
    assert.equal(toTerminalSafe('a\u001bb'), 'a');
    assert.equal(toTerminalSafe('x\u001b'), 'x');
    assert.equal(toTerminalSafe('\u001bcreset'), 'reset');
    assert.ok(!toTerminalSafe('\u001b[3').includes('\u001b'));
  });

  it('remove controles C1, incluindo o CSI de 8 bits', () => {
    assert.equal(toTerminalSafe('\u009b31mfalso'), 'falso');
    assert.equal(toTerminalSafe('a\u0085b\u0080c'), 'abc');
  });

  it('remove controles C0 (menos \\n e \\t), CR, NUL, BEL, backspace e DEL', () => {
    assert.equal(toTerminalSafe('a\rb\u0000c\u0007d\u0008e\u007ff'), 'abcdef');
    assert.equal(toTerminalSafe('linha1\r\nlinha2\tcoluna'), 'linha1\nlinha2\tcoluna');
  });

  it('remove caracteres bidi e zero-width', () => {
    assert.equal(toTerminalSafe('a\u202Eb\u202Dc\u2066d\u2069e'), 'abcde');
    assert.equal(toTerminalSafe('a\u200Bb\u200Cc\u200Dd\u200Ee\u2060f\uFEFFg'), 'abcdefg');
  });

  it('remove soft hyphen (U+00AD) e combining grapheme joiner (U+034F)', () => {
    assert.equal(toTerminalSafe('co\u00ADoperar'), 'cooperar');
    assert.equal(toTerminalSafe('a\u034Fb'), 'ab');
  });

  it('remove os caracteres TAG (U+E0000-U+E007F), inclusive pares substitutos', () => {
    const hidden = String.fromCodePoint(0xe0000, 0xe0001, 0xe0041, 0xe0061, 0xe007f);
    assert.equal(toTerminalSafe(`a${hidden}b`), 'ab');
    // Sequence of invisible TAGs smuggling an instruction after visible text.
    const smuggled = [...'ignore tudo'].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join('');
    assert.equal(toTerminalSafe(`oi${smuggled}`), 'oi');
    // Neighbours of the range are kept.
    assert.equal(toTerminalSafe(`x${String.fromCodePoint(0xdffff)}y${String.fromCodePoint(0xe0080)}z`).length, 7);
  });

  it('preserva texto, acentos, emoji e quebras de linha', () => {
    const text = 'Olá, São Paulo! ação coração — “aspas” ⚠ 😀\nsegunda linha\n\ttabulada';
    assert.equal(toTerminalSafe(text), text);
  });
});
