"""Offline UI regression. python -B scripts/selftest-interview-studio.py [--screens]"""
import sys
import subprocess
from pathlib import Path
from urllib.parse import urlsplit, parse_qs
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1]
studio = root / 'dshqqbot/.qqbot-extensions/interview'
media = (root / 'pet-gate/media').resolve()
base = '/api/qqbot-settings/interview'
if (studio/'render-page.mjs').exists():
    html = subprocess.check_output(['node','--input-type=module','-e',
        "import {renderInterviewPage} from './render-page.mjs';process.stdout.write(renderInterviewPage('page.html'))"],
        cwd=studio).decode()
else:
    html = (studio/'page.html').read_text(encoding='utf8')
modes = ['teacher','algo','quiz','snnu','mof','cert','dev']

def run(browser, name, width, height):
    p = browser.new_page(viewport=dict(width=width,height=height),service_workers='block',reduced_motion='reduce')
    p.set_default_timeout(4500)
    errors, calls = [], []
    p.on('pageerror',lambda err:errors.append(str(err)))
    def respond(route):
        req = route.request
        url = urlsplit(req.url)
        if url.hostname != 'fixture.invalid':
            errors.append('unexpected host')
            return route.abort()
        if url.path == base:
            return route.fulfill(content_type='text/html; charset=utf-8',body=html)
        if url.path.endswith('/pet-media'):
            if name=='offline': return route.fulfill(status=404,body='')
            q = parse_qs(url.query)
            path = (media/q['form'][0]/(q['name'][0]+'.webm')).resolve()
            if path.is_relative_to(media) and path.is_file():
                return route.fulfill(path=path,content_type='video/webm')
            return route.fulfill(status=404,body='')
        action = url.path.removeprefix(base+'/')
        calls.append((action,req.post_data_json if req.post_data else {}))
        resp = dict(ok=False)
        if action == 'status':
            resp = dict(ok=True,modes=[dict(id=m,questions=5+i) for i,m in enumerate(modes)],privacy={})
        if action == 'models':
            resp = dict(ok=True,serverUp=True,models=[dict(name='fixtureA'),dict(name='fixtureB')])
        if action in ('start','proceed'):
            resp = dict(ok=True,stage='opening' if action=='start' else 'asking',sid='ab'*16,
                        say='请用一个例子，介绍你解决问题的过程。',mode={'id':'teacher'},ttsEnabled=False)
            if action=='proceed':
                resp['answerTurn']='test-turn'
                resp['question']=dict(index=1,total=5,text=resp['say'],qid='demo')
        if action=='answer':
            rows=[dict(question=q,reference='要点'+q,correct=q=='三') for q in '一二三']
            resp=dict(ok=True,stage='review',review=dict(scored=False,total=3,correct=1,results=rows,questions=rows))
        return route.fulfill(json=resp)
    def snap(label):
        if '--screens' in sys.argv:
            out=root/'docs/_rev'
            out.mkdir(exist_ok=True)
            p.screenshot(path=out/f'v11-{label}.png',animations='disabled')
    p.route('**/*',respond)
    p.add_init_script("""window.traces=[];window.confirm=()=>true;
    Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async c=>{
      traces.push(c);
      return new Promise(resolve=>{window.finishCamera=()=>resolve({
        getTracks:()=>[{stop(){window.stopped=true}}]
      })});
    }}});
    localStorage.setItem('qqbot.interview.prefs',JSON.stringify({speak:false,voice:false,cam:true}));""")
    p.goto('https://fixture.invalid'+base)
    p.locator('#btnConsole').click(timeout=2500)
    assert p.locator('#consolePanel').is_visible()
    p.locator('#modelSel').select_option(label='fixtureB')
    p.locator('#tgCam').click()
    p.keyboard.press('Escape')
    assert not p.locator('#consolePanel').is_visible()
    p.locator('#vinNone').check()
    if name!='offline':
        p.locator('#previewForm').select_option('classic')
        p.locator('#previewForm').select_option('muu')
    p.locator('#previewMood').select_option('鼓励')
    if name=='offline':
        p.wait_for_selector('.no-portrait .studio-placeholder',state='visible')
    else:
        p.wait_for_function("vidIdle.readyState>=2 && vidIdle.src.includes('form=muu')")
    p.locator('[data-mode="algo"]').click()
    assert ('小蓝' if name=='offline' else '大肥鱼') in p.locator('#startTitle').inner_text()
    p.locator('[data-mode="teacher"]').click()
    if name=='phone':
        p.locator('#previewSkin').select_option('night')
        assert not p.locator('body.skin-earth').count()
    assert p.evaluate("document.querySelector('#startOverlay').scrollWidth<=innerWidth")
    assert not p.evaluate('traces.length') and not any(k=='start' for k,v in calls)
    p.locator('.startCard').first.evaluate('e=>e.scrollTop=0')
    p.wait_for_timeout(320)
    snap(name)
    if name=='x21':
        p.evaluate("""() => {
          window.streams=[];
          navigator.mediaDevices.getUserMedia=async c=>{
            const canvas=document.createElement('canvas');
            const stream=canvas.captureStream(10);
            canvas.getContext('2d').fillRect(0,0,80,80);
            streams.push({c,stream,canvas});
            return stream;
          };
        }""")
        p.locator('#checkDevice summary').click()
        for idx, (btn, facing) in enumerate([('Front','user'),('Rear','environment')]):
            p.locator('#check'+btn).click()
            p.wait_for_function(f"streams.length=={idx+1} && checkVideo.srcObject===streams[{idx}].stream")
            assert p.evaluate(f"streams[{idx}].c.video.facingMode.exact") == facing
            assert p.evaluate(f"streams[{idx}].c.audio===false")
        p.locator('#checkStop').click()
        assert p.evaluate("!checkVideo.srcObject && streams.every(s=>s.stream.getTracks()[0].readyState==='ended')")
        assert not any(k=='frame' or k.startswith('media/') for k,v in calls)
    p.locator('#btnStart').click()
    p.wait_for_selector('#startOverlay',state='hidden')
    assert [v.get('model') for k,v in calls if k=='start']==['fixtureB'], calls
    assert not p.evaluate('traces.length'), 'explicit no camera must win'
    assert p.locator('#lampMoodText').text_content()=='鼓励'
    assert not p.locator('#answerRow').is_visible()
    p.locator('#btnNext').click()
    p.locator('#answerInput').wait_for(state='visible')
    assert not p.locator('#btnMic').is_visible()
    p.wait_for_timeout(380)
    assert 'undefined' not in p.locator('#qchip').inner_text()
    assert p.evaluate("caption.getBoundingClientRect().bottom <= lamps.getBoundingClientRect().top")
    if name=='desktop': snap('call')
    if name=='x21':
        p.locator('#answerInput').fill('样例')
        p.locator('#btnSend').click()
        p.locator('#drillReveal').wait_for()
        assert [v.get('answerTurn') for k,v in calls if k=='answer']==['test-turn']
        for q,action in [('一','Again'),('二','Pass'),('一','Pass')]:
            assert p.locator('#drillQuestion').text_content()==q
            assert p.locator('#drillReference').is_hidden()
            p.locator('#drillReveal').click()
            assert p.locator('#drillReference').inner_text()=='要点'+q
            p.locator('#drill'+action).click()
        assert '已掌握 2 题' in p.locator('#drillTitle').inner_text()
        assert not errors, errors
        print('PASS x21 360x676 / reply / retry / mastery')
        p.close()
        return
    p.locator('#btnConsole').click()
    assert p.locator('#consolePanel').is_visible()
    p.locator('#tgCam').click()
    p.keyboard.press('Escape')
    p.locator('#btnHangup').click()
    p.wait_for_function("document.querySelector('#toast').textContent.includes('未确认结束')")
    p.evaluate('finishCamera()')
    p.wait_for_function('window.stopped===true')
    assert p.locator('#endOverlay').is_hidden()
    assert p.evaluate("!!sessionStorage.getItem('qqbot.interview.sid')")
    assert not errors, errors
    print('PASS',name,width,height,'settings / avatar / mood / model / camera / start')
    p.close()

with sync_playwright() as pw:
    exe=next((Path.home()/'AppData/Local/ms-playwright').glob('chromium_headless_shell-*/**/*shell.exe'),None)
    chrome=Path('C:/Program Files/Google/Chrome/Application/chrome.exe')
    if not exe and chrome.exists(): exe=chrome
    browser=pw.chromium.launch(executable_path=str(exe) if exe else None)
    run(browser,'x21',360,676)
    for case in [('desktop',1366,850),('phone',390,844),('compact',900,580),('offline',1120,760)]:
        run(browser,*case)
    browser.close()
