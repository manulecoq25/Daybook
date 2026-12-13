"""End-to-end: the real server and database, a laptop browser and an iPhone-sized browser.
Run the server first (see README), then: python3 tests/e2e.py http://127.0.0.1:8780"""
import json, sys, tempfile, os
from playwright.sync_api import sync_playwright

BASE = sys.argv[1] if len(sys.argv) > 1 else 'http://127.0.0.1:8780'
EMAIL, PW = 'charles@example.com', 'correct horse 1'
IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1'
res = []
PAGES = []
def t(name, fn):
    try: fn(); res.append(True); print('ok  ', name)
    except Exception as e: res.append(False); print('FAIL', name, '→', str(e).split('\n')[0][:200])
    finally:
        for pg in PAGES:
            try: pg.evaluate("document.querySelectorAll('dialog[open]').forEach(d=>d.close())")
            except Exception: pass

def until(page, js, ms=4000):
    page.wait_for_function(js, timeout=ms)
def has(page, text, ms=4000):
    until(page, f"() => document.querySelector('#main').innerText.includes({json.dumps(text)})", ms)

with sync_playwright() as pw:
    b = pw.chromium.launch(channel='chromium')  # full Chromium: honours notification permission
    lap_c = b.new_context(viewport={'width': 1280, 'height': 860}, timezone_id='Africa/Porto-Novo')
    ph_c = b.new_context(viewport={'width': 390, 'height': 844}, is_mobile=True, has_touch=True, timezone_id='Africa/Porto-Novo')
    lap, ph = lap_c.new_page(), ph_c.new_page()
    PAGES += [lap, ph]
    errors = []
    for p in (lap, ph): p.on('pageerror', lambda e: errors.append(str(e)[:200]))

    def first_account():
        lap.goto(BASE); lap.wait_for_selector('#auth-f')
        assert 'Create your daybook account' in lap.inner_text('#main')
        lap.fill('#a-email', EMAIL); lap.fill('#a-pass', PW); lap.click('#a-in')
        until(lap, "() => document.querySelector('#sync').innerText === 'Synced'", 6000)
    t('Laptop: first visit creates the owner account and opens the app', first_account)

    def add_on_laptop():
        lap.fill('#qa', 'Call Moja about the API #moja @15:00'); lap.press('#qa', 'Enter')
        has(lap, 'Call Moja about the API')
        until(lap, "() => document.querySelector('#sync').innerText === 'Synced'")
    t('Laptop: add a task, it saves to the server', add_on_laptop)

    def phone_login():
        ph.goto(BASE); ph.wait_for_selector('#auth-f')
        assert 'Sign in to your daybook' in ph.inner_text('#main')
        ph.fill('#a-email', EMAIL); ph.fill('#a-pass', 'wrong password'); ph.click('#a-in')
        until(ph, "() => document.querySelector('#a-msg').innerText.includes('don’t match')")
        ph.fill('#a-pass', PW); ph.click('#a-in')
        has(ph, 'Call Moja about the API', 6000)
    t('Phone: wrong password explained, right one shows the laptop’s task', phone_login)

    def live_to_phone():
        lap.fill('#qa', 'Live from laptop'); lap.press('#qa', 'Enter')
        has(ph, 'Live from laptop', 4000)
    t('Live: task added on laptop appears on phone without reloading', live_to_phone)

    def done_on_phone():
        ph.click('li:has-text("Live from laptop") [data-act=done]')
        until(lap, "() => __daybook.state().T.some(t => t.title === 'Live from laptop' && t.status === 'done')", 5000)
    t('Live: ticked on phone shows done on laptop', done_on_phone)

    def offline_queue():
        ph_c.set_offline(True); ph.wait_for_timeout(200)
        ph.click('#fab'); ph.fill('#qa', 'Written with no signal'); ph.press('#qa', 'Enter'); ph.press('#qa', 'Escape')
        until(ph, "() => /Offline, 1 change/.test(document.querySelector('#sync').innerText)")
        ph_c.set_offline(False)
        has(lap, 'Written with no signal', 8000)
        until(ph, "() => document.querySelector('#sync').innerText === 'Synced'", 6000)
    t('Offline: change made with no signal waits, then syncs when back', offline_queue)

    def offline_open():
        ph.wait_for_timeout(800)  # let the service worker finish caching
        ph_c.set_offline(True)
        ph.reload(); has(ph, 'Written with no signal', 6000)
        ph_c.set_offline(False)
    t('Offline: the app opens with your tasks and no connection', offline_open)

    def import_backup():
        data = {'app': 'daybook', 'version': 1, 'tasks': [{'id': 'imp-1', 'title': 'Imported from Claude', 'status': 'open', 'due': '', 'proj': 'p-x'}],
                'projects': [{'id': 'p-x', 'name': 'Vision 2030', 'color': '#6a4c93'}], 'meta': []}
        f = os.path.join(tempfile.mkdtemp(), 'backup.json'); open(f, 'w').write(json.dumps(data))
        lap.click('#gear'); lap.set_input_files('#s-imp', f); lap.wait_for_timeout(300); lap.click('#s-x')
        lap.goto(BASE + '#projects'); has(lap, 'Vision 2030')
        until(ph, "() => __daybook.state().T.some(t => t.title === 'Imported from Claude')", 6000)
    t('Backup: importing a file brings tasks and projects to every device', import_backup)

    def push_offer():
        lap.click('#gear'); until(lap, "() => document.querySelector('#s-desk').innerText.includes('Turn on notifications')")
        assert lap.locator('[data-act=pushOn]').count() == 1
        assert 'Signed in as charles@example.com' in lap.inner_text('#s-acct')
        lap.click('#s-x')
    t('Notifications: laptop is offered “Turn on notifications”', push_offer)

    def iphone_guidance():
        c = b.new_context(viewport={'width': 390, 'height': 844}, is_mobile=True, has_touch=True, user_agent=IPHONE_UA)
        c.add_init_script("delete window.PushManager")  # Safari outside the Home Screen has no push
        p = c.new_page(); p.goto(BASE); p.fill('#a-email', EMAIL); p.fill('#a-pass', PW); p.click('#a-in')
        has(p, 'Call Moja', 6000); p.click('#gear')
        until(p, "() => document.querySelector('#s-desk').innerText.includes('Add to Home Screen')")
        c.close()
    t('Notifications: iPhone in Safari is told to Add to Home Screen first', iphone_guidance)

    def notes_sync():
        lap.goto(BASE + '#notes'); lap.click('.nq [data-act=newNote][data-k=idea]')
        lap.fill('#nt-title', 'Audiobooks for Itanva'); lap.fill('#nt-body', 'Synced text and audio'); lap.wait_for_timeout(900); lap.click('[data-act=ntClose]')
        ph.goto(BASE + '#notes'); has(ph, 'Audiobooks for Itanva', 6000)
    t('Notes: an idea written on the laptop shows on the phone', notes_sync)

    def no_overflow():
        for v in ['today', 'week', 'month', 'projects', 'notes', 'waiting', 'review']:
            ph.goto(BASE + '#' + v); ph.wait_for_timeout(120)
            w = ph.evaluate('document.documentElement.scrollWidth'); assert w <= 391, f'{v}: {w}px'
    t('Phone: no sideways scrolling on any view', no_overflow)

    def sign_out():
        lap.click('#gear'); lap.click('#s-out'); lap.wait_for_selector('#auth-f', timeout=6000)
        lap.reload(); lap.wait_for_selector('#auth-f')
    t('Sign out returns to the sign-in screen and stays signed out', sign_out)

    t('No script errors on either device', lambda: (_ for _ in ()).throw(AssertionError(errors[:3])) if errors else None)
    b.close()
print(f'\n{sum(res)}/{len(res)} end-to-end checks passed')
sys.exit(0 if all(res) else 1)
