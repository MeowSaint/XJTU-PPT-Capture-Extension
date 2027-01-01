/* Decode only requested timestamps, not real-time playback. */
class PPTScanner {
  static frames = new WeakMap();
  static source(video) { return [video.currentSrc, video.src, video.srcObject]; }
  static quality(video) {
    const q = video.getVideoPlaybackQuality?.();
    return q && Number.isFinite(q.totalVideoFrames) && Number.isFinite(q.droppedVideoFrames) && q.droppedVideoFrames >= 0 &&
      q.totalVideoFrames > q.droppedVideoFrames && video.videoWidth > 0 && video.videoHeight > 0 ? [q.totalVideoFrames, q.droppedVideoFrames, video.videoWidth, video.videoHeight] : null;
  }
  static background() {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden';
  }
  // The load owner must arm before attaching the new source: a paused initial frame
  // need not produce another callback when a scanner is constructed later.
  static prime(video, signal, mediaContext = {}) {
    signal?.throwIfAborted();
    PPTScanner.frames.get(video)?.dispose?.();
    const state = {}; PPTScanner.frames.set(video, state);
    if (typeof video.requestVideoFrameCallback !== 'function' || typeof video.cancelVideoFrameCallback !== 'function') return {ready: Promise.resolve(), verify() { signal?.throwIfAborted(); }, dispose() {}};
    let dispose;
    const view = typeof document !== 'undefined' ? document : null;
    const ready = new Promise((resolve, reject) => {
      let settled = false, callback, attached, candidate, started = performance.now();
      const matches = source => source[1] === video.src && source[2] === video.srcObject && (!source[0] || source[0] === video.currentSrc);
      const failure = cause => Object.assign(PPTCore.mediaError(video.error, {local: /^(blob:|file:)/i.test(video.currentSrc || video.src || ''), ...mediaContext, phase: 'load'}), cause ? {cause} : {});
      const cleanup = () => {
        clearTimeout(timer); if (callback !== undefined) video.cancelVideoFrameCallback(callback);
        for (const [type, fn] of listeners) video.removeEventListener(type, fn);
        view?.removeEventListener('visibilitychange', visibility);
        signal?.removeEventListener('abort', abort); delete state.dispose;
      };
      const finish = error => {
        if (settled) return; settled = true; cleanup();
        if (error) { delete state.proof; reject(error); } else resolve(state.proof);
      };
      const check = () => {
        if (settled) return;
        if (PPTScanner.frames.get(video) !== state || attached && !matches(attached)) { finish(failure()); return; }
        const counts = PPTScanner.quality(video);
        if (candidate && matches(candidate.source) && video.readyState >= 2 && !video.seeking && video.currentTime === candidate.nativeTime && counts) {
          state.proof = {...candidate, time: video.currentTime, counts}; finish();
        } else if (PPTScanner.background() && video.readyState >= 2 && !video.seeking && counts) {
          if (!attached) { attached = PPTScanner.source(video); state.source = attached; }
          if (matches(attached)) {
            state.proof = {source: attached, nativeTime: video.currentTime, time: video.currentTime, counts, background: true};
            finish();
          }
        }
      };
      const fail = () => finish(failure()), abort = () => finish(new DOMException('已停止', 'AbortError'));
      const visibility = () => { if (PPTScanner.background()) check(); };
      const load = () => { if (attached) { fail(); return; } attached = PPTScanner.source(video); state.source = attached; check(); };
      const emptied = () => { if (attached) fail(); };
      const moved = () => { candidate = null; started = performance.now(); };
      const frame = (now, metadata) => {
        if (settled) return; callback = undefined;
        if (attached && metadata.presentationTime > started) candidate = {source: PPTScanner.source(video), nativeTime: video.currentTime, metadata};
        check(); if (!settled) callback = video.requestVideoFrameCallback(frame);
      };
      const listeners = [['loadstart', load], ['loadeddata', check], ['seeked', check], ['seeking', moved], ['emptied', emptied], ['error', fail]];
      const timer = setTimeout(() => finish(PPTCore.mediaError({code: 'MEDIA_TIMEOUT'}, {...mediaContext, phase: 'load'})), 45000);
      dispose = abort; state.dispose = dispose;
      for (const [type, fn] of listeners) video.addEventListener(type, fn);
      view?.addEventListener('visibilitychange', visibility);
      signal?.addEventListener('abort', abort, {once: true});
      try { callback = video.requestVideoFrameCallback(frame); } catch (error) { finish(failure(error)); }
    });
    // The attachment or old readiness checks may fail before the owner awaits ready.
    // Own that rejection immediately; the owner still receives the original promise.
    ready.catch(() => {});
    return {ready, dispose: () => dispose(), verify() {
      signal?.throwIfAborted();
      const proof = state.proof, counts = PPTScanner.quality(video), source = PPTScanner.source(video);
      if (PPTScanner.frames.get(video) !== state || !state.source || state.source[1] !== source[1] || state.source[2] !== source[2] || state.source[0] && state.source[0] !== source[0] || !proof || video.seeking || video.readyState < 2 || proof.nativeTime !== video.currentTime ||
        !proof.source.every((value, i) => value === source[i]) || !counts || !counts.every((value, i) => value === proof.counts?.[i])) {
        throw PPTCore.mediaError(video.error, {...mediaContext, phase: 'load'});
      }
    }};
  }
  constructor(video, capture, mediaContext = {}, onSeeked) { this.video = video; this.capture = capture; this.onSeeked = onSeeked; this.mediaContext = {local: /^(blob:|file:)/i.test(video.currentSrc || video.src || ''), ...mediaContext}; }
  async seek(time, signal) {
    signal?.throwIfAborted();
    const v = this.video;
    let framed = typeof v.requestVideoFrameCallback === 'function' && typeof v.cancelVideoFrameCallback === 'function' && !PPTScanner.background();
    const source = PPTScanner.source(v), state = PPTScanner.frames.get(v) || {};
    PPTScanner.frames.set(v, state);
    const sameSource = () => PPTScanner.frames.get(v) === state && source.every((value, i) => value === PPTScanner.source(v)[i]);
    const failure = cause => Object.assign(PPTCore.mediaError(v.error, {...this.mediaContext, phase: 'seek', time}), cause ? {cause} : {});
    const previous = state.proof, counts = framed ? PPTScanner.quality(v) : null;
    let nativeTime = v.currentTime;
    // Exact paused reuse needs confirmed presentation provenance from this source
    // generation, whether established by its load owner or a prior scanner seek.
    const reuse = framed && previous && !previous.background && v.paused && !v.seeking && v.readyState >= 2 &&
      (previous.time === time || previous.nativeTime === time) && previous.nativeTime === v.currentTime && previous.source.every((value, i) => value === source[i]) && counts && counts.every((value, i) => value === previous.counts?.[i]);
    delete state.proof;
    if (!reuse && (framed || Math.abs(v.currentTime - time) > 0.015 || v.readyState < 2 || v.getVideoPlaybackQuality && !v.getVideoPlaybackQuality().totalVideoFrames)) {
      await new Promise((resolve, reject) => {
        let settled = false, seeked = false, presented = !framed, callback;
        // presentationTime identifies compositor submission, not callback delivery. A callback
        // queued before this request can run after currentTime has already changed.
        const started = framed ? performance.now() : 0;
        const cleanup = () => {
          clearTimeout(timer); if (callback !== undefined) v.cancelVideoFrameCallback(callback);
          v.removeEventListener('seeked', done); v.removeEventListener('error', fail); v.removeEventListener('emptied', fail); v.removeEventListener('seeking', moved); signal?.removeEventListener('abort', abort);
          view?.removeEventListener('visibilitychange', visibility);
        };
        const finish = error => { if (settled) return; settled = true; cleanup(); error ? reject(error) : resolve(); };
        const ready = () => {
          if (settled) return;
          if (!sameSource()) { finish(failure()); return; }
          if (seeked && presented && v.readyState >= 2 && !v.seeking && v.currentTime === nativeTime) finish();
        };
        const moved = () => { if (v.currentTime !== nativeTime) { finish(failure()); return; } seeked = false; };
        const done = () => {
          if (settled) return;
          if (!sameSource()) { finish(failure()); return; }
          try { this.onSeeked?.(); seeked = true; ready(); } catch (error) { finish(error); }
        };
        const fail = () => finish(failure());
        const abort = () => finish(new DOMException('已停止', 'AbortError'));
        const view = typeof document !== 'undefined' ? document : null;
        const visibility = () => {
          if (!PPTScanner.background() || !framed || settled) return;
          framed = false;
          if (callback !== undefined) { v.cancelVideoFrameCallback(callback); callback = undefined; }
          presented = true;
          ready();
        };
        const frame = (now, metadata) => {
          if (settled) return; callback = undefined;
          if (!sameSource()) { finish(failure()); return; }
          // Do not compare mediaTime with an invented FPS tolerance: sparse/VFR samples
          // legitimately precede the requested time. Native seek selects that sample.
          if (metadata.presentationTime > started) { presented = true; ready(); }
          else callback = v.requestVideoFrameCallback(frame);
        };
        const timer = setTimeout(() => finish(PPTCore.mediaError({code: 'MEDIA_TIMEOUT'}, {...this.mediaContext, phase: 'seek', time})), 30000);
        v.addEventListener('seeked', done); v.addEventListener('error', fail); v.addEventListener('emptied', fail); v.addEventListener('seeking', moved); signal?.addEventListener('abort', abort, {once: true});
        view?.addEventListener('visibilitychange', visibility);
        try {
          // Register before the setter so a fast decoder cannot outrun the observer.
          // Unproven/audio-only requests still need a presentation; never force playback.
          if (framed) callback = v.requestVideoFrameCallback(frame);
          // Match the browser's actual setter result while retaining capture(time).
          v.currentTime = time; nativeTime = v.currentTime;
        } catch (error) { finish(failure(error)); }
      });
    }
    if (!sameSource() || v.currentTime !== nativeTime || v.seeking) throw failure();
    signal?.throwIfAborted();
    if (framed && !PPTScanner.background()) state.proof = reuse ? previous : {time, nativeTime: v.currentTime, source, counts: PPTScanner.quality(v)};
    return this.capture(time);
  }
  async scan({step = 2, threshold, dedupe, signal, save, progress, previous = [], isDuplicate, compare = PPTCore.similar,
    start = 0, end = this.video.duration, baselineTime = null, checkpoint = async () => {}, suspect = async () => {}}) {
    const duration = this.video.duration;
    if (!(duration > 0) || !Number.isFinite(duration) || !(step > 0) || !Number.isFinite(step) || duration + step === duration) throw Error('视频时长或采样间隔无效');
    const limit = Math.min(end, duration - Math.min(0.05, duration / 2));
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end > duration || start > end || start > limit) throw Error('视频扫描区间无效');
    if (baselineTime !== null && (!Number.isFinite(baselineTime) || baselineTime < 0 || baselineTime > duration)) throw Error('视频基准时间无效');
    const times = PPTCore.sampleTimes(duration, step, start).filter(time => time <= limit);
    if (times.at(-1) !== limit) times.push(limit);
    const seen = isDuplicate ? null : previous.filter(Boolean).slice();
    let baseline = null, lastCoarse = null, previousTime = start, saved = 0, unstable = 0;
    const same = (a, b) => compare(a, b, threshold);
    if (baselineTime !== null) {
      signal.throwIfAborted();
      baseline = (await this.seek(baselineTime, signal)).sig;
      signal.throwIfAborted();
    }
    const consider = async (time, known) => {
      signal.throwIfAborted();
      const first = known || await this.seek(time, signal);
      if (baseline && same(first.sig, baseline)) return;
      const confirmTime = Math.min(limit, time + 0.25);
      const confirmed = confirmTime > time + 0.02 ? await this.seek(confirmTime, signal) : first;
      if (!compare(first.sig, confirmed.sig, Math.min(threshold, 0.8))) {
        unstable++;
        await suspect({start: Math.max(start, time - 0.5), end: Math.min(end, time + 0.5), time});
        signal.throwIfAborted();
        return;
      }
      baseline = confirmed.sig; baselineTime = confirmTime > time + 0.02 ? confirmTime : time;
      if (dedupe && (isDuplicate ? await isDuplicate(confirmed.sig, threshold) : seen.some(sig => same(confirmed.sig, sig)))) return;
      signal.throwIfAborted();
      const added = await save(confirmed);
      signal.throwIfAborted();
      if (added !== false) { seen?.push(confirmed.sig); saved++; }
    };
    for (let i = 0; i < times.length; i++) {
      signal.throwIfAborted();
      const time = times[i], coarse = await this.seek(time, signal);
      if (lastCoarse && !same(lastCoarse.sig, coarse.sig) && time - previousTime > 0.55) {
        for (let fine = previousTime + 0.5; fine < time - 0.02; fine += 0.5) await consider(fine);
      }
      await consider(time, coarse);
      lastCoarse = coarse; previousTime = time;
      signal.throwIfAborted();
      await checkpoint({time, duration, saved, unstable, baselineTime});
      signal.throwIfAborted();
      progress({ratio: (i + 1) / times.length, time, duration, saved, unstable});
    }
    signal.throwIfAborted();
    return {saved, unstable, completedTo: times.at(-1)};
  }

  // First pass: find stable visual changes without saving any images.
  // The returned candidates are lightweight timeline records, not page captures.
  static largestComponent(a, b, mask = null) {
    const width = 192, height = 108, pixels = width * height;
    if (!a || !b || a.length !== pixels * 4 || b.length !== pixels * 4 || (mask && mask.length !== pixels)) return Infinity;
    const bias = [0, 0, 0];
    let count = 0;
    for (let i = 0; i < pixels; i++) {
      if (mask?.[i]) continue;
      count++;
      for (let c = 0; c < 3; c++) bias[c] += a[i * 4 + c] - b[i * 4 + c];
    }
    if (!count) return Infinity;
    for (let c = 0; c < 3; c++) bias[c] = Math.abs(bias[c] / count) <= 8 ? bias[c] / count : 0;
    const changed = new Uint8Array(pixels);
    for (let i = 0; i < pixels; i++) {
      if (mask?.[i]) continue;
      const dr = Math.abs(a[i * 4] - b[i * 4] - bias[0]);
      const dg = Math.abs(a[i * 4 + 1] - b[i * 4 + 1] - bias[1]);
      const db = Math.abs(a[i * 4 + 2] - b[i * 4 + 2] - bias[2]);
      if (Math.max(dr, dg, db) >= 24) changed[i] = 1;
    }
    const seen = new Uint8Array(pixels);
    let largest = 0;
    for (let start = 0; start < pixels; start++) {
      if (!changed[start] || seen[start]) continue;
      const stack = [start];
      seen[start] = 1;
      let area = 0;
      while (stack.length) {
        const p = stack.pop(), x = p % width, y = Math.floor(p / width);
        area++;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          const q = ny * width + nx;
          if (changed[q] && !seen[q]) { seen[q] = 1; stack.push(q); }
        }
      }
      if (area > largest) largest = area;
    }
    return largest;
  }

  // The extraction tool should only save presentation-like frames. A slide in
  // this workflow normally has a light neutral canvas; terminal windows, the
  // Windows login/desktop, "no signal" placeholders and dark simulation videos
  // do not. Keep the check permissive enough for dark text on white slides but
  // require a real light canvas rather than a few bright window controls.
  static slideLikeSig(sig) {
    if (!sig || sig.length !== 192 * 108 * 4) return true;
    let light = 0;
    for (let i = 0; i < sig.length; i += 4) {
      const r = sig[i], g = sig[i + 1], b = sig[i + 2];
      const l = .299 * r + .587 * g + .114 * b;
      if (l > 185 && Math.max(r, g, b) - Math.min(r, g, b) < 45) light++;
    }
    return light / (192 * 108) >= .02;
  }

  // Mean absolute luma change between two low-resolution frames. This measures
  // continuous motion independently of slide styling, text, or color.
  static motionBetween(a, b, mask = null) {
    if (!a || !b || a.length !== 192 * 108 * 4 || b.length !== 192 * 108 * 4) return 0;
    let sum = 0, count = 0;
    for (let p = 0, i = 0; p < 192 * 108; p++, i += 4) {
      if (mask && mask[p]) continue;
      const la = .299 * a[i] + .587 * a[i + 1] + .114 * a[i + 2];
      const lb = .299 * b[i] + .587 * b[i + 1] + .114 * b[i + 2];
      sum += Math.abs(la - lb);
      count++;
    }
    return count ? sum / count : 0;
  }

  // A recorded slide normally has isolated change moments, while an embedded
  // video keeps most coarse intervals moving for a sustained period. Samples
  // are {start, end, mean}; normalize by interval length so this works for any
  // user-selected sampling interval. Short animation bursts stay below
  // minDuration and are not treated as a video.
  static motionRanges(samples = [], {minDuration = 12, gap = 6, threshold = .175} = {}) {
    const list = (samples || []).filter(item => item && Number.isFinite(item.start) && Number.isFinite(item.end) &&
      item.end > item.start && Number.isFinite(item.mean)).sort((a, b) => a.start - b.start || a.end - b.end);
    const moving = list.filter(item => item.mean / (item.end - item.start) >= threshold);
    const runs = [];
    for (const item of moving) {
      const last = runs.at(-1);
      if (last && item.start - last.end <= gap) last.end = Math.max(last.end, item.end);
      else runs.push({start: item.start, end: item.end});
    }
    return runs.filter(item => item.end - item.start >= minDuration).map(item => ({...item}));
  }

  async analyze({step = 2, threshold = 1.2, signal, compare = PPTCore.similar, mask = null,
    start = 0, end = this.video.duration, baselineTime = null, candidates = [],
    slideFilter = false, motion = [], checkpoint = async () => {}, suspect = async () => {}, progress = () => {}}) {
    const duration = this.video.duration;
    if (!(duration > 0) || !Number.isFinite(duration) || !(step > 0) || !Number.isFinite(step) || duration + step === duration) throw Error('视频时长或采样间隔无效');
    const limit = Math.min(end, duration - Math.min(0.05, duration / 2));
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end > duration || start > end || start > limit) throw Error('视频扫描区间无效');
    if (baselineTime !== null && (!Number.isFinite(baselineTime) || baselineTime < 0 || baselineTime > duration)) throw Error('视频基准时间无效');
    const times = PPTCore.sampleTimes(duration, step, start).filter(time => time <= limit);
    if (times.at(-1) !== limit) times.push(limit);
    const found = (candidates || []).filter(item => item && Number.isFinite(item.time)).map(item => ({...item}));
    const already = time => found.some(item => Math.abs(item.time - time) < 0.02 || (Number.isFinite(item.start) && Math.abs(item.start - time) < 0.02));
    const motionSamples = Array.isArray(motion) ? motion : [];
    let baseline = null, lastCoarse = null, previousTime = start, unstable = 0;
    const same = (a, b) => compare(a, b, threshold);
    // Candidate analysis is deliberately more sensitive than the final page
    // threshold, so small annotations and incremental slide builds stay in the
    // plan for the second pass. A difference below this percentage is treated
    // as unchanged; the classic callback still receives the user's threshold
    // for its own decisions.
    const close = (a, b) => compare(a, b, Math.min(threshold, 0.05));
    if (baselineTime !== null) {
      signal?.throwIfAborted();
      baseline = (await this.seek(baselineTime, signal)).sig;
      signal?.throwIfAborted();
    }
    const consider = async (time, known) => {
      signal?.throwIfAborted();
      const first = known || await this.seek(time, signal);
      if (baseline && close(first.sig, baseline)) return;
      const confirmTime = Math.min(limit, time + 0.25);
      const confirmed = confirmTime > time + 0.02 ? await this.seek(confirmTime, signal) : first;
      // A desktop, terminal, placeholder or simulation video is not a slide,
      // even when its pixels are stable. Ignore it before it can enter the
      // candidate plan or replace the baseline slide.
      if (slideFilter && !PPTScanner.slideLikeSig(confirmed.sig)) return;
      if (!compare(first.sig, confirmed.sig, Math.min(threshold, 0.8))) {
        unstable++;
        const captureTime = Number.isFinite(confirmed.sourceTime) ? confirmed.sourceTime : (confirmTime > time + 0.02 ? confirmTime : time);
        const distance = baseline ? PPTCore.frameDistance(baseline, confirmed.sig, mask) : {changed: 100, mean: 100};
        if (!already(captureTime)) found.push({start: time, time: captureTime, area: distance.changed, mean: distance.mean, unstable: true});
        await suspect({start: Math.max(start, time - 0.5), end: Math.min(end, time + 0.5), time});
        signal?.throwIfAborted();
        return;
      }
      const distance = baseline ? PPTCore.frameDistance(baseline, confirmed.sig, mask) : {changed: 100, mean: 100};
      // A changing recording clock and tiny compression specks can leave a few
      // isolated pixels behind. They are not a slide edit. Require a compact
      // visible mark (a real annotation or glyph) for nominally tiny changes,
      // while keeping the sensitive whole-frame check for normal edits.
      if (baseline && distance.changed < .8 && PPTScanner.largestComponent(baseline, confirmed.sig, mask) < 8) return;
      const captureTime = Number.isFinite(confirmed.sourceTime) ? confirmed.sourceTime : (confirmTime > time + 0.02 ? confirmTime : time);
      if (!already(captureTime)) found.push({start: time, time: captureTime, area: distance.changed, mean: distance.mean});
      baseline = confirmed.sig; baselineTime = captureTime;
      signal?.throwIfAborted();
    };
    for (let i = 0; i < times.length; i++) {
      signal?.throwIfAborted();
      const time = times[i], coarse = await this.seek(time, signal);
      if (lastCoarse) motionSamples.push({start: previousTime, end: time, mean: PPTScanner.motionBetween(lastCoarse.sig, coarse.sig, mask)});
      if (lastCoarse && !close(lastCoarse.sig, coarse.sig) && time - previousTime > 0.55) {
        for (let fine = previousTime + 0.5; fine < time - 0.02; fine += 0.5) await consider(fine);
      }
      await consider(time, coarse);
      lastCoarse = coarse; previousTime = time;
      signal?.throwIfAborted();
      await checkpoint({time, duration, unstable, baselineTime, candidates: found.slice()});
      signal?.throwIfAborted();
      progress({ratio: (i + 1) / times.length, time, duration, unstable, candidates: found.slice()});
    }
    signal?.throwIfAborted();
    return {candidates: found, unstable, baselineTime, completedTo: times.at(-1)};
  }

  // Classify dense, large visual changes as video/animation and drop those candidates.
  // Small incremental edits and isolated slide changes stay in the plan.
  static plan(candidates, {duration = Infinity, window = 10, count = 4, minArea = 4, bridge = 15, join = 6, tailDwell = 3, motion = [], motionMinDuration = 12, motionGap = 6} = {}) {
    const list = (candidates || []).filter(item => item && Number.isFinite(item.time) && (Number.isFinite(item.start) || Number.isFinite(item.time))).map((item, index) => ({
      item, index, start: Number.isFinite(item.start) ? item.start : item.time, time: Number.isFinite(item.time) ? item.time : item.start,
      area: Number.isFinite(item.area) ? item.area : 100,
    })).sort((a, b) => a.start - b.start || a.index - b.index);
    const motionRanges = PPTScanner.motionRanges(motion, {minDuration: motionMinDuration, gap: motionGap});
    const motionRangeOf = item => motionRanges.find(range => item.start >= range.start - .25 && item.start <= range.end + .25) || null;
    const motionProtected = list.map((item, index) => {
      const range = motionRangeOf(item);
      if (!range || item.item.unstable === true) return false;
      const dwell = (list[index + 1]?.start ?? duration) - item.start;
      // Keep the first stable slide that appears while the tail of a video
      // transition is still being observed. Pure video frames either remain
      // unstable or are replaced again before the dwell threshold.
      return item.time >= range.end - 2 && dwell >= tailDwell;
    });
    const inMotion = list.map((item, index) => Boolean(motionRangeOf(item)) && !motionProtected[index]);
    const n = list.length, large = list.map(item => item.area >= minArea), flagged = new Array(n).fill(false);
    const burst = list.map((item, index) => {
      const dwell = (list[index + 1]?.start ?? duration) - item.start;
      return item.area >= minArea && (item.item.unstable === true || dwell < tailDwell);
    });
    for (let i = 0; i < n; i++) {
      if (!burst[i]) continue;
      let total = 0;
      for (let j = i; j < n && list[j].start - list[i].start <= window + 1e-9; j++) if (burst[j]) total++;
      if (total >= count) flagged[i] = true;
    }
    const runs = [];
    for (let i = 0; i < n; i++) {
      if (!flagged[i]) continue;
      let a = i, b = i;
      while (b + 1 < n && flagged[b + 1]) b++;
      while (a > 0 && large[a - 1] && list[a].start - list[a - 1].start <= bridge) {
        const previous = list[a - 1], dwell = list[a].start - previous.start;
        if (!(previous.item.unstable === true || dwell < tailDwell)) break;
        a--;
      }
      while (b + 1 < n && large[b + 1] && list[b + 1].start - list[b].start <= join) {
        b++;
        const dwell = (list[b + 1]?.start ?? duration) - list[b].start;
        if (!(dwell < tailDwell)) break;
      }
      runs.push({a, b});
      i = b;
    }
    const merged = [];
    for (const run of runs) {
      const previous = merged.at(-1);
      let canMerge = false;
      if (previous) {
        let smallOnly = true;
        for (let k = previous.b + 1; k < run.a; k++) if (large[k]) { smallOnly = false; break; }
        canMerge = (run.a <= previous.b + 1 || list[run.a].start - list[previous.b].start <= join) && smallOnly;
      }
      if (canMerge) previous.b = Math.max(previous.b, run.b); else merged.push({...run});
    }
    const removedIndexes = new Set();
    for (const run of merged) for (let i = run.a; i <= run.b; i++) removedIndexes.add(i);
    const kept = [], removed = [], videoRanges = [];
    for (let i = 0; i < n; i++) (removedIndexes.has(i) || inMotion[i] || list[i].item.unstable === true ? removed : kept).push(list[i].item);
    for (const run of merged) videoRanges.push({start: list[run.a].start, end: list[run.b].time, count: run.b - run.a + 1});
    for (const range of motionRanges) {
      const count = list.filter((item, index) => motionRangeOf(item) === range && inMotion[index]).length;
      if (count) videoRanges.push({start: range.start, end: range.end, count});
    }
    videoRanges.sort((a, b) => a.start - b.start || a.end - b.end);
    const mergedVideo = [];
    for (const range of videoRanges) {
      const last = mergedVideo.at(-1);
      if (last && range.start <= last.end + join) { last.end = Math.max(last.end, range.end); last.count += range.count; }
      else mergedVideo.push({...range});
    }
    videoRanges.splice(0, videoRanges.length, ...mergedVideo);
    return {kept, removed, videoRanges, options: {duration, window, count, minArea, bridge, join, tailDwell}};
  }

  // Second pass: seek only the planned timestamps, then save representatives.
  async captureCandidates({times = [], startIndex = 0, dedupe = true, threshold = 1.2, signal, save, isDuplicate, slideFilter = false,
    checkpoint = async () => {}, progress = () => {}}) {
    let saved = 0, skipped = 0;
    for (let i = Math.max(0, startIndex); i < times.length; i++) {
      signal?.throwIfAborted();
      const time = times[i], frame = await this.seek(time, signal);
      signal?.throwIfAborted();
      if (slideFilter && !PPTScanner.slideLikeSig(frame.sig)) {
        skipped++;
        await checkpoint({index: i + 1, total: times.length, time, saved, skipped});
        signal?.throwIfAborted();
        progress({ratio: (i + 1) / times.length, index: i + 1, total: times.length, time, saved, skipped, duplicate: true});
        continue;
      }
      let duplicate = false;
      if (dedupe && isDuplicate) duplicate = await isDuplicate(frame.sig, threshold);
      signal?.throwIfAborted();
      if (duplicate) skipped++;
      else {
        const added = await save(frame);
        signal?.throwIfAborted();
        if (added !== false) saved++;
      }
      await checkpoint({index: i + 1, total: times.length, time, saved, skipped});
      signal?.throwIfAborted();
      progress({ratio: (i + 1) / times.length, index: i + 1, total: times.length, time, saved, skipped, duplicate});
    }
    return {saved, skipped, completed: times.length};
  }
}
