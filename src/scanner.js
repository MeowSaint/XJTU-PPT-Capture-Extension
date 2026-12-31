/* Decode only requested timestamps, not real-time playback. */
class PPTScanner {
  static frames = new WeakMap();
  static source(video) { return [video.currentSrc, video.src, video.srcObject]; }
  static quality(video) {
    const q = video.getVideoPlaybackQuality?.();
    return q && Number.isFinite(q.totalVideoFrames) && Number.isFinite(q.droppedVideoFrames) && q.droppedVideoFrames >= 0 &&
      q.totalVideoFrames > q.droppedVideoFrames && video.videoWidth > 0 && video.videoHeight > 0 ? [q.totalVideoFrames, q.droppedVideoFrames, video.videoWidth, video.videoHeight] : null;
  }
  // The load owner must arm before attaching the new source: a paused initial frame
  // need not produce another callback when a scanner is constructed later.
  static prime(video, signal, mediaContext = {}) {
    signal?.throwIfAborted();
    PPTScanner.frames.get(video)?.dispose?.();
    const state = {}; PPTScanner.frames.set(video, state);
    if (typeof video.requestVideoFrameCallback !== 'function' || typeof video.cancelVideoFrameCallback !== 'function') return {ready: Promise.resolve(), verify() { signal?.throwIfAborted(); }, dispose() {}};
    let dispose;
    const ready = new Promise((resolve, reject) => {
      let settled = false, callback, attached, candidate, started = performance.now();
      const matches = source => source[1] === video.src && source[2] === video.srcObject && (!source[0] || source[0] === video.currentSrc);
      const failure = cause => Object.assign(PPTCore.mediaError(video.error, {local: /^(blob:|file:)/i.test(video.currentSrc || video.src || ''), ...mediaContext, phase: 'load'}), cause ? {cause} : {});
      const cleanup = () => {
        clearTimeout(timer); if (callback !== undefined) video.cancelVideoFrameCallback(callback);
        for (const [type, fn] of listeners) video.removeEventListener(type, fn);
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
        }
      };
      const fail = () => finish(failure()), abort = () => finish(new DOMException('已停止', 'AbortError'));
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
    const framed = typeof v.requestVideoFrameCallback === 'function' && typeof v.cancelVideoFrameCallback === 'function';
    const source = PPTScanner.source(v), state = PPTScanner.frames.get(v) || {};
    PPTScanner.frames.set(v, state);
    const sameSource = () => PPTScanner.frames.get(v) === state && source.every((value, i) => value === PPTScanner.source(v)[i]);
    const failure = cause => Object.assign(PPTCore.mediaError(v.error, {...this.mediaContext, phase: 'seek', time}), cause ? {cause} : {});
    const previous = state.proof, counts = framed ? PPTScanner.quality(v) : null;
    let nativeTime = v.currentTime;
    // Exact paused reuse needs confirmed presentation provenance from this source
    // generation, whether established by its load owner or a prior scanner seek.
    const reuse = framed && previous && v.paused && !v.seeking && v.readyState >= 2 &&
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
    if (framed) state.proof = reuse ? previous : {time, nativeTime: v.currentTime, source, counts: PPTScanner.quality(v)};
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
}

/* Dense, stability-first scan used by the opt-in smart mode. It deliberately
   shares the existing seek/capture pipeline so media provenance and error
   handling stay identical to the classic scanner. */
const PPTSmartScan = (() => {
  const W = 320, H = 180, N = W * H, K = 5;
  const STABLE_R = 4, PIX_TH = 18, MIN_STABLE = 0.25, HOLD = 2;
  const ACT_LEN = 4, ACT_TH = 10, GM_TH = 1.2, COOLDOWN = 2;
  const MIN_CHANGED = 16, MIN_BIG = 80, CURSOR_MAX = 120;
  // A noisy border is useful only when it is a narrow overlay. If the training
  // window itself contains a full-screen video or desktop, learning it would
  // mask real slide content, so fall back to motion/stability checks alone.
  const MAX_NOISE_SEEDS = Math.round(N * .08), MAX_NOISE_MASK = Math.round(N * .2);
  const borderPixel = p => { const x = p % W, y = (p / W) | 0; return y < Math.floor(.15 * H) || y >= Math.floor(.92 * H) || x < .04 * W || x >= .96 * W; };

  function learnNoise(frames) {
    const episodes = new Uint16Array(N), hits = new Uint16Array(N), wasUnstable = new Uint8Array(N);
    let windows = 0;
    for (let end = K - 1; end < frames.length; end++) {
      windows++;
      for (let p = 0; p < N; p++) {
        let mn = 255, mx = 0;
        for (let k = end - K + 1; k <= end; k++) { const v = frames[k][p]; if (v < mn) mn = v; if (v > mx) mx = v; }
        if (mx - mn > STABLE_R) { hits[p]++; if (!wasUnstable[p]) episodes[p]++; wasUnstable[p] = 1; } else wasUnstable[p] = 0;
      }
    }
    const seeds = new Uint8Array(N); let seedCount = 0;
    for (let p = 0; p < N; p++) if (borderPixel(p) && episodes[p] >= 2 && hits[p] >= 3) { seeds[p] = 1; seedCount++; }
    const empty = () => ({mask: new Uint8Array(N), count: 0, seedCount, windows, bbox: null, rejected: true});
    if (!seedCount || seedCount > MAX_NOISE_SEEDS) return empty();
    const mask = new Uint8Array(N); let bbox = null, count = 0;
    if (seedCount) {
      let minX = W, minY = H, maxX = -1, maxY = -1;
      for (let p = 0; p < N; p++) if (seeds[p]) { const x = p % W, y = (p / W) | 0; minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
      const padX = Math.max(18, Math.round(.10 * W)), padY = Math.max(2, Math.round(.012 * H));
      let x0 = Math.max(0, minX - padX), x1 = Math.min(W - 1, maxX + padX), y0 = Math.max(0, minY - padY), y1 = Math.min(H - 1, maxY + padY);
      if (minY < .15 * H) { if (minX < .25 * W) x0 = 0; if (maxX > .75 * W) x1 = W - 1; y1 = Math.min(H - 1, Math.max(y1, Math.round(.105 * H))); }
      if (maxY > .9 * H) { if (minX < .25 * W) x0 = 0; if (maxX > .75 * W) x1 = W - 1; y0 = Math.min(y0, Math.round(.89 * H)); }
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { mask[y * W + x] = 1; count++; }
      bbox = [x0, y0, x1, y1];
      if (count > MAX_NOISE_MASK) return empty();
    }
    return {mask, count, seedCount, windows, bbox};
  }

  function analyze(curG, rgb, refG, refValid, stableNow, noise) {
    const changed = new Uint8Array(N); let changedCount = 0;
    for (let p = 0; p < N; p++) if (stableNow[p] && refValid[p] && !noise.mask[p] && Math.abs(curG[p] - refG[p]) >= PIX_TH) { changed[p] = 1; changedCount++; }
    const clusters = [];
    if (changedCount >= 3) {
      const seen = new Uint8Array(N), stack = [];
      for (let p = 0; p < N; p++) {
        if (!changed[p] || seen[p]) continue;
        stack.length = 0; stack.push(p); seen[p] = 1; let area = 0, chroma = 0, cx0 = W, cy0 = H, cx1 = -1, cy1 = -1;
        while (stack.length) {
          const q = stack.pop(); area++;
          const x = q % W, y = (q / W) | 0;
          if (x < cx0) cx0 = x; if (x > cx1) cx1 = x; if (y < cy0) cy0 = y; if (y > cy1) cy1 = y;
          const r = rgb[q * 3], g = rgb[q * 3 + 1], b = rgb[q * 3 + 2];
          if (Math.max(r, g, b) - Math.min(r, g, b) > 40) chroma++;
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const nx = x + dx, ny = y + dy;
            if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
            const np = ny * W + nx;
            if (changed[np] && !seen[np]) { seen[np] = 1; stack.push(np); }
          }
        }
        clusters.push({area, bbox: [cx0, cy0, cx1, cy1], chroma});
      }
    }
    let bigArea = 0, minX = W, minY = H, maxX = -1, maxY = -1;
    for (const c of clusters) if (c.area >= 4) bigArea += c.area;
    for (let p = 0; p < N; p++) if (changed[p]) { const x = p % W, y = (p / W) | 0; if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
    const usable = clusters.filter(c => c.area >= 4);
    const bigClusters = usable.filter(c => c.area >= MIN_BIG);
    const colored = usable.some(c => c.chroma >= Math.max(4, Math.ceil(c.area * .12)));
    const spreadW = maxX >= minX ? maxX - minX : 0, spreadH = maxY >= minY ? maxY - minY : 0;
    const grouped = usable.length >= 2 && spreadW <= .55 * W && spreadH <= .5 * H;
    const content = changedCount >= MIN_CHANGED && bigArea >= MIN_CHANGED && (bigClusters.length > 0 || colored || grouped);
    const cursorLike = usable.length === 1 && usable[0].area <= CURSOR_MAX && !colored;
    return {changed, changedCount, bigArea, clusters: usable, bbox: [minX, minY, maxX, maxY], content, cursorLike};
  }

  class Detector {
    constructor(noise) {
      this.noise = noise; this.started = false; this.ring = []; this.diffs = [];
      this.activity = new Uint16Array(N); this.stableCount = new Uint16Array(N);
      this.refG = null; this.refValid = null; this.pending = null;
    }
    push(frame) {
      const prev = this.ring[this.ring.length - 1];
      if (prev) {
        const d = new Uint16Array(N); let sum = 0;
        for (let p = 0; p < N; p++) { const v = Math.abs(frame.g[p] - prev.g[p]); d[p] = v; sum += v; }
        this.diffs.push({d, mean: sum / N});
        for (let p = 0; p < N; p++) this.activity[p] += d[p];
        if (this.diffs.length > ACT_LEN) { const old = this.diffs.shift(); for (let p = 0; p < N; p++) this.activity[p] -= old.d[p]; }
      }
      this.ring.push(frame); if (this.ring.length > K) this.ring.shift();
      if (this.ring.length < K) return null;
      const cur = frame, lastDiff = this.diffs[this.diffs.length - 1];
      const globalHot = !!lastDiff && lastDiff.mean > GM_TH;
      const stableNow = new Uint8Array(N); let stableCountNow = 0;
      for (let p = 0; p < N; p++) {
        let mn = 255, mx = 0;
        for (const item of this.ring) { const v = item.g[p]; if (v < mn) mn = v; if (v > mx) mx = v; }
        if (mx - mn > STABLE_R || this.noise.mask[p]) this.stableCount[p] = 0;
        else if (this.stableCount[p] < HOLD) this.stableCount[p]++;
        if (this.stableCount[p] >= HOLD && this.activity[p] <= ACT_TH && !this.noise.mask[p]) { stableNow[p] = 1; stableCountNow++; }
      }
      const usable = N - this.noise.count, sf = stableCountNow / usable;
      if (!this.started) {
        if (globalHot || sf < MIN_STABLE) return null;
        this.refG = cur.g.slice(); this.refValid = new Uint8Array(N);
        for (let p = 0; p < N; p++) if (stableNow[p]) this.refValid[p] = 1;
        this.started = true; return {type: 'initial', sf};
      }
      if (this.pending) {
        const res = analyze(cur.g, cur.rgb, this.pending.g, this.pending.valid, stableNow, this.noise);
        if (res.content) {
          this.pending.g = cur.g.slice(); this.pending.valid = stableNow.slice(); this.pending.age = 0;
        } else {
          this.pending.age++;
          if (this.pending.age >= COOLDOWN) {
            const last = analyze(cur.g, cur.rgb, this.refG, this.refValid, stableNow, this.noise);
            let event = null;
            if (last.content) {
              event = {type: 'change', sf, changedCount: last.changedCount, bigArea: last.bigArea, clusters: last.clusters.length};
              this.refG = cur.g.slice(); this.refValid = stableNow.slice();
            } else {
              // An intermediate animation state returned to the committed page.
              for (let p = 0; p < N; p++) if (stableNow[p]) { this.refG[p] = cur.g[p]; this.refValid[p] = 1; }
            }
            this.pending = null; return event;
          }
        }
        return null;
      }
      if (globalHot) return null;
      const res = analyze(cur.g, cur.rgb, this.refG, this.refValid, stableNow, this.noise);
      if (res.content) { this.pending = {g: cur.g.slice(), valid: stableNow.slice(), age: 0}; return null; }
      // Refresh stable pixels close to the reference and absorb the mouse cursor.
      for (let p = 0; p < N; p++) {
        if (!stableNow[p] || this.noise.mask[p]) continue;
        if (!this.refValid[p]) { this.refG[p] = cur.g[p]; this.refValid[p] = 1; continue; }
        const d = Math.abs(cur.g[p] - this.refG[p]);
        if (d < PIX_TH && d > 0) this.refG[p] = cur.g[p];
      }
      if (res.cursorLike) for (let p = 0; p < N; p++) if (res.changed[p] && stableNow[p]) this.refG[p] = cur.g[p];
      return null;
    }
  }

  // Reject the white/grey desktop, PowerPoint editor and title-bar layouts seen
  // around full-screen playback. These rules intentionally avoid dark slides.
  function slideLikely(rgb, g) {
    let bd = 0, bN = 0, rmGray = 0, rmN = 0, topNeutral = 0, topN = 0;
    for (let y = Math.round(.95 * H); y < H; y++) for (let x = 0; x < W; x++) { if (g[y * W + x] < 120) bd++; bN++; }
    for (let y = Math.round(.2 * H); y < Math.round(.8 * H); y++) for (let x = Math.round(.85 * W); x < W; x++) { const i = (y * W + x) * 3, r = rgb[i], gg = rgb[i + 1], b = rgb[i + 2]; if (Math.max(r, gg, b) - Math.min(r, gg, b) < 20 && r > 150) rmGray++; rmN++; }
    for (let y = 0; y < Math.round(.14 * H); y++) for (let x = 0; x < W; x++) { const i = (y * W + x) * 3, r = rgb[i], gg = rgb[i + 1], b = rgb[i + 2]; if (Math.max(r, gg, b) - Math.min(r, gg, b) < 22 && r > 140 && r < 250) topNeutral++; topN++; }
    let mean = 0, mean2 = 0, cnt = 0;
    for (let y = Math.round(.15 * H); y < Math.round(.9 * H); y++) for (let x = Math.round(.15 * W); x < Math.round(.85 * W); x++) { const v = g[y * W + x]; mean += v; mean2 += v * v; cnt++; }
    mean /= cnt; const std = Math.sqrt(Math.max(0, mean2 / cnt - mean * mean));
    let vBest = 0, vCount = 0; const y0 = Math.round(.18 * H), y1 = Math.round(.82 * H), rows = y1 - y0;
    for (let x = 2; x < W - 2; x++) { let c = 0; for (let y = y0; y < y1; y++) if (Math.abs(g[y * W + x + 2] - g[y * W + x - 2]) > 20) c++; const s = c / rows; if (s > vBest) vBest = s; if (s > .5) vCount++; }
    let hBest = 0; const x0 = Math.round(.15 * W), x1 = Math.round(.85 * W), cols = x1 - x0;
    for (let y = 2; y < H - 2; y++) { let c = 0; for (let x = x0; x < x1; x++) if (Math.abs(g[(y + 2) * W + x] - g[(y - 2) * W + x]) > 20) c++; hBest = Math.max(hBest, c / cols); }
    bd /= bN; rmGray /= rmN; topNeutral /= topN;
    const desktop = bd > .5 && rmGray > .5 && vBest > .75 && vCount >= 5;
    const terminal = bd > .5 && rmGray < .2 && vBest > .9 && topNeutral > .2;
    const black = bd > .9 && std < 25 && topNeutral < .05;
    const blankDark = bd > .9 && hBest < .35;
    return !(desktop || terminal || black || blankDark);
  }

  function frameData(imageData) {
    const data = imageData.data, rgb = new Uint8Array(N * 3), g = new Uint8Array(N);
    for (let i = 0, j = 0; j < N; i += 4, j++) {
      const r = data[i], gg = data[i + 1], b = data[i + 2];
      rgb[j * 3] = r; rgb[j * 3 + 1] = gg; rgb[j * 3 + 2] = b;
      g[j] = Math.round(.299 * r + .587 * gg + .114 * b);
    }
    return {rgb, g};
  }

  return {learnNoise, Detector, slideLikely, frameData, W, H, K, STABLE_R, PIX_TH, HOLD, COOLDOWN};
})();

PPTScanner.prototype.scanSmart = async function({signal, save, progress = () => {}, checkpoint = async () => {}, start = 0, end = this.video.duration,
  dedupe = false, isDuplicate, threshold, trainFrames = 80} = {}) {
  const duration = this.video.duration, step = .25;
  if (!(duration > 0) || !Number.isFinite(duration)) throw Error('视频时长或采样间隔无效');
  const limit = Math.min(end, duration - Math.min(.05, duration / 2));
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end > duration || start > end || start > limit) throw Error('视频扫描区间无效');
  const trainLimit = duration - Math.min(.05, duration / 2);
  const trainN = Math.min(trainFrames, Math.floor(trainLimit / step + 1e-6) + 1);
  const training = [];
  const small = document.createElement('canvas'); small.width = PPTSmartScan.W; small.height = PPTSmartScan.H;
  const context = small.getContext('2d', {willReadFrequently: true});
  const readFrame = canvas => { context.drawImage(canvas, 0, 0, PPTSmartScan.W, PPTSmartScan.H); return PPTSmartScan.frameData(context.getImageData(0, 0, PPTSmartScan.W, PPTSmartScan.H)); };
  for (let i = 0; i < trainN; i++) {
    signal?.throwIfAborted();
    const f = await this.seek(i * step, signal);
    training.push(readFrame(f.canvas).g);
  }
  const noise = PPTSmartScan.learnNoise(training), detector = new PPTSmartScan.Detector(noise);
  const count = Math.floor((limit - start) / step + 1e-6) + 1;
  const tail = start + (count - 1) * step < limit - 1e-9, total = count + (tail ? 1 : 0);
  let saved = 0, lastReported = -Infinity;
  for (let i = 0; i < total; i++) {
    signal?.throwIfAborted();
    const time = i < count ? start + i * step : limit, last = i === total - 1;
    const f = await this.seek(time, signal);
    const data = readFrame(f.canvas);
    const event = detector.push({g: data.g, rgb: data.rgb, time});
    // A small change from the immediately committed page is an incremental
    // build step, not a duplicate. Legacy similarity dedupe is meant for a
    // slide returning after other pages, so only apply it to large jumps.
    const incremental = event?.type === 'change' && event.bigArea < (PPTSmartScan.W * PPTSmartScan.H - noise.count) * .05;
    if (event && PPTSmartScan.slideLikely(data.rgb, data.g) && !(dedupe && isDuplicate && !incremental && await isDuplicate(f.sig, threshold))) {
      if (await save(f) !== false) saved++;
    }
    signal?.throwIfAborted();
    if (last || time - lastReported >= 1) {
      lastReported = time;
      await checkpoint({time, duration, saved, unstable: 0, baselineTime: null});
      progress({ratio: (i + 1) / total, time, duration, saved, unstable: 0});
    }
  }
  signal?.throwIfAborted();
  return {saved, unstable: 0, completedTo: limit};
};
