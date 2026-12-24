// src/services/techChips.js: the tech chips rules of "Meu perfil" (spec
// dev/docs/14-mobile-profile-spec.md R3 to R7, AC-T1 to AC-T9, AC-39, section 8 texts).
const {
  MAX_TECHS,
  MAX_TECH_LENGTH,
  TECH_MESSAGES,
  addTechs,
  countText,
  duplicateMessage,
  removeLabel,
  removeTechAt,
  splitTechs,
  techLength,
  techsPayload,
  techsProblem,
} = require('../../../mobile/src/services/techChips');
// The backend's own rules, to check the app agrees with them (the mobile tests may read dev/backend).
const parseStringAsArray = require('../../../backend/src/utils/parseStringAsArray');
const validateDevInput = require('../../../backend/src/utils/validateDevInput');

// Characters of two UTF-16 code units each (one code point): built from numbers, never escapes.
const GRINNING = String.fromCodePoint(0x1f600);
const CLEF = String.fromCodePoint(0x1d11e);
const techsOf = (count, prefix = 'T') => Array.from({ length: count }, (_, i) => `${prefix}${i + 1}`);

describe('techChips', () => {
  describe('caps and texts', () => {
    it('match the backend: 30 techs of 50 characters', () => {
      expect(MAX_TECHS).toBe(validateDevInput.MAX_TECHS);
      expect(MAX_TECH_LENGTH).toBe(validateDevInput.MAX_TECH_LENGTH);
      expect(MAX_TECHS).toBe(30);
      expect(MAX_TECH_LENGTH).toBe(50);
    });

    it('uses the spec section 8 texts', () => {
      expect(TECH_MESSAGES).toMatchObject({
        label: 'Techs',
        placeholder: 'Ex.: ReactJS',
        add: 'Adicionar',
        addLabel: 'Adicionar tech',
        help: 'Adicione uma tech por vez. Até 30, com até 50 caracteres cada.',
        none: 'Informe pelo menos uma tech.',
        tooMany: 'Informe no máximo 30 techs.',
        tooLong: 'Cada tech pode ter no máximo 50 caracteres.',
        duplicates: 'Techs repetidas não foram adicionadas.',
        limitReached: 'Limite de 30 techs atingido.',
      });
      expect(countText(0)).toBe('0 de 30 techs');
      expect(countText(1)).toBe('1 de 30 techs');
      expect(removeLabel('C++')).toBe('Remover C++');
      expect(duplicateMessage('ReactJS')).toBe('ReactJS já está na lista.');
    });

    it('counts length in code points, as the backend does', () => {
      expect(techLength('Go')).toBe(2);
      expect(GRINNING.length).toBe(2);
      expect(techLength(GRINNING)).toBe(1);
      expect(techLength(`${CLEF}${GRINNING}a`)).toBe(3);
    });
  });

  describe('splitTechs (R3)', () => {
    it('splits on commas, trims each part and drops empty ones, like the backend', () => {
      for (const text of [' ReactJS, ,Go ', 'a,,b', ', ,', '', '  ', 'C++, C#,Node.js', ' x ']) {
        expect(splitTechs(text)).toEqual(parseStringAsArray(text));
      }
      expect(splitTechs(' ReactJS, ,Go ')).toEqual(['ReactJS', 'Go']);
    });

    it('keeps the typed letter case', () => {
      expect(splitTechs('reactJS, GO')).toEqual(['reactJS', 'GO']);
    });
  });

  describe('addTechs', () => {
    it('AC-T1: one tech becomes one chip, the field empties and the count is announced', () => {
      const result = addTechs([], 'ReactJS');
      expect(result).toEqual({
        techs: ['ReactJS'],
        added: ['ReactJS'],
        remaining: '',
        refused: false,
        error: null,
        announcement: 'ReactJS adicionada. 1 de 30 techs.',
      });
    });

    it('AC-T2: " ReactJS, ,Go " adds ReactJS then Go, at the end, in typed order', () => {
      const result = addTechs(['Java'], ' ReactJS, ,Go ');
      expect(result.techs).toEqual(['Java', 'ReactJS', 'Go']);
      expect(result.remaining).toBe('');
      expect(result.announcement).toBe('2 techs adicionadas. 3 de 30 techs.');
    });

    it.each(['', '   ', ',', ' , ,, '])('AC-T3: %j adds nothing and says nothing', (text) => {
      const techs = ['Go'];
      const result = addTechs(techs, text);
      expect(result.techs).toBe(techs);
      expect(result.added).toEqual([]);
      expect(result.error).toBeNull();
      expect(result.announcement).toBeNull();
      expect(result.refused).toBe(false);
    });

    it('AC-T4: an exact duplicate is dropped from the field with "<tech> já está na lista."', () => {
      const result = addTechs(['ReactJS'], 'ReactJS');
      expect(result.techs).toEqual(['ReactJS']);
      expect(result.added).toEqual([]);
      expect(result.remaining).toBe('');
      expect(result.refused).toBe(false);
      expect(result.error).toBe('ReactJS já está na lista.');
      expect(result.announcement).toBe('ReactJS já está na lista.');
    });

    it('AC-T4: a case variant is another tech (search matching is case-sensitive)', () => {
      const result = addTechs(['ReactJS'], 'reactjs');
      expect(result.techs).toEqual(['ReactJS', 'reactjs']);
      expect(result.error).toBeNull();
    });

    it('R4: a part equal to an earlier part of the same entry is dropped', () => {
      const result = addTechs([], 'Go, Go, Rust');
      expect(result.techs).toEqual(['Go', 'Rust']);
      expect(result.error).toBe('Go já está na lista.');
      expect(result.announcement).toBe('2 techs adicionadas. 2 de 30 techs. Go já está na lista.');
    });

    it('R4: several duplicates say "Techs repetidas não foram adicionadas."', () => {
      const result = addTechs(['Go', 'Rust'], 'Go, Rust, Elm');
      expect(result.techs).toEqual(['Go', 'Rust', 'Elm']);
      expect(result.error).toBe('Techs repetidas não foram adicionadas.');
      expect(result.announcement).toBe('Elm adicionada. 3 de 30 techs. Techs repetidas não foram adicionadas.');
    });

    it('AC-T5: exactly 50 characters is accepted, 51 stays in the field with the length message', () => {
      const fifty = 'a'.repeat(50);
      expect(addTechs([], fifty).techs).toEqual([fifty]);
      const fiftyOne = 'b'.repeat(51);
      const result = addTechs([], fiftyOne);
      expect(result.techs).toEqual([]);
      expect(result.remaining).toBe(fiftyOne);
      expect(result.refused).toBe(true);
      expect(result.error).toBe('Cada tech pode ter no máximo 50 caracteres.');
      expect(result.announcement).toBe('Cada tech pode ter no máximo 50 caracteres.');
    });

    it('AC-T5: the 50 limit counts code points: 50 two-unit characters are accepted, 51 are not', () => {
      const fifty = GRINNING.repeat(50);
      expect(fifty.length).toBe(100);
      expect(addTechs([], fifty).techs).toEqual([fifty]);
      const fiftyOne = `${CLEF.repeat(50)}x`;
      const result = addTechs([], fiftyOne);
      expect(result.techs).toEqual([]);
      expect(result.remaining).toBe(fiftyOne);
      // The backend agrees on both.
      expect(validateDevInput({ techs: fifty, latitude: 0, longitude: 0 }).errors).toEqual([]);
      expect(validateDevInput({ techs: fiftyOne, latitude: 0, longitude: 0 }).errors).toHaveLength(1);
    });

    it('AC-T6: with 29 chips, "A, B" adds A, keeps B in the field and says the limit', () => {
      const result = addTechs(techsOf(29), 'A, B');
      expect(result.techs).toHaveLength(30);
      expect(result.techs[29]).toBe('A');
      expect(result.added).toEqual(['A']);
      expect(result.remaining).toBe('B');
      expect(result.refused).toBe(true);
      expect(result.error).toBe('Informe no máximo 30 techs.');
      // One announcement: what was added, the limit, and why the rest was not (AC-39).
      expect(result.announcement).toBe('A adicionada. 30 de 30 techs. Limite de 30 techs atingido. Informe no máximo 30 techs.');
    });

    it('AC-T6: with 30 chips any add is refused the same way', () => {
      const techs = techsOf(30);
      const result = addTechs(techs, 'Z');
      expect(result.techs).toBe(techs);
      expect(result.remaining).toBe('Z');
      expect(result.refused).toBe(true);
      expect(result.error).toBe('Informe no máximo 30 techs.');
      expect(result.announcement).toBe('Informe no máximo 30 techs.');
    });

    it('AC-39: reaching 30 is announced', () => {
      expect(addTechs(techsOf(29), 'Last').announcement).toBe('Last adicionada. 30 de 30 techs. Limite de 30 techs atingido.');
      expect(addTechs(techsOf(28), 'X, Y').announcement).toBe('2 techs adicionadas. 30 de 30 techs. Limite de 30 techs atingido.');
    });

    it('R4: mixed parts are processed in order; refused ones stay joined by ", ", duplicates leave', () => {
      const long = 'L'.repeat(51);
      const result = addTechs(techsOf(28), `Go, ${long}, T1, Rust, Elm, Go`);
      // Go added (29), the long one kept, T1 a duplicate of a chip, Rust added (30), Elm over the
      // limit, the second Go a duplicate of an earlier part.
      expect(result.added).toEqual(['Go', 'Rust']);
      expect(result.techs).toHaveLength(30);
      expect(result.remaining).toBe(`${long}, Elm`);
      expect(result.refused).toBe(true);
      expect(result.error).toBe('Cada tech pode ter no máximo 50 caracteres. Informe no máximo 30 techs. Techs repetidas não foram adicionadas.');
      expect(result.announcement).toBe('2 techs adicionadas. 30 de 30 techs. Limite de 30 techs atingido. '
        + 'Cada tech pode ter no máximo 50 caracteres. Informe no máximo 30 techs. Techs repetidas não foram adicionadas.');
    });

    it('QA-MP1-4: a refused part that comes again stays once, without "já está na lista" (it is no chip)', () => {
      const long = 'L'.repeat(51);
      const result = addTechs([], `${long}, ${long}`);
      expect(result.techs).toEqual([]);
      expect(result.remaining).toBe(long);
      expect(result.error).toBe('Cada tech pode ter no máximo 50 caracteres.');
      expect(result.announcement).toBe('Cada tech pode ter no máximo 50 caracteres.');

      const overLimit = addTechs(techsOf(29), 'A, B, B');
      expect(overLimit.added).toEqual(['A']);
      expect(overLimit.remaining).toBe('B');
      expect(overLimit.error).toBe('Informe no máximo 30 techs.');
    });

    it('QA-MP1-4: a repeat of a part added from the same entry is still "já está na lista"', () => {
      const result = addTechs(techsOf(29), 'A, A, B');
      expect(result.added).toEqual(['A']);
      expect(result.remaining).toBe('B');
      expect(result.error).toBe('Informe no máximo 30 techs. A já está na lista.');
    });

    it('keeps names such as "C++", "C#" and "Node.js" exactly as typed', () => {
      const result = addTechs([], 'C++, C#, Node.js, .NET');
      expect(result.techs).toEqual(['C++', 'C#', 'Node.js', '.NET']);
    });

    it('never changes the chips it was given', () => {
      const techs = ['Go'];
      addTechs(techs, 'Rust');
      expect(techs).toEqual(['Go']);
    });

    it('R7: stored duplicates count as chips: a new copy is refused, the stored ones stay', () => {
      const result = addTechs(['Go', 'Go'], 'Go');
      expect(result.techs).toEqual(['Go', 'Go']);
      expect(result.error).toBe('Go já está na lista.');
    });

    it('R7: over stored caps, any add is over the limit', () => {
      const result = addTechs(techsOf(31), 'New');
      expect(result.techs).toHaveLength(31);
      expect(result.remaining).toBe('New');
      expect(result.refused).toBe(true);
    });
  });

  describe('removeTechAt (AC-T7)', () => {
    it('removes only that chip from the middle; the others keep their order', () => {
      const result = removeTechAt(['A', 'B', 'C', 'D'], 1);
      expect(result).toEqual({ techs: ['A', 'C', 'D'], removed: 'B', announcement: 'B removida. 3 de 30 techs.' });
    });

    it('removes one of two stored duplicates by position', () => {
      expect(removeTechAt(['Go', 'Rust', 'Go'], 2).techs).toEqual(['Go', 'Rust']);
      expect(removeTechAt(['Go', 'Rust', 'Go'], 0).techs).toEqual(['Rust', 'Go']);
    });

    it.each([-1, 3, 1.5, undefined])('ignores index %p', (index) => {
      const techs = ['A', 'B', 'C'];
      expect(removeTechAt(techs, index)).toEqual({ techs, removed: null, announcement: null });
    });
  });

  describe('techsProblem (AC-9, AC-T9, R6, R7)', () => {
    it('no chips: "Informe pelo menos uma tech."', () => {
      expect(techsProblem([])).toBe('Informe pelo menos uma tech.');
    });

    it('up to 30 chips of up to 50 code points can be saved, duplicates too', () => {
      expect(techsProblem(['Go'])).toBeNull();
      expect(techsProblem(techsOf(30))).toBeNull();
      expect(techsProblem(['a'.repeat(50), GRINNING.repeat(50)])).toBeNull();
      expect(techsProblem(['Go', 'Go'])).toBeNull();
    });

    it('stored data over a cap blocks the save with the matching message', () => {
      expect(techsProblem(techsOf(31))).toBe('Informe no máximo 30 techs.');
      expect(techsProblem(['Go', 'x'.repeat(51)])).toBe('Cada tech pode ter no máximo 50 caracteres.');
      expect(techsProblem([...techsOf(30), 'y'.repeat(51)]))
        .toBe('Informe no máximo 30 techs. Cada tech pode ter no máximo 50 caracteres.');
    });
  });

  describe('techsPayload (R5, AC-8)', () => {
    it('is one comma-separated string the backend reads as exactly those techs, in order', () => {
      for (const techs of [['ReactJS', 'Node.js'], ['C++', 'C#', '.NET'], ['Go', 'Go'], [GRINNING.repeat(50)]]) {
        const payload = techsPayload(techs);
        expect(typeof payload).toBe('string');
        expect(parseStringAsArray(payload)).toEqual(techs);
      }
      expect(techsPayload(['ReactJS', 'Node.js'])).toBe('ReactJS,Node.js');
    });
  });
});
