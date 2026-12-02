/* LUNA selection, source mapping, and committing the inspected edit plan. */
(() => {
  'use strict';

  const { NS } = DrumConform;
  const APP_ID = 'com.rmcg.drumconform';
  const framesAt = (timeline, tick, rate) => Math.round(timeline.seconds(tick) * rate);
  const ns = (frames, rate) => Math.round(frames * NS / rate);
  const finite = (value) => typeof value === 'number' && Number.isFinite(value);

  function watchSession(luna, session) {
    return luna.store.watch(session.path, { load: { children: false, commands: false, flatvalue: true } });
  }

  function joinLoopState(transport) {
    if (transport.recordEnabled.value) throw new Error('Disarm recording before looping a join.');
    const before = { looping: transport.looping.value, start: transport.loopStart.value,
      stop: transport.loopStop.value, playStart: transport.playStart.value };
    if (typeof before.looping !== 'boolean' || ![before.start, before.stop, before.playStart].every(finite)) {
      throw new Error('LUNA did not report its loop and play-start settings.');
    }
    return before;
  }

  async function playJoinLoop(transport, start, stop) {
    await transport.stop();
    await transport.setLoop(start, stop);
    await transport.setPlayStart(start);
    await transport.looping.set(true);
    await transport.play();
  }

  async function restoreJoinLoop(transport, before) {
    try {
      await transport.stop();
    } finally {
      await transport.setLoop(before.start, before.stop);
      await transport.looping.set(before.looping);
      await transport.setPlayStart(before.playStart);
    }
  }

  async function readSelection(session) {
    await session.context.refreshSelection();
    return {
      startTick: session.context.selectionStart.value,
      stopTick: session.context.selectionStop.value,
      trackUids: session.context.selectionTracks.value ?? [],
      playlistUids: session.context.selectionPlaylists.value ?? [],
    };
  }

  function selectedTracks(session, selection) {
    const trackIds = new Set(selection.trackUids);
    for (const id of selection.playlistUids) {
      const idOnLane = session.playlists.byId(id)?.trackUid.value;
      if (idOnLane) trackIds.add(idOnLane);
    }
    return session.visibleTracks.filter((track) => trackIds.has(track.id));
  }

  function tempoFingerprint(session) {
    return JSON.stringify(session.musical.tempoMap.items.map((event) => [
      event.tick.value, event.tempo.value,
    ]).sort((a, b) => a[0] - b[0]));
  }

  async function engineSampleRate(luna) {
    await luna.devices.reload();
    return luna.devices.byId(Luna.LUNA_DEVICE_UID)?.sampleRate.value;
  }

  function rateMismatch(capture) {
    const { engineRate, rate } = capture;
    if (!finite(engineRate) || engineRate <= 0 || engineRate === rate) return '';
    return `LUNA is at ${engineRate / 1000} kHz and the drum files are at ${rate / 1000} kHz. Set LUNA’s hardware sample rate to ${rate / 1000} kHz, then recapture to apply edits.`;
  }

  function isRateConversion(clip, piece, rendered, engineRate, fileRate, sourceSpan) {
    const renderStart = piece.renderSourceStart.value;
    const renderStop = piece.renderSourceStop.value;
    return finite(engineRate) && engineRate !== fileRate && rendered?.sampleRate.value === engineRate &&
      clip.property('pitch').value === 1 && !clip.property('looping').value &&
      !clip.property('ara_document_uid').value && !clip.property('ara_modified').value &&
      clip.property('render_source_warps').value == null &&
      finite(renderStart) && finite(renderStop) &&
      Math.abs(renderStop - renderStart - sourceSpan) <= NS / Math.min(engineRate, fileRate);
  }

  async function captureAudio(session, selection, sourcePlaylists, engineRate) {
    const { startTick, stopTick } = selection;
    if (!finite(startTick) || !finite(stopTick) || stopTick <= startTick) {
      throw new Error('Select the same time range across your drum tracks in the LUNA timeline.');
    }
    await Promise.all([
      session.tracks.reload(), session.playlists.reload(), session.sources?.reload(),
      session.musical.tempoMap.reload(), session.musical.timeSignatures.reload(),
    ]);
    const tracks = selectedTracks(session, selection);
    if (!tracks.length || tracks.some((track) => track.trackType.value !== 'audio')) {
      throw new Error('Select audio tracks only when capturing drums.');
    }
    const timeline = session.musical.timeline;
    const lanes = [];
    let rate;
    for (const track of tracks) {
      const name = track.name.value ?? 'Audio';
      const sourceId = sourcePlaylists?.get(track.id);
      const lane = sourceId ? session.playlists.byId(sourceId) : session.playlistFor(track);
      if (!lane) throw new Error(`${name} has no source playlist. Capture the selection again.`);
      await Promise.all([lane.clips.reload(), lane.compiledClips.reload()]);
      const pieces = lane.compiledClips.inOrder().filter((part) =>
        part.start.value < stopTick && part.stop.value > startTick);
      const piece = pieces[0];
      if (pieces.length !== 1 || piece.start.value > startTick || piece.stop.value < stopTick) {
        throw new Error(`${name} needs one continuous clip covering the selection.`);
      }
      const clip = lane.clips.byId(piece.clipUid.value);
      const source = clip && session.sources?.byId(clip.sourceUid.value);
      if (!source || clip.clipType.value !== 'audio') {
        throw new Error(`LUNA did not return source audio for ${name}.`);
      }
      const fileRate = source.sampleRate.value;
      if (!finite(fileRate) || fileRate <= 0 || (rate && fileRate !== rate)) {
        throw new Error('All selected drum sources must share the same readable sample rate.');
      }
      rate = fileRate;
      const startNs = clip.sourceStart.value;
      const stopNs = clip.sourceStop.value;
      const lengthNs = source.length.value;
      const processed = piece.needsRender.value || piece.renderSourceUid.value || clip.renderSourceUid.value;
      const converted = processed && isRateConversion(clip, piece, session.sources.byId(piece.renderSourceUid.value),
        engineRate, fileRate, stopNs - startNs);
      if (![startNs, stopNs, lengthNs].every(finite) || (processed && !converted) ||
          clip.muted.value === true || piece.fadeIn.value || piece.fadeOut.value ||
          piece.start.value !== clip.start.value || piece.stop.value !== clip.stop.value ||
          Math.abs((timeline.seconds(clip.stop.value) - timeline.seconds(clip.start.value)) * rate -
            (stopNs - startNs) * rate / NS) > 1) {
        throw new Error(`${name} needs a continuous, unwarped clip without fades or clip effects.`);
      }
      const origin = Math.round(startNs * rate / NS) - framesAt(timeline, clip.start.value, rate);
      const fileFrames = Math.round(lengthNs * rate / NS);
      const gain = clip.gain.value ?? 0;
      lanes.push({ track, lane, clip, source, origin, fileFrames, gain, name,
        trackUid: track.id, playlistUid: lane.id, clipUid: clip.id, sourceUid: source.id,
        sourceName: source.name.value, stemFormat: source.stemFormat.value,
        sourceStart: startNs, sourceStop: stopNs, clipStart: clip.start.value, clipStop: clip.stop.value,
      });
    }
    const start = framesAt(timeline, startTick, rate);
    const stop = framesAt(timeline, stopTick, rate);
    const fingerprint = JSON.stringify([start, stop, rate, tempoFingerprint(session), lanes.map((lane) => [
      lane.trackUid, lane.playlistUid, lane.clipUid, lane.sourceUid, lane.sourceStart, lane.sourceStop,
      lane.clipStart, lane.clipStop, lane.gain, lane.fileFrames,
    ])]);
    return { session, selection, startTick, stopTick, start, stop, timeline, rate, engineRate, lanes, fingerprint };
  }

  async function captureMidi(session) {
    const selection = await readSelection(session);
    await Promise.all([session.tracks.reload(), session.playlists.reload()]);
    const candidates = [];
    for (const track of selectedTracks(session, selection)) {
      const lane = session.playlistFor(track);
      if (!lane) continue;
      await lane.clips.load();
      candidates.push(...lane.clips.items.filter((clip) =>
        clip.clipType.value === 'midi' && clip.start.value < selection.stopTick &&
        clip.stop.value > selection.startTick));
    }
    if (candidates.length !== 1) throw new Error('Select one MIDI clip in the LUNA timeline.');
    const clip = candidates[0];
    await clip.midi.ready();
    const startTick = Math.max(clip.start.value, selection.startTick);
    const stopTick = Math.min(clip.stop.value, selection.stopTick);
    const notes = clip.midi.notes.items.filter((note) => !note.muted &&
      note.startTick + clip.start.value >= startTick && note.startTick + clip.start.value < stopTick)
      .map((note) => ({
        tick: note.startTick + clip.start.value,
        duration: note.stopTick === undefined ? undefined : note.stopTick - note.startTick,
        pitch: note.pitch, velocity: note.velocity, offVelocity: note.offVelocity,
        channel: note.channel,
      }));
    if (!notes.length) throw new Error('There are no active notes in the selected MIDI range.');
    return { name: clip.name.value ?? 'MIDI groove', startTick, stopTick, notes };
  }

  function guideMatches(audio, lane, capture) {
    if (audio.rate !== capture.rate || audio.frames !== lane.fileFrames ||
        audio.channels !== (lane.stemFormat === 'stereo' ? 2 : 1)) {
      throw new Error(`Choose the original ${lane.sourceName ?? lane.name} file at ${capture.rate} Hz. The sample count or channel format differs.`);
    }
    return audio;
  }

  function readMediaBytes(url) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', url);
      xhr.responseType = 'arraybuffer';
      xhr.timeout = 45000;
      xhr.onload = () => xhr.response ? resolve(xhr.response) : reject(new Error('LUNA returned an empty file.'));
      xhr.onerror = () => reject(new Error('LUNA could not read that guide file.'));
      xhr.ontimeout = () => reject(new Error('The guide file took too long to open.'));
      xhr.send();
    });
  }

  function sessionAudioPaths(packagePath, sourceUid) {
    if (!packagePath || !/^[a-z0-9_-]+$/i.test(sourceUid ?? '')) return [];
    const separator = packagePath.includes('\\') ? '\\' : '/';
    const base = packagePath.replace(/[\\/]+$/, '');
    return ['wav', 'aif', 'aiff', 'aifc'].map((ext) =>
      [base, 'audio', `${sourceUid}.${ext}`].join(separator));
  }

  async function openSessionGuide(luna, capture, lane) {
    const paths = sessionAudioPaths(capture.session.sessionPackagePath.value, lane.sourceUid);
    if (!(await luna.gui.available())) throw new Error('LUNA file access is unavailable in this window.');
    for (const path of paths) {
      let url;
      try {
        url = await luna.gui.serveMediaFile(APP_ID, path);
      } catch (error) {
        if (error.code !== 'uasrv.filesystem_error' && error.code !== 'uasrv.invalid_value') throw error;
        continue;
      }
      if (url) return guideMatches(DrumConform.decodeAudio(await readMediaBytes(url)), lane, capture);
    }
    throw new Error(`LUNA could not find the original audio for ${lane.name}. Use Load guide file on that row.`);
  }

  async function openGuide(luna, capture, lane, pickedFile) {
    if (pickedFile) return guideMatches(DrumConform.decodeAudio(await pickedFile.arrayBuffer()), lane, capture);
    if (!(await luna.gui.available())) throw new Error('Choose the guide file using the file button.');
    const [path] = await luna.gui.chooseFiles({ filters: ['*.wav;*.wave;*.aif;*.aiff;*.aifc'] });
    if (!path) return undefined;
    const url = await luna.gui.serveMediaFile(APP_ID, path);
    return guideMatches(DrumConform.decodeAudio(await readMediaBytes(url)), lane, capture);
  }

  async function playlistCommand(session, command, options = {}) {
    // context_type:'main' makes LUNA 3.1.2 use its entire selection, even
    // with track_uid supplied. Keep these commands scoped to explicit IDs.
    return session.command(command, { session_uid: session.uid, ...options });
  }

  async function duplicatePlaylists(session, inputs, created, onProgress) {
    // Duplicate one track at a time. A refusal can follow a partial database
    // mutation; reconcile that single attempt before propagating it. Never resend.
    for (const [index,input] of inputs.entries()) {
      await Promise.all([session.playlists.reload(),session.tracks.reload()]);
      const before=new Set(session.playlists.items.map(lane=>lane.id));
      onProgress?.(`${input.name}`,index,inputs.length);
      let failure;
      try { await playlistCommand(session,'new_playlists',{track_uid:[input.trackUid],duplicate:true}); }
      catch(error) { failure=error; }
      await Promise.all([session.playlists.reload(),session.tracks.reload()]);
      const added=session.playlists.items.filter(lane=>!before.has(lane.id));
      const fresh=added.filter(lane=>lane.trackUid.value===input.trackUid);
      if(fresh.length===1) created.push(fresh[0]);
      if(failure) throw new Error(`${input.name}: ${failure.message}`,{cause:failure});
      if(added.length!==1 || fresh.length!==1 || input.track.playlistUid.value!==fresh[0].id) {
        throw new Error(`LUNA did not confirm one active duplicate on ${input.name}.`);
      }
      onProgress?.(`${input.name}`,index+1,inputs.length);
    }
  }

  async function activatePlaylist(session, track, lane) {
    if (track.playlistUid.value === lane.id) return;
    await playlistCommand(session, 'set_playlists', { track_uid: [track.id], playlist_uid: lane.id });
    await Luna.settle(() => track.playlistUid.value === lane.id, 'switch playlist', {
      path: track.path, refresh: () => session.tracks.reload(),
    });
  }

  async function activePlaylistSnapshot(session, trackUids) {
    await Promise.all([session.tracks.reload(), session.playlists.reload()]);
    return trackUids.map((id) => {
      const track = session.tracks.byId(id);
      const lane = track && session.playlistFor(track);
      if (!lane) throw new Error('A drum track or playlist is no longer available. Capture again.');
      return { trackUid: id, playlistUid: lane.id };
    });
  }

  async function restorePlaylistSnapshot(session, expected, target) {
    const ids = target.map((item) => item.trackUid);
    const current = await activePlaylistSnapshot(session, ids);
    if (JSON.stringify(current) !== JSON.stringify(expected)) {
      throw new Error('The active drum playlists changed outside DrumConform. Return to the last DrumConform pass before using its Undo/Redo.');
    }
    for (const item of target) {
      if (!session.tracks.byId(item.trackUid) || !session.playlists.byId(item.playlistUid)) {
        throw new Error('A playlist needed by Undo/Redo was removed.');
      }
    }
    try {
      for (const item of target) await activatePlaylist(session,
        session.tracks.byId(item.trackUid), session.playlists.byId(item.playlistUid));
    } catch (error) {
      for (const item of current) await activatePlaylist(session,
        session.tracks.byId(item.trackUid), session.playlists.byId(item.playlistUid)).catch(() => {});
      throw error;
    }
    const verified = await activePlaylistSnapshot(session, ids);
    if (JSON.stringify(verified) !== JSON.stringify(target)) throw new Error('LUNA did not restore every drum playlist.');
  }

  function comparisonName(playlists, strength, trackUids) {
    if (!finite(strength) || strength < 0 || strength > 100) throw new Error('Choose a valid Strength from 0 to 100 before applying.');
    const tracks = new Set(trackUids);
    const used = new Set(playlists.filter((lane) => tracks.has(lane.trackUid.value)).map((lane) => lane.name.value));
    const base = `DC-${strength}`;
    if (!used.has(base)) return base;
    let take = 2;
    while (used.has(`${base}-${take}`)) take++;
    return `${base}-${take}`;
  }

  async function renamePlaylist(session, lane, name) {
    if (lane.name.value === name) return;
    await playlistCommand(session, 'set_playlist_name', {
      track_uid: lane.trackUid.value, version: lane.version.value, name,
    });
    await Luna.settle(() => lane.name.value === name, 'rename playlist', {
      path: lane.path, refresh: () => session.playlists.reload(),
    });
  }

  function outsideParts(input, plan, timeline, rate) {
    const pieces = [];
    if (framesAt(timeline, input.clipStart, rate) < plan.start) {
      pieces.push({
        startTick: input.clipStart, stopTick: plan.toTick(plan.start),
        sourceStartNs: input.sourceStart, sourceStopNs: ns(plan.start + input.origin, rate),
      });
    }
    if (framesAt(timeline, input.clipStop, rate) > plan.stop) {
      pieces.push({
        startTick: plan.toTick(plan.stop), stopTick: input.clipStop,
        sourceStartNs: ns(plan.stop + input.origin, rate), sourceStopNs: input.sourceStop,
      });
    }
    return pieces;
  }

  async function findDuplicate(lane, input, captured) {
    await Promise.all([lane.clips.load(), lane.compiledClips.load()]);
    const matches = lane.compiledClips.inOrder().filter((item) =>
      item.start.value < captured.stopTick && item.stop.value > captured.startTick);
    const copy = matches.length === 1 && lane.clips.byId(matches[0].clipUid.value);
    if (!copy || copy.id === input.clipUid || copy.sourceUid.value !== input.sourceUid ||
        copy.start.value !== input.clipStart || copy.stop.value !== input.clipStop) {
      throw new Error(`LUNA did not return an exact duplicate for ${input.name}.`);
    }
    return copy;
  }

  // Bound each engine mutation and give a busy session time to acknowledge it.
  // Never retry an insert automatically: a timed-out request may have applied.
  const INSERT_BATCH_SIZE = 16;
  const FADE_BATCH_SIZE = 16;
  const ENGINE_REQUEST_TIMEOUT_MS = 30000;

  function clipInsertPayload(session, output, slice) {
    return {
      session_uid: session.uid,
      playlist_uid: output.lane.id,
      source_uid: output.input.sourceUid,
      clip_uid: output.input.clipUid,
      start: slice.startTick,
      stop: slice.stopTick,
      source_start: slice.sourceStartNs,
      source_stop: slice.sourceStopNs,
      length_follows: 'time',
      name: slice.name ?? output.input.clip.name.value ?? output.input.name,
    };
  }

  async function insertClipBatch(session, batch) {
    // This is the SDK's insert_clip payload, sent as an array so LUNA processes
    // the group in one command. The returned IDs remain in request order.
    const reply = await session.command('insert_clip', batch);
    const ids = Array.isArray(reply) ? reply.map((clip) => clip?.uid) : [reply?.uid];
    if (ids.length !== batch.length || ids.some((id) => typeof id !== 'string' || !id)) {
      throw new Error('LUNA did not return all the inserted clip IDs.');
    }
    return ids;
  }

  async function refreshPlaylistClips(lane) {
    await Promise.all([lane.clips.reload(), lane.compiledClips.reload()]);
    await Promise.all([lane.clips.membersReady(), lane.compiledClips.membersReady()]);
  }

  function sliceMismatch(actual, lane, ids, slices, input, timeline, rate) {
    for (const [index, slice] of slices.entries()) {
      const piece = actual[index];
      const clip = lane.clips.byId(ids[index]);
      if (!piece || !clip) return `Slice ${index + 1}: LUNA has not published ${clip ? 'the playable segment' : 'the clip'}.`;
      const actualFrames = [framesAt(timeline, piece.start.value, rate), framesAt(timeline, piece.stop.value, rate),
        Math.round(clip.sourceStart.value * rate / NS), Math.round(clip.sourceStop.value * rate / NS)];
      const expected = [slice.destination, slice.end, slice.source + input.origin, slice.sourceStop + input.origin];
      const fields = ['timeline start', 'timeline end', 'source start', 'source end'];
      const changed = actualFrames.findIndex((value, field) => value !== expected[field]);
      if (changed !== -1) return `Slice ${index + 1} ${fields[changed]}: expected sample ${expected[changed]}, LUNA reported ${actualFrames[changed]}.`;
    }
    return '';
  }

  async function verifySlicePublication(out, snapshot, rate) {
    const refresh = () => refreshPlaylistClips(out.lane);
    await refresh();
    let all, actual, difference;
    await Luna.settle(() => {
      all = out.lane.compiledClips.inOrder();
      const byClip = new Map(all.map((piece) => [piece.clipUid.value, piece]));
      actual = out.clips.map((id) => byClip.get(id));
      difference = out.duplicate && out.lane.clips.byId(out.duplicate.id) ? 'LUNA still reports the original clip in the duplicate.'
        : sliceMismatch(actual, out.lane, out.clips, out.plan.slices, out.input, snapshot.timeline, rate);
      return !difference;
    }, 'verify slice positions', { path: out.lane.path, refresh }).catch((error) => {
      throw new Error(`${out.input.name}: ${difference || error.message}`, { cause: error });
    });
    return { all, actual };
  }

  function requestTimedOut(error) {
    for (let item = error; item; item = item.cause) if (item.code === 'timeout') return true;
    return false;
  }

  function crossfadeEdit(playlist, left, right, startTick) {
    if (!left || !right || left.reportsFades.value !== true || right.start.value !== left.stop.value ||
        startTick >= right.start.value) {
      throw new Error('LUNA could not verify a crossfade between adjacent slices.');
    }
    return {
      playlist_uid: playlist.id, clip_uid: left.clipUid.value, contributor_clip_uid: right.clipUid.value,
      fade_type: 'cross_fade', start_offset: startTick - right.start.value, stop_offset: 0,
      trim_to_edge: false, fade_reference_edge: 'none',
    };
  }

  function crossfadeProblems(byClip, edits, timeline, rate) {
    const problems = [];
    for (const edit of edits) {
      const left = byClip.get(edit.clip_uid);
      const right = byClip.get(edit.contributor_clip_uid);
      if (!left || !right) {
        problems.push({ edit, message: 'LUNA did not publish both clips for the crossfade.' });
        continue;
      }
      const stop = right.start.value;
      const expectedStart = framesAt(timeline, stop + edit.start_offset, rate);
      const expectedStop = framesAt(timeline, stop, rate);
      let message, missing = false, conflicting = false;
      for (const [fade, other] of [
        [left.fadeOut.value, edit.contributor_clip_uid],
        [right.fadeIn.value, edit.clip_uid],
      ]) {
        if (!fade?.crossfade || fade.contributorClipUid !== other || fade.shape !== 'linear' ||
            framesAt(timeline, fade.start, rate) !== expectedStart ||
            framesAt(timeline, fade.stop, rate) !== expectedStop) {
          const describe = fade
            ? `${fade.shape} at samples ${framesAt(timeline, fade.start, rate)}–${framesAt(timeline, fade.stop, rate)}`
            : 'missing';
          message ??= `Expected a linear crossfade at samples ${expectedStart}–${expectedStop}; LUNA reported ${describe}.`;
          if (fade) conflicting = true;
          else missing = true;
        }
      }
      if (message) problems.push({ edit, left, right, recoverable: missing && !conflicting &&
        left.reportsFades.value === true && right.reportsFades.value === true && left.stop.value === stop,
        message });
    }
    return problems;
  }

  function crossfadeMismatch(byClip, edits, timeline, rate) {
    return crossfadeProblems(byClip, edits, timeline, rate)[0]?.message;
  }

  async function publishedCrossfades(out, edits, snapshot, rate, wait = true) {
    const collection = out.lane.compiledClips;
    const refresh = async () => { await collection.reload(); await collection.membersReady(); };
    await refresh();
    const read = () => crossfadeProblems(new Map(collection.inOrder().map((piece) => [piece.clipUid.value, piece])),
      edits, snapshot.timeline, rate);
    if (!wait) return read();
    let problems;
    try {
      await Luna.settle(() => {
        problems = read();
        return !problems.length;
      }, 'verify crossfades', { path: out.lane.path, refresh });
    } catch (error) {
      // Only a confirmed, acknowledged no-effect result is eligible for recovery.
      // Disconnection and request timeouts must never cause a command replay.
      if (error.code !== 'no_effect') throw error;
      await refresh();
      problems = read();
    }
    return problems;
  }

  async function captureSectionAudio(session, selection, engineRate) {
    await Promise.all([session.tracks.reload(), session.playlists.reload()]);
    const sources = new Map();
    for (const track of selectedTracks(session, selection)) {
      const active = session.playlistFor(track);
      const original = session.playlists.items.find((lane) => lane.trackUid.value === track.id && lane.name.value === 'Original');
      if (original && /^DC-\d/.test(active?.name.value ?? '')) sources.set(track.id, original.id);
      else if (active) sources.set(track.id, active.id);
    }
    return captureAudio(session, selection, sources, engineRate);
  }

  const clipState = (clip) => {
    const s = clip.snapshot();
    return { uid:s.uid, name:s.name, clipType:s.clipType, start:s.start, stop:s.stop,
      sourceUid:s.sourceUid, sourceStart:s.sourceStart, sourceStop:s.sourceStop, gain:s.gain, muted:s.muted };
  };
  const sectionFields = (clip) => { const {uid, ...value} = clipState(clip); return value; };
  const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
  const frameState = (state,clock) => state && ({...state,
    start:framesAt(clock.timeline,state.start,clock.rate),stop:framesAt(clock.timeline,state.stop,clock.rate),
    sourceStart:Math.round(state.sourceStart*clock.rate/NS),sourceStop:Math.round(state.sourceStop*clock.rate/NS)});

  async function playlistContent(lane, clock) {
    await refreshPlaylistClips(lane);
    await Luna.settle(()=>lane.compiledClips.inOrder().every((piece)=>{
      if(!lane.clips.byId(piece.clipUid.value))return false;
      return [piece.fadeIn.value,piece.fadeOut.value].every((fade)=>!fade?.crossfade || !fade.contributorClipUid || lane.clips.byId(fade.contributorClipUid));
    }),'read playlist crossfade contributors',{path:lane.path,refresh:()=>refreshPlaylistClips(lane)});
    const fields=(clip)=>{
      const value=sectionFields(clip);
      return clock?{...value,start:framesAt(clock.timeline,value.start,clock.rate),stop:framesAt(clock.timeline,value.stop,clock.rate),
        sourceStart:Math.round(value.sourceStart*clock.rate/NS),sourceStop:Math.round(value.sourceStop*clock.rate/NS)}:value;
    };
    const fade = (value) => value ? {...value,uid:undefined,contributorClipUid:undefined,
      start:clock?framesAt(clock.timeline,value.start,clock.rate):value.start,
      stop:clock?framesAt(clock.timeline,value.stop,clock.rate):value.stop,
      contributor:value.crossfade && value.contributorClipUid ? fields(lane.clips.byId(value.contributorClipUid)) : null} : null;
    return {clips:lane.clips.items.map(fields).sort((a,b)=>a.start-b.start || a.stop-b.stop || String(a.name??'').localeCompare(String(b.name??''))),
      pieces:lane.compiledClips.inOrder().map((p)=>({clip:fields(lane.clips.byId(p.clipUid.value)),start:clock?framesAt(clock.timeline,p.start.value,clock.rate):p.start.value,stop:clock?framesAt(clock.timeline,p.stop.value,clock.rate):p.stop.value,
        fadeIn:fade(p.fadeIn.value),fadeOut:fade(p.fadeOut.value)}))};
  }

  async function verifyProtectionCopy(lane,expected,capture) {
    let actual=await playlistContent(lane,capture);
    await Luna.settle(()=>same(actual,expected),'verify protected playlist copy',{path:lane.path,timeoutMs:ENGINE_REQUEST_TIMEOUT_MS,
      refresh:async()=>{actual=await playlistContent(lane,capture);}});
  }

  async function verifyHistoryParts(out,parts,capture) {
    const {timeline,rate}=capture;
    const ready=()=>out.currentIds.every((id,i)=>{
      const clip=out.lane.clips.byId(id),piece=out.lane.compiledClips.inOrder().find((p)=>p.clipUid.value===id),part=parts[i];
      return clip && piece && clip.sourceUid.value===out.input.sourceUid &&
        framesAt(timeline,piece.start.value,rate)===framesAt(timeline,part.startTick,rate) &&
        framesAt(timeline,piece.stop.value,rate)===framesAt(timeline,part.stopTick,rate) &&
        Math.round(clip.sourceStart.value*rate/NS)===Math.round(part.sourceStartNs*rate/NS) &&
        Math.round(clip.sourceStop.value*rate/NS)===Math.round(part.sourceStopNs*rate/NS);
    });
    await refreshPlaylistClips(out.lane);
    await Luna.settle(ready,'verify restored section clips',{path:out.lane.path,refresh:()=>refreshPlaylistClips(out.lane)});
  }

  function outsidePlayback(lane,capture) {
    const {startTick,stopTick,timeline,rate}=capture;
    const result=[];
    for(const piece of lane.compiledClips.inOrder()) {
      const clip=lane.clips.byId(piece.clipUid.value);
      for(const [start,stop] of [[piece.start.value,Math.min(piece.stop.value,startTick)],[Math.max(piece.start.value,stopTick),piece.stop.value]]) {
        if(framesAt(timeline,stop,rate)<=framesAt(timeline,start,rate)) continue;
        const source=(tick)=>Math.round(clip.sourceStart.value*rate/NS)+framesAt(timeline,tick,rate)-framesAt(timeline,clip.start.value,rate);
        result.push({start:framesAt(timeline,start,rate),stop:framesAt(timeline,stop,rate),source:clip.sourceUid.value,from:source(start),into:source(stop),gain:clip.gain.value,muted:clip.muted.value});
      }
    }
    return result;
  }

  async function applicationStorage(session) {
    await session.storage.reload({levels:1,commands:false,flatvalue:true});
    const names=session.storage.contexts.value ?? [];
    let storage=session.storage.context(APP_ID);
    if(!names.includes(APP_ID)) {
      // Keep an existing product data context across publisher/identifier changes.
      // Discover it by product suffix and known records; never copy or overwrite it.
      const compatible=[];
      for(const name of names.filter(name=>name.endsWith('.drumconform'))) {
        const prior=session.storage.context(name);
        await prior.reload({levels:2,commands:false,flatvalue:true});
        const records=prior.records.value ?? [];
        if(records.length && records.every(record=>record==='groove'||record==='sections')) compatible.push(prior);
      }
      if(compatible.length>1) throw new Error('Found more than one prior DrumConform data context. Resolve the session data before applying.');
      if(compatible.length===1) storage=compatible[0];
    }
    await storage.reload({levels:2,commands:false,flatvalue:true});
    return storage;
  }
  async function setCoverage(session, id, ranges) {
    const storage = await applicationStorage(session);
    await storage.add('sections', id, null);
    await storage.set('sections', id, ranges);
    await storage.reload({levels:2,commands:false,flatvalue:true});
    if (!same(storage.value('sections', id).value, ranges)) throw new Error('LUNA did not confirm the section protection record.');
  }

  async function originalPropertiesMatch(session, original, target) {
    const options = { children:true, levels:4, commands:false, flatvalue:true };
    const [a,b] = await Promise.all([session.client.raw.get(original.path, options), session.client.raw.get(target.path, options)]);
    // Clip and control row identities change on duplication. A single natural
    // warp anchor follows the fragment's timeline start; retain all other warp
    // values and all effect/control data when comparing an untouched fragment.
    const clean = (node, root = false) => {
      const identity = /^(uid|clip_uid|clip_id|rowid|playlist_uid)$/;
      const bounds = /^(start|stop|source_start|source_stop|layer|render.*|needs_render)$/;
      const properties = Object.fromEntries(Object.entries(node.properties ?? {}).filter(([key]) =>
        !identity.test(key) && !(root && bounds.test(key))).sort(([a],[b])=>a.localeCompare(b)));
      const children = (node.children ?? []).filter((child)=>!root || child.path!=='fades').map((child)=>{
        if(root && child.path==='warps' && child.children?.length===1 &&
            child.children[0].properties?.start===node.properties?.start) {
          const folder=clean(child), anchor=folder.children[0];
          return {...folder,children:[{...anchor,path:'natural-start',properties:{...anchor.properties,start:0}}]};
        }
        return clean(child);
      }).sort((a,b)=>a.path.localeCompare(b.path));
      return {path:root?'clip':node.path ?? '',properties,children};
    };
    return same(clean(a,true),clean(b,true));
  }

  async function sectionDestination(capture, strength, full = false) {
    const {session, selection, timeline, rate} = capture;
    // Timeline ticks need not land on samples. Compare exact audio frames,
    // including adjacent bar boundaries; never use a sample tolerance.
    const frame=(tick)=>framesAt(timeline,tick,rate);
    const overlaps=(a,b)=>frame(a)<capture.stop && frame(b)>capture.start;
    await session.playlists.reload();
    const freshName = comparisonName(session.playlists.items, strength, capture.lanes.map((input)=>input.trackUid));
    const base = `DC-${strength}`;
    const storage = await applicationStorage(session);
    const targets = [];
    let reason = '';
    for (const input of capture.lanes) {
      const matches = session.playlists.items.filter((lane)=>lane.trackUid.value===input.trackUid && lane.name.value===base);
      if (matches.length !== 1) { reason = 'No complete matching Strength playlist group exists.'; break; }
      const lane = matches[0];
      if(capture.sectionReuseBlock?.name===base) {reason=capture.sectionReuseBlock.reason;break;}
      if(full) await refreshPlaylistClips(lane);
      else {await lane.clips.reload();await lane.clips.membersReady();}
      const coverage = storage.value('sections', lane.id).value;
      let content;
      if(full) try {content=await playlistContent(lane,capture);} catch(error) {reason='The existing playlist has unresolved clips or fades and cannot be verified.';break;}
      const playback=full?outsidePlayback(lane,capture):undefined;
      if (coverage && (!Array.isArray(coverage) || coverage.some((r)=>!r || !finite(r.start) || !finite(r.stop) || r.stop<=r.start || overlaps(r.start,r.stop)))) {
        reason = 'This section already has a recorded pass at this Strength.'; break;
      }
      // Legacy passes have no section ledger. Only reuse a recognizable DrumConform
      // playlist, and prove the destination is still an untouched source fragment.
      if (!coverage && !lane.clips.items.some((c)=>/^DrumConform \d+$/.test(c.name.value ?? ''))) {
        reason = 'The existing playlist is not a verified DrumConform pass.'; break;
      }
      const raw = lane.clips.items.filter((c)=>overlaps(c.start.value,c.stop.value));
      const pieces = full ? lane.compiledClips.inOrder().filter((c)=>overlaps(c.start.value,c.stop.value)) : [];
      if (!raw.length && (!full || !pieces.length)) {
        targets.push({laneId:lane.id,trackUid:input.trackUid,clipId:null,state:null,content,playback,empty:true,inherited:[],
          protectedClips:lane.clips.items.map(clipState),protectedFades:(full?lane.compiledClips.inOrder():[]).map((p)=>({clipUid:p.clipUid.value,
            sides:['fadeIn','fadeOut'].map((key)=>[key,p[key].value ?? null])})),before:{parts:[],fades:[]},
          coverage:Array.isArray(coverage)?coverage:lane.clips.items.filter((c)=>/^DrumConform \d+$/.test(c.name.value ?? '')).map((c)=>({start:c.start.value,stop:c.stop.value,strength}))});
        continue;
      }
      const clip = raw[0], piece = pieces[0];
      if (raw.length!==1 || !clip || full && (pieces.length!==1 || !piece) || /^DrumConform \d+$/.test(clip.name.value ?? '') ||
          clip.sourceUid.value!==input.sourceUid || frame(clip.start.value)>capture.start || frame(clip.stop.value)<capture.stop ||
          full && (frame(piece.start.value)!==frame(clip.start.value) || frame(piece.stop.value)!==frame(clip.stop.value) || piece.clipUid.value!==clip.id) ||
          Math.round(clip.sourceStart.value*rate/NS)-framesAt(timeline,clip.start.value,rate)!==input.origin ||
          Math.abs((timeline.seconds(clip.stop.value)-timeline.seconds(clip.start.value))*rate-(clip.sourceStop.value-clip.sourceStart.value)*rate/NS)>1 ||
          clip.muted.value===true || clip.gain.value!==input.clip.gain.value || !(await originalPropertiesMatch(session,input.clip,clip))) {
        reason = `${input.name} already contains edits or cannot be proven untouched in this section.`; break;
      }
      const inherited = [];
      for (const [fade,edge] of (full?[[piece.fadeIn.value,piece.start.value],[piece.fadeOut.value,piece.stop.value]]:[])) {
        if (!fade) continue;
        if (!fade.crossfade || fade.shape!=='linear' || frame(fade.stop)!==frame(edge) || frame(fade.start)>=frame(edge) ||
            (frame(edge)>capture.start && frame(edge)<capture.stop)) { reason = `${input.name} has an existing fade inside this section.`; break; }
        inherited.push({edge,start:fade.start});
      }
      if (reason) break;
      const protectedClips = lane.clips.items.filter((c)=>c.id!==clip.id).map(clipState);
      const protectedFades=(full?lane.compiledClips.inOrder():[]).filter((p)=>p.clipUid.value!==clip.id).map((p)=>({
        clipUid:p.clipUid.value, sides:['fadeIn','fadeOut'].filter((key)=>p[key].value?.contributorClipUid!==clip.id)
          .map((key)=>[key,p[key].value ?? null])}));
      const before = {parts:[{ startTick:clip.start.value,stopTick:clip.stop.value,sourceStartNs:clip.sourceStart.value,
        sourceStopNs:clip.sourceStop.value,name:clip.name.value }], fades:inherited};
      targets.push({laneId:lane.id,trackUid:input.trackUid,clipId:clip.id, state:clipState(clip), content, playback, protectedClips, protectedFades, inherited,
        coverage:Array.isArray(coverage)?coverage:lane.clips.items.filter((c)=>/^DrumConform \d+$/.test(c.name.value ?? '')).map((c)=>({start:c.start.value,stop:c.stop.value,strength})), before});
    }
    const reuse = targets.length===capture.lanes.length;
    return { name:reuse?base:freshName, reuse, reason:reuse?'Add only this untouched section to the matching Strength playlists.':reason,
      targets:reuse?targets:[], key:JSON.stringify([strength,capture.fingerprint,reuse?targets.map((t)=>[t.laneId,frameState(t.state,capture),t.coverage.map((r)=>({...r,start:frame(r.start),stop:frame(r.stop)}))]):freshName]) };
  }

  async function verifyProtected(out) {
    await refreshPlaylistClips(out.lane);
    if (out.protectedClips && out.currentIds && out.lane.clips.items.length !== out.protectedClips.length+out.currentIds.length) throw new Error('The playlist changed outside DrumConform.');
    if (out.protectedPlayback && !same(outsidePlayback(out.lane,out.capture),out.protectedPlayback)) throw new Error(`${out.input.name}: playback changed outside this section.`);
    const pieces=new Map(out.lane.compiledClips.inOrder().map((p)=>[p.clipUid.value,p]));
    for(const record of out.protectedFades ?? []) for(const [key,value] of record.sides) {
      if(!same(pieces.get(record.clipUid)?.[key].value ?? null,value)) throw new Error(`${out.input.name}: a fade changed outside this section.`);
    }
    for (const expected of out.protectedClips ?? []) {
      const current = out.lane.clips.byId(expected.uid);
      if (!current || !same(clipState(current), expected)) throw new Error(`${out.input.name}: an earlier clip changed outside this section.`);
    }
  }

  async function applySavedFades(out, fades, snapshot, rate) {
    const edits = [];
    for (const fade of fades) {
      await refreshPlaylistClips(out.lane);
      const pieces = out.lane.compiledClips.inOrder();
      const left = pieces.find((p)=>p.stop.value===fade.edge), right = pieces.find((p)=>p.start.value===fade.edge);
      const edit = crossfadeEdit(out.lane,left,right,fade.start);
      await left.crossfade(right, fade.edge-fade.start, {align:'before',shape:'linear'});
      edits.push(edit);
    }
    const problems = await publishedCrossfades(out,edits,snapshot,rate);
    if (problems.length) throw new Error(problems[0].message);
  }

  async function travelSection(luna, capture, change, redo) {
    const {session,rate} = capture;
    if (luna.sessions.current()?.uid!==session.uid || session.readOnly.value || session.transport.recordEnabled.value) throw new Error('Return to the writable captured session and stop recording.');
    if(await engineSampleRate(luna)!==rate) throw new Error('Restore the captured sample rate before section Undo/Redo.');
    const pinned=new Map(capture.lanes.map((input)=>[input.trackUid,input.playlistUid]));
    const checked=await captureAudio(session,capture.selection,pinned,rate);
    if(checked.fingerprint!==capture.fingerprint) throw new Error('The original clips or tempo changed. Capture the section again.');
    await session.transport.stop();
    const side = redo?'after':'before', expected = redo?'before':'after';
    if (change.side!==expected) throw new Error('This section history is no longer current.');
    // Validate every affected mic before the first write. History only replaces the
    // known source fragment and its inserted pieces; earlier edited clips keep IDs.
    for (const out of change.outputs) {
      await verifyProtected(out);
      if(!same(await playlistContent(out.lane,capture),out[`${expected}Content`])) throw new Error('The section was edited outside DrumConform.');
      const parts = out[expected].parts;
      if (out.currentIds.length!==parts.length) throw new Error('The section clips changed outside DrumConform.');
      for (const [i,id] of out.currentIds.entries()) {
        const clip = out.lane.clips.byId(id), part = parts[i];
        if (!clip || framesAt(capture.timeline,clip.start.value,rate)!==framesAt(capture.timeline,part.startTick,rate) || framesAt(capture.timeline,clip.stop.value,rate)!==framesAt(capture.timeline,part.stopTick,rate) || Math.round(clip.sourceStart.value*rate/NS)!==Math.round(part.sourceStartNs*rate/NS) ||
          Math.round(clip.sourceStop.value*rate/NS)!==Math.round(part.sourceStopNs*rate/NS) || clip.sourceUid.value!==out.input.sourceUid || clip.name.value!==part.name || clip.gain.value!==(out.input.clip.gain.value ?? 0) || clip.muted.value===true) throw new Error('The section clips changed outside DrumConform.');
      }
    }
    for(const out of change.outputs) out.historyRecoveryContent=await playlistContent(out.lane,capture);
    const beforeIds=new Set(session.playlists.items.map((lane)=>lane.id));
    for(const out of change.outputs) await activatePlaylist(session,out.input.track,out.lane);
    await playlistCommand(session,'new_playlists',{track_uid:change.outputs.map((out)=>out.input.trackUid),duplicate:true});
    await Promise.all([session.playlists.reload(),session.tracks.reload()]);
    const backups=session.playlists.items.filter((lane)=>!beforeIds.has(lane.id));
    if(backups.length!==change.outputs.length) throw new Error('LUNA did not protect every section before Undo/Redo.');
    try {
    for(const backup of backups) {
      const out=change.outputs.find((item)=>item.input.trackUid===backup.trackUid.value);
      await verifyProtectionCopy(backup,out.historyRecoveryContent,capture);
    }
    for (const out of change.outputs) {
      await activatePlaylist(session,out.input.track,out.lane);
      const next = out[side];
      await session.transaction(`DrumConform ${redo?'Redo':'Undo'} section`,async()=>{
        for (const id of out.currentIds) await playlistCommand(session,'delete_clip',{uid:id});
        const ids=[];
        for(let i=0;i<next.parts.length;i+=INSERT_BATCH_SIZE) ids.push(...await insertClipBatch(session,next.parts.slice(i,i+INSERT_BATCH_SIZE).map((part)=>clipInsertPayload(session,out,part))));
        out.currentIds=ids;
      });
      await verifyHistoryParts(out,next.parts,capture);
      await applySavedFades(out,next.fades,capture,rate);
      if(!same(await playlistContent(out.lane,capture),out[`${side}Content`])) throw new Error('LUNA did not restore the exact section content.');
      await verifyProtected(out);
      await setCoverage(session,out.lane.id,redo?out.coverageAfter:out.coverageBefore);
    }
    await playlistCommand(session,'delete_playlists',{playlist_uid:backups.map((lane)=>lane.id)});
    await session.playlists.reload();
    if(backups.some((lane)=>session.playlists.byId(lane.id))) throw new Error('LUNA did not remove the temporary history backups.');
    change.side=side;
    } catch(error) {
      const failures=[];
      for(const backup of backups) {
        const out=change.outputs.find((item)=>item.input.trackUid===backup.trackUid.value);
        if(!out) continue;
        const name=out.lane.name.value;
        try {
          await session.playlists.reload();
          if(!session.playlists.byId(backup.id))throw new Error('The protected copy is unavailable.');
          await session.tracks.reload();
          await activatePlaylist(session,out.input.track,backup);
          await verifyProtectionCopy(backup,out.historyRecoveryContent,capture);
          await renamePlaylist(session,out.lane,`${name} incomplete`);
          await renamePlaylist(session,backup,name);
          await activatePlaylist(session,out.input.track,backup);
          await setCoverage(session,backup.id,expected==='after'?out.coverageAfter:out.coverageBefore);
        } catch(e) {failures.push(`${out.input.name}: ${e.message}`); console.warn('DrumConform section recovery failed',e);}
      }
      const recoveredError = new Error(`${error.message} Section history stopped. ${failures.length?'Check the protected backups on '+failures.join(', '):'Protected playlists restored; the incomplete operation remains separately listed.'}`,{cause:error});
      recoveredError.sectionRecovery=true;
      throw recoveredError;
    }
  }

  async function applyPlan(luna, capture, plan, onProgress = () => {}, requestedDestination) {
    const { session, rate } = capture;
    const { slices, toTick } = plan;
    if (plan.issues.length || !slices.length) throw new Error('Resolve the flagged edits before applying.');
    if (luna.sessions.current()?.uid !== session.uid || session.readOnly.value) {
      throw new Error('Return to the captured, writable LUNA session.');
    }
    if (session.transport.recordEnabled.value) throw new Error('Stop recording before applying edits.');

    const engineRate = await engineSampleRate(luna);
    const mismatch = rateMismatch({ rate, engineRate });
    if (mismatch) throw new Error(mismatch);
    const pinned = new Map(capture.lanes.map((input) => [input.trackUid, input.playlistUid]));
    const selectionBefore = await session.context.refreshSelection().then(() => session.context.snapshot());
    let selectionAfter = selectionBefore;
    // Refresh the active lanes before recording the state to restore on a failed apply.
    await Promise.all([session.tracks.reload(), session.playlists.reload()]);
    const before = [...session.playlists.items];
    let destination = requestedDestination ? await sectionDestination(capture,plan.strength) : undefined;
    if (requestedDestination && destination.key!==requestedDestination.key) throw new Error('The destination changed. Review the output again before applying.');
    const reusing = destination?.reuse === true;
    const name = destination?.name ?? comparisonName(before, plan.strength, capture.lanes.map((lane) => lane.trackUid));
    let startedSectionWrites = false;
    let outputs = [];
    const previous = capture.lanes.map((input) => ({
      track: input.track, lane: session.playlistFor(input.track),
    }));
    const created = [];
    const renamed = [];
    let phase = 'Checking source playlists';
    let pendingEdit = '';
    let stopping;
    let transportError;
    const stopPlayback = () => {
      if (!session.transport.playing.value || session.transport.recordEnabled.value) return stopping;
      stopping ??= session.transport.stop()
        .catch((error) => { transportError = error; })
        .finally(() => { stopping = undefined; });
      return stopping;
    };
    const checkTransport = async () => {
      if (session.transport.recordEnabled.value) throw new Error('Recording started while edits were being applied.');
      await stopPlayback();
      if (transportError) throw new Error(`LUNA could not stop playback: ${transportError.message}`);
    };
    const releaseTransport = session.transport.playing.onChange(stopPlayback);
    try {
      onProgress(phase);
      await checkTransport();
      for (const input of capture.lanes) {
        const source = session.playlists.byId(input.playlistUid);
        if (!source) throw new Error(`The captured playlist on ${input.name} is missing.`);
        await activatePlaylist(session, input.track, source);
      }
      const snapshot = await captureAudio(session, capture.selection, pinned, engineRate);
      if (snapshot.fingerprint !== capture.fingerprint) {
        throw new Error('The source clips or tempo changed. Capture the range again.');
      }

      if (reusing) {
        for (const target of destination.targets) await activatePlaylist(session,
          session.tracks.byId(target.trackUid),session.playlists.byId(target.laneId));
        // Inactive playlists can retain stale compiled rows. Review uses raw
        // source/coverage checks; after stopping and activating at Apply, verify
        // the actual playable clips and fades before creating backups or edits.
        const verified = await sectionDestination(capture,plan.strength,true);
        if(!verified.reuse || verified.key!==destination.key) {
          if(!verified.reuse) capture.sectionReuseBlock={name:destination.name,reason:verified.reason};
          throw new Error('The destination changed. Its playable clips or fades cannot be safely reused. Review the output again.');
        }
        destination=verified;
      }
      phase = reusing ? 'Protecting existing Strength playlists' : 'Duplicating source playlists';
      onProgress(phase);
      await duplicatePlaylists(session,snapshot.lanes,created,(track,done,total)=>
        {pendingEdit=`${track}, duplicating playlist`;onProgress(`${phase} · ${track}`,done,total);});
      pendingEdit='';
      if (created.length !== snapshot.lanes.length || new Set(created.map((lane) => lane.trackUid.value)).size !== created.length) {
        throw new Error('LUNA did not create one duplicate playlist on each captured track.');
      }
      if (reusing) for(const target of destination.targets) {
        const backup=created.find((lane)=>lane.trackUid.value===target.trackUid);
        await verifyProtectionCopy(backup,target.content,capture);
      }
      outputs = [];
      for (const sourceInput of snapshot.lanes) {
        const target = reusing && destination.targets.find((t)=>t.trackUid===sourceInput.trackUid);
        const lane = target ? session.playlists.byId(target.laneId) : created.find((item)=>item.trackUid.value===sourceInput.trackUid);
        if (target) await activatePlaylist(session,sourceInput.track,lane);
        await refreshPlaylistClips(lane);
        const duplicate = target ? lane.clips.byId(target.clipId) : await findDuplicate(lane,sourceInput,snapshot);
        if (!duplicate && !target?.empty || target?.state && !same(frameState(clipState(duplicate),snapshot),frameState(target.state,snapshot))) throw new Error('The destination clip changed after review.');
        const input = target ? {...sourceInput,clipStart:target.empty?capture.startTick:target.state.start,clipStop:target.empty?capture.stopTick:target.state.stop,
          sourceStart:target.empty?ns(capture.start+sourceInput.origin,rate):target.state.sourceStart,
          sourceStop:target.empty?ns(capture.stop+sourceInput.origin,rate):target.state.sourceStop} : sourceInput;
        const outputPlan = plan.byTrack?.[input.trackUid] ?? plan;
        if (outputPlan.issues.length || outputPlan.slices.length !== slices.length) {
          throw new Error(`Resolve the repair plan for ${input.name} before applying.`);
        }
        outputs.push({ lane,input,duplicate,clips:[],plan:outputPlan, inherited:target?.inherited ?? [],
          protectedClips:target?.protectedClips, protectedFades:target?.protectedFades,recoveryContent:target?.content,protectedPlayback:target?.playback,capture:snapshot,beforeContent:target?.content, before:target?.before, coverageBefore:target?.coverage ?? [] });
      }

      phase = 'Placing editable slices';
      const insertions = outputs.map((out) => ({
        out, outside: outsideParts(out.input, plan, snapshot.timeline, rate),
      }));
      const clipCount = insertions.reduce((count, { out, outside }) => count + outside.length + out.plan.slices.length, 0);
      let placed = 0;
      onProgress(phase, placed, clipCount);
      for (const { out, outside } of insertions) {
        onProgress(phase, placed, clipCount);
        await session.transaction(`${name} slices · ${out.input.name}`, async () => {
          const parts = [
            ...outside,
            ...out.plan.slices.map((slice, index) => ({
              startTick: toTick(slice.destination), stopTick: toTick(slice.end),
              sourceStartNs: ns(slice.source + out.input.origin, rate),
              sourceStopNs: ns(slice.sourceStop + out.input.origin, rate),
              name: `DrumConform ${index + 1}`,
            })),
          ];
          if (reusing) startedSectionWrites = true;
          if (out.duplicate) await playlistCommand(session, 'delete_clip', { uid: out.duplicate.id });
          const ids = [];
          for (let start = 0; start < parts.length; start += INSERT_BATCH_SIZE) {
            await checkTransport();
            const batch = parts.slice(start, start + INSERT_BATCH_SIZE).map((part) => clipInsertPayload(session, out, part));
            pendingEdit = `${out.input.name}, clips ${start + 1} to ${start + batch.length}`;
            onProgress(`${phase} · ${pendingEdit}`, placed, clipCount);
            const inserted = await insertClipBatch(session, batch).catch((error) => {
              throw new Error(`${out.input.name}, clips ${start + 1} to ${start + batch.length}: ${error.message}`, { cause: error });
            });
            pendingEdit = '';
            ids.push(...inserted);
            placed += inserted.length;
            onProgress(phase, placed, clipCount);
          }
          out.clips = ids.slice(outside.length);
          out.currentIds=ids;
          out.afterParts=parts;
          pendingEdit = `${out.input.name}, committing ${parts.length} clips`;
        });
        pendingEdit = '';
        // Commit and verify this track before queueing another track's inserts.
        // This limits one in-flight workload instead of building the entire kit in one transaction.
        onProgress(`Waiting for LUNA · ${out.input.name}`, placed, clipCount);
        await verifySlicePublication(out, snapshot, rate);
      }

      phase = 'Checking clip positions';
      onProgress(phase, 0, outputs.length);
      await checkTransport();
      await luna.settled();
      for (const [trackIndex, out] of outputs.entries()) {
        const slices = out.plan.slices;
        let { leading: leadingFade, trailing: trailingFade } = {
          ...DrumConform.edgeFades(out.plan, outputs.map((output)=>output.input), (tick) => framesAt(snapshot.timeline, tick, rate)),
          ...out.plan.edgeFadeOverrides,
        };
        if (reusing && out.input.clipStart >= plan.toTick(plan.start)) leadingFade=0;
        if (reusing && out.input.clipStop <= plan.toTick(plan.stop)) trailingFade=0;
        await checkTransport();
        const { all, actual } = await verifySlicePublication(out, snapshot, rate);
        out.fades = [];
        for (const [index, piece] of actual.entries()) {
          const slice = slices[index];
          if (slice.crossfade) {
            out.fades.push(crossfadeEdit(out.lane, actual[index - 1], piece,
              toTick(slice.destination - slice.crossfade)));
          }
        }
        for (const [frames, edge, left, right] of [
          [leadingFade, plan.start, all.find((piece) => framesAt(snapshot.timeline, piece.stop.value, rate) === plan.start), actual[0]],
          [trailingFade, plan.stop, actual.at(-1), all.find((piece) => framesAt(snapshot.timeline, piece.start.value, rate) === plan.stop)],
        ]) {
          if (!frames) continue;
          out.fades.push(crossfadeEdit(out.lane, left, right, toTick(edge - frames)));
        }
        for (const fade of out.inherited) {
          const left=all.find((piece)=>piece.stop.value===fade.edge), right=all.find((piece)=>piece.start.value===fade.edge);
          out.fades.push(crossfadeEdit(out.lane,left,right,fade.start));
        }
        out.after={parts:out.afterParts.map((part)=>({...part,name:part.name ?? out.input.clip.name.value ?? out.input.name})), fades:out.fades.map((edit)=>{
          const right=all.find((piece)=>piece.clipUid.value===edit.contributor_clip_uid);
          return {edge:right.start.value,start:right.start.value+edit.start_offset};
        })};
        onProgress(phase, trackIndex + 1, outputs.length);
      }

      const fadeCount = outputs.reduce((count, { fades }) => count + fades.length, 0);
      if (fadeCount) {
        phase = 'Applying crossfades';
        let faded = 0;
        onProgress(phase, faded, fadeCount);
        // LUNA's fade command can omit edits inside a session transaction. The
        // individual batches are undoable and only touch the duplicate playlists.
        for (const out of outputs) {
          for (let start = 0; start < out.fades.length; start += FADE_BATCH_SIZE) {
            await checkTransport();
            const batch = out.fades.slice(start, start + FADE_BATCH_SIZE);
            pendingEdit = `${out.input.name}, fades ${start + 1} to ${start + batch.length}`;
            onProgress(`${phase} · ${pendingEdit}`, faded, fadeCount);
            await session.context.run('set_fade', { fade_shape: 'linear', clips: batch });
            onProgress(`Checking crossfades · ${pendingEdit}`, faded, fadeCount);
            let problems = await publishedCrossfades(out, batch, snapshot, rate);
            if (problems.length) {
              // Re-read exact source/timeline positions before addressing an omission.
              // Do not change a conflicting fade or trust an uncertain clip insertion.
              await verifySlicePublication(out, snapshot, rate);
              problems = await publishedCrossfades(out, batch, snapshot, rate, false);
              for (const pending of problems) {
                // A previous recovery can republish the compiled segments.
                // Resolve this pair again rather than retaining disposed nodes.
                const [problem] = await publishedCrossfades(out, [pending.edit], snapshot, rate, false);
                if (!problem) continue;
                if (!problem.recoverable) throw new Error(`${out.input.name}: ${problem.message}`);
                await checkTransport();
                onProgress(`Recovering missing crossfade · ${out.input.name}`, faded, fadeCount);
                // One SDK segment edit, outside transactions, with native publication
                // verification. Never retry this edit if its acknowledgement is lost.
                await problem.left.crossfade(problem.right, -problem.edit.start_offset,
                  { align: 'before', shape: 'linear' });
              }
              const remaining = await publishedCrossfades(out, batch, snapshot, rate);
              if (remaining.length) throw new Error(`${out.input.name}: ${remaining[0].message}`);
            }
            faded += batch.length;
            pendingEdit = '';
            onProgress(phase, faded, fadeCount);
          }
        }

        phase = 'Checking crossfades';
        onProgress(phase, 0, outputs.length);
        for (const [index, out] of outputs.entries()) {
          await checkTransport();
          if (out.fades.length) {
            const problems = await publishedCrossfades(out, out.fades, snapshot, rate);
            if (problems.length) throw new Error(`${out.input.name}: ${problems[0].message}`);
          }
          await verifySlicePublication(out, snapshot, rate);
          onProgress(phase, index + 1, outputs.length);
        }
      }

      if (reusing) for (const out of outputs) { await verifyProtected(out); out.afterContent=await playlistContent(out.lane,capture); }
      phase = 'Naming and activating playlists';
      onProgress(phase, 0, outputs.length);
      for (const [index, out] of outputs.entries()) {
        await checkTransport();
        await renamePlaylist(session, out.lane, name);
        const input = out.input;
        if (!before.some((lane) => lane.trackUid.value === input.trackUid && lane.name.value === 'Original')) {
          renamed.push({ lane: input.lane, name: input.lane.name.value });
          await renamePlaylist(session, input.lane, 'Original');
        }
        await activatePlaylist(session, input.track, out.lane);
        onProgress(phase, index + 1, outputs.length);
      }
      await session.playlists.reload();
      for (const out of outputs) {
        const original = session.playlists.items.find((lane) =>
          lane.trackUid.value === out.input.trackUid && lane.name.value === 'Original');
        if (!original || out.lane.name.value !== name || out.input.track.playlistUid.value !== out.lane.id) {
          throw new Error(`LUNA did not confirm the playlist names or active version on ${out.input.name}.`);
        }
      }
      await checkTransport();
      if (Array.isArray(selectionBefore.selection_playlists)) {
        const replacements = new Map(outputs.map((out) => [
          out.input.playlistUid, out.lane.id,
        ]));
        for (const item of previous) {
          if (item.lane) {
            const active = outputs.find((out) => out.input.trackUid === item.track.id);
            if (active) replacements.set(item.lane.id, active.lane.id);
          }
        }
        selectionAfter = { ...selectionBefore,
          selection_playlists: selectionBefore.selection_playlists.map((id) => replacements.get(id) ?? id) };
      }
      if (requestedDestination) for (const out of outputs) {
        out.coverageAfter=[...out.coverageBefore,{start:capture.startTick,stop:capture.stopTick,strength:plan.strength}];
        await setCoverage(session,out.lane.id,out.coverageAfter);
      }
      if (reusing) {
        await playlistCommand(session,'delete_playlists',{playlist_uid:created.map((lane)=>lane.id)});
        await session.playlists.reload();
        if (created.some((lane)=>session.playlists.byId(lane.id))) throw new Error('LUNA did not remove the temporary section backups.');
        return {name,count:outputs.length,reused:true,sectionChange:{side:'after',outputs}};
      }
      return { name, count: outputs.length };
    } catch (error) {
      if (reusing && startedSectionWrites) {
        const failures=[];
        // Do not replay uncertain inserts or delete an existing comparison. Each
        // pre-edit duplicate still contains the complete earlier sections.
        for(const backup of created) {
          const out=outputs.find((item)=>item.input.trackUid===backup.trackUid.value);
          if(!out) continue;
          try {
            await session.playlists.reload();
            if(!session.playlists.byId(backup.id))throw new Error('The protected copy is unavailable.');
            await session.tracks.reload();
            await activatePlaylist(session,out.input.track,backup);
            await verifyProtectionCopy(backup,out.recoveryContent,capture);
            await renamePlaylist(session,out.lane,`${name} incomplete`);
            await renamePlaylist(session,backup,name);
            await activatePlaylist(session,out.input.track,backup);
            await setCoverage(session,backup.id,out.coverageBefore);
          } catch(e) {failures.push(`${out.input.name}: ${e.message}`); console.warn('DrumConform section recovery failed',e);}
        }
        const recoveredError = new Error(`${phase}: ${error.message} ${failures.length?'Check the recovery playlists on '+failures.join(', '):'Earlier sections restored from protected backups. The incomplete attempt remains separately listed; no uncertain request was resent.'}`,{cause:error});
        recoveredError.sectionRecovery=true;
        throw recoveredError;
      }
      const rollbackErrors = [];
      for (const item of renamed) {
        await renamePlaylist(session, item.lane, item.name).catch(() => rollbackErrors.push('restore source name'));
      }
      // LUNA activates newly duplicated playlists. Refresh the track state before
      // deciding which ones need switching back, especially after a rejected transaction.
      await session.tracks.reload().catch(() => rollbackErrors.push('refresh active playlists'));
      for (const item of previous) {
        if (item.lane) await activatePlaylist(session, item.track, item.lane)
          .catch(() => rollbackErrors.push('restore active playlist'));
      }
      if (created.length) {
        await playlistCommand(session, 'delete_playlists', { playlist_uid: created.map((lane) => lane.id) })
          .then(() => session.playlists.reload())
          .catch(() => rollbackErrors.push('remove duplicate playlists'));
        await session.tracks.reload().catch(() => rollbackErrors.push('verify active playlists'));
        if (created.some((lane) => session.playlists.byId(lane.id))) rollbackErrors.push('remove duplicate playlists');
        if (previous.some(({ track, lane }) => lane && track.playlistUid.value !== lane.id)) rollbackErrors.push('verify active playlists');
      }
      const cleanup = rollbackErrors.length ? ' Some duplicate playlists may still be listed in LUNA.' : '';
      if (requestTimedOut(error)) {
        console.warn('DrumConform Apply acknowledgement timeout', { phase, batch: pendingEdit,
          strength: plan.strength, tracks: capture.lanes.length, slicesPerTrack: slices.length, rollbackErrors }, error);
        const restored = rollbackErrors.length ? '' : created.length
          ? ' Previous playlists restored; failed comparison removed.' : ' Previous playlists restored.';
        throw new Error(`${phase}: LUNA did not confirm ${pendingEdit || 'the request'} before the reply deadline. The request was not resent.${restored}${cleanup}`, { cause: error });
      }
      const restored = created.length && !rollbackErrors.length
        ? ' Previous playlists restored; failed comparison removed.' : '';
      throw new Error(`${phase}: ${error.message}${restored}${cleanup}`, { cause: error });
    } finally {
      await session.context.restore(selectionAfter).catch(() => {});
      await stopPlayback();
      releaseTransport();
    }
  }

  async function repairPlan(luna, capture, beforePlan, afterPlan, expectedPlaylists) {
    const { session, timeline, rate } = capture;
    if (!beforePlan || !expectedPlaylists || luna.sessions.current()?.uid !== session.uid || session.readOnly.value) {
      throw new Error('Apply to playlists once before repairing the active DrumConform pass.');
    }
    if (session.transport.recordEnabled.value) throw new Error('Stop recording before applying a repair.');
    const mismatch = rateMismatch({ rate, engineRate: await engineSampleRate(luna) });
    if (mismatch) throw new Error(mismatch);
    await Promise.all([session.musical.tempoMap.reload(), session.musical.timeSignatures.reload()]);
    const current = await activePlaylistSnapshot(session, capture.lanes.map((lane) => lane.trackUid));
    if (JSON.stringify(current) !== JSON.stringify(expectedPlaylists)) {
      throw new Error('Return every captured track to the active DrumConform pass before applying its repair.');
    }
    const selection = await session.context.refreshSelection().then(() => session.context.snapshot());
    const outputs = [];
    const edges = (plan) => ({
      ...DrumConform.edgeFades(plan, capture.lanes, (tick) => framesAt(timeline, tick, rate)),
      ...plan.edgeFadeOverrides,
    });
    function segments(out) {
      const pieces = out.lane.compiledClips.inOrder();
      return out.ids.map((id) => pieces.find((piece) => piece.clipUid.value === id));
    }
    async function verify(out, plan) {
      await refreshPlaylistClips(out.lane);
      let difference;
      await Luna.settle(() => {
        difference = sliceMismatch(segments(out), out.lane, out.ids, plan.slices, out.input, timeline, rate);
        return !difference;
      }, 'verify repaired slices', {
        path: out.lane.path, refresh: () => refreshPlaylistClips(out.lane),
      }).catch((error) => { throw new Error(difference || error.message, { cause: error }); });
    }
    async function joinSegments(out, index) {
      await refreshPlaylistClips(out.lane);
      const all = out.lane.compiledClips.inOrder();
      const actual = segments(out);
      const left = index === 0 ? all.find((piece) => framesAt(timeline, piece.stop.value, rate) === beforePlan.start) : actual[index - 1];
      const right = index === actual.length ? all.find((piece) => framesAt(timeline, piece.start.value, rate) === beforePlan.stop) : actual[index];
      if (!left || !right) throw new Error('LUNA did not return both sides of the repaired join.');
      return [left, right];
    }
    async function write(out, plan) {
      for (const index of out.joins) {
        let [left, right] = await joinSegments(out, index);
        if (left.stop.value === right.start.value) await left.removeCrossfade(right);
        if (index > 0 && index < out.ids.length) {
          const a = out.lane.clips.byId(out.ids[index - 1]);
          const b = out.lane.clips.byId(out.ids[index]);
          const cut = plan.toTick(plan.slices[index].destination);
          // Shrink before extending, including when recovering a partly written join.
          if (a.stop.value > cut) await a.trim(a.start.value, cut, { stretch: false });
          if (b.start.value < cut) await b.trim(cut, b.stop.value, { stretch: false });
          if (a.stop.value < cut) await a.trim(a.start.value, cut, { stretch: false });
          if (b.start.value > cut) await b.trim(cut, b.stop.value, { stretch: false });
        }
        [left, right] = await joinSegments(out, index);
        const edge = index === 0 ? plan.start : index === out.ids.length ? plan.stop : plan.slices[index].destination;
        const length = index === 0 ? edges(plan).leading : index === out.ids.length ? edges(plan).trailing : plan.slices[index].crossfade;
        await Luna.settle(() => left.stop.value === right.start.value &&
          framesAt(timeline, left.stop.value, rate) === edge, 'wait for repaired boundary', {
            path: out.lane.path,
            refresh: async () => { [left, right] = await joinSegments(out, index); },
          });
        if (length) {
          await left.crossfade(right, left.stop.value - plan.toTick(edge - length),
            { align: 'before', shape: 'linear' });
          await refreshPlaylistClips(out.lane);
          const [a, b] = await joinSegments(out, index);
          const edits = [crossfadeEdit(out.lane, a, b, plan.toTick(edge - length))];
          const issue = crossfadeMismatch(new Map([[a.clipUid.value, a], [b.clipUid.value, b]]), edits, timeline, rate);
          if (issue) throw new Error(issue);
        }
      }
      await verify(out, plan);
    }
    // Read and validate every mic before making the first edit.
    for (const input of capture.lanes) {
      const lane = session.playlistFor(input.track);
      const before = beforePlan.byTrack?.[input.trackUid] ?? beforePlan;
      const after = afterPlan.byTrack?.[input.trackUid] ?? afterPlan;
      if (!lane || lane.id === input.playlistUid || before.slices.length !== after.slices.length) {
        throw new Error('A repair must target the previously applied DrumConform playlist.');
      }
      await refreshPlaylistClips(lane);
      const actual = lane.compiledClips.inOrder().filter((piece) =>
        framesAt(timeline, piece.start.value, rate) >= before.start &&
        framesAt(timeline, piece.start.value, rate) < before.stop);
      const out = { input, lane, before, after, ids: actual.map((piece) => piece.clipUid.value), joins: [] };
      if (out.ids.length !== before.slices.length) throw new Error('The DrumConform clips changed outside this window.');
      await verify(out, before);
      for (let index = 1; index < before.slices.length; index++) {
        const a = before.slices[index], b = after.slices[index];
        if (a.delta !== b.delta || a.source - a.destination !== b.source - b.destination) {
          throw new Error('Apply a new conform pass when changing hit timing.');
        }
        if (a.destination !== b.destination || a.crossfade !== b.crossfade) out.joins.push(index);
      }
      for (const [name, index] of [['leading', 0], ['trailing', before.slices.length]]) {
        if (edges(before)[name] !== edges(after)[name]) out.joins.push(index);
      }
      outputs.push(out);
    }
    const changed = outputs.filter((out) => out.joins.length);
    await session.transport.stop();
    const touched = [];
    try {
      for (const out of changed) {
        touched.push(out);
        await write(out, out.after);
      }
      // Also catches an unexpected edit-group side effect on another mic.
      for (const out of outputs) await verify(out, out.after);
    } catch (error) {
      const failures = [];
      for (const out of touched.reverse()) {
        await write(out, out.before).catch((cause) => failures.push(cause.message));
      }
      for (const out of outputs) await verify(out, out.before).catch((cause) => failures.push(cause.message));
      throw new Error(`Repair failed: ${error.message}${failures.length ? ' LUNA could not fully restore the prior repair.' : ' Prior cut positions restored.'}`, { cause: error });
    } finally {
      await session.context.restore(selection).catch(() => {});
    }
    return { count: changed.length };
  }

  async function applyMidi(session, midi, notes) {
    if (session.readOnly.value || session.transport.playing.value) {
      throw new Error('Stop playback in a writable LUNA session before creating a MIDI copy.');
    }
    await session.context.refreshSelection();
    const selection = session.context.snapshot();
    let target;
    try {
      [target] = await session.newTrack({ name: `${midi.name} [DrumConform]`,
        trackType: 'instrument', makeNameUnique: true });
      const lane = session.playlistFor(target);
      if (!lane) throw new Error('LUNA did not create a MIDI playlist.');
      const low = Math.min(...notes.map((note) => note.tick));
      const high = Math.max(...notes.map((note) => note.tick + note.duration));
      const seeds = [{ pitch: 0, startTick: low, stopTick: low + 1, velocity: 1 }];
      // A second seed makes the clip cover the end of the last note as well as the first.
      if (high - low > 1) seeds.push({ pitch: 0, startTick: high - 1, stopTick: high, velocity: 1 });
      const { clip, notes: seedNotes } = await lane.createNotes(seeds);
      const reference = clip.start.value;
      const events = notes.flatMap((note) => [
        { tick: note.tick - reference, status: 0x90 | note.channel, data1: note.pitch, data2: note.velocity },
        { tick: note.tick - reference + note.duration, status: 0x80 | note.channel,
          data1: note.pitch, data2: note.offVelocity ?? 64 },
      ]).sort((a, b) => a.tick - b.tick || a.status - b.status);
      await session.transaction('DrumConform MIDI notes', async () => {
        await clip.midi.deleteNotes(seedNotes);
        await clip.addMidi(events);
      });
      await clip.midi.refresh();
      const actual = clip.midi.notes.items.map((note) => [
        note.startTick, note.stopTick, note.pitch, note.velocity, note.channel,
      ].join(':')).sort();
      const expected = notes.map((note) => [
        note.tick - reference, note.tick - reference + note.duration, note.pitch, note.velocity, note.channel,
      ].join(':')).sort();
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new Error('LUNA returned MIDI notes different from the groove plan.');
      }
      return target.id;
    } catch (error) {
      if (target) await session.deleteTracks([target.id]).catch(() => {});
      throw error;
    } finally {
      await session.context.restore(selection).catch(() => {});
    }
  }

  globalThis.DrumConformHost = { APP_ID, applicationStorage, ENGINE_REQUEST_TIMEOUT_MS, captureSectionAudio, sectionDestination, travelSection, comparisonName, activePlaylistSnapshot, restorePlaylistSnapshot, watchSession, joinLoopState, playJoinLoop, restoreJoinLoop, readSelection, engineSampleRate, rateMismatch, captureAudio, captureMidi, openGuide, openSessionGuide, sessionAudioPaths, applyPlan, repairPlan, applyMidi };
})();
