/**
 * VideoFlow — история Undo/Redo на снимках сериализуемого проекта
 * (контракт, раздел 16; STAGE 02, CORE-03).
 *
 * Требования п. 16:
 * — минимум 50 последних пользовательских операций, рекомендуется 100;
 * — новый монтажный шаг очищает Redo;
 * — ошибочная операция не попадает в историю;
 * — операция без фактического изменения не попадает в историю;
 * — завершённое перетаскивание/жест — один шаг (промежуточные состояния
 *   pointermove не сохраняются — их не передают в push);
 * — изменение связанной пары — один шаг (операции ядра уже атомарны);
 * — навигация, масштаб и размеры панелей в историю не добавляются.
 */

import { serializeProject, parseProject, normalizeProject } from './project.js?v=vf20261226f';
import { runOperation } from './operations.js?v=vf20261226f';

export const HISTORY_MIN_LIMIT = 50;
export const HISTORY_DEFAULT_LIMIT = 100;

/**
 * Создание истории поверх начального проекта.
 * limit — максимальная глубина (не менее 50).
 */
export function createHistory(initialProject, options = {}) {
  const limit = Math.max(HISTORY_MIN_LIMIT, options.limit || HISTORY_DEFAULT_LIMIT);
  let entries = [serializeProject(initialProject)];
  let index = 0;

  function restore(text) {
    const parsed = parseProject(text);
    if (!parsed.ok) return { ok: false, errors: parsed.errors };
    return { ok: true, project: normalizeProject(parsed.project) };
  }

  return {
    limit,

    get canUndo() {
      return index > 0;
    },
    get canRedo() {
      return index < entries.length - 1;
    },

    /** Текущее состояние истории. */
    current() {
      return restore(entries[index]);
    },

    /**
     * Фиксация нового монтажного шага. Вызывать только после успешной
     * операции с фактическим изменением; новый шаг очищает Redo.
     */
    push(project) {
      entries = entries.slice(0, index + 1);
      entries.push(serializeProject(project));
      index += 1;
      // limit — глубина отмены: храним limit шагов + текущее состояние.
      if (entries.length > limit + 1) {
        entries.shift();
        index -= 1;
      }
      return { ok: true, index, depth: entries.length };
    },

    undo() {
      if (index === 0) return { ok: false, errors: [{ code: 'HISTORY_EMPTY', message: 'нечего отменять' }] };
      index -= 1;
      return restore(entries[index]);
    },

    redo() {
      if (index >= entries.length - 1) return { ok: false, errors: [{ code: 'HISTORY_EMPTY', message: 'нечего повторять' }] };
      index += 1;
      return restore(entries[index]);
    },
  };
}

/**
 * Единая точка выполнения монтажного шага поверх истории:
 * (history, project, name, args) → результат операции.
 * Ошибочные операции и операции без фактического изменения в историю
 * не попадают (п. 16).
 */
export function applyOperation(history, project, name, args) {
  const res = runOperation(project, name, args);
  if (!res.ok) return res;
  // Read-only операции (copyClips) не возвращают проект и не создают шагов истории.
  if (!res.project) return { ...res, changed: false };
  const before = serializeProject(project);
  const after = serializeProject(res.project);
  if (before === after) return { ...res, changed: false };
  history.push(res.project);
  return { ...res, changed: true };
}
