/* Contextual help for pointer and keyboard users. */
(() => {
  const descriptions = {
    'layout-mode': 'Guided is the default. It shows one stage at a time and explains what is required. Compact shows the controls together. This preference is remembered; both layouts enforce the same prerequisites.',
    'target-kind': 'Choose what the captured drums follow. Session grid follows the tempo map. Selected MIDI reads note starts from one LUNA clip. MIDI or groove file loads a reusable target. Another audio performance opens a separate reference capture.',
    'flow-next': 'Continue after completing this stage. On Choose timing, this accepts the visible target and Strength for review. It does not edit LUNA audio.',
    'flow-back': 'Reopen the preceding stage. Looking back does not change the LUNA playlists. Changed guides or Sensitivity require Detect hits again; timing changes require reviewing the target again.',
    'compact-review': 'Accept the current timing target and Strength, then review the pass summary. This enables Create DrumConform playlists when all checks pass. No audio changes yet.',
    'start-new-section': 'Return to Select drums for the next verse, chorus or 16-, 32- or 64-bar range. Existing LUNA playlists and audio edits remain. Stops a repair loop and discards pending previews, captured hits and this capture’s Undo/Redo history. Conform settings and the loaded timing target stay available; detect and review again for the new section. LUNA saves edits automatically.',
    'next-section': 'Move to the next verse, chorus or 16-, 32- or 64-bar range. The same action as Start new section: keeps all LUNA edits, clears the current capture and repair history, and returns to step 1. LUNA saves automatically.',
    'revise-pass': 'Conform this same captured section at another Strength, using Original as the source. Set the amount and review Output: add to an untouched matching Strength playlist or create a new comparison. Earlier sections remain. An overlapping pass gets a numbered alternative. Return to current pass cancels the draft; finish any pending repair first.',
    'compare-strength': 'Try this same section at another Strength from Original. Set 50%, 75% or 100%, review Output and Apply. Untouched sections can reuse matching playlists; overlapping sections create alternatives. Switch the same drum mic group together in LUNA to compare.',
    'edit-existing-pass': 'Prepare a new Strength comparison from the captured original audio. Current playlists stay intact. Return to current pass cancels the draft and restores its repair history.',
    'return-pass': 'Discard the revised preview and return to the existing pass, including its repair history. This does not write to LUNA.',
    'start-reference': 'Capture a whole reference phrase starting on a bar line, detect its hits, and use those hits as a repeating groove. This branch creates a timing target without writing audio playlists.',
    'cancel-reference': 'Leave reference capture and return to the previous destination preview. No audio edits are written.',
    'reference-cancel-top': 'Leave reference capture and return to the previous destination preview. No audio edits are written.',
    'repair-mics': 'Check only the microphones you want this repair to affect. All mics linked is the default. Hit timing stays fixed. Audition individual-mic edits with the full kit.',
    'analysis-panel': 'Shows automatic cut and fade adjustments and remaining predicted risks. Analyze joins checks the preview without writing edits. Listen through the LUNA mix after Apply.',
    'groove-json': 'Paste a DrumConform JSON groove here, then Load pasted groove. Loading a target changes the preview only.',
    'load-groove-text': 'Validate the pasted groove and use it as the timing target. No LUNA audio is edited until you create playlists.',
    'undo-edit': 'Undo the last pending preview, committed repair or section pass from this capture. Repairs and section additions restore earlier contents on the same playlists; a new comparison switches back to the previous playlists. Start new section, recapture or reload clears this window’s history.',
    'redo-edit': 'Restore the last repair or comparison pass undone here. A new edit clears Redo. LUNA’s own Undo history is available in its Edit menu.',
    'cut-earlier': 'Move the proposed cut 5 ms earlier for the chosen repair mics, then click Apply repair or Apply repair and loop. The Cut offset becomes more negative.',
    'cut-later': 'Move the proposed cut 5 ms later for the chosen repair mics, then click Apply repair or Apply repair and loop. The Cut offset becomes more positive.',
    'repair-use-selection': 'Use the drum tracks currently selected in LUNA as the checked repair mics.',
    tips: 'Contextual help is on by default. Toggle it here. Hover over a control or focus it with the keyboard.',
    'workflow-help': 'Open the workflow, guide selection advice, and the listen, mark, repair and compare instructions.',
    capture: 'Select the same time range across every drum mic in LUNA, then capture it here. Start on a bar line.',
    'guide-panel': 'Guide tracks supply hit timing. The entire captured mic group shares the edits.',
    'guide-auto': 'Choose close mics by track name. The usual starting pair is Kick In and Snare Top.',
    'use-guide': 'Use this mic to detect hits. All captured drum tracks still share each timing edit.',
    'remove-guide': 'Remove this mic from detection. Detect again using the remaining guides.',
    'load-guide': 'Choose the original WAV or AIFF for this track if LUNA cannot open its media.',
    'use-hit': 'Include this hit in the conform. Turn it off if it is bleed or a duplicate trigger.',
    'hit-time': 'Original hit time in milliseconds from the selection start. Change it to place the marker on the attack.',
    'guide-selected': 'Select the guide tracks in LUNA, then click here. The captured edit group stays the same.',
    grid: 'Default 1/16. Choose a finer division for faster subdivisions and a coarser one for a simpler pulse. A loaded groove supplies its own timing grid.',
    strength: 'Default 60% before detection. At 30%, a hit moves about a third of the way to the grid or groove. 90% keeps a little of the original feel. 100% requests full correction. Shared moves may preserve neighboring hit spacing.',
    'strength-auto': 'Estimate strength from the timing and density of detected hits. Drag the Strength value or type your own percentage.',
    analyze: 'Read the guide recordings and propose hits. Review their markers. After changing Sensitivity, detect again.',
    'advanced-panel': 'Open capture range, lead-in, smoothing, sensitivity and reset controls.',
    'capture-range': 'Default 100%. Lower this to leave hits farther from their intended subdivision where they were played.',
    pad: 'Default 5 ms. Higher values leave more original audio before a hit. Lower values move the cut closer to the attack. Nearby hits can limit the safe lead-in.',
    fade: 'Default 5 ms. Longer fades can smooth a click or soften a tail. Shorter fades can keep the attack or ambience clearer. Auto uses this as its starting length.',
    sensitivity: 'Default 55%. Raise it for softer hits, or lower it if bleed creates extra markers. Click Detect hits after changing it.',
    'join-mode': 'Auto is the default. It checks every captured mic for sharp changes, short attack fragments and level dips. It compares cut positions within 10 ms together with alternate fades, including quieter joins below the warning threshold. Manual uses the Crossfade value. A per-join edit takes priority in either mode.',
    defaults: 'Restore 1/16 grid, 60% strength, 100% capture range, 5 ms lead-in and crossfade, 55% sensitivity, and Auto smoothing.',
    'groove-panel': 'Capture or import a groove, or switch back to the session grid.',
    extract: 'Use the reviewed hits from the captured phrase as a repeating timing target.',
    'use-midi': 'Select one MIDI clip in LUNA and use its note starts as the timing target.',
    'groove-file': 'Load a DrumConform JSON or a standard MIDI file as the timing target.',
    'save-groove': 'Store the current groove in this LUNA session for next time.',
    'midi-out': 'Conform a copy of the selected MIDI clip to the active groove. Assign an instrument to hear the new track.',
    'clear-groove': 'Follow the session tempo map at the selected grid division. This is the default target.',
    'groove-text': 'Copy the active groove as JSON, or paste shared groove data.',
    wave: 'Teal markers show detected hits. Orange shows conformed timing. Double-click to add a hit.',
    'zoom-in': 'Show less time around the selected hit, join or current view center.',
    'zoom-out': 'Show more time around the current view center.',
    'zoom-fit': 'Show the full captured range.',
    'wave-pan': 'Pan through the captured range when zoomed in.',
    'add-hit': 'Add a hit at the center of the visible waveform. Set its exact time in Hit list.',
    'hit-panel': 'Review, enable or disable each hit, adjust its original time and check the planned move.',
    'mark-join': 'Click as soon as you hear an artifact, or stop and put the LUNA playhead near it. Picks a nearby join and zooms in.',
    'loop-join': 'Loop roughly two seconds around the selected join on LUNA’s active playlists. Stop loop returns the previous transport settings.',
    'join-picker': 'Try the join just before or after the marked click if the first choice sounds clean.',
    'local-fade': 'Starts at the planned fade length for this join. Increase to smooth the transition or decrease to preserve a sharper edge. Limited by available audio. Apply repair commits the change to the current playlists.',
    'repair-scope': 'Default All mics linked. Select one mic, or Choose mics to check several tracks to repair together. The reviewed hit timing stays at the conformed positions. Listen with the full kit when comparing.',
    'suggest-repair': 'Search nearby cuts and fades at this marked join using the selected mic or linked group. The proposed result appears in the repair waveform. Apply repair commits it to the current playlists.',
    'apply-repair': 'Update the cut and fade on the active DrumConform playlists. Playback stays stopped. Undo restores the prior repair on the same playlists.',
    'apply-repair-loop': 'Update the active DrumConform playlists and loop this join through the LUNA mix. Stop loop restores the old transport settings.',
    'local-cut': 'Default 0 ms. Negative moves the edit earlier and positive moves it later, up to 10 ms each way. The Repair choice selects the mics to change. Hit timing stays at the conformed positions. Click Apply repair and loop to hear it.',
    'reset-join': 'Return the selected join preview to its prior applied cut and fade.',
    'review-joins': 'Check the planned joins for sharp waveform changes and severe level dips. Click a finding to zoom and adjust that join.',
    apply: 'Write this reviewed pass to new Strength-named playlists (DC-60 at 60%, DC-100 at 100%; repeats add -2, -3) on the captured drum tracks. Original remains available. Wait for Done before playback. This writes editable clips and fades to LUNA; it does not start playback.',
  };

  const tip = document.getElementById('feature-tip');
  const toggle = document.getElementById('tips');
  let enabled = true;
  let timer;
  let anchor;
  try { enabled = localStorage.getItem('drumconform-tips') !== 'off'; } catch {}
  toggle.setAttribute('aria-pressed', String(enabled));

  function dismiss() {
    clearTimeout(timer);
    if (anchor?.getAttribute('aria-describedby') === 'feature-tip') anchor.removeAttribute('aria-describedby');
    anchor = undefined;
    tip.hidden = true;
  }

  function show(event) {
    const root = event.target.closest?.('[data-tip], [data-tip-text]');
    if (!enabled || !root || root === anchor) return;
    dismiss();
    anchor = root;
    timer = setTimeout(() => {
      const control = root.matches('button,input,select') ? root : root.querySelector('button,input,select');
      const reason = (control?.disabled || control?.getAttribute('aria-disabled') === 'true')
        ? control.dataset.blockedReason || root.dataset.blockedReason : '';
      const description = root.dataset.tipText || descriptions[root.dataset.tip] || '';
      tip.textContent = reason ? `Required first: ${reason} ${description}` : description;
      // Dialogs occupy the browser's top layer. Keep help visible within that layer.
      const dialog = root.closest('dialog');
      (dialog || document.body).append(tip);
      tip.hidden = false;
      root.setAttribute('aria-describedby', 'feature-tip');
      const box = root.getBoundingClientRect();
      tip.style.left = `${Math.max(8, Math.min(box.left, innerWidth - tip.offsetWidth - 8))}px`;
      const y = box.bottom + 8 + tip.offsetHeight < innerHeight ? box.bottom + 8 : box.top - tip.offsetHeight - 8;
      tip.style.top = `${Math.max(8, y)}px`;
    }, event.type === 'focusin' ? 100 : 450);
  }

  for (const id of Object.keys(descriptions)) {
    const control = document.getElementById(id);
    const label = control?.closest('label');
    const target = control?.matches('details') ? control.firstElementChild : label ?? control;
    if (target) target.dataset.tip = id;
    if (control?.hasAttribute('title')) control.removeAttribute('title');
  }
  for (const control of document.querySelectorAll('button')) {
    if (!control.closest('[data-tip]') && !control.dataset.step) {
      control.dataset.tipText = control.closest('dialog') && control.value === 'close'
        ? 'Close this help window and return to DrumConform. Your preview stays unchanged.'
        : `${control.textContent.trim()}. Use the current stage instructions to see what happens next.`;
    }
  }
  toggle.addEventListener('click', () => {
    enabled = !enabled;
    toggle.setAttribute('aria-pressed', String(enabled));
    try { localStorage.setItem('drumconform-tips', enabled ? 'on' : 'off'); } catch {}
    dismiss();
  });
  document.addEventListener('pointerover', show);
  document.addEventListener('focusin', show);
  document.addEventListener('pointerout', (event) => {
    if (!anchor?.contains(event.relatedTarget)) dismiss();
  });
  document.addEventListener('focusout', dismiss);
  document.addEventListener('scroll', () => {
    // Keyboard focus can scroll a control into view before its tip opens.
    // Restart after that scroll instead of cancelling the only focus event.
    const focused = document.activeElement;
    const keepFocus = anchor?.contains(focused) && focused !== document.body;
    if (!anchor) return;
    dismiss();
    if (keepFocus) show({ target: focused, type: 'focusin' });
  }, true);
  document.addEventListener('pointerdown', dismiss);
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') dismiss(); });
})();
