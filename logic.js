/* Original-rate file decoding, transient detection, and sample-based conform planning. */
(() => {
  'use strict';

  const MS = 1000;
  const NS = 1e9;
  const GROOVE_VERSION = 1;

  function tag(view, offset) {
    return String.fromCharCode(...new Uint8Array(view.buffer, view.byteOffset + offset, 4));
  }

  function extendedRate(view, offset) {
    const exponent = view.getUint16(offset) - 16383;
    const fraction = view.getUint32(offset + 2) / 2 ** 31 +
      view.getUint32(offset + 6) / 2 ** 63;
    return Math.round(fraction * 2 ** exponent);
  }

  function decodeAudio(buffer) {
    const view = new DataView(buffer);
    if (view.byteLength < 12) throw new Error('The audio file is incomplete.');
    const wave = tag(view, 0) === 'RIFF' && tag(view, 8) === 'WAVE';
    const aiff = tag(view, 0) === 'FORM' && ['AIFF', 'AIFC'].includes(tag(view, 8));
    if (!wave && !aiff) throw new Error('Choose a PCM WAV or AIFF recording.');
    let format;
    let audio;
    for (let offset = 12; offset + 8 <= view.byteLength;) {
      const kind = tag(view, offset);
      const size = view.getUint32(offset + 4, wave);
      const start = offset + 8;
      if (start + size > view.byteLength) throw new Error('An audio chunk is truncated.');
      if (wave && kind === 'fmt ' && size >= 16) {
        let encoding = view.getUint16(start, true);
        if (encoding === 0xfffe && size >= 40) encoding = view.getUint32(start + 24, true);
        format = {
          channels: view.getUint16(start + 2, true),
          rate: view.getUint32(start + 4, true),
          stride: view.getUint16(start + 12, true),
          bits: view.getUint16(start + 14, true),
          little: true,
          floating: encoding === 3,
          supported: [1, 3].includes(encoding),
        };
      }
      if (aiff && kind === 'COMM' && size >= 18) {
        const encoding = tag(view, 8) === 'AIFC' && size >= 22 ? tag(view, start + 18) : 'NONE';
        format = {
          channels: view.getUint16(start),
          frames: view.getUint32(start + 2),
          bits: view.getUint16(start + 6),
          rate: extendedRate(view, start + 8),
          little: encoding === 'sowt',
          floating: ['fl32', 'FL32', 'fl64', 'FL64'].includes(encoding),
          supported: ['NONE', 'twos', 'sowt', 'fl32', 'FL32', 'fl64', 'FL64'].includes(encoding),
        };
      }
      if (wave && kind === 'data') audio = { start, size };
      if (aiff && kind === 'SSND' && size >= 8) {
        const skip = view.getUint32(start);
        audio = { start: start + 8 + skip, size: size - 8 - skip };
      }
      offset = start + size + size % 2;
    }
    if (!format?.supported || !audio || audio.size < 1) {
      throw new Error('Choose an uncompressed WAV or AIFF with readable sample data.');
    }
    const { bits, channels, rate, little, floating } = format;
    if (!(rate >= 8000 && rate <= 384000 && channels >= 1 && channels <= 32) ||
        !(floating ? [32, 64] : [8, 16, 24, 32]).includes(bits)) {
      throw new Error('Unsupported PCM sample format.');
    }
    const bytes = bits / 8;
    const stride = format.stride ?? channels * bytes;
    if (stride !== channels * bytes || audio.size % stride !== 0) {
      throw new Error('The audio file has inconsistent frame data.');
    }
    const frames = audio.size / stride;
    if (format.frames !== undefined && format.frames > frames) {
      throw new Error('The audio file is missing samples.');
    }
    function sample(frame, channel) {
      const at = audio.start + frame * stride + channel * bytes;
      if (floating) {
        const value = bits === 32 ? view.getFloat32(at, little) : view.getFloat64(at, little);
        return Number.isFinite(value) ? value : 0;
      }
      if (bits === 8) return (wave ? view.getUint8(at) - 128 : view.getInt8(at)) / 128;
      if (bits === 16) return view.getInt16(at, little) / 32768;
      if (bits === 32) return view.getInt32(at, little) / 2147483648;
      const low = view.getUint8(at + (little ? 0 : 2));
      const middle = view.getUint8(at + 1);
      const high = view.getInt8(at + (little ? 2 : 0));
      return (high * 65536 + middle * 256 + low) / 8388608;
    }
    return { rate, channels, frames: format.frames ?? frames, sample };
  }

  function analyzeGuide(audio, sourceStart, sourceStop, sensitivity) {
    const range = sourceStop - sourceStart;
    if (sourceStart < 0 || range <= 0 || sourceStop > audio.frames) {
      throw new Error('The guide file does not cover the captured clip range.');
    }
    const block = Math.round(audio.rate / 2000);
    const count = Math.ceil(range / block);
    const peaks = new Float32Array(count);
    const changes = new Float32Array(count);
    const last = new Float64Array(audio.channels);
    for (let frame = 0; frame < range; frame++) {
      const index = Math.floor(frame / block);
      for (let channel = 0; channel < audio.channels; channel++) {
        const value = audio.sample(sourceStart + frame, channel);
        peaks[index] = Math.max(peaks[index], Math.abs(value));
        changes[index] = Math.max(changes[index], Math.abs(value - last[channel]));
        last[channel] = value;
      }
    }
    const hits = [];
    const floor = 10 ** ((-25 - sensitivity * 0.48) / 20);
    const rise = 2.8 - sensitivity * 0.016;
    const hold = Math.round(audio.rate * 0.012 / block);
    let envelope = 0;
    let edgeEnvelope = 0;
    let recent = -hold;
    for (let i = 0; i < count; i++) {
      const level = peaks[i];
      const edge = changes[i];
      const threshold = Math.max(floor, envelope * rise);
      const edgeHit = edge >= Math.max(floor * 0.3, edgeEnvelope * rise * 1.3) &&
        level >= Math.max(floor, envelope * 0.55);
      if ((level >= threshold || edgeHit) && i - recent >= hold) {
        const previous = peaks[i - 1] ?? 0;
        const refineFloor = Math.max(floor * 0.3, Math.min(previous * 1.5, level * 0.6), level * 0.08);
        const low = Math.max(0, i * block - block);
        const high = Math.min(range, (i + 1) * block);
        let onset = i * block;
        for (let k = low; k < high; k++) {
          let hit = false;
          for (let c = 0; c < audio.channels; c++) {
            const value = audio.sample(sourceStart + k, c);
            const earlier = audio.sample(sourceStart + Math.max(0, k - 1), c);
            if (edgeHit && level < threshold
              ? Math.abs(value - earlier) >= Math.max(floor * 0.25, edge * 0.18)
              : Math.abs(value) >= refineFloor) {
              hit = true;
              break;
            }
          }
          if (hit) {
            onset = k;
            break;
          }
        }
        hits.push({ offset: onset, peak: level });
        recent = i;
      }
      envelope = Math.max(level, envelope * 0.978);
      edgeEnvelope = Math.max(edge, edgeEnvelope * 0.95);
    }
    return { hits, wave: peaks, block };
  }

  function guideRank(label) {
    const tags = (label ?? '').toLowerCase().match(/[a-z0-9]+/g) ?? [];
    if (tags.some((tag) => ['oh', 'overhead', 'overheads', 'room', 'amb', 'ambient',
      'crush', 'bus', 'print', 'trigger', 'sample'].includes(tag))) return { role: 'other' };
    if (tags.some((tag) => ['kick', 'kik', 'bd', 'kickin', 'kickout'].includes(tag)) ||
        (tags.includes('bass') && tags.includes('drum'))) {
      const score = tags.some((tag) => ['in', 'inside', 'kickin'].includes(tag)) ? 3
        : tags.some((tag) => ['out', 'outside', 'sub', 'kickout'].includes(tag)) ? 1 : 2;
      return { role: 'kick', score };
    }
    if (tags.some((tag) => ['snare', 'snr', 'sd', 'sntop', 'snbtm'].includes(tag))) {
      const score = tags.some((tag) => ['top', 'upper', 'sntop'].includes(tag)) ? 3
        : tags.some((tag) => ['bottom', 'btm', 'under', 'snbtm'].includes(tag)) ? 1 : 2;
      return { role: 'snare', score };
    }
    return undefined;
  }

  function suggestGuides(lanes) {
    const best = {};
    for (const lane of lanes) {
      const rank = guideRank(lane.name) ?? guideRank(lane.sourceName);
      if (rank?.score && rank.score > (best[rank.role]?.score ?? 0)) best[rank.role] = { lane, score: rank.score };
    }
    return [best.kick?.lane, best.snare?.lane].filter(Boolean);
  }

  function suggestedStrength(rows, rate) {
    const candidates = rows.filter((row) => row.inRange);
    if (candidates.length < 4) return 60;
    const moves = candidates.map((row) => Math.abs(row.delta) * MS / rate).sort((a, b) => a - b);
    const upperQuartile = moves[Math.round(.75 * (moves.length - 1))];
    const linkedRatio = candidates.filter((row) => row.shared).length / candidates.length;
    const strength = 1200 / Math.max(16, upperQuartile) - linkedRatio * 20;
    return Math.max(35, Math.min(75, Math.round(strength / 5) * 5));
  }

  function mergeHits(guides, windowFrames) {
    const merged = [];
    for (const guide of guides) {
      for (const hit of guide.hits) {
        if (merged.every((item) => Math.abs(item.sample - hit.sample) > windowFrames)) {
          merged.push({ ...hit });
        }
      }
    }
    return merged.sort((a, b) => a.sample - b.sample);
  }

  function nearestGrid(tick, origin, step) {
    return Math.round((tick - origin) / step);
  }

  function makeGroove({ positions, origin, period, step, name }) {
    if (!Number.isSafeInteger(period) || period <= 0 || !Number.isSafeInteger(step) ||
        step <= 0 || period % step !== 0) {
      throw new Error('Use a complete repeating range that divides evenly into the chosen grid.');
    }
    const bySlot = new Map();
    for (const position of positions) {
      const index = nearestGrid(position.tick, origin, step);
      const slot = ((index % (period / step)) + period / step) % (period / step);
      const offset = Math.round(position.tick - origin - index * step);
      if (!bySlot.has(slot) || Math.abs(offset) < Math.abs(bySlot.get(slot))) bySlot.set(slot, offset);
    }
    if (!bySlot.size) throw new Error('The groove needs at least one timing reference.');
    return { version: GROOVE_VERSION, name, period, step, slots: [...bySlot].sort((a, b) => a[0] - b[0]) };
  }

  function readGroove(text) {
    const groove = JSON.parse(text);
    const { version, name, period, step, slots } = groove ?? {};
    if (version !== GROOVE_VERSION || typeof name !== 'string' ||
        !Number.isSafeInteger(period) || period <= 0 || !Number.isSafeInteger(step) ||
        step <= 0 || period % step !== 0 || !Array.isArray(slots) || !slots.length ||
        !slots.every((pair) => Array.isArray(pair) && pair.length === 2 &&
          Number.isInteger(pair[0]) && pair[0] >= 0 && pair[0] < period / step &&
          Number.isSafeInteger(pair[1]) && Math.abs(pair[1]) <= step / 2) ||
        slots.length !== new Set(slots.map(([slot]) => slot)).size) {
      throw new Error('This is not a readable DrumConform groove map.');
    }
    return { version, name, period, step, slots };
  }

  function grooveTarget(tick, origin, step, groove, offsets) {
    const index = nearestGrid(tick, origin, step);
    const count = groove ? groove.period / groove.step : 1;
    const slot = ((index % count) + count) % count;
    return origin + index * step + (offsets?.get(slot) ?? 0);
  }

  function timingPlan({ range, hits, sourceBounds, timeline, rate, beatTicks, division,
    strength, capture, padMs, fadeMs, groove }) {
    const step = groove?.step ?? (beatTicks * 4) / division;
    const origin = range.startTick;
    const offsets = groove && new Map(groove.slots);
    const toSample = (tick) => Math.round(timeline.seconds(tick) * rate);
    const toTick = (sample) => Math.round(timeline.tickAtSeconds(sample / rate));
    const pad = Math.round(padMs * rate / MS);
    const fade = Math.round(fadeMs * rate / MS);
    const start = toSample(range.startTick);
    const stop = toSample(range.stopTick);
    const rows = hits.filter((hit) => hit.enabled !== false).map((hit) => {
      const tick = toTick(hit.sample);
      const target = grooveTarget(tick, origin, step, groove, offsets);
      const inRange = Math.abs(tick - target) <= step * capture / 200;
      const targetSample = inRange ? toSample(target) : hit.sample;
      return {
        ...hit, inRange, target,
        delta: Math.round((targetSample - hit.sample) * strength / 100),
      };
    }).sort((a, b) => a.sample - b.sample);
    const issues = [];
    const sourceMin = Math.max(...sourceBounds.map((bounds) => bounds.start));
    const sourceMax = Math.min(...sourceBounds.map((bounds) => bounds.stop));
    for (const bounds of sourceBounds) {
      if (start < bounds.start || stop > bounds.stop) {
        issues.push(`${bounds.name} does not cover the captured range.`);
      }
    }

    const first = { source: start, destination: start, delta: 0, rowIndex: 0, crossfade: 0 };
    const boundaries = [first];
    rows.forEach((row, index) => {
      if (row.sample < start || row.sample >= stop) {
        issues.push('A trigger falls outside the captured range.');
        return;
      }

      const previous = boundaries.at(-1);
      const precedingHit = rows[index - 1];
      const sameTarget = row.inRange && precedingHit?.inRange && row.target === precedingHit.target;
      if (sameTarget) return;
      const change = row.delta - previous.delta;
      const crossfade = change ? fade : 0;
      const desiredCut = row.sample - pad;
      const proposedHit = row.sample + row.delta;

      if (index === 0 && (desiredCut <= start || desiredCut + row.delta <= start)) {
        if (start - row.delta >= sourceMin && proposedHit >= start && proposedHit < stop) {
          Object.assign(first, { source: start - row.delta, delta: row.delta, anchor: index });
        }
        return;
      }

      // A fade runs immediately before the incoming cut. Both contributing source ranges
      // must start after the preceding hit and end at or before the next hit.
      const prior = precedingHit?.sample ?? start - 1;
      const earliestCut = Math.max(
        previous.source + 1,
        previous.destination + crossfade + 1 - row.delta,
        sourceMin + crossfade,
        prior + crossfade + 1 + Math.max(0, -change),
      );
      const latestCut = Math.min(
        desiredCut,
        row.sample - Math.max(0, change),
        stop - 1 - row.delta,
      );
      if (earliestCut > latestCut || proposedHit >= stop) return;

      boundaries.push({
        source: latestCut, destination: latestCut + row.delta, delta: row.delta,
        rowIndex: index, anchor: index, crossfade,
      });
    });

    // The last slice has to reach the range end with enough source, and its final hit must
    // still play inside the range. If it cannot, extend the preceding safe slice instead.
    const lastHit = rows.at(-1)?.sample;
    while (true) {
      const last = boundaries.at(-1);
      if (stop - last.delta <= sourceMax && (lastHit === undefined || lastHit + last.delta < stop)) break;
      if (lastHit !== undefined && lastHit + last.delta < stop && last.delta) {
        // A final unmoved tail can reach the range edge without extending a moved slice
        // beyond the recording. Keep this fade after the final attack in both sources.
        const earliestTail = Math.max(last.source + 1, last.destination + fade + 1,
          sourceMin + fade, lastHit + fade + 1 + Math.max(0, last.delta));
        const latestTail = Math.min(stop - Math.max(1, fade), sourceMax + Math.min(0, last.delta));
        if (earliestTail <= latestTail && stop <= sourceMax) {
          boundaries.push({ source: latestTail, destination: latestTail, delta: 0,
            rowIndex: rows.length, crossfade: fade });
          break;
        }
      }
      if (boundaries.length === 1) {
        Object.assign(first, { source: start, delta: 0, anchor: undefined });
        break;
      }
      boundaries.pop();
    }

    const slices = boundaries.flatMap(({ rowIndex, anchor, ...boundary }, index) => {
      const next = boundaries[index + 1];
      const end = next?.destination ?? stop;
      const sourceStop = end - boundary.delta;
      const covered = rows.slice(rowIndex, next?.rowIndex ?? rows.length);
      const parts = [];
      let piece = boundary;
      for (const [offset, row] of covered.entries()) {
        row.delta = boundary.delta;
        row.shared = rowIndex + offset !== anchor;
        const prior = covered[offset - 1];
        if (!prior) continue;

        // Hits can have separate editable clips with identical source-to-destination
        // offsets. This adds a boundary without changing playback or adding a fade.
        const cut = Math.max(piece.source + 1, prior.sample + 1, row.sample - pad);
        if (cut > row.sample || cut >= sourceStop - (next?.crossfade ?? 0)) continue;
        const destination = cut + boundary.delta;
        parts.push({ ...piece, end: destination, sourceStop: cut, hit: prior.sample + boundary.delta });
        piece = { source: cut, destination, delta: boundary.delta, crossfade: 0 };
      }
      parts.push({
        ...piece, end, sourceStop,
        hit: covered.length ? covered.at(-1).sample + boundary.delta : undefined,
      });
      return parts;
    });
    return { start, stop, rows, slices, fade, strength, issues: [...new Set(issues)], toTick };
  }

  function edgeFades(plan, lanes, clipFrame) {
    const first = plan.slices[0];
    const last = plan.slices.at(-1);
    if (!first) return { leading: 0, trailing: 0 };
    return {
      leading: first.delta ? Math.max(0, Math.min(plan.fade, ...lanes.map((lane) =>
        Math.min(plan.start - clipFrame(lane.clipStart), first.source + lane.origin)))) : 0,
      trailing: last.delta && lanes.every((lane) => clipFrame(lane.clipStop) > plan.stop)
        ? Math.max(0, Math.min(plan.fade, plan.stop - (last.hit ?? last.destination) - 1,
          ...lanes.map((lane) => plan.stop + lane.origin))) : 0,
    };
  }

  function prepareJoinReview(plan, lanes, toFrame, rate, overrides = new Map(), cutOverrides = new Map()) {
    const edges = edgeFades(plan, lanes, toFrame);
    const first = plan.slices[0];
    const last = plan.slices.at(-1);
    if (!first) return [];
    const leadExists = lanes.some((lane) => toFrame(lane.clipStart) < plan.start);
    const tailExists = lanes.some((lane) => toFrame(lane.clipStop) > plan.stop);
    const starts = lanes.map((lane) => toFrame(lane.clipStart));
    const entries = [];
    function add(sample, from, into, frames, leftStart, index, edge) {
      if (from === into) return;
      let room = Math.min(sample - leftStart, ...lanes.map((lane) => Math.min(from, into) + lane.origin));
      for (const row of plan.rows) {
        for (const source of [from, into]) {
          if (row.sample < source) room = Math.min(room, source - row.sample - 1);
        }
      }
      const key = `${sample}:${from}:${into}`;
      const maxFrames = Math.max(frames, Math.min(room, Math.round(rate * 0.03)));
      const override = overrides.get(key);
      const manual = Number.isInteger(override) && override >= 0 && override <= maxFrames ? override : undefined;
      const lengths = new Set([frames]);
      if (manual !== undefined) lengths.add(manual);
      for (const ms of [2, 3, 5, 8, 12, 16, 20]) {
        const length = Math.min(room, Math.round(rate * ms / MS));
        if (length > 1) lengths.add(length);
      }
      const options = [...lengths].map((length) => ({ length, shift: 0, score: 0 }));
      const cutManual = cutOverrides.get(key);
      if (!edge && index > 0) {
        const left = plan.slices[index - 1];
        const right = plan.slices[index];
        const nextFade = plan.slices[index + 1]?.crossfade ?? 0;
        const guard = Math.max(1, Math.round(rate * .001));
        function safe(shift, length) {
          const cut = sample + shift;
          if (cut - length <= left.destination + (left.crossfade ?? 0) ||
              cut >= (right.end ?? plan.stop) - nextFade ||
              Math.abs(shift) + length >= Math.min(sample - left.destination, (right.end ?? plan.stop) - sample) / 2) return false;
          if (lanes.some((lane) => Math.min(from, into) + shift - length + lane.origin < 0 ||
              Math.max(from, into) + shift + lane.origin >= lane.fileFrames)) return false;
          // Both source contributions must stay between the same pair of reviewed attacks.
          for (const row of plan.rows) {
            for (const point of [from, into]) {
              if (row.sample < point && row.sample + guard >= point + shift - length) return false;
              if (row.sample >= point && row.sample - guard <= point + shift) return false;
            }
          }
          return true;
        }
        // Search cut and fade together. A longer fade alone can leave a small
        // piece of an early mic attack audible even though its ramp is smooth.
        const shiftedLengths = manual === undefined
          ? new Set([frames, Math.min(frames, Math.round(rate * .003)), Math.max(frames, Math.round(rate * .008))])
          : new Set([manual]);
        for (let ms = -10; ms <= 10; ms++) {
          if (!ms) continue;
          const shift = Math.round(rate * ms / MS);
          for (const length of shiftedLengths) {
            if (safe(shift, length)) options.push({ length, shift, score: 0 });
          }
        }
        if (Number.isInteger(cutManual) && safe(cutManual, manual ?? frames) &&
            !options.some((option) => option.shift === cutManual && option.length === (manual ?? frames))) {
          options.push({ length: manual ?? frames, shift: cutManual, score: 0 });
        }
      }
      entries.push({
        sample, from, into, frames, index, edge, key, maxFrames, manual, cutManual, rate,
        inspectBefore: Math.max(0, Math.min(Math.round(rate * .01), sample - leftStart - 1,
          ...lanes.map((lane) => Math.min(from, into) + lane.origin - 1),
          ...plan.rows.filter((row) => row.sample + row.delta < sample)
            .map((row) => sample - row.sample - row.delta - Math.round(rate * .001)))),
        inspectAfter: Math.max(0, Math.min(Math.round(rate * .01),
          ...lanes.map((lane) => lane.fileFrames === undefined ? Infinity : lane.fileFrames - Math.max(from, into) - lane.origin - 1),
          ...plan.rows.filter((row) => row.sample + row.delta >= sample)
            .map((row) => row.sample + row.delta - sample - Math.round(rate * .001)))),
        options,
      });
    }
    if (leadExists) add(plan.start, plan.start, first.source, edges.leading, Math.max(...starts), undefined, 'leading');
    plan.slices.slice(1).forEach((right, index) => {
      const left = plan.slices[index];
      add(right.destination, left.sourceStop, right.source, right.crossfade, left.destination, index + 1);
    });
    if (tailExists) add(plan.stop, last.sourceStop, plan.stop, edges.trailing,
      lanes.every((lane) => toFrame(lane.clipStop) > plan.stop) ? last.destination : plan.stop, undefined, 'trailing');
    return entries;
  }

  function scoreTrackJoins(entries, audio, lane, toFrame) {
    const clipStart = toFrame(lane.clipStart);
    const clipStop = toFrame(lane.clipStop);
    const gain = 10 ** ((lane.gain ?? 0) / 20);
    // Estimate the extra sample-to-sample change introduced by a linear ramp,
    // separately from the slope of the two original waveforms.
    for (const join of entries) {
      if ((join.edge === 'leading' && clipStart >= join.sample) ||
          (join.edge === 'trailing' && clipStop <= join.sample)) continue;
      const baselineScores = new Array(audio.channels).fill(0);
      const block = Math.max(1, Math.round(join.rate * .0005));
      const history = block * 16;
      // Decode each original frame once per mic/channel. Every candidate is
      // evaluated over the same audible window, so moving an artifact elsewhere
      // inside that window cannot masquerade as a repair.
      const lo = Math.min(-join.inspectBefore - history - block,
        ...join.options.map((o) => o.shift - o.length - 1));
      const hi = Math.max(join.inspectAfter, ...join.options.map((o) => o.shift));
      const cache = Array.from({ length: audio.channels }, (_, channel) => {
        const outgoing = new Float64Array(hi - lo + 1);
        const incoming = new Float64Array(outgoing.length);
        for (let offset = lo; offset <= hi; offset++) {
          outgoing[offset - lo] = audio.sample(join.from + lane.origin + offset, channel);
          incoming[offset - lo] = audio.sample(join.into + lane.origin + offset, channel);
        }
        return { outgoing, incoming };
      });
      for (const option of join.options) {
        const frames = option.length;
        for (let channel = 0; channel < audio.channels; channel++) {
          const out = (offset) => cache[channel].outgoing[offset - lo];
          const inc = (offset) => cache[channel].incoming[offset - lo];
          let peakMismatch = 0;
          let power = 0;
          let mixedPower = 0;
          let outgoingEdge = 0;
          let incomingEdge = 0;
          if (frames === 0) {
            peakMismatch = Math.abs(inc(option.shift) - out(option.shift - 1));
          }
          for (let i = 0; i < frames; i++) {
            const offset = option.shift - frames + i;
            const outgoing = out(offset);
            const incoming = inc(offset);
            const weight = (i + 0.5) / frames;
            const oldOutgoing = out(offset - 1);
            const oldIncoming = inc(offset - 1);
            outgoingEdge = Math.max(outgoingEdge, Math.abs(outgoing - oldOutgoing) * (1 - weight));
            incomingEdge = Math.max(incomingEdge, Math.abs(incoming - oldIncoming) * weight);
            peakMismatch = Math.max(peakMismatch, Math.abs(incoming - outgoing) / frames);
            power += (1 - weight) * outgoing ** 2 + weight * incoming ** 2;
            mixedPower += ((1 - weight) * outgoing + weight * incoming) ** 2;
          }
          const rms = frames ? Math.sqrt(power / frames) * gain : 0;
          const dip = power ? 1 - Math.sqrt(mixedPower / power) : 0;
          const stepRisk = peakMismatch * gain / 0.004;
          const dipRisk = dip > 0.5 ? (dip - 0.5) * rms / 0.025 : 0;
          // Inspect the audible transition as well as the ramp. A short burst just
          // beyond a fade can be the extra attack the user hears as a click.
          function rendered(offset) {
            if (offset < option.shift - frames) return out(offset);
            if (offset >= option.shift || !frames) return inc(offset);
            const weight = (offset - option.shift + frames + .5) / frames;
            return (1 - weight) * out(offset) + weight * inc(offset);
          }
          let burst = 0;
          let previous = rendered(-join.inspectBefore - 1);
          for (let offset = -join.inspectBefore; offset <= join.inspectAfter; offset++) {
            const value = rendered(offset);
            burst = Math.max(burst, Math.abs(value - previous));
            previous = value;
          }
          const attackRisk = Math.max(outgoingEdge, incomingEdge, burst) * gain / .04;
          // A rounded, quiet fragment can have no large sample step at all.
          // Detect a new short-window energy rise against the preceding 2–8 ms,
          // rather than interpreting every slope in a sustained drum tail as a click.
          const envelope = [];
          let rise = 0;
          for (let start = -join.inspectBefore - history; start <= join.inspectAfter; start += block) {
            let power = 0;
            const count = Math.min(block, join.inspectAfter - start + 1);
            for (let i = 0; i < count; i++) power += rendered(start + i) ** 2;
            const rms = Math.sqrt(power / count);
            if (start + count > -join.inspectBefore) {
              const background = Math.max(0, ...envelope.slice(-16, -3));
              rise = Math.max(rise, rms - background * 1.5);
            }
            envelope.push(rms);
          }
          const fragmentRisk = rise * gain / .008;
          const score = Math.max(stepRisk, dipRisk, attackRisk, fragmentRisk);
          if (option === join.options[0]) baselineScores[channel] = score;
          else if (score > .25 && score - baselineScores[channel] > .1 &&
              score > baselineScores[channel] * 1.25) option.worsensTrack = true;
          if (score > option.score) {
            option.score = score;
            option.track = lane.name;
            option.reason = Math.max(stepRisk, dipRisk, attackRisk) < 1 && fragmentRisk > attackRisk ? 'short attack near cut'
              : attackRisk > Math.max(stepRisk, dipRisk) ? 'attack inside crossfade'
              : dipRisk > stepRisk ? 'level dip across crossfade'
              : frames ? 'sharp change across crossfade' : 'hard cut';
          }
        }
      }
    }
  }

  function finishJoinReview(plan, joins, automatic) {
    const slices = plan.slices.map((slice) => ({ ...slice }));
    const edges = {};
    const adjustments = [];
    const warnings = [];
    for (const join of joins) {
      const baseline = join.options[0];
      let choice = baseline;
      const choices = join.options.filter((option) =>
        (join.manual === undefined || option.length === join.manual) &&
        (join.cutManual === undefined || option.shift === join.cutManual) &&
        (!option.worsensTrack || join.cutManual !== undefined || join.manual !== undefined))
        .sort((a, b) => Math.abs(a.shift) - Math.abs(b.shift));
      choice = choices.find((option) => option.shift === 0) ?? choices[0] ?? baseline;
      if (automatic && choice.score > .1) {
        const best = choices.reduce((best, option) => option.score < best.score - 1e-9 ? option : best, choice);
        // Optimize quieter joins too. The warning threshold is for reporting,
        // not permission to leave an avoidable fragment in the initial edit.
        if (best.score < choice.score * .75 && choice.score - best.score > .05) choice = best;
      }
      if (choice !== baseline) {
        if (join.edge) edges[join.edge] = choice.length;
        else {
          const right = slices[join.index];
          const left = slices[join.index - 1];
          right.destination += choice.shift;
          right.source += choice.shift;
          right.crossfade = choice.length;
          left.end += choice.shift;
          left.sourceStop += choice.shift;
        }
        adjustments.push({ ...baseline, sample: join.sample, edge: join.edge,
          newLength: choice.length, shift: choice.shift });
      }
      if (choice.score >= 1) warnings.push({ ...choice, sample: join.sample, edge: join.edge });
    }
    return { plan: { ...plan, slices, edgeFadeOverrides: edges }, warnings, adjustments, adjusted: adjustments.length };
  }

  function repairJoin(base, reference, join, length, shift, lanes) {
    const slices = base.slices.map((slice) => ({ ...slice }));
    const edges = { ...base.edgeFadeOverrides };
    if (join.edge) edges[join.edge] = length;
    else {
      const original = reference.slices[join.index];
      const cut = original.destination + shift;
      const right = slices[join.index];
      const left = slices[join.index - 1];
      right.destination = cut;
      right.source = original.source + shift;
      right.crossfade = length;
      left.end = cut;
      left.sourceStop = cut - left.delta;
    }
    // Check the whole composed plan because neighboring joins may already have repairs.
    for (const [index, slice] of slices.entries()) {
      const previous = slices[index - 1];
      if (slice.end <= slice.destination || (previous &&
          (previous.end !== slice.destination || slice.destination - slice.crossfade <= previous.destination + previous.crossfade)) ||
          lanes.some((lane) => slice.source - slice.crossfade + lane.origin < 0 ||
            slice.sourceStop + lane.origin > lane.fileFrames)) {
        throw new Error('This repair conflicts with another join or the available audio. Try a smaller cut offset or fade.');
      }
    }
    for (const row of reference.rows) {
      const target = row.sample + row.delta;
      const slice = slices.find((item) => target >= item.destination && target < item.end);
      if (!slice || slice.delta !== row.delta ||
          (slice.crossfade && target >= slice.destination - slice.crossfade && target < slice.destination)) {
        throw new Error('This repair would change a reviewed hit. Try a smaller cut offset.');
      }
      const next = slices[slices.indexOf(slice) + 1];
      if (next?.crossfade && target >= next.destination - next.crossfade) {
        throw new Error('This fade would cover a reviewed hit. Try a shorter fade.');
      }
    }
    const repaired = { ...base, slices, edgeFadeOverrides: edges };
    delete repaired.byTrack;
    return repaired;
  }

  function readMidi(buffer, beatTicks) {
    const view = new DataView(buffer);
    if (view.byteLength < 14 || tag(view, 0) !== 'MThd') throw new Error('Choose a Standard MIDI File.');
    const head = view.getUint32(4);
    const type = view.getUint16(8);
    const tracks = view.getUint16(10);
    const ppq = view.getUint16(12);
    if (head < 6 || type > 1 || !ppq || ppq & 0x8000 || !tracks) {
      throw new Error('Use a format 0 or 1 MIDI file with a musical timebase.');
    }
    const notes = [];
    let lastTick = 0;
    let at = 8 + head;
    for (let track = 0; track < tracks; track++) {
      if (at + 8 > view.byteLength || tag(view, at) !== 'MTrk') throw new Error('A MIDI track is missing.');
      const end = at + 8 + view.getUint32(at + 4);
      if (end > view.byteLength) throw new Error('A MIDI track is truncated.');
      at += 8;
      let tick = 0;
      let running = 0;
      function byte() {
        if (at >= end) throw new Error('A MIDI event is truncated.');
        return view.getUint8(at++);
      }
      function quantity() {
        let result = 0;
        for (let i = 0; i < 4; i++) {
          const value = byte();
          result = result * 128 + (value & 127);
          if (!(value & 128)) return result;
        }
        throw new Error('A MIDI event has an invalid length.');
      }
      while (at < end) {
        tick += quantity();
        let status = byte();
        if (status < 0x80) {
          if (!running) throw new Error('The MIDI file contains an invalid event.');
          at--;
          status = running;
        }
        if (status === 0xff) {
          byte();
          const length = quantity();
          at += length;
          running = 0;
        } else if (status === 0xf0 || status === 0xf7) {
          const length = quantity();
          at += length;
          running = 0;
        } else if (status < 0xf0) {
          running = status;
          const kind = status & 0xf0;
          byte();
          const velocity = kind === 0xc0 || kind === 0xd0 ? 0 : byte();
          if (kind === 0x90 && velocity > 0) notes.push(Math.round(tick * beatTicks / ppq));
        } else {
          throw new Error('A MIDI track contains an unsupported system event.');
        }
        if (at > end) throw new Error('A MIDI event extends past its track.');
      }
      lastTick = Math.max(lastTick, Math.round(tick * beatTicks / ppq));
    }
    return { positions: notes.map((tick) => ({ tick })), endTick: lastTick };
  }

  function conformMidi(notes, { origin, beatTicks, division, groove, strength, capture }) {
    const step = groove?.step ?? (beatTicks * 4) / division;
    const offsets = groove && new Map(groove.slots);
    return notes.map((note) => {
      const target = grooveTarget(note.tick, origin, step, groove, offsets);
      const delta = Math.abs(target - note.tick) <= step * capture / 200
        ? (target - note.tick) * strength / 100 : 0;
      return { ...note, tick: Math.max(0, Math.round(note.tick + delta)), duration: note.duration ?? step / 2 };
    });
  }

  globalThis.DrumConform = { NS, decodeAudio, analyzeGuide, suggestGuides, suggestedStrength, mergeHits, makeGroove,
    readGroove, grooveTarget, timingPlan, edgeFades, prepareJoinReview, scoreTrackJoins, finishJoinReview, repairJoin, readMidi, conformMidi };
})();
