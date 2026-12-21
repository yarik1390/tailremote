import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.window ??= { addEventListener() {}, removeEventListener() {} };
globalThis.document ??= {
  documentElement: { lang: 'en' },
  getElementById: () => null,
  addEventListener() {},
  removeEventListener() {},
};
globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.sessionStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };

const {
  summarizeRtcStats,
  isHevcDecodeFailure,
  createHevcFallbackTracker,
  readInboundVideoDiag,
  initSession,
} = await import('../web/session.js');
const { createWeakNetworkDetector, resolveSlowConnectActions, resolveHostCaptureCause, videoStats, initOverlay } = await import('../web/overlay.js');

const { formatBitrate } = await import('../web/panels.js');

test('use the transport selected for video after a network handoff', () => {
  const active = { type:'candidate-pair', currentRoundTripTime:0.021 };
  const old = { type:'candidate-pair', nominated:true, state:'succeeded', currentRoundTripTime:0.4 };
  const video = { type:'inbound-rtp', mediaType:'video', transportId:'tr' };
  const stats = new Map([
    ['inbound', video], ['tr', { type:'transport', selectedCandidatePairId:'active' }],
    ['active', active], ['old', old],
  ]);
  assert.deepEqual(videoStats(stats), { videoIn:video, pair:active });
  stats.delete('active');
  assert.equal(videoStats(stats).pair, old);
  stats.delete('old');
  assert.equal(videoStats(stats).pair, undefined);
});

test('show low bitrates without rounding active video down to zero Mbps', () => {
  assert.equal(formatBitrate(0.038), '38 kbps');
  assert.equal(formatBitrate(1.02), '1.0 Mbps');
  assert.equal(formatBitrate(0), '0 kbps');
  assert.equal(formatBitrate(null), '');
  assert.equal(formatBitrate(-2), '');
});

test('summarizeRtcStats formats succeeded pair and redacts IP addresses and ports', () => {
  const report = new Map([
    ['in-v', { type: 'inbound-rtp', kind: 'video', bytesReceived: 452100, framesDecoded: 120 }],
    ['tr', { type: 'transport', selectedCandidatePairId: 'cp1' }],
    ['cp1', { type: 'candidate-pair', state: 'succeeded', nominated: true, localCandidateId: 'lc1', remoteCandidateId: 'rc1' }],
    ['lc1', { type: 'local-candidate', candidateType: 'host', protocol: 'udp', address: '100.64.0.2', port: 51234 }],
    ['rc1', { type: 'remote-candidate', candidateType: 'host', protocol: 'udp', address: '100.64.0.1', port: 49152 }],
  ]);
  const out = summarizeRtcStats(report);
  assert.equal(out, 'rxBytes=452100, decFrames=120, pair=succeeded(host->host,udp), local=host/udp, remote=host/udp');
  assert.doesNotMatch(out, /100\.64\.0\./);
  assert.doesNotMatch(out, /51234|49152/);
});

test('summarizeRtcStats surfaces failed ICE pair and deduplicates candidate types', () => {
  const report = new Map([
    ['in-v', { type: 'inbound-rtp', kind: 'video', bytesReceived: 0, framesDecoded: 0 }],
    ['cp1', { type: 'candidate-pair', state: 'failed', localCandidateId: 'lc1', remoteCandidateId: 'rc1' }],
    ['lc1', { type: 'local-candidate', candidateType: 'host', protocol: 'udp' }],
    ['lc2', { type: 'local-candidate', candidateType: 'host', protocol: 'udp' }],
    ['lc3', { type: 'local-candidate', candidateType: 'srflx', protocol: 'udp' }],
    ['rc1', { type: 'remote-candidate', candidateType: 'host', protocol: 'udp' }],
  ]);
  assert.equal(
    summarizeRtcStats(report),
    'rxBytes=0, decFrames=0, pair=failed(host->host,udp), local=host/udp+srflx/udp, remote=host/udp',
  );
});

test('summarizeRtcStats handles empty report without candidates', () => {
  assert.equal(
    summarizeRtcStats(new Map()),
    'rxBytes=0, decFrames=0, pair=none, local=none, remote=none',
  );
  assert.equal(summarizeRtcStats(null), null);
});

test('snapshotRtcStats reads fresh stats and falls back to cached stats on closed or slow pc', async (t) => {
  t.mock.method(document, 'getElementById', () => ({ addEventListener() {} }));
  const previous = globalThis.BroadcastChannel;
  globalThis.BroadcastChannel = undefined;
  t.after(() => { globalThis.BroadcastChannel = previous; });
  const { recordRtcStats, snapshotRtcStats } = initSession({});
  const cached = new Map([
    ['cp1', { type: 'candidate-pair', state: 'failed', localCandidateId: 'lc1', remoteCandidateId: 'rc1' }],
    ['lc1', { type: 'local-candidate', candidateType: 'host', protocol: 'udp' }],
    ['rc1', { type: 'remote-candidate', candidateType: 'host', protocol: 'udp' }],
  ]);
  recordRtcStats(cached, null);

  const closedPc = { connectionState: 'closed', getStats: async () => new Map() };
  assert.equal(
    await snapshotRtcStats(closedPc, 20),
    'rxBytes=0, decFrames=0, pair=failed(host->host,udp), local=host/udp, remote=host/udp',
  );

  const slowPc = { connectionState: 'connecting', getStats: () => new Promise(() => {}) };
  assert.equal(
    await snapshotRtcStats(slowPc, 20),
    'rxBytes=0, decFrames=0, pair=failed(host->host,udp), local=host/udp, remote=host/udp',
  );

  const livePc = {
    connectionState: 'connected',
    getStats: async () => new Map([
      ['in-v', { type: 'inbound-rtp', kind: 'video', bytesReceived: 9876, framesDecoded: 0 }],
      ['cp1', { type: 'candidate-pair', state: 'succeeded', nominated: true, localCandidateId: 'lc1', remoteCandidateId: 'rc1' }],
      ['lc1', { type: 'local-candidate', candidateType: 'host', protocol: 'udp' }],
      ['rc1', { type: 'remote-candidate', candidateType: 'host', protocol: 'udp' }],
    ]),
  };
  assert.equal(
    await snapshotRtcStats(livePc, 50),
    'rxBytes=9876, decFrames=0, pair=succeeded(host->host,udp), local=host/udp, remote=host/udp',
  );
});

test('createWeakNetworkDetector ignores idle static desktop and warmup grace', () => {
  const det = createWeakNetworkDetector();

  // First 5 ticks are warmup grace even under heavy congestion
  for (let i = 0; i < 5; i++) {
    const res = det.sample({ rttMs: 400, lossPct: 20, pktsDelta: 100, framesDroppedDelta: 15, isRelay: true });
    assert.equal(res.trigger, false);
    assert.equal(res.streak, 0);
  }

  // Idle static desktop blips (including idle high-RTT relay with 0 traffic) must never trigger
  for (let i = 0; i < 10; i++) {
    assert.equal(det.sample({ rttMs: 25, lossPct: 100, pktsDelta: 1, framesDroppedDelta: 0 }).trigger, false);
    assert.equal(det.sample({ rttMs: 50, lossPct: 10, pktsDelta: 19, framesDroppedDelta: 0 }).trigger, false);
    assert.equal(det.sample({ rttMs: 250, lossPct: 0, pktsDelta: 0, framesDroppedDelta: 0 }).trigger, false);
    assert.equal(det.sample({ rttMs: 300, lossPct: 0, pktsDelta: 5, framesDroppedDelta: 0 }).trigger, false);
    assert.equal(det.sample({ rttMs: 20, lossPct: 0, pktsDelta: 5, framesDroppedDelta: 10 }).trigger, false);
  }
});

test('createWeakNetworkDetector resets on transient 3s spike, triggers once on 4s streak, and re-arms on reset', () => {
  const det = createWeakNetworkDetector();
  for (let i = 0; i < 5; i++) {
    det.sample({ rttMs: 20, lossPct: 0, pktsDelta: 60, framesDroppedDelta: 0, isRelay: false });
  }

  // 3 congested ticks then 1 healthy tick -> resets cleanly
  for (let i = 0; i < 3; i++) {
    const res = det.sample({ rttMs: 40, lossPct: 8, pktsDelta: 50, framesDroppedDelta: 0, isRelay: false });
    assert.equal(res.trigger, false);
    assert.equal(res.streak, i + 1);
  }
  const healthy = det.sample({ rttMs: 25, lossPct: 0, pktsDelta: 50, framesDroppedDelta: 0, isRelay: false });
  assert.equal(healthy.trigger, false);
  assert.equal(healthy.streak, 0);

  // 4 consecutive congested ticks (mixed loss, high RTT with traffic, frame drops) -> defers while canTrigger=false, fires once canTrigger=true
  assert.equal(det.sample({ rttMs: 30, lossPct: 5, pktsDelta: 20, framesDroppedDelta: 0 }).trigger, false);
  assert.equal(det.sample({ rttMs: 220, lossPct: 0, pktsDelta: 10, framesDroppedDelta: 0 }).trigger, false);
  assert.equal(det.sample({ rttMs: 250, lossPct: 0, pktsDelta: 12, framesDroppedDelta: 0 }).trigger, false);
  const deferred = det.sample({ rttMs: 30, lossPct: 0, pktsDelta: 10, framesDroppedDelta: 5, canTrigger: false });
  assert.equal(deferred.trigger, false);
  const fired = det.sample({ rttMs: 30, lossPct: 0, pktsDelta: 10, framesDroppedDelta: 5, canTrigger: true });
  assert.equal(fired.trigger, true);

  // Subsequent congested ticks do not spam
  for (let i = 0; i < 5; i++) {
    assert.equal(det.sample({ rttMs: 500, lossPct: 25, pktsDelta: 80, framesDroppedDelta: 20, isRelay: true }).trigger, false);
  }

  // reset() re-arms with fresh 5-tick warmup
  det.reset();
  for (let i = 0; i < 5; i++) {
    assert.equal(det.sample({ rttMs: 400, lossPct: 15, pktsDelta: 80, framesDroppedDelta: 10, isRelay: true }).trigger, false);
  }
  for (let i = 0; i < 3; i++) {
    assert.equal(det.sample({ rttMs: 400, lossPct: 15, pktsDelta: 80, framesDroppedDelta: 10, isRelay: true }).trigger, false);
  }
  assert.equal(det.sample({ rttMs: 400, lossPct: 15, pktsDelta: 80, framesDroppedDelta: 10, isRelay: true }).trigger, true);
});

test('isHevcDecodeFailure guards against false positives on healthy, partial, or lossy streams', () => {
  const baseBefore = { framesDecoded: 0, framesReceived: 2, packetsReceived: 20, packetsLost: 0, codec: 'video/H265' };
  const baseAfter = { framesDecoded: 0, framesReceived: 6, packetsReceived: 55, packetsLost: 0, codec: 'video/H265' };
  const base = {
    diagBefore: baseBefore,
    diagAfter: baseAfter,
    keyframeRequested: true,
    codecPref: 'auto',
    hostSupportsH264: true,
    alreadyFellBack: false,
    streamReady: false,
  };

  assert.equal(isHevcDecodeFailure(base), true);
  assert.equal(isHevcDecodeFailure({ ...base, diagAfter: { ...baseAfter, codec: 'video/HEVC' } }), true);

  // Never fall back twice or when healthy
  assert.equal(isHevcDecodeFailure({ ...base, alreadyFellBack: true }), false);
  assert.equal(isHevcDecodeFailure({ ...base, diagAfter: { ...baseAfter, framesDecoded: 1 } }), false);
  assert.equal(isHevcDecodeFailure({ ...base, streamReady: true }), false);

  // Closed/delayed input channel, partial/stalled delivery, or any packet loss never qualify
  assert.equal(isHevcDecodeFailure({ ...base, keyframeRequested: false }), false);
  assert.equal(isHevcDecodeFailure({ ...base, diagAfter: { ...baseAfter, framesReceived: 1 } }), false);
  assert.equal(isHevcDecodeFailure({ ...base, diagAfter: { ...baseAfter, framesReceived: 3 } }), false);
  assert.equal(isHevcDecodeFailure({ ...base, diagAfter: { ...baseAfter, packetsReceived: 29 } }), false);
  assert.equal(isHevcDecodeFailure({ ...base, diagAfter: { ...baseAfter, packetsReceived: 34 } }), false);
  assert.equal(isHevcDecodeFailure({ ...base, diagBefore: { ...baseBefore, packetsLost: 1 }, diagAfter: { ...baseAfter, packetsLost: 1 } }), false);
  assert.equal(isHevcDecodeFailure({ ...base, diagAfter: { ...baseAfter, packetsLost: 1 } }), false);

  // Explicit user codec preference, non-HEVC codec, or missing host H264 never qualify
  assert.equal(isHevcDecodeFailure({ ...base, codecPref: 'H265' }), false);
  assert.equal(isHevcDecodeFailure({ ...base, codecPref: 'H264' }), false);
  assert.equal(isHevcDecodeFailure({ ...base, diagAfter: { ...baseAfter, codec: 'video/H264' } }), false);
  assert.equal(isHevcDecodeFailure({ ...base, diagAfter: { ...baseAfter, codec: '' } }), false);
  assert.equal(isHevcDecodeFailure({ ...base, hostSupportsH264: false }), false);
});

test('createHevcFallbackTracker enforces failure->success->failure reset and delayed channel guard', () => {
  const before = { framesDecoded: 0, framesReceived: 2, packetsReceived: 20, packetsLost: 0, codec: 'video/H265' };
  const after = { framesDecoded: 0, framesReceived: 6, packetsReceived: 55, packetsLost: 0, codec: 'video/H265' };
  const base = {
    diagBefore: before,
    diagAfter: after,
    keyframeRequested: true,
    codecPref: 'auto',
    hostSupportsH264: true,
    alreadyFellBack: false,
    streamReady: false,
  };
  const tracker = createHevcFallbackTracker();

  // Delayed input channel (keyframeRequested=false) must not count
  assert.equal(tracker.record({ ...base, keyframeRequested: false }), false);
  assert.equal(tracker.count, 0);

  // failure -> success (reset on first frame) -> failure must NOT trigger fallback
  assert.equal(tracker.record(base), false);
  assert.equal(tracker.count, 1);
  tracker.reset();
  assert.equal(tracker.count, 0);
  assert.equal(tracker.record(base), false);
  assert.equal(tracker.count, 1);

  // Second consecutive lossless failure with sent keyframe request triggers fallback
  assert.equal(tracker.record(base), true);
  assert.equal(tracker.count, 2);
});

test('readInboundVideoDiag reads framesDecoded, framesReceived, packetsReceived, packetsLost, and codec mimeType', async () => {
  const pc = {
    getStats: async () => new Map([
      ['c1', { type: 'codec', mimeType: 'video/H265' }],
      ['in-v', { type: 'inbound-rtp', kind: 'video', codecId: 'c1', framesDecoded: 0, framesReceived: 4, packetsReceived: 64, packetsLost: 2 }],
    ]),
  };
  assert.deepEqual(await readInboundVideoDiag(pc), {
    framesDecoded: 0,
    framesReceived: 4,
    packetsReceived: 64,
    packetsLost: 2,
    codec: 'video/H265',
  });
});

test('resolveHostCaptureCause maps session-locked and ignores unrelated status', () => {
  const cause = resolveHostCaptureCause({
    lastSessionErrorCode: 'session-locked',
    lastSessionError: 'BitBlt desktop (HRESULT 0x80070006)',
  });
  assert.equal(cause?.code, 'session-locked');
  assert.match(cause?.message || '', /locked/i);
  assert.equal(cause?.rawError, 'BitBlt desktop (HRESULT 0x80070006)');
  assert.equal(resolveHostCaptureCause({ lastSessionError: 'BitBlt desktop (HRESULT 0x80070006)' }), null);
  assert.equal(resolveHostCaptureCause(null), null);
});

test('resolveSlowConnectActions offers Data Saver on slow connect and H.264 only on non-H.264 decode stall', () => {
  assert.deepEqual(resolveSlowConnectActions({ ice: 'checking', pkts: 0, decoded: 0, dataSaver: false }), {
    showDataSaver: true,
    showFallbackH264: false,
  });
  assert.deepEqual(resolveSlowConnectActions({ ice: 'connected', pkts: 0, decoded: 0, dataSaver: false }), {
    showDataSaver: true,
    showFallbackH264: false,
  });
  assert.deepEqual(resolveSlowConnectActions({ ice: 'checking', pkts: 0, decoded: 0, dataSaver: true }), {
    showDataSaver: false,
    showFallbackH264: false,
  });
  assert.deepEqual(resolveSlowConnectActions({ ice: 'connected', pkts: 40, decoded: 0, codecMime: 'video/H265', codecPref: 'auto', dataSaver: false, canH264: true }), {
    showDataSaver: true,
    showFallbackH264: true,
  });
  assert.deepEqual(resolveSlowConnectActions({ ice: 'connected', pkts: 40, decoded: 0, codecMime: 'video/H264', codecPref: 'auto', dataSaver: false, canH264: true }), {
    showDataSaver: true,
    showFallbackH264: false,
  });
  assert.deepEqual(resolveSlowConnectActions({ ice: 'connected', pkts: 40, decoded: 0, codecMime: 'video/H265', codecPref: 'H264', dataSaver: true, canH264: true }), {
    showDataSaver: false,
    showFallbackH264: false,
  });
  assert.deepEqual(resolveSlowConnectActions({ ice: 'connected', pkts: 40, decoded: 0, codecMime: 'video/H265', codecPref: 'auto', dataSaver: true, canH264: false }), {
    showDataSaver: false,
    showFallbackH264: false,
  });
  assert.deepEqual(resolveSlowConnectActions({ ice: 'connected', pkts: 40, decoded: 2, codecMime: 'video/H265', codecPref: 'auto', dataSaver: false, canH264: true }), {
    showDataSaver: true,
    showFallbackH264: false,
  });
});

test('visibilitychange foreground watchdog checks decoded frame progress and reconnects only on stall',
  (t) => checkForeground(t, false));
test('a rapid app switch restores the touch stream and ignores stale foreground checks',
  (t) => checkForeground(t, true));

async function checkForeground(t, touchViewer) {
  const elements = new Map();
  const makeEl = () => ({
    hidden: false,
    disabled: false,
    open: false,
    paused: false,
    muted: true,
    srcObject: null,
    videoWidth: 1920,
    readyState: 4,
    textContent: '',
    style: {},
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    play: () => Promise.resolve(),
    pause() {},
    focus() {},
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {},
  });
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl());
    return elements.get(id);
  };

  const docListeners = new Map();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevFetch = globalThis.fetch;
  const prevMediaStream = globalThis.MediaStream;
  const prevRtcPeerConnection = globalThis.RTCPeerConnection;
  const prevRtpReceiver = globalThis.RTCRtpReceiver;
  const prevScreen = globalThis.screen;
  const prevBroadcastChannel = globalThis.BroadcastChannel;
  const prevFrame = globalThis.requestAnimationFrame;
  const paints = [];
  globalThis.requestAnimationFrame = (fn) => paints.push(fn);

  let session, inputChannel, request;
  let offerCalls = 0;
  const sentRaw = [];
  const frameReadings = [undefined, null, 10, 15, 15, 15, 0, 0];
  let activePc = null;

  class FakeRTCPeerConnection {
    constructor() {
      this.connectionState = 'new';
      this.iceConnectionState = 'new';
      this.localDescription = null;
      this.closed = false;
      activePc = this;
    }
    createDataChannel(label) {
      const channel = {
        readyState: 'open',
        bufferedAmount: 0,
        send: (msg) => sentRaw.push(msg),
        addEventListener() {},
        close() {},
      };
      if (label === 'input') inputChannel = channel;
      return channel;
    }
    addTransceiver() {
      return { setCodecPreferences() {} };
    }
    async createOffer() {
      return { type: 'offer', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n' };
    }
    async setLocalDescription(desc) {
      this.localDescription = desc;
    }
    async setRemoteDescription() {}
    async getStats() {
      const framesDecoded = frameReadings.length > 0 ? frameReadings.shift() : 15;
      const report = { type: 'inbound-rtp', kind: 'video', framesReceived: 100, packetsReceived: 100, packetsLost: 0 };
      if (framesDecoded !== undefined) report.framesDecoded = framesDecoded;
      return new Map([['in-v', report]]);
    }
    close() {
      this.closed = true;
      this.connectionState = 'closed';
    }
  }

  globalThis.document = {
    documentElement: { lang: 'en' },
    visibilityState: 'visible',
    getElementById: getEl,
    addEventListener(type, fn) {
      docListeners.set(type, fn);
    },
    removeEventListener(type) {
      docListeners.delete(type);
    },
  };
  globalThis.window = {
    RTCPeerConnection: FakeRTCPeerConnection,
    devicePixelRatio: 1,
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.RTCPeerConnection = FakeRTCPeerConnection;
  globalThis.MediaStream = class {
    addTrack() {}
    getVideoTracks() { return []; }
  };
  globalThis.RTCRtpReceiver = { getCapabilities: () => ({ codecs: [] }) };
  globalThis.screen = { width: 1920, height: 1080 };
  globalThis.BroadcastChannel = undefined;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/api/offer')) {
      offerCalls++;
      request = JSON.parse(init.body);
    }
    return new Response(JSON.stringify({ sessionID: 'sess-' + offerCalls, sdp: 'v=0\r\n', qualityRevisions: true }));
  };

  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    const overlay = initOverlay({
      getHost: () => ({ name: 'TestHost', codecs: ['H264'] }),
      getPrefs: () => ({ fps: 60, audio: false, codec: 'H264', profile: 'smart', adaptive: true, bitrate: 35, resolution: 720 }),
      getPanels: () => ({ refreshUpdate() {}, closePanel() {} }),
      getTransfer: () => ({ resetSession() {}, showToast() {}, hasActionToast: () => false }),
      getCurrent: () => session.current,
      getConnStates: () => ({ ice: 'connected', conn: 'connected' }),
      getRtcStats: () => null,
      refreshRtcStats: async () => null,
      recordRtcStats: () => {},
      clearConnectOverlay: () => {},
      reveal: () => {},
      load: async () => {},
    });
    session = initSession({
      overlay,
      touchViewer,
      getHost: () => ({ name: 'TestHost', codecs: ['H264'] }),
      getDisplay: () => ({ id: 'disp-1', pixelWidth: 1920, pixelHeight: 1080 }),
      getPrefs: () => ({ fps: 60, audio: false, codec: 'H264', profile: 'smart', adaptive: true, bitrate: 35, resolution: 720 }),
      refreshSound: () => {},
      scheduleHide: () => {},
      onFirstFrame: () => {},
      onDisplayChange: () => async () => {},
      getInput: () => ({ releaseAll() {} }),
      getTransfer: () => ({ resetSession() {}, showToast() {}, hasActionToast: () => false }),
    });

    await session.connect();
    assert.equal(offerCalls, 1);

    assert.equal(request.maxBitrateMbps, 3);
    assert.deepEqual(session.current.offerMaxSize, { maxWidth: 1280, maxHeight: 720 });
    assert.equal(request.maxWidth, 1280);
    assert.equal(request.maxHeight, 720);
    assert.equal(session.current.qualityRevision, 0);
    assert.ok(request.clientId);
    assert.equal(inputChannel.binaryType, 'arraybuffer');
    await inputChannel.onmessage({ data: new Uint8Array([0x11, 4, 110, 111, 110, 101]).buffer });
    assert.equal(getEl('stage').style.cursor, 'none');

    const video = getEl('screen');
    const markSessionActive = () => {
      activePc.connectionState = 'connected';
      activePc.ontrack({ track: { kind: 'video' }, receiver: {} });
      video.onloadeddata?.();
      video.onplaying?.();
    };
    markSessionActive();
    const onVisibilityChange = docListeners.get('visibilitychange');
    assert.equal(typeof onVisibilityChange, 'function');

    const flush = () => new Promise((r) => setImmediate(r));

    if (touchViewer) {
      const visibility = (state) => {
        document.visibilityState = state;
        onVisibilityChange({ type: 'visibilitychange' });
      };
      const paint = () => paints.splice(0).forEach(fn => fn());
      const stream = video.srcObject;
      assert.ok(stream);
      let plays = 0;
      video.play = async () => { ++plays; };
      visibility('visible');
      visibility('hidden');
      t.mock.timers.tick(250);
      assert.equal(video.srcObject, null);
      paint();
      visibility('visible');
      // Some mobile browsers delay animation callbacks on resume.
      t.mock.timers.tick(250);
      assert.equal(video.srcObject, stream);
      assert.equal(plays, 1);
      paint();
      assert.equal(plays, 1);
      assert.equal(video.srcObject, stream);
      await flush();
      assert.equal(offerCalls, 1);

      // The first read completes after the user has left and returned. It
      // must not schedule an extra reconnect for an earlier foreground visit.
      const pending = Promise.withResolvers();
      const sample = (framesDecoded) => new Map([['video', { type:'inbound-rtp', mediaType:'video', framesDecoded }]]);
      let reads = 0;
      activePc.getStats = async () => ++reads === 1 ? pending.promise : sample(reads);
      visibility('visible');
      visibility('hidden');
      visibility('visible');
      paint();
      await flush();
      pending.resolve(sample(100));
      await flush();
      t.mock.timers.tick(1200);
      await flush();
      assert.equal(reads, 3);
      assert.equal(offerCalls, 1);

      // A display change may pause reconnect while the second read is in flight.
      const last = Promise.withResolvers();
      activePc.getStats = async () => ++reads === 4 ? sample(11) : last.promise;
      visibility('visible');
      paint();
      await flush();
      t.mock.timers.tick(1200);
      await flush();
      assert.equal(reads, 5);
      session.setSuppressAutoReconnect(true);
      last.resolve(sample(11));
      await flush();
      assert.equal(offerCalls, 1);
      return;
    }

    // Missing or null framesDecoded counter must not trigger a spurious reconnect
    for (let i = 0; i < 2; i++) {
      onVisibilityChange({ type: 'visibilitychange' });
      await flush();
      t.mock.timers.tick(1200);
      await flush();
      assert.equal(offerCalls, 1);
    }

    // Advancing decoded frames (10 -> 15) must not reconnect
    onVisibilityChange({ type: 'visibilitychange' });
    await flush();
    t.mock.timers.tick(1200);
    await flush();
    assert.equal(offerCalls, 1);
    assert.ok(sentRaw.includes('request-keyframe'));

    // Stalled decoded frames (15 -> 15) must trigger reconnect
    onVisibilityChange({ type: 'visibilitychange' });
    await flush();
    t.mock.timers.tick(1200);
    await flush();
    assert.equal(offerCalls, 2);

    // Numeric 0 -> 0 decoded frames must trigger reconnect after 1200ms
    markSessionActive();
    onVisibilityChange({ type: 'visibilitychange' });
    await flush();
    t.mock.timers.tick(1200);
    await flush();
    assert.equal(offerCalls, 3);
  } finally {
    session?.stopSession();
    t.mock.timers.reset();
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.fetch = prevFetch;
    globalThis.MediaStream = prevMediaStream;
    globalThis.RTCPeerConnection = prevRtcPeerConnection;
    globalThis.RTCRtpReceiver = prevRtpReceiver;
    globalThis.screen = prevScreen;
    globalThis.BroadcastChannel = prevBroadcastChannel;
    if (prevFrame === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevFrame;
  }
}
