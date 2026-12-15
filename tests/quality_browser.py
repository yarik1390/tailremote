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
  const canvas = document.createElement('canvas');
  canvas.width=640; canvas.height=360;
  const ctx=canvas.getContext('2d');
  window.draw=setInterval(()=>{
    ctx.fillStyle='#153352';ctx.fillRect(0,0,640,360);
    ctx.fillStyle='white';ctx.fillRect((performance.now()/4)%600,100,24,24);
  },33);
  await peer.setRemoteDescription({type:'offer',sdp:body.sdp});
  peer.addTrack(canvas.captureStream(30).getVideoTracks()[0]);
  await peer.setLocalDescription(await peer.createAnswer());
  if (peer.iceGatheringState !== 'complete') await new Promise(resolve=>{
    peer.onicegatheringstatechange=()=>{if(peer.iceGatheringState==='complete')resolve()};
    setTimeout(resolve,2000);
  });
  return json({sessionID:'local-'+offers.length,sdp:peer.localDescription.sdp});
};
"""

def check(browser, phone):
    viewport = dict(width=390, height=844) if phone else dict(width=1440, height=900)
    context = browser.new_context(viewport=viewport, screen=viewport, has_touch=phone,
                                  is_mobile=phone, device_scale_factor=2)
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
        assert start['maxBitrateMbps'] == (5 if phone else 3), start.keys()
        assert start['maxWidth'] == (1280 if phone else 2560)
        page.evaluate('document.querySelector("#qualityButton").click()')
        assert page.input_value('#qualityProfile') == expected
        assert page.locator('#qualityCap option').last.get_attribute('value') == '100'
        assert page.evaluate('panelContent.scrollWidth <= panelContent.clientWidth + 1')
        if not phone:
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
        assert page.input_value('#qualityProfile') == 'custom'
        assert page.evaluate('offers.length') == 1
        page.select_option('#qualityProfile','office')
        page.wait_for_function('offers.length === 2 && hostPeer.connectionState === "connected"')
        assert page.evaluate('offers[1].maxWidth === 1920 && offers[1].maxBitrateMbps === 16')
        page.reload()
        page.wait_for_function('document.querySelector("#screen").videoWidth > 0')
        assert page.evaluate('offers[0].maxBitrateMbps') == 16
        page.evaluate('document.querySelector("#qualityButton").click()')
        if not phone:
            page.evaluate("window.impaired = true")
            page.wait_for_function('changes.some(c => c.maxBitrateMbps === 3 && c.fps === 60)')
            page.wait_for_function('changes.some(c => c.maxBitrateMbps === 2 && c.fps === 30)')
            assert page.evaluate('changes.every(c => c.captureScale === 100)')
            page.wait_for_function('changes.some(c => c.captureScale === 75)', timeout=14000)
            assert '75% size' in page.inner_text('#qualityReport')
            page.evaluate('window.impaired = false')
            page.select_option('#qualityAdapt','off')
            page.wait_for_function('changes.at(-1)?.captureScale === 100')
            assert page.evaluate('changes.at(-1).maxBitrateMbps === 16')
        else:
            page.evaluate("window.refused = window.impaired = true")
            page.wait_for_function("document.querySelector('#qualityReport').textContent.includes('Adaptation paused')")
            page.wait_for_timeout(2300)
            assert page.evaluate('attempts.length===1 && offers.length===1')
            page.evaluate("window.refused = window.impaired = false")
        page.select_option('#qualityProfile','saver')
        page.wait_for_function('offers.length === 2 && hostPeer.connectionState === "connected"')
        assert page.evaluate('offers[1].maxBitrateMbps === 3 && offers[1].fps === 30')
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
