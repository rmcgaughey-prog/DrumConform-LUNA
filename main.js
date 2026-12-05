/* DrumConform interface. The LUNA model is read through host.js. */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const core = DrumConform;
  const host = DrumConformHost;
  const ui = DrumConformUI;
  const flow = { step: 1, mode: 'guided', reviewed: false, reference: false, detected: undefined };
  let currentPass;
  let referenceReturn;
  let passName = '';
  let sectionOutput;
  try { flow.mode = localStorage.getItem('drumconform-layout') === 'compact' ? 'compact' : 'guided'; } catch {}
  const guideFiles = new Map();
  const unavailableGuides = new Set();
  let luna;
  let session;
  let range;
  let groove;
  let hits = [];
  let previews = [];
  let plan;
  let joinReview;
  let appliedPlan;
  let appliedPlaylists;
  let repairDraft;
  let repairFoundation;
  const repairAudio = new Map();
  const undoHistory = [];
  const redoHistory = [];
  let markedFrame;
  let selectedJoinKey;
  let audition;
  let joinCandidates = [];
  const fadeOverrides = new Map();
  const cutOverrides = new Map();
  let busy = false;
  let applyingAudio = false;
  let bindingTarget;
  let releaseSession;
  let bindRetry;
  let grooveRevision = 0;
  let hasGui = false;
  let nextHitId = 0;
  let strengthOverride = false;
  let strengthSuggested = false;
  let viewStart;
  let viewCount;
  let zoomFocus;
  const paintIds = ['grid', 'strength', 'capture-range', 'pad', 'fade'];
  const dragIds = ['strength', 'capture-range', 'pad', 'fade', 'sensitivity'];

  function message(text, error = false) {
    $('message').textContent = text;
    $('message').classList.toggle('error', error);
  }

  function readNumber(id) {
    const input = $(id);
    if (!input.checkValidity() || !input.value.trim()) {
      throw new Error(`Enter a value from ${input.min} to ${input.max} for ${input.closest('label').firstElementChild.textContent}.`);
    }
    return Number(input.value);
  }

  function controls() {
    return {
      beatTicks: Luna.TICKS_PER_BEAT,
      division: Number($('grid').value),
      strength: readNumber('strength'),
      capture: readNumber('capture-range'),
      padMs: readNumber('pad'),
      fadeMs: readNumber('fade'),
      groove,
    };
  }

  function setButtons() {
    const connected = !!session && luna?.status.value === 'connected';
    $('start-new-section').disabled = busy || !connected;
    $('defaults').disabled = busy;
    $('undo-edit').disabled = busy || !connected || !undoHistory.length;
    $('redo-edit').disabled = busy || !connected || !redoHistory.length;
    const chosenMics = repairLanes().length;
    for (const input of $('repair-mic-list').querySelectorAll('input')) input.disabled = busy || !!audition;
    $('repair-use-selection').disabled = busy || !!audition || !range;
    $('cut-earlier').disabled = busy || !selectedJoinKey || !chosenMics;
    $('cut-later').disabled = busy || !selectedJoinKey || !chosenMics;
    $('mark-join').disabled = busy || !connected || !appliedPlan?.slices.length;
    $('loop-join').disabled = busy || !connected || (!audition && !selectedJoinKey);
    $('loop-join').textContent = audition ? 'Stop loop' : 'Loop join';
    $('join-picker').disabled = busy || !!audition;
    $('local-fade').disabled = busy || $('local-fade').dataset.editable !== 'true';
    $('reset-join').disabled = busy || !selectedJoinKey;
    $('repair-scope').disabled = busy || !!audition;
    $('suggest-repair').disabled = busy || !selectedJoinKey || !chosenMics;
    $('apply-repair').disabled = busy || !connected || !appliedPlan || !chosenMics || !repairDraft || !!(range && host.rateMismatch(range));
    $('apply-repair-loop').disabled = $('apply-repair').disabled;
    $('local-cut').disabled = busy || !joinCandidates.some((join) => join.key === selectedJoinKey && !join.edge);
    $('review-joins').disabled = busy || !connected || !plan?.rows.length || !!plan?.issues.length;
    for (const warning of $('join-warnings').querySelectorAll('button')) warning.disabled = busy;
    $('capture').disabled = !connected || busy;
    $('analyze').disabled = !connected || busy || !guideFiles.size;
    $('guide-auto').disabled = !connected || busy || !hasGui || !range;
    $('guide-selected').disabled = !connected || busy || !hasGui || !range;
    $('strength-auto').disabled = busy || !range || !hits.some((hit) => hit.enabled);
    $('strength-mode').textContent = strengthOverride ? 'Manual'
      : strengthSuggested ? 'Suggested from hits' : 'Starting value';
    $('add-hit').disabled = !connected || busy || !range;
    $('extract').disabled = busy || !range || !hits.some((hit) => hit.enabled);
    $('use-midi').disabled = !connected || busy;
    $('midi-out').disabled = !connected || busy || !groove;
    $('clear-groove').disabled = busy;
    $('save-groove').disabled = busy || !groove || !connected;
    $('groove-text').disabled = busy;
    $('target-kind').disabled = busy;
    $('groove-file').disabled = busy;
    $('groove-file').parentElement.dataset.disabled = String(busy);
    $('apply').disabled = !workflowState().canApply;
    $('apply').textContent = sectionOutput?.reuse ? `Add section to ${sectionOutput.name}` : 'Create DrumConform playlists';
    updateZoomControls();
    for (const input of document.querySelectorAll('.track button, .track input, #hits input, .settings input, .settings select')) {
      input.disabled = busy || !!appliedPlan;
    }
    for (const id of ['defaults', 'analyze', 'guide-auto', 'guide-selected', 'strength-auto', 'extract', 'use-midi', 'groove-file', 'clear-groove', 'target-kind', 'start-reference', 'groove-text']) {
      if (['target-kind', 'start-reference'].includes(id)) $(id).disabled = busy || !!appliedPlan;
      else $(id).disabled ||= busy || !!appliedPlan;
    }
    renderFlow();
    for (const control of document.querySelectorAll('button:disabled, input:disabled, select:disabled')) {
      if (appliedPlan && control.closest('.settings, .track')) control.dataset.blockedReason = 'Use Revise timing for a new pass before changing the applied timing plan.';
      else if (busy) control.dataset.blockedReason = 'Wait for the current action to finish.';
    }
  }

  function detectionSignature() {
    return DrumConformFlow.signature($('sensitivity').value,
      [...guideFiles.values()].sort((a, b) => a.priority - b.priority).map(({ lane }) => lane.trackUid));
  }

  function workflowState() {
    return DrumConformFlow.status(workflowFacts());
  }

  function workflowFacts() {
    const targetReady = $('target-kind').value === 'grid' ? !groove : !!groove;
    return { connected: !!session && luna?.status.value === 'connected',
      captured: !!range, guides: guideFiles.size, hits: hits.filter((hit) => hit.enabled).length,
      fresh: flow.detected === detectionSignature(), targetReady, reviewed: flow.reviewed,
      valid: !!plan?.rows.length && !plan.issues.length, rateIssue: range && host.rateMismatch(range),
      applied: !!appliedPlan, reference: flow.reference, busy };
  }

  function goStep(step) {
    const state = workflowState();
    if (busy || step < 1 || step > state.maxStep) return;
    flow.step = step;
    setButtons();
    document.querySelector('.preview').scrollTop = 0;
    document.querySelector('.sidebar').scrollTop = 0;
  }

  function renderFlow() {
    const state = workflowState();
    flow.step = Math.max(1, Math.min(flow.step, state.maxStep));
    if (flow.reference && flow.step > 2) flow.step = 2;
    document.body.dataset.layout = flow.mode;
    document.body.dataset.step = flow.step;
    document.body.dataset.applied = String(!!appliedPlan);
    $('layout-mode').textContent = flow.mode === 'guided' ? 'Compact mode' : 'Guided mode';
    $('layout-mode').setAttribute('aria-pressed', String(flow.mode === 'compact'));
    $('layout-mode').disabled = busy;
    $('step-position').textContent = flow.reference ? 'Reference groove · ' + flow.step + ' of 2'
      : `Step ${flow.step} of 5`;
    $('workflow-title').textContent = flow.reference ? flow.step === 1 ? 'Select the reference performance' : 'Find the reference hits'
      : DrumConformFlow.titles[flow.step - 1];
    const summary = range ? `${range.lanes.length} mics · ${((range.stop - range.start) / range.rate).toFixed(2)} s` : 'Select a range in LUNA';
    const target = $('target-kind').value === 'grid' ? `Session grid · ${$('grid').selectedOptions[0].textContent}`
      : groove?.name ?? 'Load your timing target';
    $('active-target').textContent = $('target-kind').value === 'grid' ? `Following the session grid · ${$('grid').selectedOptions[0].textContent}`
      : groove ? `Following ${groove.name}` : 'No timing target loaded';
    $('groove-display').textContent = groove ? `Target is ${groove.name} · ${groove.slots.length} timed steps`
      : $('target-kind').value === 'grid' ? 'Target is the session grid.' : 'Load the selected timing target to continue.';
    const shared = plan?.rows.filter((row) => row.shared).length ?? 0;
    $('stats').textContent = range ? `${hits.filter((hit) => hit.enabled).length} hits · ${plan?.slices.length ?? 0} slices per track${shared ? ` · ${shared} kept together in timing` : ''}` : 'No selection captured';
    const guides = [...guideFiles.values()].map(({ lane }) => lane.name).join(', ');
    const enabled = hits.filter((hit) => hit.enabled).length;
    const summaries = [summary, state.detected ? `${enabled} hits · ${guides}` : range ? 'Choose guides and detect' : 'Capture drums first',
      state.detected ? `${target} · ${$('strength').value}%` : 'Detect hits first',
      appliedPlan ? passName || 'Playlists created' : flow.reviewed ? 'Ready to apply' : 'Review the target first',
      appliedPlan ? 'Repairs stay on this pass' : 'Create the edited pass first'];
    for (const nav of document.querySelectorAll('#step-nav [data-step]')) {
      const step = Number(nav.dataset.step);
      nav.disabled = busy || step > state.maxStep || (flow.reference && step > 2);
      nav.setAttribute('aria-current', step === flow.step ? 'step' : 'false');
      nav.dataset.blockedReason = nav.disabled ? state.blocker || 'Complete the preceding step first.' : '';
      nav.setAttribute('aria-label', `${step}. ${DrumConformFlow.titles[step - 1]}. ${summaries[step - 1]}`);
      nav.dataset.tipText = `${DrumConformFlow.titles[step - 1]}. ${summaries[step - 1]}. ${nav.disabled ? nav.dataset.blockedReason : 'Open this stage. Looking back does not change LUNA.'}`;
      nav.classList.toggle('complete', step < state.maxStep);
      $(`step-summary-${step}`).textContent = summaries[step - 1];
    }
    const instructions = [
      flow.reference ? 'Select a complete reference phrase across the source drum mics in LUNA, then Capture selection.'
        : 'In LUNA, select a time range across every drum mic, then Capture selection.',
      !guideFiles.size ? 'Choose at least one guide from the captured tracks. Kick In and Snare Top are a good start.'
        : !state.detected ? 'Click Detect hits for these guides, then inspect the markers.'
          : flow.reference ? 'Check the reference markers, then Use these hits as a groove.'
            : `Found ${enabled} enabled hits. Check the markers, then Continue to timing.`,
      'Choose what the drums should follow and set Strength. Continue to review confirms this target.',
      sectionOutput?.reuse ? `Add this untouched section to ${sectionOutput.name}. Earlier sections and Original stay intact.` : 'Check the summary. Create DrumConform playlists writes this section and keeps Original available.',
      repairDraft ? 'Repair preview pending. Apply repair commits it to this pass; Apply repair and loop also auditions it.'
        : 'Play in LUNA and compare with Original. Mark click finds a join to repair on these same playlists.',
    ];
    $('workflow-next').textContent = instructions[flow.step - 1];
    $('capture-title').textContent = flow.reference ? '1. Capture the reference' : '1. Select your drums';
    $('capture-instruction').textContent = flow.reference
      ? 'Select a complete reference phrase starting on a bar line in LUNA. These hits will supply the groove for a different performance.'
      : 'In LUNA, select this verse, chorus or 16-, 32- or 64-bar section across every drum mic, including overheads and rooms. Start on a bar line.';
    $('revision-banner').hidden = !currentPass;
    $('edit-existing-pass').hidden = !appliedPlan || flow.step === 5;
    $('edit-existing-pass').disabled = busy || !!repairDraft;
    $('return-pass').disabled = busy;
    $('revise-pass').disabled = busy || !!repairDraft;
    $('next-section').hidden = !appliedPlan || flow.step !== 5;
    $('next-section').disabled = busy || !session;
    $('compare-strength').hidden = !appliedPlan || flow.step !== 5;
    $('compare-strength').disabled = busy || !!repairDraft;
    $('compare-strength').dataset.blockedReason = repairDraft ? 'Apply or undo the pending repair before preparing another comparison.' : busy ? 'Wait for the current action to finish.' : '';
    $('pass-complete').textContent = `${passName || 'DrumConform'} is ready on ${range?.lanes.length ?? 0} mics. LUNA saves session edits automatically.`;
    const mutatingPass = !!appliedPlan && flow.step < 5;
    const blocker = mutatingPass ? 'This pass is already applied. Use Revise timing for a new pass before changing guides or settings.'
      : flow.step === 1 ? !session ? state.blocker : 'Capture a valid selection to continue.'
      : flow.step === 2 ? !state.detected ? state.blocker : ''
      : flow.step === 3 ? !state.detected || !state.canApply && flow.reviewed || !($('target-kind').value === 'grid' ? !groove : !!groove) ? state.blocker : ''
      : flow.step === 4 ? state.blocker : '';
    $('workflow-blocker').textContent = blocker;
    $('workflow-blocker').hidden = !blocker;
    $('flow-back').hidden = flow.step === 1 || flow.step === 5 || flow.mode === 'compact';
    $('flow-back').disabled = busy;
    $('flow-next').hidden = flow.step === 4 || flow.step === 5 || !!appliedPlan || flow.mode === 'compact';
    $('flow-next').textContent = flow.step === 1 ? 'Capture selection' : flow.step === 2
      ? !state.detected ? 'Detect hits' : flow.reference ? 'Use these hits as a groove' : 'Continue to timing' : 'Continue to review';
    $('flow-next').disabled = busy || (flow.step === 1 ? $('capture').disabled
      : flow.step === 2 && !state.detected ? $('analyze').disabled
      : !state.detected || (flow.step === 3 && (!plan || plan.issues.length || !($('target-kind').value === 'grid' ? !groove : !!groove))));
    $('flow-next').dataset.tipText = flow.step === 1
      ? 'Read the time range and all selected drum tracks from LUNA. This captures the source audio for the preview; it does not edit clips.'
      : flow.step === 2 && !state.detected ? 'Analyze the current guide audio and show the hit markers. This updates the preview only. Inspect the hits before continuing.'
      : flow.step === 2 ? 'Accept the reviewed hit markers and choose what they should follow. This does not write audio edits.'
      : 'Accept the visible timing target and Strength, then review the pass summary. Audio edits happen only when you create playlists.';
    $('flow-next').dataset.blockedReason = $('flow-next').disabled ? state.blocker : '';
    $('apply').hidden = !!appliedPlan || flow.reference || (flow.mode === 'guided' && flow.step !== 4);
    // Compact mode keeps an explicit Review action so it cannot bypass target acceptance.
    $('compact-review').hidden = flow.mode !== 'compact' || !!appliedPlan || flow.reference || flow.reviewed;
    $('compact-review').disabled = busy || !state.detected || !plan || !!plan.issues.length ||
      !($('target-kind').value === 'grid' ? !groove : !!groove);
    for (const choice of ['grid', 'midi', 'groove', 'reference']) $('target-' + choice).hidden = $('target-kind').value !== choice;
    $('cancel-reference').hidden = !flow.reference;
    $('cancel-reference').disabled = busy;
    $('reference-cancel-top').hidden = !flow.reference;
    $('reference-cancel-top').disabled = busy;
    $('start-reference').disabled = busy || !!appliedPlan;
    $('target-kind').disabled = busy || !!appliedPlan || flow.reference;
    const details = [['Drum group', summary], ['Section', range ? `${range.timeline.formatBarBeat(range.startTick)} to ${range.timeline.formatBarBeat(range.stopTick)}` : 'Choose a range'], ['Guides', guides || 'None'], ['Timing target', target],
      ['Strength', `${$('strength').value}%`], ['Smoothing', $('join-mode').value === 'auto' ? 'Auto · all captured mics' : `Manual · ${$('fade').value} ms`],
      ['Output', range && session && $('strength').checkValidity() && $('strength').value.trim()
        ? sectionOutput ? `${sectionOutput.reuse ? 'Add section to' : 'New comparison'} ${sectionOutput.name}` : 'Check destination at review'
        : 'Set Strength to name the comparison pass']];
    $('section-output-note').textContent = sectionOutput?.reuse ? 'Only this untouched section is added. Earlier sections and the matching playlist IDs stay intact.' : sectionOutput?.reason ? `${sectionOutput.reason} A new comparison keeps existing edits intact.` : 'Review the timing target to check the output destination.';
    $('pass-summary').replaceChildren(...details.flatMap(([label, value]) => {
      const term = document.createElement('dt'); term.textContent = label;
      const detail = document.createElement('dd'); detail.textContent = value;
      return [term, detail];
    }));
    for (const [id, reason] of [
      ['capture', 'Open a LUNA session, then select a time range across the drum microphones.'],
      ['analyze', appliedPlan ? 'Revise timing for a new pass before detecting again.' : 'Capture drums and choose at least one readable guide first.'],
      ['apply', state.blocker], ['mark-join', 'Create the DrumConform playlists before marking an audible edit.'],
      ['loop-join', 'Mark a click or choose a join first.'],
      ['apply-repair', 'Create a pass, choose repair mics, and change the proposed cut or fade first.'],
      ['apply-repair-loop', 'Create a pass, choose repair mics, and change the proposed cut or fade first.'],
    ]) $(id).dataset.blockedReason = $(id).disabled ? reason : '';
    $('detection-help').textContent = state.detected ? `${enabled} hits detected. Check hit markers against the attacks, then continue.`
      : flow.detected ? 'Guides or Sensitivity changed. Detect hits again before continuing.'
        : 'After detection, inspect the markers. Turn off false triggers or add missing hits in Edit preview.';
    ui.setStage(flow.step);
  }

  async function acceptTarget() {
    const state = workflowState();
    if (!state.detected || !plan || plan.issues.length || !($('target-kind').value === 'grid' ? !groove : !!groove)) return;
    sectionOutput = await host.sectionDestination(range,readNumber('strength'));
    flow.reviewed = true;
    flow.step = 4;
    setButtons();
  }
  $('flow-next').onclick = () => {
    if ($('flow-next').disabled) return;
    if (flow.step === 1) { $('capture').click(); return; }
    if (flow.step === 2 && !workflowState().detected) { $('analyze').click(); return; }
    if (flow.step === 2 && flow.reference) { $('extract').click(); return; }
    if (flow.step === 3) run(acceptTarget);
    else goStep(flow.step + 1);
  };
  $('compact-review').onclick = () => run(acceptTarget);
  $('flow-back').onclick = () => goStep(flow.step - 1);
  for (const nav of document.querySelectorAll('#step-nav [data-step]')) nav.onclick = () => goStep(Number(nav.dataset.step));
  $('layout-mode').onclick = () => {
    flow.mode = flow.mode === 'guided' ? 'compact' : 'guided';
    try { localStorage.setItem('drumconform-layout', flow.mode); } catch {}
    setButtons();
  };

  function captureDraft() {
    return { range, groove, sectionOutput, hits: hits.map((hit) => ({ ...hit })), previews, plan, joinReview,
      state: editSnapshot(), undo: [...undoHistory], redo: [...redoHistory], passName,
      guides: new Map(guideFiles), flow: { ...flow },
      values: Object.fromEntries([...paintIds, 'sensitivity', 'join-mode', 'target-kind'].map((id) => [id, $(id).value])),
      strengthOverride, strengthSuggested, markedFrame, selectedJoinKey,
      repairScope: $('repair-scope').value, selectedMics: [...$('repair-mic-list').querySelectorAll('input:checked')].map((input) => input.value),
      fades: new Map(fadeOverrides), cuts: new Map(cutOverrides) };
  }
  function rememberCurrentPass() {
    if (appliedPlan) currentPass = captureDraft();
  }
  $('revise-pass').onclick = () => {
    if (busy || !appliedPlan || repairDraft) return;
    rememberCurrentPass();
    sectionOutput = undefined;
    appliedPlan = appliedPlaylists = repairFoundation = repairDraft = undefined;
    undoHistory.length = redoHistory.length = 0;
    markedFrame = selectedJoinKey = undefined;
    flow.reviewed = false;
    flow.step = 3;
    setButtons(); renderLocalJoin();
    message('Set Strength and review the preview, then create a new DC comparison pass. Return to current pass cancels these draft changes.');
  };
  function restoreDraft(saved) {
    range = saved.range; groove = saved.groove; sectionOutput = saved.sectionOutput; hits = saved.hits; previews = saved.previews; plan = saved.plan; joinReview = saved.joinReview;
    ({ repairDraft, repairFoundation, appliedPlan, appliedPlaylists } = saved.state);
    undoHistory.splice(0, undoHistory.length, ...saved.undo); redoHistory.splice(0, redoHistory.length, ...saved.redo);
    guideFiles.clear(); for (const [key, value] of saved.guides) guideFiles.set(key, value);
    for (const [id, value] of Object.entries(saved.values)) $(id).value = value;
    Object.assign(flow, saved.flow);
    passName = saved.passName; strengthOverride = saved.strengthOverride; strengthSuggested = saved.strengthSuggested;
    renderRepairChoices();
    markedFrame = saved.markedFrame; selectedJoinKey = saved.selectedJoinKey;
    $('repair-scope').value = saved.repairScope;
    $('repair-mics').hidden = saved.repairScope !== 'selected';
    for (const input of $('repair-mic-list').querySelectorAll('input')) input.checked = saved.selectedMics.includes(input.value);
    fadeOverrides.clear(); for (const [key, value] of saved.fades) fadeOverrides.set(key, value);
    cutOverrides.clear(); for (const [key, value] of saved.cuts) cutOverrides.set(key, value);
    resetZoom(); renderTracks(); renderHits(); renderJoinReview(); renderLocalJoin(); drawWave(); setButtons();
  }
  $('return-pass').onclick = () => {
    if (busy || !currentPass) return;
    const saved = currentPass;
    currentPass = undefined;
    restoreDraft(saved);
    flow.step = 5; setButtons();
    message('Returned to the current pass. Its playlists and repair history were preserved.');
  };
  $('start-new-section').onclick = () => run(async () => {
    if (referenceReturn) restoreDraft(referenceReturn);
    currentPass = referenceReturn = sectionOutput = undefined;
    range = undefined;
    passName = '';
    clearListening(); resetZoom();
    guideFiles.clear(); unavailableGuides.clear();
    flow.reference = false; flow.step = 1;
    if ($('target-kind').value === 'reference' && !groove) $('target-kind').value = 'grid';
    strengthOverride = true;
    clearAnalysis();
    $('guide-panel').open = false;
    document.querySelector('.sidebar').scrollTop = 0;
    document.querySelector('.preview').scrollTop = 0;
    message('Ready for a new section. Select the next verse, chorus or 16-, 32- or 64-bar range in LUNA, then Capture selection. Earlier playlists stay intact.');
  });
  $('next-section').onclick = () => $('start-new-section').click();
  $('compare-strength').onclick = () => $('revise-pass').click();
  $('edit-existing-pass').onclick = () => $('revise-pass').click();
  $('target-kind').onchange = () => {
    ui.closePanel('groove-dialog');
    flow.reviewed = false;
    if ($('target-kind').value === 'grid') setGroove(undefined, 'grid');
    else { groove = undefined; grooveRevision++; rebuild(); }
  };
  $('start-reference').onclick = () => {
    if (busy || appliedPlan) return;
    referenceReturn = captureDraft();
    range = undefined; clearListening(); resetZoom(); guideFiles.clear(); clearAnalysis();
    flow.reference = true; flow.reviewed = false; flow.step = 1;
    setButtons(); message('Select the reference phrase in LUNA, then capture it here. No playlists will be created.');
  };
  function cancelReference() {
    if (busy) return;
    if (referenceReturn) restoreDraft(referenceReturn);
    referenceReturn = undefined; flow.reference = false; flow.step = range ? 3 : 1;
    $('target-kind').value = groove ? 'groove' : 'grid';
    setButtons(); message('Reference capture cancelled. Returned to the destination preview.');
  }
  $('cancel-reference').onclick = cancelReference;
  $('reference-cancel-top').onclick = cancelReference;

  $('workflow-help').onclick = () => ui.openPanel('workflow-dialog');

  async function run(action, keepAudition = false) {
    if (busy) return;
    busy = true;
    setButtons();
    try {
      if (!keepAudition && audition) await stopAudition();
      await action();
    } catch (error) {
      for(let reason=error;reason;reason=reason.cause) if(reason.sectionRecovery) {
        currentPass=undefined; clearListening(); sectionOutput=undefined; flow.reviewed=false; flow.step=3; break;
      }
      if(error.message.includes('The destination changed.')) {sectionOutput=undefined;flow.reviewed=false;flow.step=3;}
      message(error.message, true);
    } finally {
      busy = false;
      setButtons();
    }
  }

  function button(label, handler) {
    const element = document.createElement('button');
    element.type = 'button';
    element.textContent = label;
    element.onclick = handler;
    return element;
  }

  function focusCaptured(capture) {
    if (session?.uid !== capture.session.uid || capture !== range) {
      throw new Error('Return to the captured LUNA session and capture the drum range again.');
    }
  }

  function renderTracks() {
    const target = $('tracks');
    target.replaceChildren();
    const mismatch = range ? host.rateMismatch(range) : '';
    const guideSummary = $('guide-summary');
    guideSummary.hidden = !range;
    guideSummary.textContent = guideFiles.size
      ? `Guides · ${[...guideFiles.values()].map(({ lane }) => lane.name).join(', ')}` : 'Choose guides to detect hits.';
    const notice = $('sample-rate-notice');
    notice.hidden = !mismatch;
    notice.textContent = mismatch;
    if (!range) {
      $('selection-info').textContent = 'Select a time range across the drum tracks in LUNA.';
      return;
    }
    const seconds = (range.stop - range.start) / range.rate;
    $('selection-info').textContent =
      `${range.lanes.length} tracks · ${seconds.toFixed(2)} s · ${range.rate / 1000} kHz`;
    for (const lane of range.lanes) {
      const element = document.createElement('div');
      element.className = 'track';
      const name = document.createElement('strong');
      name.textContent = lane.name;
      const detail = document.createElement('small');
      const guide = guideFiles.get(lane.trackUid);
      detail.textContent = guide ? `Guide ${guide.priority} · ${lane.sourceName}` : lane.sourceName ?? 'LUNA source';
      let picker;
      if (guide) {
        picker = button('Remove guide', () => {
          guideFiles.delete(lane.trackUid);
          clearAnalysis();
        });
      } else if (hasGui) {
        picker = button('Use guide', () => run(() => loadSessionGuides([lane], false)));
      } else {
        picker = document.createElement('label');
        picker.className = 'file-button';
        picker.textContent = 'Load guide file';
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.wav,.wave,.aif,.aiff,.aifc';
        input.setAttribute('aria-label', `Load guide for ${lane.name}`);
        input.onchange = () => input.files[0] && loadGuide(lane, input.files[0]);
        picker.append(input);
      }
      picker.dataset.tip = guide ? 'remove-guide' : hasGui ? 'use-guide' : 'load-guide';
      element.append(name, picker, detail);
      if (!guide && hasGui && unavailableGuides.has(lane.trackUid)) {
        const fallback = button('Load guide file', () => loadGuide(lane));
        fallback.className = 'guide-fallback';
        fallback.dataset.tip = 'load-guide';
        element.append(fallback);
      }
      if (!guide) {
        element.ondragover = (event) => {
          if (!busy && !appliedPlan && event.dataTransfer.types.includes('Files')) event.preventDefault();
        };
        element.ondrop = (event) => {
          event.preventDefault();
          if (!busy && !appliedPlan && event.dataTransfer.files[0]) loadGuide(lane, event.dataTransfer.files[0]);
        };
      }
      target.append(element);
    }
  }

  function clearAnalysis() {
    flow.detected = undefined;
    flow.reviewed = false;
    hits = [];
    previews = [];
    plan = undefined;
    if (!strengthOverride) {
      strengthSuggested = false;
      $('strength').value = 60;
    }
    renderTracks();
    rebuild();
  }

  async function loadGuide(lane, file) {
    await run(async () => {
      const capture = range;
      const audio = await host.openGuide(luna, capture, lane, file);
      focusCaptured(capture);
      if (!audio) return;
      const priority = Math.max(0, ...[...guideFiles.values()].map((guide) => guide.priority)) + 1;
      guideFiles.set(lane.trackUid, { audio, priority, lane });
      unavailableGuides.delete(lane.trackUid);
      clearAnalysis();
      message('Guide loaded. Detect hits when the guide tracks are ready.');
    });
  }

  async function loadSessionGuides(lanes, replace) {
    const capture = range;
    if (!lanes.length) {
      message('Choose an available drum track as a guide.');
      return;
    }
    const available = [];
    const failures = [];
    for (const lane of lanes) {
      message(`Opening ${lane.name} from the LUNA session…`);
      try {
        const audio = guideFiles.get(lane.trackUid)?.audio ?? await host.openSessionGuide(luna, capture, lane);
        focusCaptured(capture);
        available.push({ lane, audio });
        unavailableGuides.delete(lane.trackUid);
      } catch (error) {
        focusCaptured(capture);
        unavailableGuides.add(lane.trackUid);
        failures.push(error.message);
      }
    }
    const oldIds = [...guideFiles.keys()];
    if (available.length && replace) guideFiles.clear();
    for (const { lane, audio } of available) {
      const priority = guideFiles.get(lane.trackUid)?.priority ??
        Math.max(0, ...[...guideFiles.values()].map((guide) => guide.priority)) + 1;
      guideFiles.set(lane.trackUid, { lane, audio, priority });
    }
    const ids = [...guideFiles.keys()];
    const guidesChanged = ids.length !== oldIds.length || ids.some((id, index) => id !== oldIds[index]);
    if (guidesChanged) clearAnalysis();
    else renderTracks();
    message(failures.length ? failures[0]
      : `Guides: ${available.map(({ lane }) => lane.name).join(', ')}. Click Detect hits.`, !!failures.length);
  }

  function resetZoom() {
    viewStart = range?.start;
    viewCount = range && range.stop - range.start;
    zoomFocus = undefined;
  }

  function minimumView() {
    return Math.min(range.stop - range.start, Math.max(1, Math.round(range.rate * .08)));
  }

  function zoom(multiplier, sample) {
    if (!range || !viewCount) return;
    const total = range.stop - range.start;
    const next = Math.min(total, Math.max(minimumView(), Math.round(viewCount * multiplier)));
    const anchor = sample ?? zoomFocus ?? viewStart + viewCount / 2;
    const relative = Math.min(1, Math.max(0, (anchor - viewStart) / viewCount));
    const position = anchor < viewStart || anchor > viewStart + viewCount ? .5 : relative;
    viewStart = Math.min(range.stop - next, Math.max(range.start, Math.round(anchor - position * next)));
    viewCount = next;
    updateZoomControls();
    drawWave();
  }

  function updateZoomControls() {
    const total = range && range.stop - range.start;
    const remaining = total && total - viewCount;
    $('zoom-in').disabled = busy || !total || viewCount <= minimumView();
    $('zoom-out').disabled = busy || !remaining;
    $('zoom-fit').disabled = busy || !remaining;
    $('wave-pan').disabled = busy || !remaining;
    $('wave-pan').value = remaining ? Math.round((viewStart - range.start) / remaining * 1000) : 0;
    $('zoom-span').textContent = total
      ? `${((viewStart - range.start) / range.rate).toFixed(2)} to ${((viewStart + viewCount - range.start) / range.rate).toFixed(2)} s`
      : '';
  }

  function waveformPeak(preview, left, right) {
    let peak = 0;
    if (right - left >= preview.block) {
      const first = Math.max(0, Math.floor((left - range.start) / preview.block));
      const end = Math.min(preview.wave.length, Math.ceil((right - range.start) / preview.block));
      for (let bin = first; bin < end; bin++) peak = Math.max(peak, preview.wave[bin]);
    } else {
      const first = Math.max(0, Math.floor(left + preview.origin));
      const end = Math.min(preview.audio.frames, Math.ceil(right + preview.origin));
      for (let frame = first; frame < end; frame++) {
        for (let channel = 0; channel < preview.audio.channels; channel++) {
          peak = Math.max(peak, Math.abs(preview.audio.sample(frame, channel)));
        }
      }
    }
    return peak;
  }

  function drawWave() {
    if (document.hidden) return;
    const palette = ui.theme();
    $('wave-empty').hidden = previews.length > 0 || hits.length > 0;
    const canvas = $('wave');
    const { width, height } = canvas.getBoundingClientRect();
    if (!width || !height) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const ctx = canvas.getContext('2d');
    ctx.scale(ratio, ratio);
    if (!range || !viewCount) return;
    const x = (sample) => (sample - viewStart) * width / viewCount;
    ctx.strokeStyle = palette.grid;
    for (let grid = 0; grid <= 8; grid++) {
      const pos = Math.round(width * grid / 8) + 0.5;
      ctx.beginPath();
      ctx.moveTo(pos, 0);
      ctx.lineTo(pos, height);
      ctx.stroke();
    }
    const count = previews.length;
    for (const [i, preview] of previews.entries()) {
      const center = (i + .5) * height / count;
      const depth = height / count * .42;
      ctx.strokeStyle = palette.wave;
      ctx.beginPath();
      const columns = Math.ceil(width);
      for (let j = 0; j < columns; j++) {
        const left = viewStart + j * viewCount / columns;
        const right = viewStart + (j + 1) * viewCount / columns;
        const peak = waveformPeak(preview, left, right) * depth / preview.max;
        const pos = j + .5;
        ctx.moveTo(pos, center - peak);
        ctx.lineTo(pos, center + peak);
      }
      ctx.stroke();
      ctx.fillStyle = palette.text;
      ctx.font = palette.font;
      ctx.fillText(preview.name, 8, i * height / count + 14, Math.max(1,width-16));
    }
    for (const hit of hits) {
      if (hit.sample < viewStart || hit.sample >= viewStart + viewCount) continue;
      ctx.strokeStyle = hit.enabled ? palette.hit : palette.inactive;
      ctx.beginPath();
      ctx.moveTo(x(hit.sample), 0);
      ctx.lineTo(x(hit.sample), height);
      ctx.stroke();
    }
    for (const row of plan?.rows ?? []) {
      if (!row.delta || row.sample + row.delta < viewStart || row.sample + row.delta >= viewStart + viewCount) continue;
      ctx.strokeStyle = palette.target;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(x(row.sample + row.delta), 0);
      ctx.lineTo(x(row.sample + row.delta), height);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    const highlighted = joinCandidates.find(({ key }) => key === selectedJoinKey);
    if (highlighted && highlighted.sample >= viewStart && highlighted.sample <= viewStart + viewCount) {
      ctx.strokeStyle = palette.target;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(x(highlighted.sample), 0);
      ctx.lineTo(x(highlighted.sample), height);
      ctx.stroke();
      ctx.lineWidth = 1;
    }
    for (const warning of joinReview?.warnings ?? []) {
      if (warning.sample < viewStart || warning.sample > viewStart + viewCount) continue;
      const position = Math.min(width - 1, x(warning.sample));
      ctx.strokeStyle = palette.danger;
      ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(position, 0);
      ctx.lineTo(position, height);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  function renderHits(focusId) {
    const body = $('hits');
    const scroller = body.closest('.table-wrap');
    const scroll = scroller.scrollTop;
    body.replaceChildren();
    const planned = new Map((plan?.rows ?? []).map((row) => [row.id, row]));
    let focus;
    for (const hit of hits) {
      const element = document.createElement('tr');
      element.classList.toggle('inactive', !hit.enabled);
      const use = document.createElement('input');
      use.type = 'checkbox';
      use.dataset.tip = 'use-hit';
      use.checked = hit.enabled;
      use.setAttribute('aria-label', 'Use this hit');
      use.onchange = () => {
        hit.enabled = use.checked;
        rebuild(hit.id);
      };
      const offset = document.createElement('input');
      offset.type = 'number';
      offset.dataset.tip = 'hit-time';
      offset.step = 'any';
      offset.min = '0';
      offset.max = String((range.stop - range.start - 1) / range.rate * 1000);
      offset.value = ((hit.sample - range.start) / range.rate * 1000).toFixed(4);
      offset.setAttribute('aria-label', 'Hit time from selection start, in milliseconds');
      offset.onfocus = () => { zoomFocus = hit.sample; };
      offset.onkeydown = (event) => {
        if (event.key === 'Enter') offset.blur();
      };
      offset.onchange = () => {
        if (!offset.value.trim() || !offset.checkValidity()) {
          message('Enter a hit time within the captured range.', true);
        } else {
          hit.sample = range.start + Math.round(Number(offset.value) * range.rate / 1000);
          zoomFocus = hit.sample;
        }
        rebuild();
      };
      if (hit.id === focusId) focus = offset;
      const row = planned.get(hit.id);
      const amount = row ? (row.delta / range.rate * 1000).toFixed(3) : '–';
      const position = row && range.timeline.formatBarBeat(plan.toTick(row.sample + row.delta));
      const target = row?.shared ? `${position} · Linked move`
        : row?.inRange ? position : row ? 'Outside range' : '–';
      for (const value of [use, offset, hit.name, amount, target]) {
        const cell = document.createElement('td');
        if (typeof value === 'string') cell.textContent = value;
        else cell.append(value);
        element.append(cell);
      }
      body.append(element);
    }
    $('table-empty').hidden = hits.length > 0;
    scroller.scrollTop = scroll;
    focus?.focus({ preventScroll: true });
    if (focus) focus.scrollIntoView({ block: "nearest" });
  }

  function buildPlan(overrides = {}) {
    return core.timingPlan({
      ...controls(), ...overrides, range, hits, timeline: range.timeline, rate: range.rate,
      sourceBounds: range.lanes.map((lane) => ({
        name: lane.name, start: -lane.origin, stop: lane.fileFrames - lane.origin,
      })),
    });
  }

  function applyStrengthSuggestion() {
    const fullPlan = buildPlan({ strength: 100 });
    const strength = core.suggestedStrength(fullPlan.rows, range.rate);
    $('strength').value = strength;
    strengthOverride = false;
    strengthSuggested = true;
    return strength;
  }

  function acceptControl(id) {
    repairDraft = undefined;
    repairFoundation = undefined;
    if (id === 'strength') {
      strengthOverride = true;
      strengthSuggested = false;
    }
    if (paintIds.includes(id)) rebuild();
    else if (id === 'sensitivity') { flow.reviewed = false; setButtons(); }
  }

  function enableVerticalDrag(input) {
    let pointer;
    input.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || input.disabled) return;
      pointer = { id: event.pointerId, y: event.clientY, value: Number(input.value), moved: false };
      input.setPointerCapture(event.pointerId);
    });
    input.addEventListener('pointermove', (event) => {
      if (pointer?.id !== event.pointerId) return;
      const dy = pointer.y - event.clientY;
      if (!pointer.moved && Math.abs(dy) < 3) return;
      pointer.moved = true;
      input.classList.add('scrubbing');
      event.preventDefault();
      const step = Number(input.step) || 1;
      const units = Math.round(dy / (event.shiftKey ? 12 : 2));
      const value = Math.max(Number(input.min), Math.min(Number(input.max), pointer.value + units * step));
      input.value = value.toFixed(step < 1 ? 1 : 0);
    });
    const finish = (event) => {
      if (pointer?.id !== event.pointerId) return;
      const { moved } = pointer;
      pointer = undefined;
      input.classList.remove('scrubbing');
      if (moved) acceptControl(input.id);
    };
    input.addEventListener('pointerup', finish);
    input.addEventListener('pointercancel', finish);
    input.addEventListener('lostpointercapture', finish);
  }

  function joinsFor(output, overrides, cuts) {
    if (!range || !output?.slices.length) return [];
    const toFrame = (tick) => Math.round(range.timeline.seconds(tick) * range.rate);
    return core.prepareJoinReview(output, range.lanes, toFrame, range.rate, overrides, cuts);
  }

  function previewOutput() {
    if (repairDraft) return repairDraft;
    if (repairFoundation && appliedPlan) return appliedPlan;
    if (joinReview) return joinReview.plan;
    if (!fadeOverrides.size && !cutOverrides.size) return plan;
    return core.finishJoinReview(plan, joinsFor(plan, fadeOverrides, cutOverrides), false).plan;
  }

  function editSnapshot() {
    return { repairDraft, repairFoundation, appliedPlan, appliedPlaylists };
  }

  function rememberEdit(edit) {
    undoHistory.push(edit);
    redoHistory.length = 0;
  }

  async function travelHistory(redo) {
    const from = redo ? redoHistory : undoHistory;
    const into = redo ? undoHistory : redoHistory;
    const edit = from.at(-1);
    if (!edit) return;
    if (edit.repair) {
      const before = redo ? edit.before : edit.after;
      const after = redo ? edit.after : edit.before;
      await host.repairPlan(luna, range, before.appliedPlan, after.appliedPlan, before.appliedPlaylists);
    } else if (edit.sectionChange) {
      const current = await host.activePlaylistSnapshot(session,range.lanes.map((lane)=>lane.trackUid));
      const expected = redo ? edit.beforePlaylists : edit.afterPlaylists;
      if (JSON.stringify(current)!==JSON.stringify(expected)) throw new Error('Return to the expected drum playlists before Undo/Redo.');
      await host.travelSection(luna,range,edit.sectionChange,redo);
      if (!redo) await host.restorePlaylistSnapshot(session,edit.afterPlaylists,edit.beforePlaylists);
    } else if (edit.beforePlaylists) {
      await host.restorePlaylistSnapshot(session,
        redo ? edit.beforePlaylists : edit.afterPlaylists,
        redo ? edit.afterPlaylists : edit.beforePlaylists);
    }
    const state = redo ? edit.after : edit.before;
    repairDraft = state.repairDraft;
    repairFoundation = state.repairFoundation;
    appliedPlan = state.appliedPlan;
    appliedPlaylists = state.appliedPlaylists;
    from.pop();
    into.push(edit);
    flow.step = appliedPlan ? 5 : 4;
    if (!appliedPlan) sectionOutput = await host.sectionDestination(range,plan.strength);
    renderLocalJoin();
    drawWave();
    message(`${redo ? 'Redid' : 'Undid'} ${edit.label}.`);
  }
  $('undo-edit').onclick = () => run(() => travelHistory(false));
  $('redo-edit').onclick = () => run(() => travelHistory(true));

  function clearListening() {
    appliedPlan = undefined;
    appliedPlaylists = undefined;
    repairDraft = undefined;
    repairFoundation = undefined;
    repairAudio.clear();
    undoHistory.length = 0;
    redoHistory.length = 0;
    renderRepairChoices();
    markedFrame = undefined;
    selectedJoinKey = undefined;
    fadeOverrides.clear();
    cutOverrides.clear();
  }

  function renderRepairChoices() {
    $('repair-scope').replaceChildren(new Option('All mics linked', 'all'), new Option('Choose mics…', 'selected'));
    $('repair-mic-list').replaceChildren();
    $('repair-mics').hidden = true;
    for (const lane of range?.lanes ?? []) {
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.dataset.tip = 'repair-mics';
      input.value = lane.trackUid;
      input.onchange = updateRepairScope;
      label.append(input, document.createTextNode(lane.name));
      $('repair-mic-list').append(label);
    }
    for (const lane of range?.lanes ?? []) $('repair-scope').append(new Option(lane.name, lane.trackUid));
  }

  function zoomJoin(sample) {
    const size = Math.min(range.stop - range.start, Math.round(range.rate * .65));
    viewCount = size;
    viewStart = Math.min(range.stop - size, Math.max(range.start, sample - Math.round(size / 2)));
    zoomFocus = sample;
    updateZoomControls();
    drawWave();
    $('join-title').scrollIntoView({ block: 'nearest' });
  }

  function selectMarkedJoin(sample) {
    markedFrame = sample;
    selectedJoinKey = undefined;
    renderLocalJoin();
    const selected = joinCandidates.find(({ key }) => key === selectedJoinKey);
    if (selected) zoomJoin(selected.sample);
    setButtons();
  }

  function renderLocalJoin() {
    const status = $('listen-info');
    const picker = $('join-picker');
    const input = $('local-fade');
    input.dataset.editable = 'false';
    joinCandidates = [];
    if (markedFrame === undefined || !range) {
      $('join-controls').hidden = true;
      $('repair-wave').hidden = true;
      $('repair-legend').hidden = true;
      status.textContent = 'While listening in LUNA, mark a click to find nearby joins.';
      return;
    }
    const planned = joinsFor(plan, fadeOverrides, cutOverrides);
    const heardOutput = scopedOutput(appliedPlan ?? plan);
    const heard = joinsFor(plan).map((join) => {
      if (join.edge) return join;
      const slice = heardOutput.slices[join.index];
      return { ...join, sample: slice.destination, from: heardOutput.slices[join.index - 1].sourceStop, into: slice.source };
    });
    const closest = heard.sort((a, b) => Math.abs(a.sample - markedFrame) - Math.abs(b.sample - markedFrame)).slice(0, 7);
    joinCandidates = closest.sort((a, b) => a.sample - b.sample);
    const selected = joinCandidates.find(({ key }) => key === selectedJoinKey) ?? closest
      .reduce((best, join) => !best || Math.abs(join.sample - markedFrame) < Math.abs(best.sample - markedFrame) ? join : best, undefined);
    selectedJoinKey = selected?.key;
    $('join-controls').hidden = !selected;
    if (!selected) {
      status.textContent = 'No timing joins in the current edit.';
      return;
    }
    const at = (sample) => range.timeline.formatBarBeat((appliedPlan ?? plan).toTick(sample));
    const ms = (frames) => (1000 * frames / range.rate);
    $('repair-wave').hidden = repairLanes().length === 0;
    ensureRepairAudio().then(drawRepairWave).catch((error) => message(error.message, true));
    status.textContent = `Marked near ${at(markedFrame)}. ${appliedPlan ? 'Loop listens to the active LUNA playlists.' : 'Apply the preview to audition its edits.'}`;
    picker.replaceChildren(...joinCandidates.map((item) => {
      const offset = ms(item.sample - markedFrame);
      const suffix = offset === 0 ? '' : ` (${offset > 0 ? '+' : ''}${offset.toFixed(0)} ms)`;
      return new Option(`${at(item.sample)}${suffix}`, item.key);
    }));
    picker.value = selected.key;
    const edit = planned.find(({ key }) => key === selected.key);
    const note = $('fade-note');
    $('local-cut').value = ((cutOverrides.get(selected.key) ?? 0) * 1000 / range.rate).toFixed(2);
    if (!edit) {
      input.value = '';
      note.textContent = 'The current timing preview has moved this join. Apply it before marking the new joins.';
      return;
    }
    const output = scopedOutput(previewOutput());
    const chosen = edit.edge
      ? output.edgeFadeOverrides?.[edit.edge] ?? edit.frames
      : output.slices[edit.index].crossfade;
    const shift = edit.edge ? 0 : output.slices[edit.index].destination - edit.sample;
    $('local-cut').value = (shift * 1000 / range.rate).toFixed(2);
    // A shifted automatic cut can have more fade room than the original cut.
    // Show its actual fade, so a later manual repair starts from what plays.
    input.dataset.editable = String(Math.max(edit.maxFrames, chosen) > 0);
    input.max = String(Math.max(Math.floor(ms(edit.maxFrames) * 100), Math.ceil(ms(chosen) * 100)) / 100);
    input.value = ms(chosen).toFixed(2);
    const applied = selected.edge ? appliedPlan?.edgeFadeOverrides?.[selected.edge] ?? selected.frames
      : scopedOutput(appliedPlan)?.slices[selected.index]?.crossfade;
    const scope = $('repair-scope').value === 'selected' ? repairLanes().map((lane) => lane.name).join(', ') || 'Choose repair mics'
      : $('repair-scope').selectedOptions[0].textContent;
    const cutNote = shift ? ` Cut ${(Math.abs(shift) * 1000 / range.rate).toFixed(2)} ms ${shift < 0 ? 'earlier' : 'later'} · ${scope}.` : '';
    $('repair-legend').hidden = false;
    drawRepairWave();
    note.textContent = (edit.maxFrames <= 0 ? 'This join has no shared audio available for a fade.'
      : edit.manual === undefined ? `Shared fade · up to ${input.max} ms here.`
        : applied === chosen && appliedPlan ? 'Shared fade override applied to this comparison.'
          : 'Fade override set.') + cutNote +
          (repairDraft ? ' Preview pending. Apply repair commits it. Apply repair and loop also auditions it.' : '');
  }

  async function stopAudition() {
    const state = audition;
    if (!state) return;
    audition = undefined;
    state.release?.();
    await host.restoreJoinLoop(state.transport, state.before);
    setButtons();
  }

  async function loopJoin() {
    const selected = joinCandidates.find(({ key }) => key === selectedJoinKey);
    if (!selected) return;
    const { transport } = session;
    const before = host.joinLoopState(transport);
    const source = appliedPlan ?? plan;
    const start = source.toTick(Math.max(0, selected.sample - Math.round(range.rate * .8)));
    const stop = source.toTick(selected.sample + Math.round(range.rate * 1.2));
    const state = { transport, before };
    audition = state;
    try {
      await host.playJoinLoop(transport, start, stop);
      state.release = transport.playing.onChange(() => {
        if (!transport.playing.value && audition === state && !busy) {
          stopAudition().catch((error) => message(error.message, true));
        }
      });
      message('Looping the selected join on LUNA’s active playlists.');
    } catch (error) {
      await stopAudition().catch(() => {});
      throw error;
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden && audition && !busy) {
      stopAudition().catch((error) => message(error.message, true));
    }
  });

  $('mark-join').onclick = () => {
    const transport = session.transport;
    const tick = transport.playing.value ? transport.tick : transport.location.value?.tick ?? transport.playStart.value;
    if (!Number.isFinite(tick)) {
      message('LUNA did not report the playhead position.', true);
      return;
    }
    // The click normally comes a little after the artifact. Include later joins as alternatives.
    const elapsed = range.timeline.seconds(tick) - (transport.playing.value ? .18 : 0);
    selectMarkedJoin(Math.max(0, Math.round(elapsed * range.rate)));
  };
  $('join-picker').onchange = () => {
    selectedJoinKey = $('join-picker').value;
    const selected = joinCandidates.find(({ key }) => key === selectedJoinKey);
    if (selected) zoomJoin(selected.sample);
    renderLocalJoin();
    setButtons();
  };
  $('loop-join').onclick = () => run(audition ? async () => {
    await stopAudition();
    message('Loop stopped. LUNA’s previous loop and play-start settings are restored.');
  } : loopJoin, true);
  function scopedOutput(output) {
    if (!output) return output;
    const id = $('repair-scope').value;
    const first = repairLanes()[0]?.trackUid;
    return output.byTrack?.[id === 'all' || id === 'selected' ? first : id] ?? output;
  }

  function repairLanes() {
    const scope = $('repair-scope').value;
    const chosen = new Set([...$('repair-mic-list').querySelectorAll('input:checked')].map((input) => input.value));
    return (range?.lanes ?? []).filter((lane) => scope === 'all' ||
      (scope === 'selected' ? chosen.has(lane.trackUid) : lane.trackUid === scope));
  }

  function stageRepair(length, shift) {
    const join = joinsFor(plan).find(({ key }) => key === selectedJoinKey);
    if (!join) throw new Error('Mark the join again before repairing it.');
    repairFoundation ??= appliedPlan ?? previewOutput();
    const output = repairDraft ?? repairFoundation;
    const before = editSnapshot();
    const targets = repairLanes();
    if (!targets.length) throw new Error('Choose at least one repair mic.');
    const byTrack = { ...output.byTrack };
    for (const lane of targets) {
      const base = output.byTrack?.[lane.trackUid] ?? output;
      byTrack[lane.trackUid] = core.repairJoin(base, plan, join, length, shift, [lane]);
    }
    repairDraft = { ...output, byTrack };
    rememberEdit({ before, after: editSnapshot(), label: 'repair preview' });
    renderLocalJoin();
    drawWave();
    setButtons();
    drawRepairWave();
    message('Repair preview ready. Apply repair commits it. Apply repair and loop also auditions it.');
  }

  function acceptRepair() {
    const fade = $('local-fade');
    const cut = $('local-cut');
    if (![fade, cut].every((input) => input.value.trim() && input.checkValidity())) {
      message('Enter a fade within its displayed limit and a cut offset from -10 to +10 ms.', true);
      return;
    }
    try {
      stageRepair(Math.round(Number(fade.value) * range.rate / 1000),
        Math.round(Number(cut.value) * range.rate / 1000));
    } catch (error) {
      message(error.message, true);
      renderLocalJoin();
    }
  }
  $('local-fade').onchange = acceptRepair;
  $('local-cut').onchange = acceptRepair;
  function updateRepairScope() {
    $('repair-mics').hidden = $('repair-scope').value !== 'selected';
    renderLocalJoin();
    drawWave();
    setButtons();
  }
  $('repair-scope').onchange = updateRepairScope;
  $('repair-use-selection').onclick = () => run(async () => {
    const selection = await host.readSelection(session);
    for (const input of $('repair-mic-list').querySelectorAll('input')) {
      const lane = range.lanes.find((item) => item.trackUid === input.value);
      input.checked = selection.trackUids.includes(input.value) || selection.playlistUids.includes(lane.playlistUid) ||
        selection.playlistUids.includes(session.playlistFor(lane.track)?.id);
    }
    updateRepairScope();
  });
  function nudgeCut(direction) {
    const input = $('local-cut');
    input.value = String(Math.max(-10, Math.min(10, Number(input.value) + direction * 5)));
    acceptRepair();
  }
  $('cut-earlier').onclick = () => nudgeCut(-1);
  $('cut-later').onclick = () => nudgeCut(1);
  $('reset-join').onclick = () => {
    const join = joinsFor(plan).find(({ key }) => key === selectedJoinKey);
    if (!join) return;
    const base = scopedOutput(repairFoundation ?? plan);
    const length = join.edge ? base.edgeFadeOverrides?.[join.edge] ?? join.frames
      : base.slices[join.index].crossfade;
    const shift = join.edge ? 0 : base.slices[join.index].destination - join.sample;
    try { stageRepair(length, shift); } catch (error) { message(error.message, true); }
  };

  $('suggest-repair').onclick = () => run(async () => {
    const capture = range;
    const selected = joinsFor(plan).find(({ key }) => key === selectedJoinKey);
    if (!selected) throw new Error('Mark a join first.');
    const targets = repairLanes();
    const toFrame = (tick) => Math.round(range.timeline.seconds(tick) * range.rate);
    const reference = scopedOutput(appliedPlan ?? previewOutput());
    const joins = core.prepareJoinReview(reference, targets, toFrame, range.rate)
      .filter((join) => join.edge ? join.edge === selected.edge : join.index === selected.index);
    for (const join of joins) {
      join.options = join.options.filter((option) => Math.abs(join.sample + option.shift - selected.sample) <= range.rate * .01);
    }
    for (const lane of targets) {
      message(`Finding repair on ${lane.name}…`);
      let audio = repairAudio.get(lane.trackUid) ?? guideFiles.get(lane.trackUid)?.audio;
      if (!audio) audio = await host.openSessionGuide(luna, capture, lane);
      focusCaptured(capture);
      repairAudio.set(lane.trackUid, audio);
      core.scoreTrackJoins(joins, audio, lane, toFrame);
      await new Promise(requestAnimationFrame);
    }
    const result = core.finishJoinReview(reference, joins, true);
    const change = result.adjustments[0];
    if (!change) {
      message('No better repair was predicted here. Try a manual cut offset and audition it.');
      return;
    }
    stageRepair(change.newLength, joins[0].sample + change.shift - selected.sample);
  });

  async function commitRepair(loop) {
    if (!repairDraft || !appliedPlan) throw new Error('Apply to playlists once before repairing this pass.');
    const before = editSnapshot();
    message('Applying repair to the active DrumConform playlists…');
    applyingAudio = true;
    let result;
    try {
      result = await host.repairPlan(luna, range, appliedPlan, repairDraft, appliedPlaylists);
      appliedPlan = repairDraft;
      repairDraft = undefined;
      repairFoundation = appliedPlan;
      rememberEdit({
        before: { ...before, repairDraft: undefined, repairFoundation: before.appliedPlan },
        after: editSnapshot(), repair: true, label: 'playlist repair',
      });
      renderLocalJoin();
      drawWave();
    } finally {
      applyingAudio = false;
    }
    if (loop) await loopJoin();
    message(`Repair applied on the same playlists · ${result.count} ${result.count === 1 ? 'mic' : 'mics'}.${loop ? ' Looping the repaired join.' : ''}`);
  }
  $('apply-repair').onclick = () => run(() => commitRepair(false));
  $('apply-repair-loop').onclick = () => run(() => commitRepair(true));

  async function ensureRepairAudio() {
    const capture = range;
    const lane = repairLanes()[0];
    if (!lane || repairAudio.has(lane.trackUid)) return;
    const audio = guideFiles.get(lane.trackUid)?.audio ?? await host.openSessionGuide(luna, capture, lane);
    if (capture !== range) return;
    repairAudio.set(lane.trackUid, audio);
  }

  function drawRepairWave() {
    if (document.hidden) return;
    const palette = ui.theme();
    const canvas = $('repair-wave');
    if (canvas.hidden || !range) return;
    const lane = repairLanes()[0];
    const audio = lane && (repairAudio.get(lane.trackUid) ?? guideFiles.get(lane.trackUid)?.audio);
    if (!audio) return;
    const baseJoin = joinsFor(plan).find(({ key }) => key === selectedJoinKey);
    if (!baseJoin) return;
    const { width, height } = canvas.getBoundingClientRect();
    const ratio = Math.min(devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const ctx = canvas.getContext('2d');
    ctx.scale(ratio, ratio);
    const current = scopedOutput(appliedPlan ?? plan);
    const proposed = scopedOutput(previewOutput());
    const currentCut = baseJoin.edge ? baseJoin.sample : current.slices[baseJoin.index].destination;
    const nextCut = baseJoin.edge ? baseJoin.sample : proposed.slices[baseJoin.index].destination;
    const start = Math.min(currentCut, nextCut) - Math.round(range.rate * .035);
    const end = Math.max(currentCut, nextCut) + Math.round(range.rate * .035);
    const x = (sample) => (sample - start) * width / (end - start);
    const read = (frame) => frame >= 0 && frame < audio.frames ? audio.sample(frame, 0) : 0;
    function sampleAt(output, frame) {
      const index = output.slices.findIndex((slice) => frame >= slice.destination && frame < slice.end);
      if (index < 0) return read(frame + lane.origin);
      const slice = output.slices[index];
      const next = output.slices[index + 1];
      const original = read(frame - slice.delta + lane.origin);
      if (!next?.crossfade || frame < next.destination - next.crossfade) return original;
      const mix = (frame - next.destination + next.crossfade + .5) / next.crossfade;
      return (1 - mix) * original + mix * read(frame - next.delta + lane.origin);
    }
    const rows = [[current, 'Current', palette.text], [proposed, 'Proposed', palette.target]];
    let max = .01;
    for (const [output] of rows) for (let frame = start; frame < end; frame++) max = Math.max(max, Math.abs(sampleAt(output, frame)));
    for (const [index, [output, label, color]] of rows.entries()) {
      const center = (index + .5) * height / 2 + 6;
      const depth = height * .17 / max;
      ctx.font = palette.font;
      ctx.fillStyle = color;
      ctx.fillText(`${label} · ${lane.name}`, 7, index * height / 2 + 13);
      const cut = baseJoin.edge ? baseJoin.sample : output.slices[baseJoin.index].destination;
      const fade = baseJoin.edge ? output.edgeFadeOverrides?.[baseJoin.edge] ?? baseJoin.frames : output.slices[baseJoin.index].crossfade;
      ctx.fillStyle = color;
      ctx.globalAlpha = .12;
      ctx.fillRect(x(cut - fade), index * height / 2, x(cut) - x(cut - fade), height / 2);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = color;
      ctx.beginPath();
      for (let column = 0; column < width; column++) {
        const frame = start + Math.round(column * (end - start) / width);
        const value = sampleAt(output, frame);
        if (!column) ctx.moveTo(column, center - value * depth);
        else ctx.lineTo(column, center - value * depth);
      }
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(x(cut), index * height / 2);
      ctx.lineTo(x(cut), (index + 1) * height / 2);
      ctx.stroke();
    }
    $('repair-legend').textContent = `White · current cut. Yellow · proposed cut and fade. ${((end - start) * 1000 / range.rate).toFixed(0)} ms shown.`;
  }

  function renderJoinReview() {
    const auto = $('join-mode').value === 'auto';
    $('join-mode-help').textContent = auto ? 'Reviews every mic for cleaner cuts and fades before Apply.'
      : 'Uses the Crossfade setting. Analyze joins to check the preview.';
    const status = $('join-summary');
    const list = $('join-warnings');
    list.replaceChildren();
    list.hidden = !(joinReview?.warnings.length || joinReview?.adjustments.length);
    if (!joinReview) {
      status.textContent = plan?.rows.length
        ? auto ? 'Auto checks the joins before Apply. Analyze now to see the results.'
          : 'Analyze to check the planned joins across the drum tracks.'
        : 'Detect hits to check for risky edits.';
      return;
    }
    const { scanned, total, adjusted, warnings, adjustments, unavailable, joins } = joinReview;
    if (!joins) {
      status.textContent = 'No joins between differently timed slices.';
      return;
    }
    const scan = `Checked ${scanned} of ${total} tracks`;
    const result = warnings.length ? `${warnings.length} ${scanned < total ? 'possible' : 'remaining'} risky ${warnings.length === 1 ? 'join' : 'joins'}`
      : scanned ? 'No risky joins flagged' : 'No audio could be checked';
    const coverage = unavailable.length ? ` Could not read ${unavailable.join(', ')}.` : '';
    const adjustment = auto ? scanned < total ? ' · Used the original fade plan' : ` · ${adjusted} joins adjusted` : '';
    status.textContent = `${scan} · ${result}${adjustment}.${coverage}`;
    const unresolved = new Set(warnings.map((warning) => warning.sample));
    const findings = [...warnings, ...adjustments.filter((edit) => !unresolved.has(edit.sample))];
    for (const warning of findings) {
      const item = document.createElement('li');
      const label = range.timeline.formatBarBeat(plan.toTick(warning.sample));
      const control = button(label, () => selectMarkedJoin(warning.sample));
      control.dataset.tipText = 'Locate this predicted join in the preview. After Apply, mark and audition it before committing a repair.';
      const fade = (1000 * warning.length / range.rate).toFixed(1);
      const edge = warning.edge ? ' · selection edge' : '';
      const detail = document.createElement('span');
      const cut = warning.shift ? ` · cut ${(1000 * Math.abs(warning.shift) / range.rate).toFixed(2)} ms ${warning.shift < 0 ? 'earlier' : 'later'}` : '';
      const change = warning.newLength === undefined ? '' : ` → ${(1000 * warning.newLength / range.rate).toFixed(1)} ms`;
      item.classList.toggle('adjusted-join', !!change);
      detail.textContent = `${warning.track} · ${warning.reason} · ${fade} ms${change}${cut}${edge}`;
      item.append(control, detail);
      list.append(item);
    }
  }

  async function reviewJoins() {
    const capture = range;
    const original = plan;
    const toFrame = (tick) => Math.round(capture.timeline.seconds(tick) * capture.rate);
    const joins = core.prepareJoinReview(original, capture.lanes, toFrame, capture.rate, fadeOverrides, cutOverrides);
    const unavailable = [];
    let scanned = 0;
    if (joins.length) {
      for (const lane of capture.lanes) {
        message(`Checking joins on ${lane.name}…`);
        await new Promise(requestAnimationFrame);
        focusCaptured(capture);
        let audio;
        try {
          audio = guideFiles.get(lane.trackUid)?.audio ?? await host.openSessionGuide(luna, capture, lane);
        } catch {
          unavailable.push(lane.name);
          continue;
        }
        focusCaptured(capture);
        core.scoreTrackJoins(joins, audio, lane, toFrame);
        scanned++;
      }
    }
    focusCaptured(capture);
    const auto = $('join-mode').value === 'auto';
    const result = core.finishJoinReview(original, joins, auto && scanned === capture.lanes.length);
    joinReview = { ...result, scanned, total: capture.lanes.length, unavailable, joins: joins.length };
    renderJoinReview();
    renderLocalJoin();
    drawWave();
  }

  function rebuild(focusId) {
    sectionOutput = undefined;
    flow.reviewed = false;
    undoHistory.length = 0;
    redoHistory.length = 0;
    repairDraft = undefined;
    repairFoundation = undefined;
    appliedPlan = undefined;
    appliedPlaylists = undefined;
    joinReview = undefined;
    hits.sort((a, b) => a.sample - b.sample || a.id - b.id);
    plan = undefined;
    let issues = [];
    if (range && hits.length) {
      try {
        plan = buildPlan();
        issues = plan.issues;
      } catch (error) {
        issues = [error.message];
      }
    }
    const shared = plan?.rows.filter((row) => row.shared).length ?? 0;
    const sharedSummary = shared ? ` · ${shared} kept together in timing` : '';
    $('stats').textContent = range
      ? `${hits.filter((hit) => hit.enabled).length} hits · ${plan?.slices.length ?? 0} slices per track${sharedSummary}`
      : 'No selection captured';
    $('groove-display').textContent = groove
      ? `Target is ${groove.name} · ${groove.slots.length} timed steps` : 'Target is the session grid.';
    const grid = $('grid');
    $('active-target').textContent = groove
      ? `Following ${groove.name}` : `Following the session grid · ${grid.selectedOptions[0].textContent}`;
    const list = $('issues');
    list.replaceChildren(...issues.map((issue) => {
      const element = document.createElement('li');
      element.textContent = issue;
      return element;
    }));
    list.hidden = !issues.length;
    renderHits(focusId);
    renderJoinReview();
    renderLocalJoin();
    drawWave();
    setButtons();
  }

  function setGroove(newGroove, kind = 'groove') {
    grooveRevision++;
    groove = newGroove;
    $('target-kind').value = newGroove ? kind : 'grid';
    rebuild();
  }

  function grooveFromMidi(midi) {
    const step = Luna.TICKS_PER_BEAT * 4 / Number($('grid').value);
    return core.makeGroove({
      name: midi.name, origin: midi.startTick,
      period: Math.ceil((midi.stopTick - midi.startTick) / step) * step,
      step, positions: midi.notes,
    });
  }

  $('capture').onclick = () => run(async () => {
    const current = session;
    const [selection, engineRate] = await Promise.all([host.readSelection(current), host.engineSampleRate(luna)]);
    const captured = await host.captureSectionAudio(current, selection, engineRate);
    if (session?.uid !== current.uid) throw new Error('The LUNA session changed.');
    range = captured;
    if (!flow.reference) currentPass = undefined;
    flow.step = 2;
    flow.reviewed = false;
    clearListening();
    resetZoom();
    guideFiles.clear();
    unavailableGuides.clear();
    clearAnalysis();
    const suggested = hasGui ? core.suggestGuides(range.lanes) : [];
    $('guide-panel').open = !suggested.length;
    if (suggested.length) {
      await loadSessionGuides(suggested, true);
      $('guide-panel').open = !guideFiles.size;
    }
    else message('Choose guide tracks from the captured list.');
  });

  $('guide-auto').onclick = () => run(() => loadSessionGuides(core.suggestGuides(range.lanes), true));
  $('guide-selected').onclick = () => run(async () => {
    const capture = range;
    const selection = await host.readSelection(session);
    focusCaptured(capture);
    const chosen = capture.lanes.filter((lane) => selection.trackUids.includes(lane.trackUid) ||
      selection.playlistUids.includes(lane.playlistUid));
    if (!chosen.length) {
      throw new Error('Select a guide track from the captured drum tracks in LUNA.');
    }
    await loadSessionGuides(chosen, true);
  });
  $('defaults').onclick = () => {
    const controls = document.querySelectorAll('.settings input, #grid, #join-mode');
    const redetect = hits.length && $('sensitivity').value !== $('sensitivity').defaultValue;
    for (const input of controls) {
      input.value = input.tagName === 'SELECT'
        ? [...input.options].find((option) => option.defaultSelected).value : input.defaultValue;
    }
    strengthOverride = false;
    strengthSuggested = false;
    fadeOverrides.clear();
    cutOverrides.clear();
    rebuild();
    message(redetect ? 'Conform defaults restored. Click Detect hits to use the reset sensitivity.'
      : 'Conform defaults restored.');
  };
  $('join-mode').onchange = () => rebuild();
  $('review-joins').onclick = () => run(async () => {
    await reviewJoins();
    message($('join-summary').textContent);
  });
  $('strength-auto').onclick = () => run(async () => {
    const suggested = applyStrengthSuggestion();
    rebuild();
    message(`Strength suggested at ${suggested}%. Drag or type the value to override it.`);
  });

  $('analyze').onclick = () => run(async () => {
    const capture = range;
    const sensitivity = readNumber('sensitivity');
    message('Reading guide samples…');
    const guides = [];
    for (const { audio, lane, priority } of [...guideFiles.values()].sort((a, b) => a.priority - b.priority)) {
      await new Promise(requestAnimationFrame);
      focusCaptured(capture);
      const result = core.analyzeGuide(audio, range.start + lane.origin, range.stop + lane.origin, sensitivity);
      guides.push({
        name: lane.name, wave: result.wave, block: result.block, audio, origin: lane.origin,
        max: result.wave.reduce((peak, value) => Math.max(peak, value), .25),
        hits: result.hits.map((hit) => ({ sample: range.start + hit.offset, peak: hit.peak, name: lane.name })),
      });
    }
    previews = guides;
    flow.detected = detectionSignature();
    hits = core.mergeHits(guides, Math.round(range.rate * .018))
      .map((hit) => ({ ...hit, id: ++nextHitId, enabled: true }));
    let suggested;
    if (!strengthOverride && hits.length) suggested = applyStrengthSuggestion();
    rebuild();
    message(!hits.length ? 'No hits found. Raise sensitivity or add a hit manually.'
      : suggested === undefined ? 'Review the hits and moves before applying.'
      : `Strength suggested at ${suggested}%. Review the hits and moves before applying.`);
  });

  $('add-hit').onclick = () => {
    if (busy || !range || appliedPlan) return;
    const sample = Math.floor(viewStart + viewCount / 2);
    const hit = { id: ++nextHitId, sample, enabled: true, name: 'Manual' };
    hits.push(hit);
    rebuild(hit.id);
  };
  $('wave').ondblclick = (event) => {
    if (busy || !range || appliedPlan) return;
    const rect = $('wave').getBoundingClientRect();
    const pos = Math.min(.999999999, Math.max(0, (event.clientX - rect.left) / rect.width));
    const sample = viewStart + Math.floor(pos * viewCount);
    const hit = { id: ++nextHitId, sample, enabled: true, name: 'Manual' };
    hits.push(hit);
    rebuild(hit.id);
  };
  $('sensitivity').onchange = () => acceptControl('sensitivity');
  for (const id of paintIds) $(id).onchange = () => acceptControl(id);
  for (const id of dragIds) enableVerticalDrag($(id));
  $('zoom-in').onclick = () => zoom(.5);
  $('zoom-out').onclick = () => zoom(2);
  $('zoom-fit').onclick = () => {
    resetZoom();
    updateZoomControls();
    drawWave();
  };
  $('wave-pan').oninput = () => {
    viewStart = range.start + Math.round((range.stop - range.start - viewCount) * Number($('wave-pan').value) / 1000);
    zoomFocus = undefined;
    updateZoomControls();
    drawWave();
  };
  $('wave').addEventListener('wheel', (event) => {
    if (busy || !range || !event.deltaY || !(event.metaKey || event.ctrlKey)) return;
    event.preventDefault();
    const rect = $('wave').getBoundingClientRect();
    const sample = viewStart + (event.clientX - rect.left) / rect.width * viewCount;
    zoom(event.deltaY < 0 ? .5 : 2, sample);
  }, { passive: false });

  $('extract').onclick = () => run(async () => {
    const step = Luna.TICKS_PER_BEAT * 4 / Number($('grid').value);
    setGroove(core.makeGroove({
      positions: hits.filter((hit) => hit.enabled).map((hit) => ({
        tick: range.timeline.tickAtSeconds(hit.sample / range.rate),
      })),
      origin: range.startTick, period: range.stopTick - range.startTick, step,
      name: 'Drum groove',
    }));
    if (flow.reference) {
      const referenceGroove = groove;
      const destination = referenceReturn; referenceReturn = undefined;
      if (destination) restoreDraft(destination);
      else { range = undefined; clearListening(); resetZoom(); guideFiles.clear(); clearAnalysis(); }
      flow.reference = false;
      setGroove(referenceGroove);
      flow.step = range ? 3 : 1;
      message(range ? 'Reference groove ready for the captured destination drums. Review Strength and continue.'
        : 'Reference groove ready. Now select the destination drums in LUNA and Capture selection.');
    } else message('Captured the timing of the enabled hits.');
  });
  $('use-midi').onclick = () => run(async () => {
    setGroove(grooveFromMidi(await host.captureMidi(session)), 'midi');
    message('Captured note timing from the selected MIDI clip.');
  });
  $('groove-file').onchange = () => run(async () => {
    const input = $('groove-file');
    const file = input.files[0];
    input.value = '';
    if (!file) return;
    if (/\.json$/i.test(file.name)) {
      setGroove(core.readGroove(await file.text()));
    } else {
      const midi = core.readMidi(await file.arrayBuffer(), Luna.TICKS_PER_BEAT);
      setGroove(grooveFromMidi({
        name: file.name.replace(/\.midi?$/i, ''), startTick: 0,
        stopTick: Math.max(Luna.TICKS_PER_BEAT, midi.endTick), notes: midi.positions,
      }));
    }
    message('Groove loaded.');
  });
  $('clear-groove').onclick = () => {
    setGroove(undefined);
    message('Following the session grid. Review the preview before applying.');
  };
  $('save-groove').onclick = () => run(async () => {
    if (!session) throw new Error('Open a LUNA session to save this groove.');
    const storage = await host.applicationStorage(session);
    await storage.add('groove', 'active', null);
    await storage.set('groove', 'active', groove);
    message('Groove saved in this LUNA session.');
  });
  $('groove-text').onclick = () => {
    const field = $('groove-json');
    field.value = groove ? JSON.stringify(groove) : '';
    ui.openPanel('groove-dialog');
    field.select();
  };
  $('load-groove-text').onclick = () => {
    try {
      const imported = core.readGroove($('groove-json').value);
      setGroove(imported);
      ui.closePanel('groove-dialog');
      message('Groove loaded.');
    } catch (error) {
      $('groove-json').setCustomValidity(error.message);
      $('groove-json').reportValidity();
      $('groove-json').setCustomValidity('');
    }
  };
  $('midi-out').onclick = () => run(async () => {
    const current = session;
    const midi = await host.captureMidi(current);
    const notes = core.conformMidi(midi.notes, { ...controls(), origin: midi.startTick });
    if (session?.uid !== current.uid) throw new Error('The LUNA session changed.');
    await host.applyMidi(current, midi, notes);
    message('Created a DrumConform MIDI track. Assign an instrument to audition it.');
  });

  function elapsedSince(started) {
    const seconds = Math.floor((performance.now() - started) / 1000);
    if (!seconds) return 'under 1s';
    return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  }

  async function applyAudio() {
    // run() marks the interface busy before this handler; check the real prerequisites here.
    const check = DrumConformFlow.status({ ...workflowFacts(), busy: false });
    if (!check.canApply) throw new Error(check.blocker);
    const capture = range;
    const approvedOutput = sectionOutput;
    const started = performance.now();
    applyingAudio = true;
    const indicator = $('apply-progress');
    const counter = $('apply-counter');
    const updateElapsed = () => { $('apply-elapsed').textContent = elapsedSince(started); };
    const timer = setInterval(updateElapsed, 1000);
    indicator.hidden = false;
    updateElapsed();
    try {
      if (!repairDraft && $('join-mode').value === 'auto' && !joinReview) await reviewJoins();
      const selectedPlan = previewOutput();
      const historyBefore = editSnapshot();
      const beforePlaylists = await host.activePlaylistSnapshot(session, capture.lanes.map((lane) => lane.trackUid));
      const result = await host.applyPlan(luna, capture, selectedPlan, (phase, done, total) => {
        if (total) {
          counter.max = total;
          counter.value = done;
          message(`${phase} · ${done} / ${total}`);
        } else {
          counter.removeAttribute('value');
          message(`${phase}…`);
        }
        updateElapsed();
      }, approvedOutput);
      appliedPlan = selectedPlan;
      passName = result.name;
      flow.step = 5;
      currentPass = undefined;
      repairDraft = undefined;
      repairFoundation = selectedPlan;
      const afterPlaylists = await host.activePlaylistSnapshot(session, capture.lanes.map((lane) => lane.trackUid));
      appliedPlaylists = afterPlaylists;
      rememberEdit({ before: historyBefore, after: editSnapshot(), beforePlaylists, afterPlaylists, sectionChange:result.sectionChange, label: result.reused ? `${result.name} section` : result.name });
      renderLocalJoin();
      drawWave();
      const review = joinReview?.warnings.length || joinReview?.unavailable.length ? ' See Join review.' : '';
      message(`Done in ${elapsedSince(started)}. ${result.reused ? 'Section added. ' : ''}${result.name} is active on ${result.count} tracks.${review}`);
    } catch (error) {
      throw new Error(`Apply failed after ${elapsedSince(started)}. ${error.message}`, { cause: error });
    } finally {
      clearInterval(timer);
      indicator.hidden = true;
      applyingAudio = false;
    }
  }
  $('apply').onclick = () => run(repairDraft && appliedPlan ? () => commitRepair(false) : applyAudio);

  window.addEventListener('keydown', (event) => {
    if (applyingAudio && (event.code === 'Space' || event.code === 'Enter' || event.code === 'NumpadEnter')) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, { capture: true });

  async function restoreGroove(current, revision) {
    const storage = await host.applicationStorage(current);
    if (session !== current || revision !== grooveRevision) return;
    const stored = storage.value('groove', 'active').value;
    if (stored) {
      groove = core.readGroove(JSON.stringify(stored));
      $('target-kind').value = 'groove';
      rebuild();
    }
  }

  function paintConnection() {
    const online = luna.status.value === 'connected';
    $('connection-dot').classList.toggle('online', online && !!session);
    $('session-name').textContent = !online ? 'Reconnecting to LUNA'
      : session ? session.name.value ?? 'LUNA session'
        : bindingTarget ? 'Reading LUNA session' : 'No LUNA session open';
    setButtons();
  }

  async function bindSession() {
    const current = luna.sessions.current();
    if (current === bindingTarget) return;
    currentPass = undefined; referenceReturn = undefined;
    ui.dismissPanels(false);
    Object.assign(flow, { step: 1, reviewed: false, reference: false, detected: undefined });
    clearTimeout(bindRetry);
    bindingTarget = current;
    if (audition) await stopAudition().catch((error) => message(error.message, true));
    if (bindingTarget !== current) return;
    clearListening();
    releaseSession?.();
    releaseSession = undefined;
    session = undefined;
    range = undefined;
    resetZoom();
    guideFiles.clear();
    unavailableGuides.clear();
    strengthOverride = false;
    strengthSuggested = false;
    $('strength').value = 60;
    hits = [];
    previews = [];
    groove = undefined;
    const revision = ++grooveRevision;
    renderTracks();
    rebuild();
    paintConnection();
    if (!current) return;

    const watch = host.watchSession(luna, current);
    releaseSession = watch.release;
    try {
      await watch.ready;
      if (releaseSession !== watch.release) return;
      session = current;
      paintConnection();
      message('Capture a drum selection to begin.');
      restoreGroove(current, revision).catch(() => {});
    } catch (error) {
      if (releaseSession !== watch.release) return;
      watch.release();
      releaseSession = undefined;
      message('LUNA did not finish loading the session. Retrying…', true);
      bindRetry = setTimeout(() => {
        bindingTarget = undefined;
        renderSession();
      }, 1500);
    }
  }

  function renderSession() {
    bindSession().catch((error) => message(error.message, true));
  }

  async function connect() {
    for (;;) {
      let client;
      try {
        client = await Luna.connect({ requestTimeoutMs: host.ENGINE_REQUEST_TIMEOUT_MS });
        await client.sessions.ready();
        luna = client;
        break;
      } catch (error) {
        await client?.close().catch(() => {});
        $('session-name').textContent = 'Waiting for LUNA';
        message(error instanceof Luna.NotRunning ? 'Open LUNA and a session.' : error.message, !(error instanceof Luna.NotRunning));
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    }
    Luna.bindShortcuts(luna);
    luna.sessions.focused.onChange(renderSession);
    luna.sessions.items.onChange(renderSession);
    luna.status.onChange(paintConnection);
    paintConnection();
    renderSession();
    hasGui = await luna.gui.available().catch(() => false);
    renderTracks();
    setButtons();
  }

  document.addEventListener('visibilitychange', () => { if (!document.hidden) { drawWave(); drawRepairWave(); } });
  new ResizeObserver(() => { drawWave(); drawRepairWave(); }).observe($('wave-box'));
  connect().catch((error) => message(error.message, true));
})();
