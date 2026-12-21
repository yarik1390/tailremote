"""Headless local WebRTC loopback. No desktop capture, real host, or remote network."""
import os
from pathlib import Path
from playwright.sync_api import sync_playwright

WEB = Path(__file__).resolve().parents[1] / 'web'
CHROME = os.environ.get('CHROME') or ('C:/Program Files/Google/Chrome/Application/chrome.exe' if os.name == 'nt' else None)

# A canvas track provides moving frames. Signalling and host settings stay in this tab.
FIXTURE = """
const realFetch = window.fetch;
const json = data => new Response(JSON.stringify(data), {headers:{'Content-Type':'application/json'}});
window.offers = [];
window.changes = [];
window.attempts = [];
window.wakes = [];
// Keep the real WebRTC session and replace only the measurements during impairment.
const rawStats = RTCPeerConnection.prototype.getStats;
let seq = 0;
RTCPeerConnection.prototype.getStats = async function(...args) {
  if (!window.impaired) return rawStats.apply(this,args);
  seq++;
  return new Map([['video',{type:'inbound-rtp',kind:'video',timestamp:performance.now(),
    packetsReceived:10000*seq,packetsLost:600*seq,bytesReceived:500000*seq,
    jitter:0.045,framesDropped:seq*5,framesPerSecond:30}]]);
};
window.fetch = async (input, init={}) => {
  const path = new URL(input, location.href).pathname;
  if (!path.startsWith('/api/')) return realFetch(input, init);
  if (path === '/api/status') return json({
    name:'Loopback', platform:'windows', adaptiveScale:true, maxVideoMbps:100, codecs:['H264'],
    screenRecording:true, accessibility:true, language:'en',
    wakeablePeers:[{name:'Offline fixture',mac:'02:00:00:00:00:01',broadcast:'192.0.2.255'}],
    displays:[{id:'one',name:'Desktop',width:3840,height:2160,pixelWidth:3840,pixelHeight:2160,
      primary:true,refreshRate:120,isVirtual:false}]
  });
  const body = init.body ? JSON.parse(init.body) : {};
  if (path === '/api/wake') wakes.push(body);
  if (path.endsWith('/stream')) {
    attempts.push({time:performance.now(),...body});
    if (window.failOnce && body.maxBitrateMbps === 35) {
      window.failOnce = false;
      return new Response('{"error":"unavailable"}', {status:503});
    }
    if (window.refused) return new Response('{"error":"denied"}', {status:403});
    changes.push(body);
  }
  if (path !== '/api/offer') return json({});
  offers.push(body);
  window.hostPeer?.close();
  clearInterval(window.draw);
  const peer = window.hostPeer = new RTCPeerConnection({iceServers:[]});
  const canvas = window.senderCanvas = document.createElement('canvas');
  canvas.width=640; canvas.height=360;
  const ctx=canvas.getContext('2d');
  window.draw=setInterval(()=>{
    ctx.fillStyle='#153352';ctx.fillRect(0,0,640,360);
    ctx.fillStyle='white';ctx.fillRect((performance.now()/4)%600,100,24,24);
  },33);
  await peer.setRemoteDescription({type:'offer',sdp:body.sdp});
  // Only deliberate canvas changes should resize the mock desktop. Chrome can
  // otherwise send 960x540 between the first 1280x720 frame and a scale tap.
  const track = canvas.captureStream(30).getVideoTracks()[0];
  track.contentHint = 'detail';
  const sender = peer.addTrack(track);
  const params = sender.getParameters();
  params.degradationPreference = 'maintain-resolution';
  await sender.setParameters(params);
  await peer.setLocalDescription(await peer.createAnswer());
  if (peer.iceGatheringState !== 'complete') await new Promise(resolve=>{
    peer.onicegatheringstatechange=()=>{if(peer.iceGatheringState==='complete')resolve()};
    setTimeout(resolve,2000);
  });
  return json({sessionID:'local-'+offers.length,sdp:peer.localDescription.sdp});
};
"""

def check_phone_zoom(page):
    """Keep the same desktop area in view through an actual WebRTC frame resize."""
    page.wait_for_function('document.querySelector("#screen").style.width')
    page.evaluate("""() => {
      const stage = document.querySelector('#stage');
      const video = document.querySelector('#screen');
      window.videoRect = () => {
        const {x,y,width,height} = video.getBoundingClientRect();
        return [x,y,width,height];
      };
      const [x,y,w,h] = videoRect();
      const fire = (type,span) => {
        const touches = span ? [-1,1].map((sign,identifier) =>
          new Touch({identifier, target:stage, clientX:x+w*0.4+sign*span/2, clientY:y+h*0.4})) : [];
        stage.dispatchEvent(new TouchEvent(type,{touches,targetTouches:touches,
          changedTouches:touches,bubbles:true,cancelable:true}));
      };
      fire('touchstart',60);
      // The first movement distinguishes pinch from two-finger scroll.
      fire('touchmove',80);
      fire('touchmove',360);
      fire('touchend',0);
    }""")
    zoomed = page.evaluate('videoRect()')
    assert zoomed[2] > page.viewport_size['width'] * 4
    for w, h in ((480, 270), (640, 360)):
        page.evaluate('([w,h]) => { senderCanvas.width=w; senderCanvas.height=h; }', [w, h])
        page.wait_for_function('w => document.querySelector("#screen").videoWidth === w', arg=w)
        current = page.evaluate('() => new Promise(resolve => requestAnimationFrame(() => '
                                'requestAnimationFrame(() => resolve(videoRect()))))')
        assert all(abs(a - b) <= 1 for a, b in zip(current, zoomed)), (current, zoomed)
    assert page.evaluate('offers.length === 1')

    def show_scale():
        page.evaluate('document.querySelector("#displayButton").click()')
        page.locator('#touchScale').wait_for()

    def choose(value):
        page.locator(f'#touchScale button[value="{value}"]').tap()
        page.wait_for_function('!document.querySelector("#panel").open')

    # On a 780-device-pixel screen the initial 640px video already fills
    # more than one device pixel per decoded pixel. Offer only useful steps.
    before = page.evaluate('[offers.length, changes.length, JSON.stringify(localStorage)]')
    show_scale()
    actual = page.locator('#touchScale button[value="1"]')
    assert actual.is_disabled()
    choose(0)
    assert abs(page.evaluate('videoRect()[2]') - page.viewport_size['width']) <= 1
    show_scale()
    assert page.get_by_role('button', name='Fit', exact=True).get_attribute('aria-pressed') == 'true'
    page.evaluate('senderCanvas.width=1280; senderCanvas.height=720')
    page.wait_for_function('document.querySelector("#screen").videoWidth === 1280')
    page.wait_for_function('!document.querySelector(\'#touchScale button[value="1"]\').disabled')
    for ratio in [1, 2]:
        choose(ratio)
        assert abs(page.evaluate('videoRect()[2] * devicePixelRatio') - 1280 * ratio) <= 1
        assert page.locator('#screen').evaluate(
            'v=>v.style.width === "1280px" && getComputedStyle(v).imageRendering === "pixelated"')
        if ratio == 1:
            portrait = page.evaluate('videoRect()')
            page.set_viewport_size(dict(width=844, height=390))
            page.wait_for_function('!document.querySelector("#screen").classList.contains("pixelScale") && '
                                   'videoRect()[2] * devicePixelRatio > 1280')
            page.set_viewport_size(dict(width=390, height=844))
            page.wait_for_function('document.querySelector("#screen").classList.contains("pixelScale")')
            restored = page.evaluate('videoRect()')
            assert all(abs(a - b) <= 1 for a, b in zip(restored, portrait)), (portrait, restored)
            # Start the keyboard pan just before a real decoded-frame resize.
            # Inspect the first paint, before a stale 200 ms transform can finish.
            rects = page.evaluate("""async () => {
              const v = document.querySelector('#screen'), bar = document.querySelector('#keyBar');
              const original = videoRect(), vv = window.visualViewport;
              let panning = false;
              const resized = new Promise(resolve => {
                v.addEventListener('resize', () => {
                  Object.defineProperty(vv, 'height', {configurable:true, value:300});
                  bar.hidden = false;
                  vv.dispatchEvent(new Event('resize'));
                  panning = v.classList.contains('kb-pan') && getComputedStyle(v).transitionDuration !== '0s';
                }, {once:true, capture:true});
                v.addEventListener('resize', () => requestAnimationFrame(() =>
                  resolve([original, videoRect(), panning, v.classList.contains('kb-pan')])), {once:true});
              });
              senderCanvas.width=960; senderCanvas.height=540;
              try {
                return await Promise.race([resized, new Promise((_,reject) =>
                  setTimeout(() => reject(Error('Timed out waiting for 960px frame')),5000))]);
              } finally {
                delete vv.height;
                bar.hidden = true;
                vv.dispatchEvent(new Event('resize'));
              }
            }""")
            old, resized, panning, animating = rects
            assert panning and not animating, rects
            assert abs(old[2] - resized[2]) < 1 and abs(old[3] - resized[3]) < 1, rects
            page.evaluate('senderCanvas.width=1280; senderCanvas.height=720')
            page.wait_for_function('document.querySelector("#screen").videoWidth === 1280 && '
                                   'document.querySelector("#screen").classList.contains("pixelScale")')
        show_scale()
        assert page.locator(f'#touchScale button[value="{ratio}"]').get_attribute('aria-pressed') == 'true'
    assert page.evaluate('panelContent.scrollWidth <= panelContent.clientWidth + 1')
    assert page.locator('#touchScale button').evaluate_all(
        'buttons => buttons.length === 3 && buttons.every(b => b.offsetHeight >= 44 && b.offsetWidth >= 44)')
    choose(0)
    assert page.locator('#screen').evaluate('v=>getComputedStyle(v).imageRendering === "auto"')
    page.evaluate('senderCanvas.width=640; senderCanvas.height=360')
    page.wait_for_function('document.querySelector("#screen").videoWidth === 640 && '
                           'Math.abs(videoRect()[2] - innerWidth) <= 1')
    assert page.evaluate('[offers.length, changes.length, JSON.stringify(localStorage)]') == before


def check_desktop_zoom(page):
    """A 150% viewer with a 100% host rounds 1.5 device pixels up to two."""
    page.set_viewport_size(dict(width=1025, height=641))
    page.locator('#displayButton').evaluate('button => button.click()')
    page.locator('#panel button[value="actual"]').click()
    page.wait_for_function('document.querySelector("#stage").classList.contains("actualPixels")')
    result = page.locator('#screen').evaluate("""v => {
        const {left, top, width, height} = v.getBoundingClientRect();
        return [left, top, width, height].map(a => a * devicePixelRatio);
    }""")
    x, y, width, height = result
    assert abs(x - round(x)) < 0.05 and abs(y - round(y)) < 0.05, result
    assert abs(width - 1280) < 0.1 and abs(height - 720) < 0.1, result
    assert page.locator('#screen').evaluate(
        'v=>v.style.width === "640px" && getComputedStyle(v).imageRendering === "pixelated"')
    page.set_viewport_size(dict(width=720, height=420))
    page.wait_for_function('stage.scrollWidth > stage.clientWidth && stage.scrollHeight > stage.clientHeight')
    page.evaluate('stage.scrollTo(37, 29)')
    page.wait_for_function("""() => {
        const rect = document.querySelector('#screen').getBoundingClientRect();
        return stage.scrollLeft > 35 && stage.scrollTop > 27 &&
            Math.abs(rect.left + stage.scrollLeft) < 0.1 && Math.abs(rect.top + stage.scrollTop) < 0.1;
    }""")
    page.set_viewport_size(dict(width=520, height=290))
    page.wait_for_function('stage.clientWidth <= 520')
    # Let ResizeObserver record the new CSS viewport before changing DPR.
    # Reading clientWidth alone can still precede the layout callback.
    page.evaluate('() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
    page.evaluate('stage.scrollTo(132, 80)')
    center = """v => {
        const r = v.getBoundingClientRect();
        return [(stage.clientWidth / 2 - r.x) / r.width, (stage.clientHeight / 2 - r.y) / r.height];
    }"""
    video = page.locator('#screen')
    before = video.evaluate(center)
    session = page.context.new_cdp_session(page)
    try:
        # A DPR-only DevTools override does not send Chrome's resize event.
        for width, density in ((518, 2), (520, 1.5)):
            session.send('Emulation.setDeviceMetricsOverride', dict(
                width=width, height=290, deviceScaleFactor=density, mobile=False))
            page.wait_for_function('d => devicePixelRatio === d && '
                                   'Math.abs(document.querySelector("#screen").getBoundingClientRect().width * d - 1280) < .1',
                                   arg=density)
            after = video.evaluate(center)
            assert all(abs(a - b) * n <= 1.05 for a, b, n in zip(before, after, (1280, 720))), (before, after)
            before = after
    finally:
        session.detach()
    page.locator('#panel button[value="fit"]').click()
    page.wait_for_function('!stage.scrollLeft && !stage.scrollTop && !stage.classList.contains("actualPixels")')
    assert video.evaluate('v=>getComputedStyle(v).imageRendering === "auto"')
    page.locator('#panel').evaluate('panel => panel.close()')
    page.set_viewport_size(dict(width=1920, height=1200))
    page.wait_for_function('Math.abs(document.querySelector("#screen").getBoundingClientRect().width - 1920) < 1')
    assert page.evaluate('offers.length === 1')


def check_profile_menu(page, phone, selected):
    profile = page.locator('#qualityProfile')
    assert profile.input_value() == selected
    options = profile.evaluate("""select => Array.from(select.options)
        .filter(o => !o.hidden && getComputedStyle(o).display !== 'none')
        .map(o => [o.value, o.matches(':disabled')])""")
    choices = ['smart', 'smooth', 'saver', 'mobile' if phone else 'clarity']
    expected = [[value, False] for value in choices]
    if selected == 'custom':
        expected.append(['custom', True])
        assert profile.locator('option:checked').inner_text() == 'Custom'
    assert sorted(options) == sorted(expected), options


def check_saved_profile(page, phone, profile, width, height, bitrate):
    page.evaluate("""profile => localStorage.setItem('tailremote.display.one',
        JSON.stringify({profile}))""", profile)
    page.reload()
    page.wait_for_function('document.querySelector("#screen").videoWidth > 0')
    offer = page.evaluate('offers[0]')
    assert (offer['maxWidth'], offer['maxHeight'], offer['maxBitrateMbps']) == (width, height, bitrate)
    page.evaluate('document.querySelector("#qualityButton").click()')
    check_profile_menu(page, phone, 'custom')
    assert page.input_value('#qualityRate') == '60'
    assert page.input_value('#qualityCap') == str(bitrate)
    assert page.input_value('#qualitySize') == str(height)
    assert page.input_value('#qualityAdapt') == 'on'
    assert page.evaluate("JSON.parse(localStorage.getItem('tailremote.display.one')).profile") == profile


def check(browser, phone):
    # Keep the desktop's 2880 x 1800 physical bounds at 150% scaling.
    viewport = dict(width=390, height=844) if phone else dict(width=1920, height=1200)
    context = browser.new_context(viewport=viewport, screen=viewport, has_touch=phone,
                                  is_mobile=phone, device_scale_factor=2 if phone else 1.5)
    page = context.new_page()
    page.set_default_timeout(12000)
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    def route(req):
        from urllib.parse import urlparse
        u = urlparse(req.request.url)
        path = (WEB / u.path.lstrip('/')).resolve()
        if u.netloc != 'viewer.test' or not path.is_relative_to(WEB):
            return req.abort()
        if path == WEB or u.path.startswith('/display/'):
            path = WEB / 'index.html'
        if not path.is_file():
            return req.fulfill(status=404)
        req.fulfill(path=path, **({'content_type':'text/javascript'} if path.suffix=='.js' else {}))
    context.route('**/*', route)
    page.add_init_script(FIXTURE)
    if not phone:
        page.add_init_script('window.failOnce = true')
    page.goto('https://viewer.test/')
    try:
        page.wait_for_function('document.querySelector("#screen").videoWidth > 0')
        expected = 'mobile' if phone else 'smart'
        start = page.evaluate('offers[0]')
        assert start['maxBitrateMbps'] == 3, start.keys()
        assert (start['maxWidth'], start['maxHeight']) == (2560, 1440)
        if phone:
            assert start['fps'] == 30
            page.wait_for_function('changes.some(c => c.maxBitrateMbps === 5)', timeout=9000)
            check_phone_zoom(page)
        else:
            check_desktop_zoom(page)
        page.evaluate('document.querySelector("#qualityButton").click()')
        check_profile_menu(page, phone, expected)
        assert page.locator('#qualityCap option').last.get_attribute('value') == '100'
        assert page.evaluate('panelContent.scrollWidth <= panelContent.clientWidth + 1')
        if phone:
            assert page.input_value('#qualityCap') == '5'
            assert page.input_value('#qualitySize') == '1440'
        else:
            page.wait_for_function('changes.some(c => c.maxBitrateMbps === 35)', timeout=9000)
            assert page.input_value('#qualityCap') == '35'
            assert page.evaluate('attempts.length===2 && attempts[1].time-attempts[0].time >= 950')
            assert page.evaluate('offers.length === 1')
        page.locator('.wolBtn').evaluate('button => button.click()')
        assert page.evaluate('wakes.length===1 && wakes[0].broadcast==="192.0.2.255"')
        page.select_option('#qualityCap', '13')
        page.wait_for_function('changes.at(-1)?.maxBitrateMbps === 13')
        page.select_option('#qualityRate', '30')
        page.wait_for_function('changes.at(-1)?.fps === 30')
        check_profile_menu(page, phone, 'custom')
        assert page.evaluate('offers.length') == 1
        page.select_option('#qualitySize', '1080')
        page.wait_for_function('offers.length === 2 && hostPeer.connectionState === "connected"')
        assert page.evaluate('offers[1].maxWidth === 1920 && offers[1].maxHeight === 1080 && '
                             'offers[1].maxBitrateMbps === 13 && offers[1].fps === 30')
        # Hidden presets retain their settings. Leave Office active for the impairment tests.
        check_saved_profile(page, phone, 'balanced', 2560, 1440, 28)
        check_saved_profile(page, phone, 'office', 1920, 1080, 16)
        if not phone:
            # Adaptation must update the toolbar even with the stream panel closed.
            page.evaluate('document.querySelector("#qualityButton").click()')
            page.evaluate("window.impaired = true")
            page.wait_for_function('changes.some(c => c.maxBitrateMbps === 3 && c.fps === 60)')
            page.wait_for_function('changes.some(c => c.maxBitrateMbps === 2 && c.fps === 30)')
            assert page.evaluate('changes.every(c => c.captureScale === 100)')
            assert page.inner_text('#qualityButton .btnLabel') == '≤30 fps'
            page.evaluate('document.querySelector("#qualityButton").click()')
            assert page.input_value('#qualityRate') == '60'
            assert 'Limits 30 fps' in page.inner_text('#qualityReport')
            assert 'Adapt quality' in page.inner_text('#qualityReason')
            page.wait_for_function('changes.some(c => c.captureScale === 75)', timeout=14000)
            assert '75% size' in page.inner_text('#qualityReport')
            page.evaluate('window.impaired = false')
            page.select_option('#qualityAdapt','off')
            page.wait_for_function('changes.at(-1)?.captureScale === 100')
            assert page.evaluate('changes.at(-1).maxBitrateMbps === 16')
            assert page.inner_text('#qualityButton .btnLabel') == '≤60 fps'
            assert page.locator('#qualityReason').is_hidden()
        else:
            page.evaluate("window.refused = window.impaired = true")
            page.wait_for_function("document.querySelector('#qualityReport').textContent.includes('Adaptation paused')")
            page.wait_for_timeout(2300)
            assert page.evaluate('attempts.length===1 && offers.length===1')
            page.evaluate("window.refused = window.impaired = false")
        page.select_option('#qualityProfile','saver')
        check_profile_menu(page, phone, 'saver')
        page.wait_for_function('offers.length === 2 && hostPeer.connectionState === "connected"')
        assert page.evaluate('offers[1].maxBitrateMbps === 3 && offers[1].fps === 30')
        if phone:
            page.evaluate("""localStorage.setItem('tailremote.display.one', JSON.stringify({
              profile:'mobile', fpsLimit:30, bitrate:5, resolution:720, adaptive:true
            }))""")
            page.reload()
            page.wait_for_function('document.querySelector("#screen").videoWidth > 0')
            assert page.evaluate('offers[0].maxWidth === 2560 && offers[0].maxBitrateMbps === 3')
            # A user-triggered low-rate retry must not replace the saved Mobile
            # preset. Follow it through a reload and a same-bounds profile change.
            page.evaluate('document.querySelector("#fallbackH264Button").click()')
            page.wait_for_function('offers.length === 2 && hostPeer.connectionState === "connected"')
            assert page.evaluate('offers[1].codec === "H264" && offers[1].maxBitrateMbps === 3')
            # A decoder struggling with 1440p must not get a larger 4K retry.
            assert page.evaluate('offers[1].maxWidth === 1280 && offers[1].maxHeight === 720'), page.evaluate(
                '[offers[1].maxWidth, offers[1].maxHeight]')
            page.evaluate('document.querySelector("#qualityButton").click()')
            assert page.input_value('#qualitySize') == '720'
            assert page.evaluate("""() => {
              const saved = JSON.parse(localStorage.getItem('tailremote.display.one'));
              return saved.profile === 'mobile' && saved.codec === 'auto' &&
                saved.bitrate === 5 && saved.resolution === 1440;
            }""")
            page.reload()
            page.wait_for_function('document.querySelector("#screen").videoWidth > 0')
            assert page.evaluate('offers[0].maxWidth === 2560 && !offers[0].codec')
            page.evaluate('document.querySelector("#qualityButton").click()')
            before = page.evaluate('changes.length')
            page.select_option('#qualityProfile', 'smart')
            page.wait_for_function('i => changes.slice(i).some(c => c.maxBitrateMbps === 3)', arg=before)
            page.wait_for_function('changes.at(-1)?.maxBitrateMbps === 35')
            assert page.evaluate('offers.length === 1')
            page.select_option('#qualityProfile', 'mobile')
            page.wait_for_function('offers.length === 2 && hostPeer.connectionState === "connected"')
            assert page.evaluate('offers[1].maxWidth === 2560 && offers[1].fps === 30 && !offers[1].codec')
            page.reload()
            page.wait_for_function('document.querySelector("#screen").videoWidth > 0')
            page.evaluate('document.querySelector("#qualityButton").click()')
            page.select_option('#qualitySize', '720')
            page.wait_for_function('offers.length === 2 && hostPeer.connectionState === "connected"')
            page.reload()
            page.wait_for_function('document.querySelector("#screen").videoWidth > 0')
            assert page.evaluate('offers[0].maxWidth === 1280 && offers[0].maxHeight === 720')
            page.evaluate('document.querySelector("#qualityButton").click()')
            check_profile_menu(page, phone, 'custom')
            assert page.input_value('#qualitySize') == '720'
        assert not errors, errors
        print(expected, 'PASS: video, live controls, bounds, profile persistence, saver')
    except Exception:
        print(errors, page.locator('#connection').inner_text(), page.evaluate('offers.length'))
        raise
    finally:
        context.close()

if __name__ == '__main__':
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=CHROME, headless=True)
        for phone in (False, True):
            check(browser, phone)
        browser.close()
