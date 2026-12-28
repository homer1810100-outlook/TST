import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

const indexHtml = read('../index.html');
const mainJs = read('../js/main.js');
const inspectorJs = read('../js/ui/inspector.js');
const shortcutsJs = read('../js/ui/shortcuts.js');
const appJs = read('../js/app.js');
const toolbarJs = read('../js/ui/toolbar.js');
const controlsCss = read('../styles/controls.css');
const timelineCss = read('../styles/timeline.css');
const panelsCss = read('../styles/panels.css');
const playerJs = read('../js/playback/player.js');
const tokensCss = read('../styles/tokens.css');
const stageDoc = read('../VIDEOFLOW_STAGES.md');

test('autonomous shell banner is removed; theme initializes from preference', () => {
  assert.doesNotMatch(indexHtml, /shell-bar|shell-theme-toggle|автономная оболочка \(STAGE 01/);
  assert.match(mainJs, /theme:\s*storedTheme\(\)/);
  assert.doesNotMatch(mainJs, /shell-theme-toggle/);
});

test('speed caveat is an icon hint shown only at minimum or maximum speed', () => {
  assert.match(inspectorJs, /Math\.abs\(speedVal - SPEED_MIN\).*Math\.abs\(speedVal - SPEED_MAX\)/s);
  assert.match(inspectorJs, /class: 'vf-speed-hint'/);
  assert.match(inspectorJs, /title: speedHint/);
  assert.doesNotMatch(inspectorJs, /class:\s*'vf-insp-note'/);
});

test('M shortcut no longer shows obsolete status and toggles selected audio mute', () => {
  assert.doesNotMatch(shortcutsJs, /Mute клипа появится с монтажными операциями/);
  assert.match(shortcutsJs, /ctx\.api\.setClipMuted\(audioClip\.id, muted\)/);
  assert.match(appJs, /setClipMuted\(clipId, muted\)/);
});

test('theme switch is in the toolbar adjacent to export; settings use a sliders icon', () => {
  assert.match(toolbarJs, /icon\('sliders', 14\)/);
  assert.match(toolbarJs, /settingsBtn,\s*languageAnchor,\s*themeBtn,\s*exportBtn/s);
  assert.match(toolbarJs, /ctx\.api\.setTheme\(next\)/);
});

test('empty monitor canvas reveals the theme matte instead of painting black', () => {
  assert.match(tokensCss, /\.vf-editor\[data-vf-theme="light"\][\s\S]*?--vf-monitor-bg:\s*#E7E9EC/);
  assert.match(panelsCss, /\.vf-monitor-canvas\s*\{[^}]*background:\s*var\(--vf-monitor-bg\)/s);
  assert.match(playerJs, /if \(ev\.videoStack\.length\) drawBackground\(c, w, h\);\s*else c\.clearRect\(0, 0, w, h\);/);
});

test('scrollbars are thin, small, and themed instead of the old wide timeline bar', () => {
  assert.match(controlsCss, /scrollbar-width:\s*thin/);
  assert.match(controlsCss, /width:\s*6px/);
  assert.match(controlsCss, /var\(--vf-scroll-thumb\)/);
  assert.doesNotMatch(timelineCss, /vf-lanes-scroll::?-webkit-scrollbar[\s\S]*?width:\s*9px/);
});

test('STAGE 07 marks .vproj P1 items as completed', () => {
  assert.match(stageDoc, /\[x\] Сохранение \.vproj/);
  assert.match(stageDoc, /\[x\] Открытие \.vproj/);
  assert.match(stageDoc, /\[x\] Сохранить как/);
});
