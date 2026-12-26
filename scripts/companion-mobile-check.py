"""Opt-in smoke test against a temporary local bridge."""
import json, sys
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright

fixture=json.load(sys.stdin)
url=fixture['url']
assert urlsplit(url).hostname=='127.0.0.1'
origin='http://'+urlsplit(url).netloc
with sync_playwright() as pw:
    browser=pw.chromium.launch(channel='chrome',headless=True)
    page=browser.new_page(viewport={'width':390,'height':844},has_touch=True,is_mobile=True)
    page.set_default_timeout(5000)
    page.route('**/*',lambda route: route.continue_() if route.request.url.startswith(origin+'/') else route.abort())
    errors=[]
    page.on('pageerror',lambda e:errors.append(str(e)))
    page.goto(url)
    assert page.url==origin+'/hub'
    page.locator('a[href$="/pet"]').click()
    page.locator('#stage[role=button]').wait_for()
    page.locator('#tide-face').click()
    page.wait_for_url('**/interview/face')
    page.locator('#status.ok').wait_for()
    page.locator('a[href="/hub"]').first.click()
    page.locator('a[href$="/interview"]').click()
    page.locator('a[href="/hub"]').first.click()
    page.wait_for_url('**/hub')
    assert not errors,errors
    src=(Path(__file__).resolve().parents[1]/'client/qqbot-settings.js').read_text('utf-8')
    def part(start,end):
        a=src.index('function '+start+'(')
        return src[a:src.index('function '+end+'(',a)]
    page.route(origin+'/test-dock',lambda r:r.fulfill(content_type='text/html',body='<body></body>'))
    page.goto(origin+'/test-dock')
    page.add_script_tag(content='var companionWindows={};window.open=()=>null;'+part('showCompanionInside','bindPetCompanion'))
    for path,name in [('interview/face','qqbot-face'),('pet','qqbot-pet-page')]:
        page.evaluate("args=>openCompanionPage(...args)",['/api/qqbot-settings/'+path,name,''])
        frame=page.frame_locator('#qqs-companion-view iframe')
        if path=='pet':
            frame.locator('#tide-face').click(timeout=5000)
        frame.locator('#status.ok').wait_for(timeout=5000)
        frame.locator('a[href="/api/qqbot-settings/interview"]').click(timeout=5000)
        frame.locator('#app').wait_for(state='attached',timeout=5000)
        page.locator('#qqs-companion-view button').click()
        page.locator('#qqs-companion-view').wait_for(state='detached')
    assert len(page.context.pages)==1
    page.goto('about:blank')
    page.set_content('<div id="dk-companion-remote-box"></div>')
    page.evaluate("""(qr)=>{window.state={companionStatus:{enabled:true,running:true,modules:{pet:true,interview:true,live:false}}};
    window.panel=document;window.esc=String;
    window.apiPost=async (p,b)=>{window.chosen=b.kind;return {ok:true,qr,url:'#',label:'面对面',exp:Date.now()+60000,ttlMs:60000}}}""",fixture['qr'])
    js=part('companionRemoteHtml','gamesPanelHtml')+part('renderCompanionRemoteBox','companionRefreshStatus')+part('bindCompanionRemote','bindGamesCard')
    page.add_script_tag(content=js+';renderCompanionRemoteBox()')
    page.select_option('#dk-mobile-scene','face')
    page.click('#dk-companion-link')
    page.wait_for_function("window.chosen==='face' && document.querySelector('img')?.naturalWidth>0")
    assert not errors,errors
    browser.close()
    print('PASS mobile hub, Pet, face, interview and dock QR')
