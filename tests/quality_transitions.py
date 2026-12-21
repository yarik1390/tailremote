"""Headless regressions for Stream panel transitions. Local mock pages only."""
from playwright.sync_api import sync_playwright

from quality_browser import CHROME, FIXTURE, WEB

# Wraps the quality_browser host mock with a second display, a held display
# switch and per-session stats that can be held independently.
TRANSITIONS = """
const baseFetch = window.fetch;
const createDataChannel = RTCPeerConnection.prototype.createDataChannel;
RTCPeerConnection.prototype.createDataChannel = function(label, ...args) {
  const ch = createDataChannel.call(this, label, ...args);
  if (label === 'input') window.control = ch;
  return ch;
};
const jsonResponse = data => new Response(JSON.stringify(data), {headers:{'Content-Type':'application/json'}});
window.held = [];
window.lastRevision = 0;
window.late = [];
window.missingVideo = false;
function applyQualityRequest(action, request) {
  const rev = request.qualityRevision;
  if (rev != null && rev <= window.lastRevision) return;
  if (rev != null) window.lastRevision = rev;
  applied.push([action, request.maxBitrateMbps]);
}
window.applied = [];
window.holdDisplaySwitch = false;
window.heldStatsSession = null;
window.statsRequests = [];
window.mediaRequests = 0;
window.keyRequests = 0;
const send = RTCDataChannel.prototype.send;
RTCDataChannel.prototype.send = function(data) {
  if (data === 'request-keyframe') keyRequests++;
  return send.call(this, data);
};
const readStats = RTCPeerConnection.prototype.getStats;
RTCPeerConnection.prototype.getStats = function(...args) {
  mediaRequests++;
  if (window.missingVideo) return Promise.resolve(new Map());
  if (window.frozenVideo && window.lastReport) {
    const report = new Map(lastReport);
    for (const [id, r] of report) {
      if (r.type === 'inbound-rtp' && r.kind === 'video')
        report.set(id, {...r, timestamp:r.timestamp + 1000, framesPerSecond:0});
      if (r.type === 'candidate-pair')
        report.set(id, {...r, currentRoundTripTime:0.073});
    }
    return Promise.resolve(window.lastReport = report);
  }
  if (window.staleVideo && window.lastReport) return Promise.resolve(window.lastReport);
  return readStats.apply(this, args).then(report => {
    if (window.stuckWithTraffic) {
      report = new Map(report);
      for (const [id, r] of report) {
        if (r.type === 'inbound-rtp' && r.kind === 'video' && r.framesDecoded > 0) {
          window.heldFrame ??= r.framesDecoded;
          window.heldReads++;
          report.set(id, {...r, framesDecoded:heldFrame, framesPerSecond:0,
            packetsReceived:120 * heldReads, packetsLost:0, framesDropped:0, freezeCount:0, jitter:0.002});
        }
      }
    }
    return window.lastReport = report;
  });
};
window.releaseHeld = () => { held.splice(0).forEach(release => release()); };
const waitForRelease = () => new Promise(resolve => held.push(resolve));
window.fetch = async (input, init = {}) => {
  const path = new URL(input, location.href).pathname;
  if (path === '/api/offer') {
    const reply = await (await baseFetch(input, init)).json();
    window.lastRevision = 0;
    return jsonResponse({...reply, qualityRevisions: !window.legacy});
  }
  if (path === '/api/status') {
    const response = await baseFetch(input, init);
    const status = await response.json();
    if (window.removedPrimary) status.displays = [];
    status.displays.push({id:'two', name:'Side', width:1920, height:1080, pixelWidth:1920,
      pixelHeight:1080, primary:false, refreshRate:60, isVirtual:false});
    return jsonResponse(status);
  }
  if (/^\\/api\\/sessions\\/[^/]+\\/display$/.test(path)) {
    if (window.holdDisplaySwitch) await waitForRelease();
    if (window.failDisplay) throw new DOMException('Timed out', 'TimeoutError');
    applyQualityRequest('display', JSON.parse(init.body));
    return jsonResponse({});
  }
  if (path.endsWith('/stream')) {
    const request = JSON.parse(init.body);
    if (window.delayOnce && request.maxBitrateMbps === 35) {
      window.delayOnce = false;
      return new Promise((resolve, reject) => {
        window.late.push(() => {
          applyQualityRequest('stream', request);
          resolve(jsonResponse({}));
        });
        init.signal?.addEventListener('abort', () => {
          window.expiredWrite = true;
          reject(new DOMException('Cancelled', 'AbortError'));
        });
      });
    }
    if (window.timeoutOnce && request.maxBitrateMbps === 35) {
      window.timeoutOnce = false;
      window.hasDeadline = init.signal instanceof AbortSignal;
      if (window.lostResponse) throw new TypeError('Connection reset');
      throw new DOMException('Timed out', 'TimeoutError');
    }
    const response = await baseFetch(input, init);
    if (response.ok) applyQualityRequest('stream', request);
    return response;
  }
  const stats = path.match(/^\\/api\\/sessions\\/([^/]+)\\/stats$/);
  if (stats) {
    statsRequests.push(stats[1]);
    window.statsDeadline = init.signal instanceof AbortSignal;
    if (window.heldStatsSession === stats[1]) await waitForRelease();
    return jsonResponse({encoderImplementation:'encoder-' + stats[1], networkPath:'direct', hdr:window.encoderHdr});
  }
  return baseFetch(input, init);
};
"""


def open_viewer(browser, legacy=False, phone=False, windowed=False, hdr=False):
    options = dict(viewport=dict(width=1440, height=900))
    if windowed:
        options = dict(viewport=dict(width=1152, height=648), screen=dict(width=1280, height=720),
                       device_scale_factor=1.5)
    if phone:
        options = dict(viewport=dict(width=390, height=844), has_touch=True, is_mobile=True, device_scale_factor=2)
    context = browser.new_context(**options)
    page = context.new_page()
    page.set_default_timeout(12000)
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))

    def route(request):
        from urllib.parse import urlparse
        url = urlparse(request.request.url)
        path = (WEB / url.path.lstrip('/')).resolve()
        if url.netloc != 'viewer.test' or not path.is_relative_to(WEB):
            return request.abort()
        if path == WEB or url.path.startswith('/display/'):
            path = WEB / 'index.html'
        if not path.is_file():
            return request.fulfill(status=404)
        options = {'content_type': 'text/javascript'} if path.suffix == '.js' else {}
        request.fulfill(path=path, **options)

    context.route('**/*', route)
    fixture = FIXTURE.replace('3840', '2560').replace('2160', '1440') if windowed else FIXTURE
    if hdr:
        fixture = fixture.replace("codecs:['H264']", "codecs:['H264','H265']").replace('primary:true,', 'primary:true,hdr:true,')
        fixture += """
        const capabilities = RTCRtpReceiver.getCapabilities.bind(RTCRtpReceiver);
        RTCRtpReceiver.getCapabilities = kind => {
          const result = capabilities(kind);
          if (kind === 'video' && !result.codecs.some(c => c.mimeType === 'video/H265' && c.sdpFmtpLine?.includes('profile-id=2')))
            result.codecs.push({mimeType:'video/H265',clockRate:90000,sdpFmtpLine:'profile-id=2'});
          return result;
        };
        """
    page.add_init_script(fixture + '\n' + TRANSITIONS + ('\nwindow.legacy = true;' if legacy else ''))
    page.goto('https://viewer.test/display/two' if phone else 'https://viewer.test/')
    page.wait_for_function('document.querySelector("#screen").videoWidth > 0')
    return context, page, errors


def click(page, selector):
    page.locator(selector).first.evaluate('element => element.click()')


def mobile_rapid_resume(browser):
    context, page, errors = open_viewer(browser, phone=True)
    try:
        page.wait_for_function('control.readyState === "open" && hostPeer.connectionState === "connected"')
        page.evaluate('senderCanvas.width=1280; senderCanvas.height=720')
        page.wait_for_function('document.querySelector("#screen").videoWidth === 1280')
        for ratio in (1, 2):
            click(page, '#displayButton')
            page.locator(f'#touchScale button[value="{ratio}"]').tap()
            page.wait_for_function('!panel.open && document.querySelector("#screen").classList.contains("pixelScale")')
            assert page.locator('#screen').evaluate('v => v.videoWidth === 1280 && v.videoHeight === 720')
            check_rapid_resume(page, ratio)
        assert not errors, errors
        print('PASS: rapid touch resume restores playback and panned pixel scales without an extra offer')
    finally:
        context.close()


def check_rapid_resume(page, ratio):
    result = page.evaluate("""async () => {
          const v = document.querySelector('#screen'), stream = v.srcObject;
          const stage = document.querySelector('#stage');
          const pan = (type, x) => {
            const touches = x ? [0,1,2].map(identifier =>
              new Touch({identifier, target:stage, clientX:x+20*identifier, clientY:400})) : [];
            stage.dispatchEvent(new TouchEvent(type, {touches,targetTouches:touches,
              changedTouches:touches,bubbles:true,cancelable:true}));
          };
          const rect = () => {
            const {left,top,width,height} = v.getBoundingClientRect();
            return [left,top,width,height];
          };
          const left = rect()[0];
          pan('touchstart', 145);
          pan('touchmove', 181);
          pan('touchend', 0);
          const original = rect();
          const keyCount = keyRequests;
          const show = value => {
            Object.defineProperty(document, 'visibilityState', {value, configurable:true});
            document.dispatchEvent(new Event('visibilitychange'));
          };
          try {
            show('hidden');
            show('visible');
            const detached = !v.srcObject;
            show('hidden');
            await new Promise(requestAnimationFrame);
            show('visible');
            await new Promise(requestAnimationFrame);
            return [detached, v.srcObject === stream, original, original[0]-left, keyRequests-keyCount];
          } finally {
            delete document.visibilityState;
          }
    }""")
    assert result[:2] == [True, True] and abs(result[3] - 36) < 1 and result[4] >= 2, result
    page.wait_for_function('document.querySelector("#screen").videoWidth === 1280')
    page.wait_for_timeout(1500)
    final = page.locator('#screen').evaluate("""v => {
      const {left,top,width,height} = v.getBoundingClientRect();
      return [[left,top,width,height], v.classList.contains('pixelScale'), v.paused];
    }""")
    assert abs(final[0][2] * 2 - 1280 * ratio) <= 1, final
    assert all(abs(a - b) < 1 for a, b in zip(result[2], final[0])), (result, final)
    assert final[1:] == [True, False] and page.evaluate('offers.length === 1'), final


def mobile_display_sizes(browser):
    context, page, errors = open_viewer(browser, phone=True)
    try:
        assert page.evaluate('offers[0].displayID === "two" && offers[0].fps === 30')
        click(page, '#displayButton')
        click(page, '#panel >> text=Desktop')
        page.wait_for_function('offers.length === 2 && hostPeer.connectionState === "connected"')
        assert page.evaluate('offers[1].displayID === "one" && offers[1].maxHeight === 1440')
        assert page.evaluate('!applied.some(([action]) => action === "display")')
        click(page, '#displayButton')
        click(page, '#panel >> text=Side')
        page.wait_for_function('applied.some(([action]) => action === "display")')
        assert page.evaluate('offers.length === 2 && location.pathname === "/display/two"')
        assert not errors, errors
        print('PASS: Mobile renegotiates for a larger display and reuses the session on return')
    finally:
        context.close()


def mobile_retry_across_displays(browser):
    context, page, errors = open_viewer(browser, phone=True)

    def check_offer(count, display, retry):
        page.wait_for_function(f'offers.length >= {count} && hostPeer.connectionState === "connected"')
        offer = page.evaluate('offers.at(-1)')
        assert offer['displayID'] == display and offer['fps'] == 30
        assert offer.get('codec') == ('H264' if retry else None)
        assert (offer['maxWidth'], offer['maxHeight']) == ((1280, 720) if retry else (2560, 1440))

    try:
        click(page, '#fallbackH264Button')
        check_offer(2, 'two', True)
        # A host refresh must not re-open the stream that just failed to decode.
        page.evaluate("""control.dispatchEvent(new MessageEvent('message',
                        {data:'display-configuration-changed'}))""")
        page.wait_for_function('offers.length > 2 || applied.some(([action]) => action === "display")')
        assert page.evaluate('offers.length === 2'), 'display refresh discarded the Mobile retry'
        click(page, '#reconnect')
        check_offer(3, 'two', True)
        click(page, '#displayButton')
        click(page, '#panel >> text=Desktop')
        check_offer(4, 'one', False)
        click(page, '#displayButton')
        click(page, '#panel >> text=Side')
        check_offer(5, 'two', True)
        assert page.evaluate("""JSON.parse(localStorage.getItem('tailremote.display.two')).profile === 'mobile'""")
        page.reload()
        check_offer(1, 'two', False)
        click(page, '#fallbackH264Button')
        check_offer(2, 'two', True)
        click(page, '#qualityButton')
        page.select_option('#qualityProfile', 'mobile')
        check = page.evaluate("JSON.parse(localStorage.getItem('tailremote.display.two'))")
        assert check['profile'] == 'mobile' and check['resolution'] == 1440
        page.wait_for_function('offers.length === 3 && hostPeer.connectionState === "connected"')
        click(page, '#reconnect')
        page.wait_for_function('offers.length === 4 && hostPeer.connectionState === "connected"')
        assert page.evaluate('offers.at(-1).maxHeight === 1440')
        assert not errors, errors
        print('PASS: Mobile retry follows its display until a reload or explicit stream edit')
    finally:
        context.close()


def mobile_retry_preferences(browser):
    context, page, errors = open_viewer(browser, phone=True)
    try:
        click(page, '#fallbackH264Button')
        page.wait_for_function('offers.length === 2 && hostPeer.connectionState === "connected"')
        click(page, '#qualityButton')
        click(page, '#panel details summary')
        page.select_option('#panel details select', 'auto')
        page.wait_for_function('offers.length === 3 && hostPeer.connectionState === "connected"')
        assert page.evaluate('offers[2].maxHeight === 720 && !offers[2].codec')
        assert page.input_value('#qualityProfile') == 'custom'
        page.reload()
        page.wait_for_function('offers.length === 1 && hostPeer.connectionState === "connected"')
        assert page.evaluate('offers[0].maxHeight === 720 && !offers[0].codec')
        # A newer preference for the same display from a second tab must win.
        click(page, '#qualityButton')
        page.select_option('#qualityProfile', 'mobile')
        page.wait_for_function('offers.length === 2 && hostPeer.connectionState === "connected"')
        click(page, '#fallbackH264Button')
        page.wait_for_function('offers.length === 3 && hostPeer.connectionState === "connected"')
        page.evaluate("""localStorage.setItem('tailremote.display.two', JSON.stringify({
          codec:'auto', profile:'office'
        }))""")
        click(page, '#reconnect')
        page.wait_for_function('offers.length === 4 && hostPeer.connectionState === "connected"')
        assert page.evaluate('offers[3].maxHeight === 1080 && !offers[3].codec')
        assert not errors, errors
        print('PASS: Mobile retry respects a manual codec change and updated display preferences')
    finally:
        context.close()


def manual_bitrate_during_display_request(browser):
    context, page, errors = open_viewer(browser)
    try:
        page.evaluate('holdDisplaySwitch = true')
        click(page, '#displayButton')
        click(page, '#panel >> text=Side')
        page.wait_for_function('document.querySelector("#displayButton").textContent.includes("Side")')

        page.wait_for_function('held.length === 1')
        click(page, '#qualityButton')
        page.select_option('#qualityAdapt', 'off')
        page.select_option('#qualityCap', '20')
        page.evaluate('releaseHeld()')

        page.wait_for_function('changes.at(-1)?.maxBitrateMbps === 20')
        page.wait_for_function('applied.some(([action]) => action === "display")')
        assert page.evaluate('applied.at(-1)') == ['stream', 20], page.evaluate('applied')
        assert page.input_value('#qualityCap') == '20'
        assert page.input_value('#qualityAdapt') == 'off'
        assert page.evaluate('changes.at(-1).maxBitrateMbps') == 20
        assert page.evaluate('offers.length') == 1, 'compatible display change opened a new offer'
        assert not errors, errors
        print('PASS: manual bitrate edit survives a held compatible display request')
    finally:
        context.close()


def new_session_details_ignore_old_stats(browser):
    context, page, errors = open_viewer(browser)
    try:
        click(page, '#qualityButton')
        page.evaluate('heldStatsSession = hostPeer && "local-1"')
        page.locator('#panel summary').click()
        page.wait_for_function('held.length > 0 && statsRequests.includes("local-1")')

        page.select_option('#qualitySize', '720')
        page.wait_for_function('offers.length === 2 && hostPeer.connectionState === "connected"')
        try:
            page.wait_for_function(
                'document.querySelector("#panel .readings dd").textContent.includes("encoder-local-2")',
                timeout=5000)
        except Exception:
            print(page.inner_text('#panel .readings'), page.evaluate('[offers.length, statsRequests]'), errors)
            raise
        assert page.evaluate('held.length') >= 1, 'old stats request was released too early'

        page.evaluate('releaseHeld()')
        page.wait_for_timeout(1500)
        assert 'encoder-local-2' in page.inner_text('#panel .readings')
        assert 'encoder-local-1' not in page.inner_text('#panel .readings')
        assert not errors, errors
        print('PASS: new session details do not wait for an old stats request')
    finally:
        context.close()


def late_stream_update(browser, expire=True):
    context, page, errors = open_viewer(browser)
    try:
        # Simulate a host that finishes processing after the client timed out.
        page.evaluate("""expire => {
          Object.defineProperty(AbortSignal, 'timeout', {value:undefined});
          const timeout = window.setTimeout;
          if (expire) window.setTimeout = (cb, ms, ...args) => timeout(cb, ms === 6000 ? 300 : ms, ...args);
          window.delayOnce = true;
        }""", expire)
        click(page, '#qualityButton')
        page.wait_for_function('late.length === 1', timeout=7000)
        if expire:
            page.wait_for_function('window.expiredWrite', timeout=1200)
        page.select_option('#qualityAdapt', 'off')
        page.select_option('#qualityCap', '12')
        page.wait_for_function('applied.at(-1)?.[1] === 12', timeout=1500)
        assert page.evaluate('Boolean(window.expiredWrite)') == expire
        page.evaluate('late.shift()()')
        page.wait_for_timeout(100)
        assert page.evaluate('applied.at(-1)') == ['stream', 12]
        assert page.evaluate('offers.length === 1 && lastRevision >= 2')
        assert '12 Mbps' in page.inner_text('#qualityReport')
        assert not errors, errors
        when = 'after a timeout' if expire else 'before the prior response'
        print(f'PASS: a manual edit applies {when} and survives a late host write')
    finally:
        context.close()


def legacy_timeout_pauses_until_manual_edit(browser, lost_response=False):
    context, page, errors = open_viewer(browser, legacy=True)
    try:
        page.evaluate('lost => { window.timeoutOnce = true; window.lostResponse = lost; }', lost_response)
        click(page, '#qualityButton')
        page.wait_for_function('qualityReport.textContent.includes("Adaptation paused")', timeout=6500)
        assert page.evaluate('offers.length === 1')
        page.select_option('#qualityCap', '16')
        page.wait_for_function('offers.length === 2 && hostPeer.connectionState === "connected"')
        assert page.evaluate('offers[1].maxBitrateMbps === 16 && lastRevision === 0')
        assert not errors, errors
        failure = 'lost response' if lost_response else 'timeout'
        print(f'PASS: a legacy {failure} waits for an edit before reconnecting')
    finally:
        context.close()


def old_display_failure_during_reconnect(browser):
    context, page, errors = open_viewer(browser)
    try:
        page.evaluate('holdDisplaySwitch = true')
        click(page, '#displayButton')
        click(page, '#panel >> text=Side')
        page.wait_for_function('held.length === 1')
        click(page, '#qualityButton')
        page.select_option('#qualitySize', '720')
        page.wait_for_function('offers.length === 2 && hostPeer.connectionState === "connected"')
        page.evaluate('window.failDisplay = true; releaseHeld()')
        page.wait_for_timeout(600)
        assert page.evaluate('offers.length === 2 && hostPeer.connectionState === "connected"')
        assert not errors, errors
        print('PASS: a retired display request cannot disconnect its replacement')
    finally:
        context.close()


def expired_receiver_sample(browser, stale=False):
    context, page, errors = open_viewer(browser)
    try:
        click(page, '#qualityButton')
        click(page, '#panelContent .segmented button:last-child')
        page.wait_for_function('qualityReport.textContent.includes("640×360") && statsHudText.textContent.includes("640×360")')
        page.evaluate('stale => { staleVideo = stale; missingVideo = !stale; }', stale)
        page.wait_for_function('!qualityReport.textContent.includes("640×360") && !statsHudText.textContent.includes("640×360")',
                               timeout=4800)
        page.wait_for_timeout(1200)
        assert page.evaluate('!qualityReport.textContent.includes("640×360") && !statsHudText.textContent.includes("640×360")')
        page.evaluate('staleVideo = missingVideo = false')
        page.wait_for_function('qualityReport.textContent.includes("640×360") && statsHudText.textContent.includes("640×360")')
        assert page.evaluate('offers.length === 1')
        assert not errors, errors
        failure = 'stale' if stale else 'missing'
        print(f'PASS: {failure} video reports expire and return without reconnecting')
    finally:
        context.close()


def frozen_decoder(browser):
    context, page, errors = open_viewer(browser)
    try:
        click(page, '#qualityButton')
        click(page, '#panelContent .segmented button:last-child')
        page.locator('#panel summary').click()
        page.wait_for_function('qualityReport.textContent.includes("640×360") && statsHudText.textContent.includes("640×360")')
        page.evaluate('window.keyRequests = 0; window.frozenVideo = true')
        page.wait_for_function('!qualityReport.textContent.includes("Live ") && !statsHudText.textContent.includes("640×360")',
                               timeout=5100)
        assert '73 ms RTT' in page.inner_text('#panel .readings')
        assert page.evaluate('keyRequests === 0'), 'silent link requested a keyframe'
        page.evaluate('window.frozenVideo = false')
        page.wait_for_function('qualityReport.textContent.includes("Live 640×360")')
        assert page.evaluate('offers.length === 1')
        assert not errors, errors
        print('PASS: frozen decoder clears live video but retains current network statistics')
    finally:
        context.close()


def stalled_decoder_with_traffic(browser):
    context, page, errors = open_viewer(browser)
    try:
        page.evaluate('window.keyRequests = 0; window.heldReads = 0; window.stuckWithTraffic = true')
        page.wait_for_function('heldReads >= 6')
        assert page.evaluate('keyRequests === 1'), page.evaluate('keyRequests')
        assert page.evaluate('!changes.some(c => c.maxBitrateMbps > 3)'), page.evaluate('changes')
        page.evaluate('window.stuckWithTraffic = false')
        page.wait_for_function('changes.some(c => c.maxBitrateMbps === 35)')
        assert page.evaluate('offers.length === 1 && keyRequests === 1')
        assert not errors, errors
        print('PASS: an active decoder stall requests one keyframe and postpones quality recovery')
    finally:
        context.close()


def display_removed_with_stream_panel_open(browser):
    context, page, errors = open_viewer(browser)
    try:
        click(page, '#qualityButton')
        page.evaluate("""() => {
          localStorage.setItem('tailremote.display.two', JSON.stringify({
            profile:'custom', fpsLimit:30, bitrate:12, resolution:1440, adaptive:false,
          }));
          window.removedPrimary = true;
          control.dispatchEvent(new MessageEvent('message', {data:'display-configuration-changed'}));
        }""")
        page.wait_for_function('applied.some(([action]) => action === "display")')
        assert page.input_value('#qualityCap') == '12'
        assert page.input_value('#qualityRate') == '30'
        assert page.input_value('#qualityAdapt') == 'off'
        page.select_option('#qualityCap', '16')
        page.wait_for_function('changes.at(-1)?.maxBitrateMbps === 16')
        assert page.evaluate('changes.at(-1).fps') == 30
        assert page.input_value('#qualityAdapt') == 'off'
        assert page.evaluate('offers.length === 1')
        assert not errors, errors
        print('PASS: an open Stream panel follows a host-initiated display change')
    finally:
        context.close()


def hdr_recovery(browser):
    context, page, errors = open_viewer(browser, hdr=True)
    try:
        key = "JSON.parse(localStorage.getItem('tailremote.display.one'))"
        def reconnect(count):
            page.wait_for_function(f'offers.length === {count} && hostPeer.connectionState === "connected"')
        click(page, '#qualityButton')
        page.locator('#panel summary').first.click()
        controls = page.locator('[aria-label="HDR"]')
        controls.locator('[value="on"]').click()
        reconnect(2)
        assert page.evaluate('offers.at(-1).hdr === true')
        codec = page.locator('#panel details select').first
        codec.select_option('H264')
        reconnect(3)
        assert page.evaluate("!offers.at(-1).hdr && offers.at(-1).codec === 'H264'")
        assert page.evaluate(key + '.hdr === false'), 'H264 left the saved HDR request on'
        codec.select_option('auto')
        reconnect(4)
        assert page.evaluate('!offers.at(-1).hdr')
        controls.locator('[value="on"]').click()
        reconnect(5)
        controls.locator('[value="off"]').click()
        reconnect(6)
        assert page.evaluate('!offers.at(-1).hdr') and page.evaluate(key + '.hdr === false')
        # Simulate the encoder still reporting HDR while the switch says Off.
        page.evaluate('window.encoderHdr = true')
        page.wait_for_function('document.querySelector("#panel .readings dd").textContent.endsWith("HDR")')
        assert controls.locator('[value="off"]').get_attribute('aria-pressed') == 'true'
        assert page.locator('#restoreSdr').is_visible()
        controls.locator('[value="off"]').click()
        reconnect(7)
        assert page.evaluate('!offers.at(-1).hdr')
        page.evaluate('window.encoderHdr = false')
        page.wait_for_function('document.querySelector("#panel .readings dd").textContent.endsWith("SDR")')
        assert page.locator('#restoreSdr').is_hidden()
        controls.locator('[value="on"]').click()
        reconnect(8)
        page.locator('#panel summary').first.click()
        page.locator('#restoreSdr').click()
        reconnect(9)
        assert page.evaluate("!offers.at(-1).hdr && offers.at(-1).codec === 'H264'")
        assert page.evaluate(key + '.hdr === false')
        page.reload()
        reconnect(1)
        assert page.evaluate("!offers[0].hdr && offers[0].codec === 'H264'")
        click(page, '#qualityButton')
        page.locator('#panel summary').first.click()
        assert controls.locator('[value="on"]').is_disabled()
        codec.select_option('auto')
        reconnect(2)
        controls.locator('[value="on"]').click()
        reconnect(3)
        click(page, '#fallbackH264Button')
        reconnect(4)
        assert page.evaluate("!offers.at(-1).hdr && offers.at(-1).codec === 'H264'")
        assert page.evaluate(key + '.hdr === false')
        assert not errors, errors
        print('PASS: HDR recovery and H264 clear the saved HDR request across reloads')
    finally:
        context.close()


def detail_geometry(browser):
    context, page, errors = open_viewer(browser, windowed=True)
    try:
        assert page.evaluate('offers[0].maxWidth === 1920 && offers[0].maxHeight === 1080')
        click(page, '#qualityButton')
        page.select_option('#qualityProfile', 'clarity')
        page.wait_for_function('offers.length === 2 && hostPeer.connectionState === "connected"')
        assert page.evaluate('offers[1].maxWidth === 2560 && offers[1].maxHeight === 1440 && offers[1].fps === 30')
        assert page.input_value('#qualitySize') == 'detail'
        page.select_option('#qualitySize', '1080')
        page.wait_for_function('offers.length === 3 && hostPeer.connectionState === "connected"')
        assert page.evaluate('offers[2].maxWidth === 1920 && offers[2].maxHeight === 1080')
        page.select_option('#qualityRate', '60')
        page.select_option('#qualitySize', 'detail')
        page.wait_for_function('offers.length === 4 && hostPeer.connectionState === "connected"')
        assert page.evaluate('offers[3].maxWidth === 2560 && offers[3].maxHeight === 1440 && offers[3].fps === 60')
        page.wait_for_function('qualityReport.textContent.includes("Host 2560×1440") && '
                               'qualityReport.textContent.includes("Painted 1728×972")')
        assert page.input_value('#qualitySize') == 'detail'
        page.set_viewport_size(dict(width=1280, height=720))
        page.select_option('#qualityCap', '28')
        page.wait_for_function('changes.at(-1)?.maxBitrateMbps === 28')
        assert page.evaluate('offers.length === 4')
        page.select_option('#qualitySize', '1080')
        page.wait_for_function('offers.length === 5 && hostPeer.connectionState === "connected"')
        assert page.evaluate('offers[4].maxWidth === 1920 && offers[4].maxHeight === 1080')
        assert not errors, errors
        print('PASS: physical Fit, Auto detail, stable live edits and manual size cap')
    finally:
        context.close()


def clarity_survives_manual_settings(browser):
    context, page, errors = open_viewer(browser)
    try:
        click(page, '#qualityButton')
        page.select_option('#qualityProfile', 'clarity')
        page.wait_for_function('offers.length === 2 && hostPeer.connectionState === "connected"')
        assert page.evaluate('offers[1].fps === 30 && offers[1].maxBitrateMbps === 3')
        assert page.input_value('#qualityCap') == '35'
        assert page.input_value('#qualityAdapt') == 'keep'
        page.select_option('#qualityCap', '16')
        page.wait_for_function('changes.at(-1)?.maxBitrateMbps === 16')
        assert page.input_value('#qualityProfile') == 'custom'
        assert page.input_value('#qualityAdapt') == 'keep'
        page.reload()
        page.wait_for_function('document.querySelector("#screen").videoWidth > 0')
        click(page, '#qualityButton')
        assert page.input_value('#qualityAdapt') == 'keep'
        assert page.input_value('#qualityCap') == '16'
        page.select_option('#qualityAdapt', 'on')
        page.wait_for_function('changes.length > 0')
        assert page.evaluate('offers.length === 1')
        assert not errors, errors
        print('PASS: Desktop Clarity preserves resolution across custom edits and reloads')
    finally:
        context.close()


def shared_measurements_and_deadlines(browser):
    context, page, errors = open_viewer(browser)
    try:
        page.evaluate('window.timeoutOnce = true')
        click(page, '#qualityButton')
        page.locator('#panel summary').click()
        page.wait_for_function('document.querySelector("#qualityReport").textContent.includes("640×360")',
                               timeout=4000)
        page.wait_for_function('/[kM]bps/.test(document.querySelector("#qualityReport strong").textContent)')
        assert f"Limits {page.evaluate('offers[0].fps')} fps" in page.inner_text('#qualityReport')
        assert '640 × 360' in page.inner_text('#panel .readings')
        # Opening Advanced should not create a second WebRTC polling loop.
        page.evaluate('mediaRequests = 0')
        page.wait_for_timeout(3300)
        assert 2 <= page.evaluate('mediaRequests') <= 4, page.evaluate('mediaRequests')
        page.wait_for_function('changes.some(c => c.maxBitrateMbps === 35)', timeout=7000)
        assert page.evaluate('hasDeadline && statsDeadline && offers.length === 1')
        assert not errors, errors
        print('PASS: shared live measurements, bounded requests and recovery after a timeout')
    finally:
        context.close()


if __name__ == '__main__':
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=CHROME, headless=True)
        try:
            mobile_rapid_resume(browser)
            mobile_display_sizes(browser)
            mobile_retry_across_displays(browser)
            mobile_retry_preferences(browser)
            manual_bitrate_during_display_request(browser)
            new_session_details_ignore_old_stats(browser)
            shared_measurements_and_deadlines(browser)
            hdr_recovery(browser)
            detail_geometry(browser)
            clarity_survives_manual_settings(browser)
            display_removed_with_stream_panel_open(browser)
            late_stream_update(browser)
            late_stream_update(browser, expire=False)
            legacy_timeout_pauses_until_manual_edit(browser)
            legacy_timeout_pauses_until_manual_edit(browser, lost_response=True)
            old_display_failure_during_reconnect(browser)
            expired_receiver_sample(browser)
            expired_receiver_sample(browser, stale=True)
            frozen_decoder(browser)
            stalled_decoder_with_traffic(browser)
        finally:
            browser.close()
