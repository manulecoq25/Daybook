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
    except Exception as e:
        res.append(False); print('FAIL', name, '→', str(e).split('\n')[0][:200])
        for i, pg in enumerate(PAGES):
            try: pg.screenshot(path=f'/tmp/e2e-fail-{len(res)}-{i}.png')
            except Exception: pass
    finally:
        for pg in PAGES:
            try: pg.evaluate("document.querySelectorAll('dialog[open]').forEach(d=>d.close())")
            except Exception: pass

def until(page, js, ms=4000):
    page.wait_for_function(js, timeout=ms)
def has(page, text, ms=4000):
    until(page, f"() => document.querySelector('#main').innerText.includes({json.dumps(text)})", ms)

with sync_playwright() as pw:
    b = pw.chromium.launch(channel='chromium', args=['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'])  # full Chromium: honours notification permission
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
        ph.goto(BASE + '#notes'); ph.click('[data-act=nf][data-k=idea]'); has(ph, 'Audiobooks for Itanva', 6000)
    t('Notes: an idea written on the laptop shows on the phone', notes_sync)

    def no_overflow():
        for v in ['today', 'week', 'month', 'projects', 'notes', 'waiting', 'review']:
            ph.goto(BASE + '#' + v); ph.wait_for_timeout(120)
            w = ph.evaluate('document.documentElement.scrollWidth'); assert w <= 391, f'{v}: {w}px'
    t('Phone: no sideways scrolling on any view', no_overflow)

    # ---------------- team ----------------
    import datetime as _dt
    TODAY = (_dt.datetime.now(_dt.timezone.utc) + _dt.timedelta(hours=1)).strftime('%Y-%m-%d')
    mate_c = b.new_context(viewport={'width': 390, 'height': 844}, is_mobile=True, has_touch=True, timezone_id='Africa/Porto-Novo', permissions=['microphone'])
    mate = mate_c.new_page(); PAGES.append(mate); mate.on('pageerror', lambda e: errors.append(str(e)[:200]))
    lap_c.grant_permissions(['microphone'])
    link = {}

    def team_start():
        lap.goto(BASE + '#team'); lap.wait_for_selector('#tmf')
        lap.fill('#tm-name', 'Babi Life'); lap.fill('#tm-me', 'Charles'); lap.click('#tmf button[type=submit]')
        lap.wait_for_selector('#cv-in', timeout=6000); assert 'general' in lap.inner_text('.cvh')
        lap.click('.tml [data-act=invite]'); lap.wait_for_selector('#iv-l'); link['u'] = lap.input_value('#iv-l')
        assert '#join=' in link['u']; lap.keyboard.press('Escape')
    t('Team: owner starts a team and gets an invitation link', team_start)

    def team_join():
        mate.goto(link['u']); mate.wait_for_selector('#a-name', timeout=6000)
        until(mate, "() => document.querySelector('#main').innerText.includes('Join Babi Life')")
        mate.fill('#a-name', 'Ama'); mate.fill('#a-email', 'ama@example.com'); mate.fill('#a-pass', 'password123'); mate.click('#a-in')
        mate.wait_for_selector('.tml a.chr:has-text("general")', timeout=8000)
        lap.reload(); lap.wait_for_selector('.tml'); until(lap, "() => document.querySelector('.tml').innerText.includes('Ama')")
    t('Team: a teammate joins from the link on her phone', team_join)

    def team_chat():
        mate.click('.tml a.chr:has-text("general")'); mate.wait_for_selector('#cv-in')
        mate.fill('#cv-in', 'Bonjour l’équipe, on lance quand ?'); mate.click('#cvf button[type=submit]')
        has(lap, 'Bonjour l’équipe', 5000)
        lap.fill('#cv-in', 'Lundi. @Ama tu prépares le brief ?'); lap.press('#cv-in', 'Enter')
        has(mate, 'tu prépares le brief', 5000)
    t('Team: channel messages arrive live both ways', team_chat)

    def team_dm():
        lap.click('.tml button.chr:has-text("Ama")'); lap.wait_for_selector('#cv-in')
        until(lap, "() => document.querySelector('.cvh h2').innerText.includes('Ama')")
        lap.fill('#cv-in', 'Private: budget is 2M'); lap.press('#cv-in', 'Enter'); has(lap, 'budget is 2M')
        mate.goto(BASE + '#team'); mate.wait_for_selector('.tml')
        until(mate, "() => [...document.querySelectorAll('.tml a.chr.un')].some(a => a.innerText.includes('Charles'))", 6000)
        until(mate, "() => !!document.querySelector('nav [data-tab=team] .num')")
        mate.click('.tml a.chr:has-text("Charles")'); has(mate, 'budget is 2M')
    t('Team: direct message, with unread badges on the phone', team_dm)

    def team_voice():
        mate.click('[data-act=recStart]'); mate.wait_for_selector('.recbar'); mate.wait_for_timeout(1600)
        assert mate.inner_text('#rec-t').startswith('0:0')
        mate.click('[data-act=recSend]')
        lap.wait_for_selector('#cvm .voice audio', timeout=8000)
        dur = lap.inner_text('#cvm .voice .num'); assert dur.startswith('0:0'), dur
    t('Team: a voice note recorded on the phone plays on the laptop', team_voice)

    def team_file():
        lap.set_input_files('#cv-file', files=[{'name': 'launch-brief.txt', 'mimeType': 'text/plain', 'buffer': b'Launch on Monday'}])
        lap.wait_for_selector('.att'); lap.click('#cvf button[type=submit]')
        mate.wait_for_selector('#cvm .fchip:has-text("launch-brief.txt")', timeout=6000)
    t('Team: a document shared on the laptop shows on the phone', team_file)

    def team_task():
        msg = lap.locator('#cvm .msg', has=lap.locator('audio')).first
        msg.hover(); msg.locator('[data-act=msgMenu]').click()
        lap.click('#pop button:has-text("Make a team task")'); lap.wait_for_selector('#tk-t')
        lap.fill('#tk-t', 'Prepare the launch brief'); lap.select_option('#tk-who', label='Ama'); lap.fill('#tk-due', TODAY)
        lap.click('#tkd button[type=submit]'); has(lap, 'Prepare the launch brief')
        mate.goto(BASE + '#today'); has(mate, 'Prepare the launch brief', 6000); has(mate, 'from Charles')
    t('Team: a message becomes a task assigned to Ama; it lands in her Today', team_task)

    def team_doc():
        lap.goto(BASE + '#notes'); lap.click('.nq [data-act=newNote][data-k=note]')
        lap.fill('#nt-title', 'Launch plan'); lap.fill('#nt-body', 'Monday: press. Tuesday: radio.'); lap.wait_for_timeout(800)
        lap.click('#nt-more'); lap.click('#pop button:has-text("Send to a conversation")')
        lap.click('#pop button:has-text("Ama")'); lap.wait_for_timeout(400); lap.click('[data-act=ntClose]')
        mate.goto(BASE + '#team'); mate.click('.tml a.chr:has-text("Charles")')
        mate.wait_for_selector('#cvm .mdoc:has-text("Launch plan")', timeout=8000); mate.click('#cvm .mdoc')
        mate.wait_for_selector('#nt[open]'); assert 'radio' in mate.input_value('#nt-body')
        mate.fill('#nt-body', 'Monday: press. Tuesday: radio. Wednesday: TV.'); mate.wait_for_timeout(900); mate.click('[data-act=ntClose]')
        lap.goto(BASE + '#notes'); lap.click('[data-act=nf][data-k=team]')
        until(lap, "() => document.querySelector('#main').innerText.includes('Wednesday: TV')", 8000)
    t('Team: a note shared into a conversation opens and is edited on the teammate’s phone', team_doc)

    def team_project():
        lap.goto(BASE + '#projects'); lap.click('[data-act=newProj]'); lap.fill('#p-name', 'Launch'); lap.check('#p-team'); lap.click('#pdf button[type=submit]')
        mate.goto(BASE + '#projects'); has(mate, 'Launch', 6000)
        assert 'Team' in mate.inner_text('.plv')
        mate.click('.prow:has-text("Launch")'); mate.click('[data-act=projChat]')
        mate.wait_for_selector('#cv-in', timeout=6000); assert 'launch' in mate.inner_text('.cvh h2').lower()
    t('Team: a shared project shows for the teammate, with its own channel', team_project)

    def team_share_roadmap():
        lap.goto(BASE + '#projects'); lap.click('[data-act=newProj]'); lap.fill('#p-name', 'Festival'); lap.click('#pdf button[type=submit]')
        lap.click('.prow:has-text("Festival")'); lap.wait_for_selector('[data-act=cadNew]')
        lap.click('[data-act=cadNew]'); lap.fill('#cd-t', 'Festival stand-up'); lap.select_option('#cd-f', 'daily'); lap.fill('#cd-time', '23:30'); lap.click('#cdd button[type=submit]')
        lap.click('[data-act=mileNew]'); lap.fill('#ml-t', 'Venue booked'); lap.fill('#ml-d', TODAY); lap.click('#mld button[type=submit]'); lap.wait_for_timeout(300)
        lap.click('[data-act=editProj]'); lap.check('#p-team'); lap.click('#pdf button[type=submit]'); lap.wait_for_timeout(800)
        mate.goto(BASE + '#today'); has(mate, 'Festival stand-up', 8000)
        lap.click('[data-act=mileEdit]:has-text("Venue booked")'); lap.check('#ml-done'); lap.click('#mld button[type=submit]')
        mate.goto(BASE + '#team'); ch = '.tml a.chr[href^="#team/"]:has-text("festival")'
        mate.wait_for_selector(ch, timeout=8000); mate.click(ch)
        mate.wait_for_selector('#cvm .mroad', timeout=8000); assert 'Milestone reached in Festival: Venue booked' in mate.inner_text('#cvm')
        mate.click('#cvm [data-act=proj]'); has(mate, 'Venue booked', 6000); assert 'reached' in mate.inner_text('.road')
    t('Team: sharing a project brings its meetings to everyone; a reached milestone is posted in its channel', team_share_roadmap)

    def team_phone_layout():
        mate.goto(BASE + '#team'); mate.click('.tml a.chr[href^="#team/"]:has-text("general")'); mate.wait_for_selector('#cv-in')
        w = mate.evaluate('document.documentElement.scrollWidth'); assert w <= 391, w
        box = mate.locator('#cv-in').bounding_box(); assert box and box['y'] + box['height'] <= 844, box
        assert not mate.is_visible('nav'), mate.evaluate("[...document.querySelectorAll('nav')].filter(n=>n.offsetParent).map(n=>n.id+'|'+n.className+'|'+n.innerText.slice(0,60))")
    t('Team: on the phone the conversation fills the screen, message box in reach', team_phone_layout)

    def team_signin_other_device():
        c2 = b.new_context(viewport={'width': 1280, 'height': 860}, timezone_id='Africa/Porto-Novo')
        d2 = c2.new_page(); PAGES.append(d2); d2.on('pageerror', lambda e: errors.append(str(e)[:200]))
        d2.goto(BASE); d2.wait_for_selector('#auth-f')
        assert 'Forgot your password' in d2.inner_text('#main') and not d2.locator('#a-name').count()
        d2.fill('#a-email', 'ama@example.com'); d2.fill('#a-pass', 'password123'); d2.click('#a-in')
        d2.wait_for_function("()=>!document.body.classList.contains('signedout')", timeout=8000)
        d2.goto(BASE + '#team'); d2.wait_for_selector('.tml a.chr:has-text("general")', timeout=8000)
        has(d2, 'Prepare the launch brief') if False else None
        d2.goto(BASE + '#today'); has(d2, 'Prepare the launch brief', 6000)
        c2.close()
    t('Team: a teammate signs in on another device and finds her team and tasks', team_signin_other_device)

    def team_reset():
        lap.click('#gear'); lap.wait_for_selector('#s-team [data-act=resetLink]', timeout=6000)
        lap.click('#s-team [data-act=resetLink]'); lap.wait_for_selector('#rl-l'); u = lap.input_value('#rl-l'); lap.keyboard.press('Escape'); lap.keyboard.press('Escape')
        assert '#reset=' in u
        mate.goto(u); mate.wait_for_selector('#rs-p:not([disabled])', timeout=6000)
        until(mate, "() => document.querySelector('#main').innerText.includes('ama@example.com')")
        mate.fill('#rs-p', 'fresh password 7'); mate.click('#rs-f button[type=submit]')
        mate.wait_for_function("()=>!document.body.classList.contains('signedout')&&location.hash==='#today'", timeout=8000)
        has(mate, 'Prepare the launch brief', 6000)
        mate.goto(u); mate.wait_for_selector('#rs-x', timeout=6000)  # a used link doesn't work twice
        mate.click('[data-act=rsDone]'); mate.wait_for_timeout(800)
    t('Team: the owner makes a reset link; the teammate sets a new password on her phone', team_reset)

    def two_teams():
        lap.goto(BASE + '#team'); lap.wait_for_selector('.tml [data-act=teamPick]', timeout=8000)
        lap.click('.tml [data-act=teamPick]'); lap.click('#pop button:has-text("New team")')
        lap.fill('#nt-n', 'Itanva'); lap.click('#ntd button[type=submit]')
        until(lap, "() => document.querySelector('.tml .tsw b') && document.querySelector('.tml .tsw b').textContent === 'Itanva'", 8000)
        lap.wait_for_selector('#cv-in', timeout=8000)
        lap.click('.tml [data-act=invite]'); lap.wait_for_selector('#iv-l'); u = lap.input_value('#iv-l'); lap.keyboard.press('Escape')
        mate.goto(u); mate.wait_for_selector('.tml [data-act=joinTeam]', timeout=8000)
        assert 'Itanva' in mate.inner_text('.tml .banner'); mate.click('.tml [data-act=joinTeam]')
        until(mate, "() => document.querySelector('.tml .tsw b') && document.querySelector('.tml .tsw b').textContent === 'Itanva'", 8000)
        mate.click('.tml [data-act=teamPick]'); assert 'Babi Life' in mate.inner_text('#pop') and 'Itanva' in mate.inner_text('#pop')
        mate.click('#pop button:has-text("Babi Life")'); until(mate, "() => document.querySelector('.tml .tsw b').textContent === 'Babi Life'", 6000)
        lap.fill('#cv-in', 'Itanva kickoff tomorrow, @Ama can you scan the first 100 books?'); lap.press('#cv-in', 'Enter'); has(lap, 'scan the first 100 books')
        until(mate, "() => !!document.querySelector('.tml .tsw .num')", 8000)  # unread in the other team shows on the switcher
        msg = lap.locator('#cvm .msg', has_text='scan the first 100 books').first; msg.hover(); msg.locator('[data-act=msgMenu]').click()
        lap.click('#pop button:has-text("Make a team task")'); lap.fill('#tk-t', 'Scan the first 100 books'); lap.select_option('#tk-who', label='Ama'); lap.fill('#tk-due', TODAY)
        lap.click('#tkd button[type=submit]')
        mate.goto(BASE + '#today'); has(mate, 'Scan the first 100 books', 8000); has(mate, 'Prepare the launch brief')  # both teams in one Today
        mate.goto(BASE + '#team'); mate.click('.tml [data-act=teamPick]'); mate.click('#pop button:has-text("Itanva")')
        mate.click('.tml a.chr[href^="#team/"]:has-text("general")'); has(mate, 'scan the first 100 books', 6000)
        assert 'launch brief' not in mate.inner_text('#cvm')  # Babi Life talk stays in Babi Life
        lap.click('.tml [data-act=teamPick]'); lap.click('#pop button:has-text("Babi Life")')
        until(lap, "() => document.querySelector('.tml .tsw b').textContent === 'Babi Life'", 6000)
    t('Teams: a second team; the teammate joins it too, switches, sees unread, and gets its tasks in the same Today', two_teams)

    def comments():
        mate.goto(BASE + '#today'); row = mate.locator('li.t:has-text("Scan the first 100 books")').first; row.wait_for(timeout=8000)
        tid = row.get_attribute('data-id'); row.locator('.tb').click(); mate.wait_for_selector('#ed[open] .cm-in', timeout=6000)
        until(mate, "() => (document.querySelector('#e-cm .cml')||{}).innerText.includes('No comments yet')", 8000)
        mate.fill('#ed .cm-in', 'No scanner yet, @Charles can you order one?'); mate.check('#ed .cm-blk'); mate.click('#ed .cm-send')
        try: until(mate, "() => document.querySelector('#ed .cml').innerText.includes('No scanner yet')", 8000)
        except Exception: raise AssertionError('mate post: ' + mate.evaluate("document.querySelector('#e-cm').innerText.slice(0,300)"))
        assert 'Blocked' in mate.inner_text('#ed .cm-st')
        team = lap.evaluate("fetch('api/teams').then(r=>r.json()).then(r=>r.teams.find(t=>t.name==='Itanva').id)")
        lap.goto(BASE + f'#c/{team}/task:{tid}'); lap.wait_for_selector('#ed[open] .cm-in', timeout=10000)
        until(lap, "() => document.querySelector('#ed .cml').innerText.includes('No scanner yet')", 6000)
        assert 'Roadblock' in lap.inner_text('#ed .cml')
        lap.fill('#ed .cm-in', 'Ordered, arrives Thursday'); lap.click('#ed .cm-clear')
        until(mate, "() => document.querySelector('#ed .cml').innerText.includes('Ordered, arrives Thursday')", 8000)  # live on the other device
        assert 'Resolved' in mate.inner_text('#ed .cml') and 'Blocked' not in mate.inner_text('#ed .cm-st')
        lap.keyboard.press('Escape'); mate.keyboard.press('Escape')
        until(mate, "() => { const r=[...document.querySelectorAll('li.t')].find(l=>l.innerText.includes('Scan the first 100 books')); return r && /\\b2\\b/.test(r.innerText) }", 6000)
    t('Comments: a roadblock on a team task reaches the owner by link; resolving it shows live for the assignee', comments)

    def sign_out():
        lap.click('#gear'); lap.click('#s-out'); lap.wait_for_selector('#auth-f', timeout=6000)
        lap.reload(); lap.wait_for_selector('#auth-f')
    t('Sign out returns to the sign-in screen and stays signed out', sign_out)

    t('No script errors on either device', lambda: (_ for _ in ()).throw(AssertionError(errors[:3])) if errors else None)
    b.close()
print(f'\n{sum(res)}/{len(res)} end-to-end checks passed')
sys.exit(0 if all(res) else 1)
