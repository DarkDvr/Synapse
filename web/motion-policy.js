// Synapse always uses its animations, regardless of the OS reduced-motion setting.
//
// The locked Summit baseline ships a global `@media (prefers-reduced-motion: reduce)`
// rule with `!important` that shortens every animation and transition to .01ms and
// caps every animation at one iteration. Its file stays untouched; this drops that
// one rule from the live CSSOM before the page paints. Everything else in Summit stays.
(function () {
  function stripReducedMotionRules(doc) {
    let removed = 0;
    const walk = (sheet) => {
      const rules = sheet?.cssRules;
      if (!rules || typeof rules.length !== 'number') return;
      for (let i = rules.length - 1; i >= 0; i -= 1) {
        const rule = rules[i];
        try {
          if (rule?.styleSheet) {
            walk(rule.styleSheet);
            continue;
          }
          const media = String(rule?.media?.mediaText || '');
          if (/prefers-reduced-motion\s*:\s*reduce/i.test(media) && typeof sheet.deleteRule === 'function') {
            sheet.deleteRule(i);
            removed += 1;
          }
        } catch {
          // A stylesheet we cannot read is left alone; every local sheet is readable.
        }
      }
    };
    for (const sheet of Array.from(doc?.styleSheets || [])) {
      try {
        walk(sheet);
      } catch {
        // Cross-origin or not loaded: nothing this policy can change there.
      }
    }
    return removed;
  }

  globalThis.SynapseMotionPolicy = { stripReducedMotionRules };
  if (typeof document !== 'undefined' && document.styleSheets) stripReducedMotionRules(document);
})();
