/**
 * VideoFlow — горячие клавиши (п. 22).
 * Правила: KeyboardEvent.code для монтажных команд; игнор input/textarea/select/
 * contenteditable и IME; при модальном диалоге монтажные команды заблокированы;
 * preventDefault только для реально обработанных команд.
 */

import { frameDuration, projectDuration, clipTimelineEnd, EPS } from '../core/time.js?v=vf20261226f';
import { isDialogOpen } from './dialogs.js?v=vf20261226f';
import { isContextMenuOpen, closeContextMenu } from './contextMenu.js?v=vf20261226f';

export function createShortcuts(ctx, actions) {
  function isEditableTarget(e) {
    const t = e.target;
    if (!t) return false;
    const tag = (t.tagName || '').toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || t.isContentEditable;
  }

  function onKeyDown(e) {
    if (!ctx.state.active) return;
    if (e.isComposing) return;
    if (isEditableTarget(e)) return;

    // Открытое контекстное меню — Escape закрывает только его.
    if (isContextMenuOpen() && e.key === 'Escape') {
      closeContextMenu();
      e.preventDefault();
      return;
    }
    if (isDialogOpen()) return;

    const mod = e.ctrlKey || e.metaKey;
    const project = ctx.state.project;
    const fd = frameDuration(project.settings?.frameRate);

    // Модифицированные команды.
    if (mod) {
      switch (e.code) {
        case 'KeyZ':
          if (e.shiftKey) {
            ctx.api.redo();
            e.preventDefault();
          } else {
            ctx.api.undo();
            e.preventDefault();
          }
          return;
        case 'KeyY':
          ctx.api.redo();
          e.preventDefault();
          return;
        case 'KeyS':
          if (e.shiftKey) ctx.api.saveProjectAs();
          else ctx.api.saveProject();
          e.preventDefault();
          return;
        case 'KeyC':
          ctx.api.copySelection();
          e.preventDefault();
          return;
        case 'KeyX':
          ctx.api.cutSelection('target');
          e.preventDefault();
          return;
        case 'KeyV':
          ctx.api.pasteClipboard();
          e.preventDefault();
          return;
        case 'KeyD':
          ctx.api.duplicateSelection();
          e.preventDefault();
          return;
        case 'ArrowLeft':
        case 'ArrowRight':
          // Ctrl+стрелки — крупный шаг; пока не перехватываем.
          return;
        default:
          return;
      }
    }

    switch (e.code) {
      case 'Space':
        actions.togglePlay();
        e.preventDefault();
        break;
      case 'Home':
        ctx.api.setPlayhead(0);
        e.preventDefault();
        break;
      case 'End':
        ctx.api.setPlayhead(projectDuration(project));
        e.preventDefault();
        break;
      case 'ArrowLeft':
        ctx.api.setPlayhead(Math.max(0, ctx.state.playhead - 1));
        e.preventDefault();
        break;
      case 'ArrowRight':
        ctx.api.setPlayhead(ctx.state.playhead + 1);
        e.preventDefault();
        break;
      case 'Comma':
        ctx.api.setPlayhead(Math.max(0, ctx.state.playhead - fd));
        e.preventDefault();
        break;
      case 'Period':
        ctx.api.setPlayhead(ctx.state.playhead + fd);
        e.preventDefault();
        break;
      case 'ArrowUp':
      case 'ArrowDown': {
        // Переход к предыдущему/следующему стыку (границе клипа).
        const points = [0, projectDuration(project)];
        for (const track of project.tracks || []) {
          for (const clip of track.clips || []) {
            // Границы клипа — только из ядра (п. 7.3: дублирование формул запрещено).
            points.push(clip.timelineStart, clipTimelineEnd(clip));
          }
        }
        points.sort((a, b) => a - b);
        const t = ctx.state.playhead;
        let target = null;
        if (e.code === 'ArrowUp') {
          for (let i = points.length - 1; i >= 0; i--) {
            if (points[i] < t - EPS) {
              target = points[i];
              break;
            }
          }
          if (target == null) target = 0;
        } else {
          for (const p of points) {
            if (p > t + EPS) {
              target = p;
              break;
            }
          }
          if (target == null) target = projectDuration(project);
        }
        ctx.api.setPlayhead(Math.max(0, target));
        e.preventDefault();
        break;
      }
      case 'KeyV':
        ctx.api.setTool('select');
        e.preventDefault();
        break;
      case 'KeyG':
        ctx.api.setTool('range');
        e.preventDefault();
        break;
      case 'KeyH':
        ctx.api.setTool('hand');
        e.preventDefault();
        break;
      case 'KeyB':
        ctx.api.setTool('knife');
        e.preventDefault();
        break;
      case 'KeyS':
        ctx.api.splitAtPlayhead();
        e.preventDefault();
        break;
      case 'Delete':
      case 'Backspace':
        ctx.api.deleteSelection(e.shiftKey ? 'none' : undefined);
        e.preventDefault();
        break;
      case 'KeyN':
        ctx.api.toggleSnap();
        e.preventDefault();
        break;
      case 'KeyS':
        ctx.bus.emit('status', 'Разрезание появится с монтажными операциями (STAGE 03)');
        e.preventDefault();
        break;
      case 'Delete':
      case 'Backspace':
        if (e.shiftKey) {
          ctx.bus.emit('status', 'Удаление с разрывом появится с монтажными операциями (STAGE 03)');
        } else {
          ctx.bus.emit('status', 'Удаление появится с монтажными операциями (STAGE 03)');
        }
        e.preventDefault();
        break;
      case 'KeyI': {
        const sel = ctx.state.selection;
        const start = ctx.state.playhead;
        const end = sel.range ? Math.max(sel.range.end, start + 0.1) : start + 0.1;
        ctx.state.selection = { ...sel, range: { start: Math.min(start, end), end } };
        ctx.bus.emit('selection', ctx.state.selection);
        ctx.bus.emit('status', `Начало выделения: ${start.toFixed(3)} с`);
        e.preventDefault();
        break;
      }
      case 'KeyO': {
        const sel = ctx.state.selection;
        const end = ctx.state.playhead;
        const start = sel.range ? Math.min(sel.range.start, Math.max(0, end - 0.1)) : Math.max(0, end - 0.1);
        ctx.state.selection = { ...sel, range: { start, end: Math.max(start, end) } };
        ctx.bus.emit('selection', ctx.state.selection);
        ctx.bus.emit('status', `Конец выделения: ${end.toFixed(3)} с`);
        e.preventDefault();
        break;
      }
      case 'KeyR':
        ctx.api.createRegion();
        e.preventDefault();
        break;
      case 'KeyM': {
        const clipsById = new Map((ctx.state.project.tracks || []).flatMap((track) => track.clips || []).map((clip) => [clip.id, clip]));
        const selected = ctx.state.selection.clipIds.map((id) => clipsById.get(id)).filter(Boolean);
        let audioClip = selected.find((clip) => clip.kind === 'audio') || null;
        if (!audioClip) {
          for (const clip of selected) {
            const link = (ctx.state.project.links || []).find((item) => item.clipIds?.includes(clip.id));
            audioClip = link?.clipIds
              ?.map((id) => clipsById.get(id))
              .find((candidate) => candidate?.kind === 'audio') || null;
            if (audioClip) break;
          }
        }
        if (audioClip) {
          const muted = audioClip.audio?.muted !== true;
          const result = ctx.api.setClipMuted(audioClip.id, muted);
          if (result.ok) ctx.bus.emit('status', muted ? 'Звук клипа отключён' : 'Звук клипа включён');
        } else {
          ctx.bus.emit('status', 'Для Mute выберите аудиоклип или связанную видеопару');
        }
        e.preventDefault();
        break;
      }
      case 'Escape': {
        const sel = ctx.state.selection;
        if (sel.range || sel.clipIds.length || sel.regionIds.length || sel.transitionIds.length) {
          ctx.state.selection = { clipIds: [], regionIds: [], transitionIds: [], range: null };
          ctx.bus.emit('selection', ctx.state.selection);
        }
        e.preventDefault();
        break;
      }
      default:
        break;
    }
  }

  document.addEventListener('keydown', onKeyDown);

  return {
    destroy() {
      document.removeEventListener('keydown', onKeyDown);
    },
  };
}
