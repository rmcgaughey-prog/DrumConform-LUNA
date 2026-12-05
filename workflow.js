/* Workflow prerequisites shared by Guided and Compact layouts. No engine writes. */
(() => {
  const titles = ['Select drums', 'Find hits', 'Choose timing', 'Write section', 'Listen and repair'];
  function signature(sensitivity, guideIds) { return JSON.stringify([Number(sensitivity), guideIds]); }
  function status(s) {
    const detected = !!(s.captured && s.fresh && s.hits > 0);
    const target = detected && s.targetReady;
    const reviewed = target && s.reviewed;
    const maxStep = s.applied ? 5 : !s.captured ? 1 : !detected ? 2 : !reviewed ? 3 : 4;
    const blocker = !s.connected ? 'Open a LUNA session and wait for the connection.'
      : s.busy ? 'Wait for the current action to finish.'
      : !s.captured ? 'Capture a time range across all drum mics in LUNA first.'
      : !s.guides ? 'Choose at least one readable guide track, then Detect hits.'
      : !s.fresh ? 'Click Detect hits for the current guides and Sensitivity.'
      : !s.hits ? 'Detect or add at least one enabled hit, then review the markers.'
      : s.reference ? 'Finish capturing the reference groove, then capture the destination drums.'
      : !s.targetReady ? 'Choose a timing target and load its MIDI or groove.'
      : !s.reviewed ? 'Review the timing target and Strength, then Continue to review.'
      : s.rateIssue || (!s.valid ? 'Resolve the preview issues before creating playlists.'
        : s.applied ? 'This pass is ready. Repair it here or revise timing for a new pass.' : '');
    return { maxStep, detected, canApply: !blocker, blocker, titles };
  }
  globalThis.DrumConformFlow = { titles, signature, status };
})();
