'use strict';

function shouldBlockEnter(event, state, now) {
  const enter = event.key === 'Enter' || event.code === 'Enter' || event.keyCode === 13 || event.keyCode === 229;
  return enter && Boolean(event.isComposing || event.keyCode === 229 || state?.active || (state?.ended != null && now - state.ended < 500));
}

if (typeof module !== 'undefined') module.exports = { shouldBlockEnter };

if (typeof document !== 'undefined') {
  const composition = new WeakMap();
  document.addEventListener('compositionstart', event => composition.set(event.target, { active: true, ended: null }), true);
  document.addEventListener('compositionend', event => composition.set(event.target, { active: false, ended: performance.now() }), true);
  document.addEventListener('keydown', event => {
    const state = composition.get(event.target);
    if (!shouldBlockEnter(event, state, performance.now())) return;
    if (event.target.form) event.target.form.dataset.imeBlockedUntil = String(performance.now() + 100);
    // Let the IME commit its candidate; a capture-phase submit guard handles native submission.
    if (!event.isComposing && !state?.active && event.keyCode !== 229) event.preventDefault();
  }, true);
  document.addEventListener('submit', event => {
    if (performance.now() < Number(event.target.dataset.imeBlockedUntil || 0)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, true);
}
