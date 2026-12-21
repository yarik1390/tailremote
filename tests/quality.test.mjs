import { test } from 'node:test';
import { detailBounds } from '../web/quality.js';
import assert from 'node:assert/strict';
import { captureBounds, offerBounds, initialBudget, needsMobileOffer, nextQualityRevision, createGovernor, preset, profiles, rates, restoreQuality, streamLimits } from '../web/quality.js';

test('Auto detail avoids two reductions only for bounded desktop sources', () => {
  const screen = {maxWidth:1920, maxHeight:1080};
  const host = {pixelWidth:2560, pixelHeight:1440};
  const win = {innerWidth:1280, innerHeight:648, devicePixelRatio:1.5};
  const full = { ...win, innerHeight:720 };
  const detail = {maxWidth:2560,maxHeight:1440};
  for (const profile of ['ultra','clarity']) {
    assert.equal(preset(profile).sourceDetail,profile === 'clarity');
    const prefs = {...preset(profile),profile:'custom',sourceDetail:true,resolution:2160};
    const check = (d, p, w) => detailBounds(screen, d, p, w);
    assert.deepEqual(check(host,prefs,win), detail);
    assert.equal(check(host,prefs,full), screen);
    assert.deepEqual(check(host,{...prefs,view:'actual'},full), detail);
    assert.equal(check(host,prefs,{...win,innerHeight:380}), screen);
    assert.equal(check(host,prefs,{...win,navigator:{connection:{saveData:true}}}), screen);
    assert.equal(check(host,{...prefs,fpsLimit:90},win), screen);
    assert.equal(check({pixelWidth:3840,pixelHeight:2160},prefs,win), screen);
    assert.equal(check({pixelWidth:1920,pixelHeight:1080},prefs,win), screen);
    const custom = restoreQuality({...prefs,profile:'custom',bitrate:23},false);
    assert.deepEqual(check(host,custom,win),detail);
    assert.equal(restoreQuality({...custom,resolution:720},false).sourceDetail,false);
  }
  for (const name of ['smart','smooth','office','mobile','saver','custom'])
    assert.equal(detailBounds(screen,host,preset(name),win),screen);
  const text = preset('clarity');
  for (const p of [text, restoreQuality(text, false), restoreQuality({...text, profile:'custom', bitrate:19}, false)]) {
    assert.deepEqual(detailBounds(screen,host,p,win),detail);
    assert.equal(detailBounds(screen,host,p,full),screen);
  }
  for (const saved of [{profile:'clarity'}, {...text,sourceDetail:false}])
    assert.equal(detailBounds(screen,host,restoreQuality(saved,false),win),screen);
  assert.deepEqual(detailBounds({maxWidth:1080,maxHeight:1920},
    {pixelWidth:1440,pixelHeight:2560},{...preset('custom'),sourceDetail:true,resolution:2160},
    {innerWidth:972,innerHeight:1920}),
    {maxWidth:1440,maxHeight:2560});
});

test('Ultra Smooth limits traffic at 120 fps without changing custom or LAN budgets', () => {
  const smooth = restoreQuality({profile:'smooth', bitrate:45}, false);
  assert.equal(streamLimits(smooth, rates).fps, 120);
  assert.equal(initialBudget(smooth), 6);
  assert.equal(streamLimits(smooth, rates).maxBitrateMbps, 18);
  const next = path('smooth');
  assert.equal(next().probing, true);
  assert.equal(next().probing, false);
  assert.equal(streamLimits(smooth, rates, 1).maxBitrateMbps, 3);
  assert.equal(restoreQuality({profile:'custom', fpsLimit:120, bitrate:45}, false).bitrate, 45);
  assert.equal(preset('lan', {maxVideoMbps:100}).bitrate, 100);
});

test('new phones and desktops start with appropriate caps, existing choices migrate', () => {
  assert.equal(restoreQuality({}, true).profile, 'mobile');
  assert.equal(restoreQuality({}, false).profile, 'smart');
  assert.equal(restoreQuality({dataSaver:false}, true).profile, 'auto');
  assert.equal(restoreQuality({dataSaver:true}, false).profile, 'saver');
  assert.equal(restoreQuality({fps:30}, false).profile, 'saver');
  assert.equal(restoreQuality({maxBitrate:'6'}, true).profile, 'saver');
  assert.equal(restoreQuality({profile:'__proto__'}, false).profile, 'smart');
  assert.deepEqual(restoreQuality({...preset('custom'), bitrate: -2, resolution: 65536, fpsLimit: Infinity}, false),
    preset('custom'));
  const valid = {...preset('custom'), bitrate: 1, resolution: 720, adaptive: true, fpsLimit: 90};
  assert.deepEqual(restoreQuality(valid, true), valid);
});

test('Mobile rechecks decoder size and codec only when the previous offer may limit it', () => {
  const balanced = { ...preset('balanced'), codec: 'auto' };
  const mobile = { ...preset('mobile'), codec: 'auto' };
  const small = { pixelWidth: 1920, pixelHeight: 1080 };
  const large = { pixelWidth: 2560, pixelHeight: 1440 };
  assert.equal(needsMobileOffer(balanced, mobile), true);
  assert.equal(needsMobileOffer({ ...balanced, codec: 'H264' }, mobile), false);
  assert.equal(needsMobileOffer(mobile, mobile), false);
  assert.equal(needsMobileOffer(mobile, preset('custom')), false);
  assert.equal(needsMobileOffer(mobile, mobile, small, large), true);
  assert.equal(needsMobileOffer(mobile, mobile, large, small), false);
  assert.equal(needsMobileOffer(balanced, balanced, small, large), false);
});

test('Mobile restores saved presets at higher detail without overriding explicit low settings', () => {
  const p = restoreQuality({profile:'mobile', fpsLimit:30, bitrate:5, resolution:720}, true);
  assert.deepEqual(p, restoreQuality({}, true));
  assert.equal(p.resolution, 1440);
  assert.equal(initialBudget(p), 3);
  assert.deepEqual(streamLimits(p, rates), { fps:30, maxBitrateMbps:5, scale:100 });
  assert.deepEqual(streamLimits(p, rates, 1), { fps:30, maxBitrateMbps:3, scale:100 });
  assert.deepEqual(streamLimits(p, rates, 2), { fps:30, maxBitrateMbps:2, scale:100 });
  assert.deepEqual(streamLimits(p, rates, 3), { fps:30, maxBitrateMbps:2, scale:75 });
  const landscape = {pixelWidth:2560, pixelHeight:1440};
  const portrait = {pixelWidth:1440, pixelHeight:2560};
  assert.deepEqual(captureBounds(landscape, p.resolution, true, 412, 915, 2.625),
    {maxWidth:2560, maxHeight:1440});
  assert.deepEqual(captureBounds(portrait, p.resolution, true, 915, 412, 2.625),
    {maxWidth:1440, maxHeight:2560});
  const low = { ...preset('custom'), resolution:720, fpsLimit:30, bitrate:2, adaptive:true };
  assert.deepEqual(restoreQuality(low, true), low);
  assert.equal(initialBudget(low), 2);
  assert.deepEqual(restoreQuality({profile:'saver'}, true), preset('saver'));
});

test('every profile respects negotiated FPS, bitrate range and manual settings', () => {
  for (const name of Object.keys(profiles)) {
    const p = preset(name);
    for (const hz of rates) for (let level = 0; level <= 3; level++) {
      const mode = streamLimits(p, [hz], level);
      assert.ok(rates.includes(mode.fps) && mode.fps <= hz && mode.fps <= p.fpsLimit);
      assert.ok(mode.maxBitrateMbps === null || (mode.maxBitrateMbps > 0 && mode.maxBitrateMbps <= p.bitrate));
      if (!p.adaptive) assert.deepEqual(mode, streamLimits(p, [hz]));
    }
  }
  assert.equal(streamLimits(preset('lan'), rates).fps, 120);
  assert.equal(preset('lan').bitrate, 50);
  assert.equal(preset('lan', {maxVideoMbps:100}).bitrate, 100);
  assert.equal(restoreQuality({profile:'ultra'}, false, {maxVideoMbps:100}).bitrate, 70);
  assert.equal(restoreQuality({profile:'custom',bitrate:80}, false, {maxVideoMbps:100}).bitrate, 80);
  assert.equal(streamLimits(preset('clarity'), rates, 3).scale, 100);
  assert.equal(streamLimits(preset('saver'), rates).maxBitrateMbps, 3);
});

test('stream and display writes share a counter scoped to the negotiated session', () => {
  const a = { qualityRevision:0 }, b = { qualityRevision:0 };
  assert.equal(nextQualityRevision(a), 1);
  assert.equal(nextQualityRevision(a), 2);
  assert.equal(nextQualityRevision(b), 1);
  assert.equal(JSON.stringify({qualityRevision:nextQualityRevision({})}), '{}');
});

test('keep-resolution adapts FPS and bitrate, including after a custom edit and reload', () => {
  const saved = { ...preset('clarity'), profile:'custom', bitrate:21 };
  const restored = restoreQuality(saved, false);
  assert.equal(restored.keepResolution, true);
  assert.deepEqual(streamLimits(restored, rates, 3), { fps:30, maxBitrateMbps:2, scale:100 });
  assert.equal(restoreQuality({ ...saved, keepResolution:'true' }, false).keepResolution, false);
  assert.equal(streamLimits(restoreQuality({ ...saved, profile:'smart' }, false), rates, 3).scale, 75);
});

test('capture limits account for pixel ratio, viewer size, and portrait orientation', () => {
  const d = {pixelWidth:3840, pixelHeight:2160};
  assert.deepEqual(captureBounds(d, 1440, false, 1440, 900, 2), {maxWidth:2560,maxHeight:1440});
  assert.deepEqual(captureBounds(d, 2160, false, 1367, 769, 1), {maxWidth:1366,maxHeight:768});
  assert.deepEqual(captureBounds({pixelWidth:1080,pixelHeight:1920}, 720, true), {maxWidth:720,maxHeight:1280});
  assert.deepEqual(captureBounds(d, 0, true), {maxWidth:3840,maxHeight:2160});
});

function path(profile = 'smart') {
  const govern = createGovernor();
  let now = 0;
  return (extra = {}, dt = 1000) => govern({now:now+=dt, pktsDelta:300, framesDroppedDelta:0,
    lossPct:0, rtt:120, jitter:3, ...extra}, profile);
}
test('Desktop Clarity probes the link while keeping its full-size 30 fps preset', () => {
  const p = preset('clarity');
  assert.equal(initialBudget(p), 3);
  assert.equal(initialBudget({ ...p, bitrate:1 }), 1);
  assert.equal(initialBudget({ ...p, adaptive:false }), 35);
  assert.equal(initialBudget({ ...p, profile:'custom', bitrate:16 }), 16);
  const next = path('clarity');
  assert.equal(next({ decoded:false }).probing, true);
  assert.equal(next().probing, true);
  assert.equal(next().probing, false);
  assert.deepEqual(streamLimits(p, [60]), { fps:30, maxBitrateMbps:35, scale:100 });
  assert.deepEqual(streamLimits(p, [60], 3), { fps:30, maxBitrateMbps:2, scale:100 });
});

test('Smart starts cautiously, expands on clean traffic and never overwrites a profile', () => {
  const p = preset('smart');
  assert.equal(initialBudget(p), 3);
  assert.equal(initialBudget(preset('lan',{maxVideoMbps:100})), 100);
  assert.equal(initialBudget(preset('mobile')), 3);
  assert.equal(initialBudget(preset('auto')), null);
  const next = path();
  assert.equal(next({pktsDelta:5}), null);
  assert.equal(next().probing, true);
  assert.equal(next().probing, false);
  assert.equal(streamLimits(p, [60]).maxBitrateMbps, 35);
  assert.equal(next({lossPct:3}).level, 0);
  assert.equal(next({lossPct:3}).level, 1);
  assert.equal(p.bitrate, 35);
});

test('packets without new decoded frames cannot release Smart or recovery limits', () => {
  const next = path();
  for (let i=0; i<5; i++) assert.equal(next({decoded:false}).probing, true);
  assert.equal(next({decoded:true}).probing, true);
  assert.equal(next({decoded:true}).probing, false);
  const weak = {lossPct:12, jitter:30, decoded:false};
  assert.equal(next(weak).level, 0);
  assert.equal(next(weak).level, 2);
  for (let i=0; i<12; i++) assert.equal(next({decoded:false, rtt:160}).level, 2);
  for (let i=0; i<4; i++) assert.equal(next({decoded:true, rtt:160}).level, 2);
  assert.equal(next({decoded:true, rtt:160}).level, 1);
});

test('a stopped decoder interrupts a clean fast-path streak', () => {
  const next = path();
  next({lossPct:4, rtt:10});
  assert.equal(next({lossPct:4, rtt:10}).level, 1);
  for (let i=0; i<3; i++) assert.equal(next({rtt:10}).level, 1);
  assert.equal(next({rtt:10, decoded:false}).level, 1);
  for (let i=0; i<3; i++) assert.equal(next({rtt:10}).level, 1);
  assert.equal(next({rtt:10}).level, 0);
});

test('loss and recovery respect a custom low cap and preserve small frames', () => {
  const p = {...preset('custom'), adaptive:true, bitrate:1, fpsLimit:30};
  assert.equal(initialBudget(p), 1);
  for (const step of [0,1,2,3])
    assert.deepEqual(streamLimits(p, [60], step), {fps:30, maxBitrateMbps:1, scale:step===3?75:100});
  const next = path();
  next({lossPct:4}); next({lossPct:4});
  for (let i=0; i<7; i++) assert.equal(next().level, 1);
  assert.equal(next({pktsDelta:1}), null);
  assert.equal(next().level, 1);
});

test('isolated loss and stable high RTT do not throttle the stream', () => {
  const next = path();
  for (let i=0; i<30; i++) assert.equal(next({lossPct:i%3===0?8:0}).level, 0);
  assert.equal(next({}, -500), null);
  assert.equal(next().target, 15);
});
test('moderate loss cuts bitrate before changing FPS or capture size', () => {
  const next = path();
  const p = preset('smart');
  for (let i=1; i<=20; i++) {
    const status = next({lossPct:4});
    assert.equal(status.level, i < 2 ? 0 : 1);
    if (i>=2) assert.deepEqual(streamLimits(p, [60], status.level),
      {fps:60, maxBitrateMbps:3, scale:100});
  }
  for (let i=1; i<=8; i++) assert.equal(next().level, i<8 ? 1 : 0);
});

test('downscale only after repeated stalls, recover just one step at a time', () => {
  const next = path();
  const stress = {lossPct:8, framesDroppedDelta:7, freezes:1};
  for (let i=1; i<=14; i++)
    assert.equal(next(stress).level, i<2 ? 0 : i<6 ? 1 : i<14 ? 2 : 3);
  assert.equal(streamLimits(preset('smart'), [60], 3).scale, 75);
  for (let i=1; i<=24; i++) assert.equal(next().level, 3-Math.floor(i/8));
});
test('sparse traffic and long gaps break congestion streaks', () => {
  const next = path();
  next({lossPct:10});
  assert.equal(next({pktsDelta:4, lossPct:50}), null);
  assert.equal(next({lossPct:10}).level, 0);
  assert.equal(next({lossPct:10}, 10000).level, 0);
});

test('only consecutive severe loss on active, disrupted video skips the first limit', () => {
  const stress = {lossPct:12, jitter:15, pktsDelta:80};
  for (const extra of [{}, {jitter:2, freezes:1}, {jitter:null, framesDroppedDelta:4}]) {
    const next = path();
    assert.equal(next({...stress,...extra}).level, 0);
    const state = next({...stress,...extra});
    assert.equal(state.level, 2);
    assert.equal(state.probing, false);
    assert.deepEqual(streamLimits(preset('smart'), rates, state.level),
      {fps:30, maxBitrateMbps:2, scale:100});
    for (let i=1; i<=8; i++) assert.equal(next().level, i<8 ? 2 : 1);
  }
  for (const extra of [{pktsDelta:79}, {lossPct:11.9}, {jitter:14}, {jitter:null}]) {
    const next = path();
    next({...stress,...extra});
    assert.equal(next({...stress,...extra}).level, 1);
  }
  for (const gap of ['idle','quiet','late']) {
    const next = path();
    next(stress);
    if (gap === 'idle') next({pktsDelta:1});
    if (gap === 'quiet') next({});
    assert.equal(next(stress, gap === 'late' ? 5000 : 1000).level, 0);
  }
});
test('a flat RTT jump with occasional stalls keeps the motion limit', () => {
  const next = path();
  next({rtt:5}); next({rtt:5});
  for (let i=0; i<24; i++) {
    const status = next({rtt:140 + i%3, freezes:i%5 === 0 ? 1 : 0});
    assert.equal(status.level, 0);
  }
});

test('a slower stable route recovers, rising delay or ongoing loss never resets the baseline', () => {
  for (const kind of ['stable', 'growing', 'loss', 'stalls']) {
    const next = path();
    next({rtt:10}); next({rtt:10});
    let status;
    for (let i=0; i<20; i++) {
      status = next({rtt:kind === 'growing' ? 140 + i*5 : 140 + i%3,
        lossPct:kind === 'loss' ? 2 : 0, freezes:kind === 'stalls' ? 1 : 0});
      if (i===1) assert.equal(status.level, ['loss', 'stalls'].includes(kind) ? 1 : 0);
    }
    if (kind === 'stable' || kind === 'growing') {
      assert.equal(status.level, 0);
      // The reference RTT must follow only a plateau. Moderate jitter unmasks
      // a growing queue that was never accepted as a new baseline.
      next({jitter:18, rtt:kind === 'stable' ? 141 : 240});
      assert.equal(next({jitter:18, rtt:kind === 'stable' ? 141 : 245}).level, kind === 'stable' ? 0 : 1);
    }
    else assert.ok(status.level >= 1);
  }
});

test('a clear return to low latency restores motion before raising bitrate', () => {
  const next = path();
  for (let i=0; i<6; i++) next({rtt:120, freezes:1});
  for (let i=1; i<=8; i++) assert.equal(next({rtt:5}).level, i<4 ? 2 : i<8 ? 1 : 0);
});

test('a longer route with steady, moderate loss limits bandwidth but retains motion', () => {
  const next = path();
  next({rtt:3});
  for (let i=0; i<20; ++i) {
    const status = next({rtt:101+i%4, jitter:3, lossPct:3});
    assert.equal(status.level, i === 0 ? 0 : 1);
  }
  // A growing backlog or severe sustained loss still warrants a frame-rate cut.
  for (let i=1; i<=4; i++) {
    const status = next({rtt:104+i*12, jitter:3, lossPct:3});
    assert.equal(status.level, i<4 ? 1 : 2);
  }
  const severe = path();
  severe({rtt:3});
  for (let i=1; i<=6; i++)
    assert.equal(severe({rtt:110, lossPct:8}).level, i<2 ? 0 : i<6 ? 1 : 2);
});

test('a verified new RTT floor restores motion one step before lifting bandwidth', () => {
  const next = path();
  next({rtt:2});
  for (let i=0; i<6; i++) next({rtt:120, freezes:1});
  for (let i=0; i<6; i++) assert.equal(next({rtt:120+i*5}).level, 2);
  assert.equal(next({rtt:115, lossPct:3}).level, 2);
  for (let i=1; i<=5; ++i) assert.equal(next({rtt:65+i%3}).level, i<5 ? 2 : 1);
  for (let i=1; i<=8; ++i) assert.equal(next({rtt:65}).level, i<8 ? 1 : 0);
});

test('detect growing queues and bound browser playout hints', () => {
  const next = path();
  next({rtt:30});
  next({jitter:18}); next({jitter:18});
  assert.equal(next().level, 1);
  assert.equal(next({jitter:95}).target, 80);
  assert.equal(next({rtt:30}).target, 75);
  assert.equal(path('latency')({jitter:95}).target, 30);
  assert.equal(next({rtt:null,jitter:null}).target, 75);
});

test('offer bounds combine the viewer cap with the selected resolution', (t) => {
  const display = {pixelWidth:3840, pixelHeight:2160};
  assert.deepEqual(offerBounds(true, display, {resolution:720, dataSaver:false}), {maxWidth:1280,maxHeight:720});
  assert.deepEqual(offerBounds(true, display, {resolution:0, dataSaver:true}), {maxWidth:1920,maxHeight:1080});
  assert.deepEqual(offerBounds(true, {pixelWidth:1080,pixelHeight:1920}, {resolution:2160, dataSaver:false}),
    {maxWidth:2160,maxHeight:3840});
});
