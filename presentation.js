/* LUNA-styled presentation only: inline help, focus and button keyboard handling. */
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const panels = new Map([
    ['workflow-dialog', { trigger: $('workflow-help'), anchor: document.querySelector('.workflow-bar') }],
    ['groove-dialog', { trigger: $('groove-text'), anchor: $('target-groove') }],
  ]);
  for (const [id, entry] of panels) entry.anchor.after($(id));
  const visible = element => element?.isConnected && !element.disabled && element.getClientRects().length > 0;
  let pendingButton;
  let stage;
  function closePanel(id, restoreFocus = true) {
    const panel = $(id), entry = panels.get(id);
    if (!panel || panel.hidden) return;
    const heldFocus = panel.contains(document.activeElement);
    panel.hidden = true;
    entry.trigger.setAttribute('aria-expanded', 'false');
    if (restoreFocus && heldFocus) {
      const next = [entry.trigger, $('flow-next'), $('apply'), $('workflow-help')].find(visible);
      next?.focus();
    }
  }
  function dismissPanels(restoreFocus = true) {
    pendingButton = undefined;
    for (const id of panels.keys()) closePanel(id, restoreFocus);
  }
  function openPanel(id) {
    const panel = $(id), entry = panels.get(id);
    if (!panel.hidden) { closePanel(id); return; }
    dismissPanels(false);
    panel.hidden = false;
    entry.trigger.setAttribute('aria-expanded', 'true');
    const focus = panel.querySelector('textarea') || panel.querySelector('h2');
    focus.tabIndex = focus.tagName === 'H2' ? -1 : 0;
    focus.focus({ preventScroll: true });
    panel.scrollIntoView({ block: 'nearest' });
  }
  function setStage(next) {
    if (stage !== undefined && stage !== next) dismissPanels();
    stage = next;
  }
  for (const button of document.querySelectorAll('[data-panel-close]')) {
    button.addEventListener('click', () => closePanel(button.dataset.panelClose));
  }
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      const panel = event.target.closest?.('.inline-panel');
      if (panel && !panel.hidden) {
        event.preventDefault(); event.stopPropagation(); closePanel(panel.id);
      }
      return;
    }
    const button = event.target.closest?.('button');
    if (!button || button.disabled) return;
    if (event.isComposing && event.key === 'Enter') {
      event.preventDefault(); event.stopPropagation(); return;
    }
    if (event.code !== 'Space' && event.key !== ' ') return;
    event.preventDefault(); event.stopPropagation();
    if (!event.repeat && !event.isComposing) pendingButton = button;
  }, true);
  document.addEventListener('keyup', event => {
    if (event.code !== 'Space' && event.key !== ' ') return;
    const button = event.target.closest?.('button');
    if (!button) { pendingButton = undefined; return; }
    event.preventDefault(); event.stopPropagation();
    const activate = pendingButton === button && document.activeElement === button && !button.disabled;
    pendingButton = undefined;
    if (activate) button.click();
  }, true);
  document.addEventListener('focusout', () => { pendingButton = undefined; });
  window.addEventListener('blur', () => { pendingButton = undefined; });
  function theme() {
    const style = getComputedStyle(document.documentElement);
    const token = name => style.getPropertyValue(name).trim();
    return {
      grid: token('--luna-list-color-column-header'), wave: token('--luna-list-color-text-index'),
      text: token('--luna-list-color-text-row'), hit: token('--luna-list-color-text-header'),
      inactive: token('--luna-list-color-selected-row'), target: token('--luna-list-color-current'),
      danger: token('--dc-danger'), font: `700 11px ${token('--luna-list-font-family')}`,
    };
  }
  globalThis.DrumConformUI = { openPanel, closePanel, dismissPanels, setStage, theme };
})();
