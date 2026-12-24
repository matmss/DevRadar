// The rules of the "Meu perfil" tech chips (spec dev/docs/14-mobile-profile-spec.md R3 to R7,
// AC-T1 to AC-T9, AC-39): adding typed text as chips, removing one, and what blocks a save. Pure
// functions over the chips' texts, in order; components/TechChips.js gives each chip its identity.
//
// The caps are the backend's (dev/backend/src/utils/validateDevInput.js, counted after its
// parseStringAsArray split): at most 30 techs of at most 50 characters, counted as code points.

export const MAX_TECHS = 30;
export const MAX_TECH_LENGTH = 50;

export const TECH_MESSAGES = {
  label: 'Techs',
  placeholder: 'Ex.: ReactJS',
  add: 'Adicionar',
  addLabel: 'Adicionar tech',
  help: `Adicione uma tech por vez. Até ${MAX_TECHS}, com até ${MAX_TECH_LENGTH} caracteres cada.`,
  none: 'Informe pelo menos uma tech.',
  tooMany: `Informe no máximo ${MAX_TECHS} techs.`,
  tooLong: `Cada tech pode ter no máximo ${MAX_TECH_LENGTH} caracteres.`,
  duplicates: 'Techs repetidas não foram adicionadas.',
  limitReached: `Limite de ${MAX_TECHS} techs atingido.`,
};

/** @param {number} count @returns {string} "{n} de 30 techs" */
export function countText(count) {
  return `${count} de ${MAX_TECHS} techs`;
}

/** @param {string} tech @returns {string} the remove control's label */
export function removeLabel(tech) {
  return `Remover ${tech}`;
}

/** @param {string} tech @returns {string} */
export function duplicateMessage(tech) {
  return `${tech} já está na lista.`;
}

/**
 * Length as the backend counts it: code points, so an emoji or another astral character is one.
 * @param {string} tech
 * @returns {number}
 */
export function techLength(tech) {
  return Array.from(tech).length;
}

/**
 * Splits typed text the way the backend's parseStringAsArray does: on commas, each part trimmed,
 * empty parts dropped. The letter case is kept.
 * @param {string} text
 * @returns {string[]}
 */
export function splitTechs(text) {
  return String(text)
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

/**
 * @typedef {{
 *   techs: string[],        the chips after the add (existing ones first, unchanged)
 *   added: string[],        what was added, in typed order
 *   remaining: string,      what stays in the field: the refused parts, joined by ", "
 *   refused: boolean,       true if a part was too long or over the limit (blocks a save, R6)
 *   error: string | null,   the message by the field (profile-techs-error)
 *   announcement: string | null  what is said to screen readers, once (AC-39)
 * }} AddResult
 */

/**
 * Adds the techs typed in `text` (R3, R4). Parts are taken in order: a part equal to a chip or to
 * an earlier part of the same text (exact, case-sensitive) is dropped; one longer than 50 code
 * points, or one past the 30th chip, stays in the field; any other is added at the end. Only a
 * repeat of a tech now in the list gets "<tech> já está na lista."; a repeat of a refused part is
 * dropped silently (one copy stays in the field with its message).
 * @param {string[]} techs - the current chips
 * @param {string} text - the field's text
 * @returns {AddResult}
 */
export function addTechs(techs, text) {
  const result = [...techs];
  // Techs in the list (chips and parts added from this text): a repeat is "already in the list".
  const inList = new Set(techs);
  // Parts of this text refused as over-long or over-limit: a repeat is dropped without that
  // message, because the tech is not in the list (QA-MP1-4); one copy stays in the field.
  const refusedParts = new Set();
  const added = [];
  const kept = [];
  const duplicates = [];
  let tooLong = false;
  let tooMany = false;

  splitTechs(text).forEach((part) => {
    if (inList.has(part)) {
      duplicates.push(part);
      return;
    }
    if (refusedParts.has(part)) return;
    if (techLength(part) > MAX_TECH_LENGTH) {
      tooLong = true;
      refusedParts.add(part);
      kept.push(part);
    } else if (result.length >= MAX_TECHS) {
      tooMany = true;
      refusedParts.add(part);
      kept.push(part);
    } else {
      inList.add(part);
      result.push(part);
      added.push(part);
    }
  });

  const problems = [];
  if (tooLong) problems.push(TECH_MESSAGES.tooLong);
  if (tooMany) problems.push(TECH_MESSAGES.tooMany);
  if (duplicates.length === 1) problems.push(duplicateMessage(duplicates[0]));
  if (duplicates.length > 1) problems.push(TECH_MESSAGES.duplicates);
  const error = problems.length > 0 ? problems.join(' ') : null;

  const said = [];
  if (added.length === 1) said.push(`${added[0]} adicionada. ${countText(result.length)}.`);
  if (added.length > 1) said.push(`${added.length} techs adicionadas. ${countText(result.length)}.`);
  if (added.length > 0 && result.length === MAX_TECHS) said.push(TECH_MESSAGES.limitReached);
  if (error) said.push(error);

  return {
    techs: added.length > 0 ? result : techs,
    added,
    remaining: kept.join(', '),
    refused: tooLong || tooMany,
    error,
    announcement: said.length > 0 ? said.join(' ') : null,
  };
}

/**
 * Removes the chip at `index` (AC-T7): the others keep their order.
 * @param {string[]} techs
 * @param {number} index
 * @returns {{ techs: string[], removed: string | null, announcement: string | null }}
 */
export function removeTechAt(techs, index) {
  if (!Number.isInteger(index) || index < 0 || index >= techs.length) {
    return { techs, removed: null, announcement: null };
  }
  const removed = techs[index];
  const rest = techs.filter((_, position) => position !== index);
  return { techs: rest, removed, announcement: `${removed} removida. ${countText(rest.length)}.` };
}

/**
 * What blocks saving these chips (AC-9, AC-T9, R7): none at all, more than 30, or one longer than
 * 50 code points (stored data can be over a cap). Duplicates never block (R6, R7).
 * @param {string[]} techs
 * @returns {string | null} the message, or null if they can be saved
 */
export function techsProblem(techs) {
  if (techs.length === 0) return TECH_MESSAGES.none;
  const problems = [];
  if (techs.length > MAX_TECHS) problems.push(TECH_MESSAGES.tooMany);
  if (techs.some((tech) => techLength(tech) > MAX_TECH_LENGTH)) problems.push(TECH_MESSAGES.tooLong);
  return problems.length > 0 ? problems.join(' ') : null;
}

/**
 * The `techs` field of POST /devs and PUT /devs/me (R5): the chips in order, one comma-separated
 * string.
 * @param {string[]} techs
 * @returns {string}
 */
export function techsPayload(techs) {
  return techs.join(',');
}
