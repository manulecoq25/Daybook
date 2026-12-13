"""Daybook functional test suite with weighted scoring.
Runs the real page with a fake sync database (shared between tabs like two devices),
a fake desktop app (records notifications, badge, menu-bar, shortcut) and a fake Claude.
Time is pinned with Playwright's clock so reminders can be tested exactly."""
import json, sys, time, traceback, datetime as dt
from playwright.sync_api import sync_playwright

import os
URL = os.environ.get('UI_URL', 'http://127.0.0.1:8765/index.html')  # serve public/ with: python3 -m http.server 8765 -d public
TZ = 'Africa/Porto-Novo'
MON = '2026-12-14'  # a Monday

FAKE = r"""
(()=>{
const K='__fakedb';
const rd=()=>{try{return JSON.parse(localStorage.getItem(K)||'{}')}catch(e){return {}}};
const wr=s=>localStorage.setItem(K,JSON.stringify(s));
const subs={};
const snap=c=>{const s=rd()[c]||{};return{docs:Object.values(s).map(x=>({id:x.id,data:()=>JSON.parse(JSON.stringify(x))}))}};
const emit=c=>(subs[c]||[]).forEach(cb=>setTimeout(()=>cb(snap(c)),0));
addEventListener('storage',e=>{if(e.key===K)Object.keys(subs).forEach(emit)});
const db={collection:c=>({onSnapshot:(cb)=>{(subs[c]=subs[c]||[]).push(cb);setTimeout(()=>cb(snap(c)),5);return()=>{}}}),
 doc:p=>{const[c,id]=p.split('/');return{set:async o=>{const s=rd();s[c]=s[c]||{};s[c][id]=JSON.parse(JSON.stringify(o));wr(s);emit(c)},delete:async()=>{const s=rd();if(s[c])delete s[c][id];wr(s);emit(c)}}}};
window.__calls={notify:[],badge:[],tray:[],shortcut:[]};
const perm={notifications:'granted','menu-bar':'granted',shortcuts:'granted',overlay:'unavailable','full-access':'unavailable'};
const desk={install:{state:async()=>'installed'},permissions:{state:async()=>perm,request:async()=>perm,manage:async()=>{}},
 window:{show:async()=>{},hide:async()=>{}},app:{dock:{setIcon:async()=>({written:true}),setBadge:async t=>{__calls.badge.push(t);return true}}},
 notification:{show:async o=>{__calls.notify.push(o.body)}},tray:{set:async o=>{__calls.tray.push({title:o.title,n:(o.menu||[]).length});return true},remove:async()=>{}},
 globalShortcut:{register:async a=>{__calls.shortcut.push(a);return true},unregister:async()=>{},unregisterAll:async()=>{}}};
const sample=async()=>({text:''});
sample.json=async()=>([{title:'Send revised contract to Moja',project:'Moja',pri:2,due:'2026-12-16',time:'10:00',rec:null,wait:''},{title:'Chase BetPawa signature',project:'',pri:1,due:'',time:'',rec:null,wait:'BetPawa'}]);
window.__srLang=null;
window.SpeechRecognition=window.webkitSpeechRecognition=class{constructor(){this.lang='';}start(){window.__srLang=this.lang;setTimeout(()=>{const r=[{0:{transcript:'bonjour à tous'},isFinal:true,length:1}];this.onresult&&this.onresult({resultIndex:0,results:r});setTimeout(()=>this.onend&&this.onend(),30)},50)}stop(){this.onend&&this.onend()}};
window.claude={use:async n=>n==='db'?db:n==='desktop'?(window.__NODESK?null:desk):n==='sample'?sample:null};
})();
"""

def T(id, title, **k):
    d = {'id': id, 'title': title, 'proj': '', 'pri': 0, 'due': '', 'time': '', 'rem': '', 'rec': None, 'wait': '', 'waitSince': '', 'notes': '', 'status': 'open', 'created': 1}
    d.update(k); return d

BASE_P = {'p-moja': {'id': 'p-moja', 'name': 'Moja', 'color': '#00798c'}, 'p-bp': {'id': 'p-bp', 'name': 'BetPawa', 'color': '#2f8f5b', 'stage': 'sign'}}

AI_FAKE = {
    'dump': {'tasks': [{'title': 'Send revised contract to Moja', 'project': 'Moja', 'pri': 2, 'due': '2026-12-16', 'time': '10:00', 'wait': ''},
                       {'title': 'Chase BetPawa signature', 'project': '', 'pri': 1, 'due': '', 'time': '', 'wait': 'BetPawa'}]},
    'clean': {'text': 'Bonjour à tous. Voici le plan pour la semaine.'},
    'extract': {'summary': 'Point sur Moja et le contrat.', 'tasks': [{'title': 'Appeler Moja', 'project': 'Moja', 'pri': 1, 'due': '2026-12-16', 'time': '', 'wait': ''}]},
    'plan': {'name': 'Audio Itanva', 'summary': 'Livres audio pour Itanva.', 'mile': 'Prototype', 'mdate': '2027-01-10',
             'tasks': [{'title': 'Write the one-page spec', 'project': '', 'pri': 0, 'due': '2026-12-15', 'time': '', 'wait': ''},
                       {'title': 'Find a narrator', 'project': '', 'pri': 0, 'due': '', 'time': '', 'wait': ''}]},
    'coach': {'status': 'Moving, but the contract is stuck.', 'risks': ['BetPawa is slow to sign'],
              'tasks': [{'title': 'Kick-off call with Moja', 'project': '', 'pri': 0, 'due': '2026-12-17', 'time': '10:00', 'wait': '', 'meet': True},
                        {'title': 'Send the meeting recap', 'project': '', 'pri': 0, 'due': '2026-12-17', 'time': '', 'wait': ''}]},
    'assist': {'reply': 'Two changes for this week.', 'actions': [
        {'op': 'add', 'id': '', 'title': 'Meeting: launch with Moja', 'due': '2026-12-17', 'time': '15:00', 'project': 'Moja', 'who': '', 'meet': True, 'pri': 0},
        {'op': 'move', 'id': 'nd', 'title': 'Draft the brief', 'due': '2026-12-15', 'time': '09:00', 'project': '', 'who': '', 'meet': False, 'pri': 0},
        {'op': 'done', 'id': 'old', 'title': 'Old thing', 'due': '', 'time': '', 'project': '', 'who': '', 'meet': False, 'pri': 0}]},
    'roadmap': {'summary': 'Three steps to launch.', 'milestones': [
        {'key': 'm1', 'title': 'Spec signed off', 'date': '2026-12-23', 'desc': 'Everyone agrees'},
        {'key': 'm2', 'title': 'Beta with 20 testers', 'date': '2027-01-20', 'desc': ''}],
        'cadence': [{'title': 'Weekly sync', 'freq': 'weekly', 'dow': 1, 'dom': 1, 'time': '09:00', 'dur': 30, 'agenda': 'Wins, blockers'}],
        'tasks': [{'title': 'Write the spec', 'milestone': 'm1', 'due': '2026-12-16', 'pri': 1, 'who': ''},
                  {'title': 'Recruit testers', 'milestone': 'm2', 'due': '', 'pri': 0, 'who': ''}]},
    'ask': {'answer': 'You noted an audiobook idea for Itanva.', 'notes': ['a']},
}

class Ctx:
    def __init__(s, pw):
        s.b = pw.chromium.launch()
        s.errors = []
        s.ai_calls = []
        s.ai_on = True
    def ctx(s, **kw):
        c = s.b.new_context(timezone_id=TZ, viewport=kw.pop('viewport', {'width': 1280, 'height': 900}), **kw)
        c.add_init_script(FAKE)
        def ai(route):
            r = route.request
            if r.url.endswith('/api/ai/status'):
                return route.fulfill(status=200, content_type='application/json', body=json.dumps({'enabled': s.ai_on}))
            b = r.post_data_json or {}
            s.ai_calls.append(b)
            route.fulfill(status=200, content_type='application/json', body=json.dumps(AI_FAKE.get(b.get('action'), {})))
        c.route('**/api/ai**', ai)
        return c
    def page(s, c, at, tasks=None, projects=None, meta=None, fresh=True):
        p = c.new_page()
        p.on('pageerror', lambda e: s.errors.append(str(e)[:200]))
        p.on('console', lambda m: m.type == 'error' and 'fonts.g' not in (m.location.get('url') or '') and 'ERR_' not in m.text and s.errors.append(m.text[:200]))
        p.clock.set_fixed_time(dt.datetime.fromisoformat(at))
        if fresh:
            p.goto(URL + '#today')
            p.evaluate("s=>{localStorage.clear();localStorage.setItem('__fakedb',JSON.stringify(s))}", {'tasks': tasks or {}, 'projects': projects if projects is not None else BASE_P, 'meta': meta or {'settings': {'id': 'settings', 'defRem': '15', 'morning': '08:00', 'digest': 'off', 'sound': 0}}})
        p.goto(URL + '#today'); p.reload()
        p.wait_for_function("()=>window.__daybook&&__daybook.state().mode==='db'", timeout=5000)
        return p

def st(p): return p.evaluate('__daybook.state()')
def task(p, id): return next((t for t in st(p)['T'] if t['id'] == id), None)
def at(p, iso):
    p.clock.set_fixed_time(dt.datetime.fromisoformat(iso)); p.evaluate('__daybook.tick()'); p.wait_for_timeout(50)

TESTS = []
def test(cat, name):
    def deco(fn): TESTS.append((cat, name, fn)); return fn
    return deco

# ---------------- Capture ----------------
@test('Capture', 'Parser understands 12 typical phrases')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00')
    cases = [
        ('Call Moja #moja !! fri @10:00', {'title': 'Call Moja', 'proj': 'moja', 'pri': 2, 'due': '2026-12-18', 'time': '10:00'}),
        ('Emails weekdays @2pm', {'time': '14:00', 'due': '2026-12-14'}),
        ('Numbers monthly 3', {'due': '2027-01-03'}),
        ('CSJ every wed', {'due': '2026-12-16'}),
        ('Docs 18/12 !', {'due': '2026-12-18', 'pri': 1}),
        ('Plan next week', {'due': '2026-12-21', 'title': 'Plan'}),
        ('Article in 3d', {'due': '2026-12-17', 'title': 'Article'}),
        ('Report in 2 weeks', {'due': '2026-12-28', 'title': 'Report'}),
        ('Close books eom', {'due': '2026-12-31'}),
        ('Contract back ~BetPawa tomorrow', {'wait': 'BetPawa', 'due': '2026-12-15'}),
        ('Board call @9:30 ^1h', {'time': '09:30', 'rem': '60'}),
        ('Wrap up this week', {'due': '2026-12-18', 'title': 'Wrap up'}),
    ]
    bad = []
    for s, exp in cases:
        r = p.evaluate('s=>__daybook.parse(s)', s)
        for k, v in exp.items():
            if r.get(k) != v: bad.append(f'{s!r}: {k}={r.get(k)!r} want {v!r}')
    assert not bad, '; '.join(bad)

@test('Capture', 'Quick-add creates a task with project, time and reminder')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00')
    p.fill('#qa', 'Call Moja about API #moja @15:00')
    assert 'Moja' in p.inner_text('#qp') and '15 min before' in p.inner_text('#qp')
    p.press('#qa', 'Enter'); p.wait_for_timeout(150)
    t = next(t for t in st(p)['T'] if t['title'] == 'Call Moja about API')
    assert t['proj'] == 'p-moja' and t['due'] == MON and t['time'] == '15:00'
    assert 'Call Moja about API' in p.inner_text('#main')

@test('Capture', 'Unknown #tag creates a new project')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00')
    p.fill('#qa', 'Draft deck #kuzafund'); p.press('#qa', 'Enter'); p.wait_for_timeout(150)
    assert any(x['name'].lower() == 'kuzafund' for x in st(p)['P'])

@test('Capture', 'Undo removes a just-added task')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00')
    p.fill('#qa', 'Temp task'); p.press('#qa', 'Enter'); p.wait_for_timeout(100)
    p.click('#tu'); p.wait_for_timeout(150)
    assert not any(t['title'] == 'Temp task' for t in st(p)['T'])

@test('Capture', 'Paste notes → Claude → tasks added')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00')
    p.wait_for_selector('#dumpBtn', state='visible'); p.click('#dumpBtn'); p.fill('#bd-in', 'need to send moja the revised contract wed 10am; betpawa still owes us the signature')
    p.click('#bd-go'); p.wait_for_selector('#bd-out li input')
    assert p.locator('#bd-out li').count() == 2
    p.click('#bd-add'); p.wait_for_timeout(200)
    ts = st(p)['T']
    a = next(t for t in ts if t['title'].startswith('Send revised'))
    b = next(t for t in ts if t['title'].startswith('Chase BetPawa'))
    assert a['proj'] == 'p-moja' and a['due'] == '2026-12-16' and a['time'] == '10:00' and b['wait'] == 'BetPawa'

# ---------------- Planning ----------------
@test('Planning', 'Week view places tasks on the right day')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00', {'a': T('a', 'Wed thing', due='2026-12-16')})
    p.goto(URL + '#week'); p.wait_for_timeout(150)
    assert 'Wed thing' in p.inner_text('[data-drop="2026-12-16"]')

@test('Planning', 'Drag a task from "No date" onto Thursday')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00', {'a': T('a', 'Floating task')})
    p.goto(URL + '#week'); p.wait_for_timeout(150)
    p.drag_and_drop('li[data-id="a"]', '[data-drop="2026-12-17"]'); p.wait_for_timeout(200)
    assert task(p, 'a')['due'] == '2026-12-17'

@test('Planning', 'Row menu: move to tomorrow')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00', {'a': T('a', 'Move me', due=MON)})
    p.click('li[data-id="a"] [data-act=menu]'); p.click('#pop [data-pm=due][data-v="2026-12-15"]'); p.wait_for_timeout(150)
    assert task(p, 'a')['due'] == '2026-12-15'

@test('Planning', 'Month view shows future repeats of a weekly task')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00', {'a': T('a', 'CSJ follow-up', due='2026-12-16', rec={'t': 'weekly', 'dow': [3]})})
    p.goto(URL + '#month'); p.wait_for_timeout(150)
    assert p.locator('.mo p.g', has_text='CSJ follow-up').count() >= 3

@test('Planning', 'Must-win star is capped at three')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00', {k: T(k, 'Task ' + k, due=MON) for k in 'abcd'})
    for k in 'abcd':
        p.click(f'li[data-id="{k}"] [data-act=focus]'); p.wait_for_timeout(80)
    assert sum(1 for t in st(p)['T'] if t.get('focus')) == 3

@test('Planning', 'Carried over → move all to today')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00', {'a': T('a', 'Old', due='2026-12-10'), 'b': T('b', 'Older', due='2026-12-01')})
    assert 'Carried over' in p.inner_text('#main')
    p.click('[data-act=allToday]'); p.wait_for_timeout(150)
    assert task(p, 'a')['due'] == MON and task(p, 'b')['due'] == MON

@test('Planning', 'Edit dialog saves title, date and time')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00', {'a': T('a', 'Old title', due=MON)})
    p.click('li[data-id="a"] .tb'); p.fill('#e-title', 'New title'); p.fill('#e-due', '2026-12-20'); p.fill('#e-time', '11:30')
    p.click('#edf button[type=submit]'); p.wait_for_timeout(150)
    t = task(p, 'a'); assert t['title'] == 'New title' and t['due'] == '2026-12-20' and t['time'] == '11:30'

# ---------------- Recurrence ----------------
@test('Recurrence', 'Completing a weekday task moves it to the next weekday')
def _(X):
    c = X.ctx(); p = X.page(c, '2026-12-18T09:00:00', {'a': T('a', 'Emails', due='2026-12-18', time='14:00', rec={'t': 'weekdays'})})
    p.click('li[data-id="a"] [data-act=done]'); p.wait_for_timeout(400)
    t = task(p, 'a'); assert t['due'] == '2026-12-21' and t['lastDone'] == '2026-12-18'
    assert 'Done today (1)' in p.inner_text('#main')

@test('Recurrence', 'Monthly on the 31st clamps to short months')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00')
    assert p.evaluate("__daybook.nextOcc({t:'monthly',dom:31},'2027-01-31')") == '2027-02-28'
    assert p.evaluate("__daybook.nextOcc({t:'monthly',dom:31},'2027-02-28')") == '2027-03-31'

@test('Recurrence', 'Overdue repeating task jumps to the next future date, not the next missed one')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00', {'a': T('a', 'CSJ', due='2026-12-02', rec={'t': 'weekly', 'dow': [3]})})
    p.click('li[data-id="a"] [data-act=done]'); p.wait_for_timeout(400)
    assert task(p, 'a')['due'] == '2026-12-16'

# ---------------- Follow-ups & review ----------------
@test('Follow-ups', 'Waiting view groups by person; "Chased" pushes 3 days')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00', {'a': T('a', 'Signature', wait='BetPawa', due=MON, waitSince='2026-12-01'), 'b': T('b', 'API docs', wait='Moja', due=MON)})
    p.goto(URL + '#waiting'); p.wait_for_timeout(150)
    txt = p.inner_text('#main'); assert 'BetPawa' in txt and 'Moja' in txt and 'Waiting 13 days' in txt
    p.click('[data-act=nudge][data-id=a]'); p.wait_for_timeout(150)
    t = task(p, 'a'); assert t['due'] == '2026-12-17' and t['chased'] == 1

@test('Follow-ups', '"They replied" puts the task back on me for today')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00', {'a': T('a', 'Signature', wait='BetPawa', due='2026-12-20')})
    p.goto(URL + '#waiting'); p.wait_for_timeout(100)
    p.click('[data-act=gotit][data-id=a]'); p.wait_for_timeout(150)
    t = task(p, 'a'); assert t['wait'] == '' and t['due'] == MON

@test('Follow-ups', 'Import triage: Today / Later / Done / Drop / keep the rest')
def _(X):
    seed = {k: T(k, 'Imp ' + k, status='review') for k in 'abcde'}
    seed['f'] = T('f', 'Imp weekly', status='review', rec={'t': 'weekly', 'dow': [3]})
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00', seed)
    p.goto(URL + '#review'); p.wait_for_timeout(150)
    for k, act in [('a', 'today'), ('b', 'later'), ('c', 'done'), ('d', 'drop')]:
        p.click(f'[data-act=tri][data-k={act}][data-id={k}]'); p.wait_for_timeout(120)
    p.click('[data-act=triAll]'); p.wait_for_timeout(200)
    s = {t['id']: t for t in st(p)['T']}
    assert s['a']['due'] == MON and s['a']['status'] == 'open'
    assert s['b']['status'] == 'open' and s['b']['due'] == ''
    assert s['c']['status'] == 'done' and 'd' not in s
    assert s['e']['status'] == 'open' and s['f']['due'] == '2026-12-16'

@test('Follow-ups', 'Weekly review can be marked done')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00')
    assert 'Weekly review' in p.inner_text('#main')
    p.goto(URL + '#review'); p.click('[data-act=reviewDone]'); p.wait_for_timeout(150)
    p.goto(URL + '#today'); p.wait_for_timeout(150)
    assert 'Weekly review' not in p.inner_text('#main')

# ---------------- Notifications ----------------
NOTE_SEED = {'a': T('a', 'Board call', due=MON, time='10:00')}

@test('Notifications', 'Timed task alerts 15 min before (banner, desktop, tab title)')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:30:00', NOTE_SEED)
    at(p, MON + 'T09:44:00'); assert p.locator('#alerts .al').count() == 0
    at(p, MON + 'T09:45:30')
    assert 'Board call' in p.inner_text('#alerts')
    assert any('Board call' in n for n in p.evaluate('__calls.notify'))
    assert p.title().startswith('(1)')

@test('Notifications', 'Snooze 10 min re-alerts only after 10 min')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:46:00', NOTE_SEED)
    at(p, MON + 'T09:46:00'); p.click('#alerts [data-act=al-snz][data-m="10"]'); p.wait_for_timeout(100)
    assert p.locator('#alerts .al').count() == 0
    at(p, MON + 'T09:52:00'); assert p.locator('#alerts .al').count() == 0
    at(p, MON + 'T09:56:30'); assert p.locator('#alerts .al').count() == 1

@test('Notifications', '"Done" on an alert completes the task')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:46:00', NOTE_SEED)
    at(p, MON + 'T09:46:00'); p.click('#alerts [data-act=al-done]'); p.wait_for_timeout(400)
    assert task(p, 'a')['status'] == 'done' and p.locator('#alerts .al').count() == 0

@test('Notifications', '"Morning" reminder fires at the morning time')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T07:00:00', {'a': T('a', 'Pay supplier', due=MON, rem='morning')})
    at(p, MON + 'T07:59:00'); assert p.locator('#alerts .al').count() == 0
    at(p, MON + 'T08:00:10'); assert 'Pay supplier' in p.inner_text('#alerts')

@test('Notifications', 'No repeat alert after reload')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:46:00', NOTE_SEED)
    at(p, MON + 'T09:46:00'); n1 = len(p.evaluate('__calls.notify'))
    p.reload(); p.wait_for_function("()=>__daybook.state().mode==='db'"); at(p, MON + 'T09:47:00')
    assert n1 == 1 and len(p.evaluate('__calls.notify')) == 0

@test('Notifications', 'Daily briefing appears once at the set time')
def _(X):
    meta = {'settings': {'id': 'settings', 'defRem': '15', 'morning': '08:00', 'digest': '07:30', 'sound': 0}}
    c = X.ctx(); p = X.page(c, MON + 'T07:00:00', {'a': T('a', 'Board call', due=MON, time='10:00'), 'b': T('b', 'Old', due='2026-12-10')}, meta=meta)
    at(p, MON + 'T07:29:00'); assert p.locator('#alerts .dg').count() == 0
    at(p, MON + 'T07:31:00'); txt = p.inner_text('#alerts')
    assert '1 task' in txt and '1 carried over' in txt
    at(p, MON + 'T07:40:00'); assert sum('Your day' in n for n in p.evaluate('__calls.notify')) == 1

@test('Notifications', 'Desktop app: menu-bar list, dock badge and global shortcut')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00', {'a': T('a', 'One', due=MON), 'b': T('b', 'Two', due='2026-12-12')})
    p.wait_for_timeout(300)
    calls = p.evaluate('__calls')
    assert calls['tray'] and calls['tray'][-1]['title'] == '2', calls['tray']
    assert calls['badge'] and calls['badge'][-1] == '2'
    assert 'Alt+Shift+D' in calls['shortcut']

@test('Notifications', 'Reminder set to off never fires')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00', {'a': T('a', 'Quiet', due=MON, time='10:00', rem='off')})
    at(p, MON + 'T10:00:30'); assert p.locator('#alerts .al').count() == 0

@test('Notifications', 'Reminder can be changed from the row menu')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00', {'a': T('a', 'Call', due=MON, time='11:00')})
    p.click('li[data-id="a"] [data-act=menu]'); p.click('#pop [data-pm=rem][data-v="60"]'); p.wait_for_timeout(150)
    assert task(p, 'a')['rem'] == '60'
    at(p, MON + 'T10:00:30'); assert 'Call' in p.inner_text('#alerts')

# ---------------- Sync ----------------
@test('Sync', 'Data survives a reload')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00')
    p.fill('#qa', 'Persist me'); p.press('#qa', 'Enter'); p.wait_for_timeout(150)
    p.reload(); p.wait_for_function("()=>__daybook.state().mode==='db'")
    assert 'Persist me' in p.inner_text('#main')

@test('Sync', 'Task added on laptop appears on phone')
def _(X):
    c = X.ctx(); a = X.page(c, MON + 'T09:00:00'); b = X.page(c, MON + 'T09:00:00', fresh=False)
    a.fill('#qa', 'From laptop'); a.press('#qa', 'Enter')
    b.wait_for_function("()=>document.querySelector('#main').innerText.includes('From laptop')", timeout=3000)

@test('Sync', 'Done on phone shows done on laptop')
def _(X):
    c = X.ctx(); a = X.page(c, MON + 'T09:00:00', {'a': T('a', 'Shared', due=MON)}); b = X.page(c, MON + 'T09:00:00', fresh=False)
    b.click('li[data-id="a"] [data-act=done]')
    a.wait_for_function("()=>__daybook.state().T.find(t=>t.id==='a').status==='done'", timeout=3000)

@test('Sync', 'Sync status shows "Synced"')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00')
    assert p.inner_text('#sync') == 'Synced'

# ---------------- Mobile & quality ----------------
@test('Mobile & quality', 'No sideways scrolling at phone width, every view')
def _(X):
    c = X.ctx(viewport={'width': 375, 'height': 760}, has_touch=True, is_mobile=True)
    seed = {'a': T('a', 'A very long task title that should wrap nicely on a small phone screen', due=MON, time='10:00', proj='p-moja', wait='Moja', rec={'t': 'weekly', 'dow': [1]}), 'r': T('r', 'Review me', status='review')}
    p = X.page(c, MON + 'T09:00:00', seed)
    bad = []
    for v in ['today', 'week', 'month', 'projects', 'waiting', 'review', 'notes']:
        p.goto(URL + '#' + v); p.wait_for_timeout(120)
        w = p.evaluate('document.documentElement.scrollWidth')
        if w > 376: bad.append(f'{v}:{w}')
    assert not bad, bad

@test('Mobile & quality', 'Phone: tab bar fixed at the bottom')
def _(X):
    c = X.ctx(viewport={'width': 375, 'height': 760}, has_touch=True, is_mobile=True); p = X.page(c, MON + 'T09:00:00')
    box = p.locator('#nav').bounding_box(); assert box and box['y'] + box['height'] >= 755 and box['width'] >= 370

@test('Mobile & quality', 'Swipe right finishes, swipe left moves to tomorrow')
def _(X):
    c = X.ctx(viewport={'width': 375, 'height': 760}, has_touch=True, is_mobile=True)
    p = X.page(c, MON + 'T09:00:00', {'a': T('a', 'Swipe done', due=MON), 'b': T('b', 'Swipe later', due=MON)})
    js = """([id,dx])=>{const li=document.querySelector(`li[data-id="${id}"] .tb`),r=li.getBoundingClientRect(),x=r.left+20,y=r.top+10;
      const mk=(t,x)=>new TouchEvent(t,{bubbles:true,cancelable:true,touches:t==='touchend'?[]:[new Touch({identifier:1,target:li,clientX:x,clientY:y})],changedTouches:[new Touch({identifier:1,target:li,clientX:x,clientY:y})]});
      li.dispatchEvent(mk('touchstart',x));for(let i=1;i<=6;i++)li.dispatchEvent(mk('touchmove',x+dx*i/6));li.dispatchEvent(mk('touchend',x+dx))}"""
    p.evaluate(js, ['a', 140]); p.wait_for_timeout(400)
    p.evaluate(js, ['b', -140]); p.wait_for_timeout(300)
    assert task(p, 'a')['status'] == 'done' and task(p, 'b')['due'] == '2026-12-15'

@test('Mobile & quality', 'Keyboard: N adds, 2 opens Week, Esc closes menu')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00', {'a': T('a', 'K', due=MON)})
    p.keyboard.press('n'); assert p.evaluate('document.activeElement.id') == 'qa'
    p.keyboard.press('Escape'); p.keyboard.press('2'); p.wait_for_timeout(100); assert p.url.endswith('#week')
    p.goto(URL + '#today'); p.click('li[data-id="a"] [data-act=menu]'); assert p.locator('#pop.on').count() == 1
    p.keyboard.press('Escape'); assert p.locator('#pop.on').count() == 0

@test('Mobile & quality', 'Every button has an accessible name')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00', {'a': T('a', 'K', due=MON), 'w': T('w', 'W', wait='X', due=MON)})
    bad = []
    for v in ['today', 'week', 'month', 'projects', 'waiting', 'review']:
        p.goto(URL + '#' + v); p.wait_for_timeout(100)
        bad += p.evaluate("""()=>[...document.querySelectorAll('button')].filter(b=>b.offsetParent&&!(b.getAttribute('aria-label')||b.innerText.trim()||b.title)).map(b=>b.outerHTML.slice(0,60))""")
    assert not bad, bad[:3]

@test('Mobile & quality', '600 tasks: Today renders in under 150 ms')
def _(X):
    seed = {f't{i}': T(f't{i}', f'Task {i}', due=f'2026-12-{(i % 28) + 1:02d}', proj='p-moja' if i % 2 else '', rec={'t': 'weekly', 'dow': [i % 7]} if i % 10 == 0 else None) for i in range(600)}
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00', seed)
    ms = p.evaluate("()=>{const t=performance.now();for(let i=0;i<5;i++)dispatchEvent(new HashChangeEvent('hashchange'));return (performance.now()-t)/5}")
    p.goto(URL + '#month'); ms2 = p.evaluate("()=>{const t=performance.now();dispatchEvent(new HashChangeEvent('hashchange'));return performance.now()-t}")
    assert ms < 150 and ms2 < 250, f'today {ms:.0f} ms, month {ms2:.0f} ms'

@test('Mobile & quality', 'No script errors while using every view')
def _(X):
    assert not X.errors, X.errors[:3]

# ---------------- Round 2: edge cases ----------------
@test('Notifications', 'Adding a task whose time already passed does not alert instantly')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T11:00:00')
    p.fill('#qa', 'Log the 10am meeting @10:00'); p.press('#qa', 'Enter'); p.wait_for_timeout(100)
    at(p, MON + 'T11:00:30'); assert p.locator('#alerts .al').count() == 0

@test('Notifications', 'Repeating task alerts again the next day')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T13:46:00', {'a': T('a', 'Emails', due=MON, time='14:00', rec={'t': 'weekdays'})})
    at(p, MON + 'T13:46:00'); p.click('#alerts [data-act=al-done]'); p.wait_for_timeout(400)
    at(p, '2026-12-15T13:46:00'); assert 'Emails' in p.inner_text('#alerts')

@test('Notifications', 'Alert disappears when the task is done on another device')
def _(X):
    c = X.ctx(); a = X.page(c, MON + 'T09:46:00', NOTE_SEED); b = X.page(c, MON + 'T09:46:00', fresh=False)
    at(a, MON + 'T09:46:00'); assert a.locator('#alerts .al').count() == 1
    b.click('li[data-id="a"] [data-act=done]')
    a.wait_for_function("()=>document.querySelectorAll('#alerts .al').length===0", timeout=3000)

@test('Notifications', 'Changing the default reminder in Settings takes effect')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T08:00:00', NOTE_SEED)
    p.click('#gear'); p.select_option('#s-def', '60'); p.click('#stf button[type=submit]'); p.wait_for_timeout(150)
    at(p, MON + 'T09:00:30'); assert 'Board call' in p.inner_text('#alerts')

@test('Notifications', 'Alert bar fits a phone screen')
def _(X):
    c = X.ctx(viewport={'width': 360, 'height': 740}, has_touch=True, is_mobile=True); p = X.page(c, MON + 'T09:46:00', {'a': T('a', 'A long reminder title for the investor call preparation', due=MON, time='10:00')})
    at(p, MON + 'T09:46:00'); assert p.evaluate('document.documentElement.scrollWidth') <= 361
    h = p.locator('#alerts').bounding_box()['height']; assert h < 200, h

@test('Mobile & quality', 'Task text is never run as code (safe against pasted HTML)')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00')
    p.fill('#qa', '<img src=x onerror="window.__pwned=1"> #<b>x</b> ~<i>y</i>'); p.press('#qa', 'Enter'); p.wait_for_timeout(200)
    for v in ['today', 'projects', 'waiting', 'week']:
        p.goto(URL + '#' + v); p.wait_for_timeout(80)
    assert not p.evaluate('window.__pwned')

@test('Capture', 'Search finds tasks by project, notes and person')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00', {'a': T('a', 'API meeting', proj='p-moja'), 'b': T('b', 'Ping', notes='terminal invoices'), 'c': T('c', 'Contract', wait='BetPawa')})
    for qq, want in [('moja', 'API meeting'), ('invoices', 'Ping'), ('betpawa', 'Contract')]:
        p.fill('#sr', qq); p.wait_for_timeout(80); assert want in p.inner_text('#main'), qq

@test('Planning', 'Undo after finishing a task brings it back')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00', {'a': T('a', 'Oops', due=MON)})
    p.click('li[data-id="a"] [data-act=done]'); p.wait_for_timeout(400); p.click('#tu'); p.wait_for_timeout(150)
    assert task(p, 'a')['status'] == 'open'

@test('Sync', 'Offline is shown honestly')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00')
    c.set_offline(True); p.wait_for_timeout(150); txt = p.inner_text('#sync'); c.set_offline(False)
    assert 'Offline' in txt, txt

@test('Mobile & quality', 'Brand-new user sees helpful empty states, not blanks')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00', {}, projects={})
    for v, want in [('today', 'Star up to three'), ('projects', 'No projects yet'), ('waiting', 'Nothing pending'), ('week', 'Every open task has a date')]:
        p.goto(URL + '#' + v); p.wait_for_timeout(80); assert want in p.inner_text('#main'), v

@test('Mobile & quality', 'Phone: add bar and Add button are thumb-sized (44 px+)')
def _(X):
    c = X.ctx(viewport={'width': 375, 'height': 760}, has_touch=True, is_mobile=True); p = X.page(c, MON + 'T09:00:00', {'a': T('a', 'K', due=MON)})
    small = p.evaluate("""()=>[...document.querySelectorAll('#qa,#qf .btn,nav a,.ic,.btn')].filter(e=>e.offsetParent).map(e=>[e.className||e.id,e.getBoundingClientRect().height]).filter(x=>x[1]<36)""")
    assert not small, small[:4]

# ---------------- v5: easier adding, checklists, phone layout ----------------
@test('Capture', 'Tap-to-set details: tomorrow, project and urgent without typing codes')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00')
    p.fill('#qa', 'Sandbox keys'); p.click('[data-act=qx][data-v="2026-12-15"]')
    p.click('[data-act=qxProj]'); p.click('#pop [data-pm=pick][data-v=p-moja]')
    p.click('[data-act=qxPri]'); p.click('[data-act=qxPri]')
    assert 'urgent' in p.inner_text('#qp') and 'Moja' in p.inner_text('#qp')
    p.press('#qa', 'Enter'); p.wait_for_timeout(150)
    t = next(t for t in st(p)['T'] if t['title'] == 'Sandbox keys')
    assert t['due'] == '2026-12-15' and t['proj'] == 'p-moja' and t['pri'] == 2

@test('Planning', 'Checklist inside a task: add steps, tick one, progress shows')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00', {'a': T('a', 'Board slides', due=MON)})
    p.click('li[data-id="a"] .tb')
    for s in ['Q3 numbers', 'Roadmap']:
        p.fill('#e-step-new', s); p.press('#e-step-new', 'Enter')
    p.check('#e-steps [data-si="0"]'); p.click('#edf button[type=submit]'); p.wait_for_timeout(150)
    t = task(p, 'a'); assert [x['t'] for x in t['steps']] == ['Q3 numbers', 'Roadmap'] and t['steps'][0]['d'] is True
    assert '1/2' in p.inner_text('li[data-id="a"]')

@test('Mobile & quality', 'Phone: + opens the add sheet, adds, Escape closes it')
def _(X):
    c = X.ctx(viewport={'width': 375, 'height': 760}, has_touch=True, is_mobile=True); p = X.page(c, MON + 'T09:00:00')
    p.click('#fab'); p.wait_for_timeout(300); assert p.locator('#add.open').count() == 1
    p.fill('#qa', 'From the sheet'); p.press('#qa', 'Enter'); p.wait_for_timeout(150)
    assert any(t['title'] == 'From the sheet' for t in st(p)['T'])
    p.press('#qa', 'Escape'); p.wait_for_timeout(300); assert p.locator('#add.open').count() == 0

@test('Mobile & quality', 'Phone: calendar day strip shows the chosen day')
def _(X):
    c = X.ctx(viewport={'width': 375, 'height': 760}, has_touch=True, is_mobile=True)
    p = X.page(c, MON + 'T09:00:00', {'a': T('a', 'Wednesday thing', due='2026-12-16'), 'b': T('b', 'Monday thing', due=MON)})
    p.goto(URL + '#week'); p.wait_for_timeout(150)
    assert 'Monday thing' in p.inner_text('#main') and 'Wednesday thing' not in p.inner_text('#main')
    p.click('[data-act=wkDay][data-d="2026-12-16"]'); p.wait_for_timeout(150)
    assert 'Wednesday thing' in p.inner_text('#main')

@test('Mobile & quality', 'Phone: must-win from the task menu')
def _(X):
    c = X.ctx(viewport={'width': 375, 'height': 760}, has_touch=True, is_mobile=True); p = X.page(c, MON + 'T09:00:00', {'a': T('a', 'Key task', due=MON)})
    p.click('li[data-id="a"] [data-act=menu]'); p.click('#pop [data-pm=focus]'); p.wait_for_timeout(150)
    assert task(p, 'a')['focus'] is True

# ---------------- notes ----------------
def note(p, id): return next((n for n in st(p)['N'] if n['id'] == id), None)

@test('Notes', 'Write a note: it saves itself and appears in Notes')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00')
    p.goto(URL + '#notes'); p.click('.nq [data-act=newNote][data-k=note]')
    p.fill('#nt-title', 'Moja call'); p.fill('#nt-body', 'Go-live end of January #moja'); p.wait_for_timeout(900)
    p.click('[data-act=ntClose]')
    p.wait_for_function("()=>__daybook.state().N.some(n=>n.title==='Moja call')&&document.querySelector('#main').innerText.includes('#moja')", timeout=4000)

@test('Notes', 'An empty note is thrown away')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00')
    p.goto(URL + '#notes'); p.click('.nq [data-act=newNote][data-k=idea]'); p.wait_for_timeout(200); p.click('[data-act=ntClose]'); p.wait_for_timeout(150)
    assert st(p)['N'] == []

@test('Notes', 'Today’s journal: one entry per day, reopened the second time')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00')
    p.click('[data-act=journalToday]'); p.fill('#nt-body', 'Good day.'); p.wait_for_timeout(800); p.click('[data-act=ntClose]')
    p.keyboard.press('j'); p.wait_for_timeout(200)
    assert p.input_value('#nt-body') == 'Good day.'
    p.click('[data-act=ntClose]'); p.wait_for_timeout(150)
    js = [n for n in st(p)['N'] if n['kind'] == 'journal']
    assert len(js) == 1 and js[0]['day'] == MON and js[0]['title'].startswith('Monday 14 December')

@test('Notes', 'An idea becomes a project in one tap')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00')
    p.goto(URL + '#notes'); p.click('.nq [data-act=newNote][data-k=idea]')
    p.fill('#nt-title', 'Loyalty points'); p.fill('#nt-body', 'Agents earn points per ticket.')
    p.click('#nt-more'); p.click('#pop [data-pm=pick][data-v=proj]'); p.wait_for_timeout(300); p.click('[data-act=ntClose]'); p.wait_for_timeout(150)
    pr = next(x for x in st(p)['P'] if x['name'] == 'Loyalty points')
    assert next(n for n in st(p)['N'] if n['title'] == 'Loyalty points')['proj'] == pr['id']

@test('Notes', '“- ” lines become tasks, and are ticked in the note')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00')
    p.goto(URL + '#notes'); p.click('.nq [data-act=newNote][data-k=note]')
    p.fill('#nt-title', 'Meeting'); p.fill('#nt-body', '- Send contract fri #moja\n- Ask for keys\nJust a remark')
    p.click('#nt-more'); p.click('#pop [data-pm=pick][data-v=tasks]'); p.wait_for_timeout(300)
    ts = {t['title']: t for t in st(p)['T']}
    assert ts['Send contract']['due'] == '2026-12-18' and ts['Send contract']['proj'] == 'p-moja' and 'Ask for keys' in ts
    assert p.input_value('#nt-body').startswith('✓ Send contract')

@test('Notes', 'Dictation writes into the note, in the chosen language')
def _(X):
    meta = {'settings': {'id': 'settings', 'defRem': '15', 'morning': '08:00', 'digest': 'off', 'sound': 0, 'voice': 'fr-FR'}}
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00', meta=meta)
    p.goto(URL + '#notes'); p.click('.nq [data-act=dictate]'); p.wait_for_timeout(900)
    assert 'bonjour à tous' in p.input_value('#nt-body') and p.evaluate('window.__srLang') == 'fr-FR'
    p.click('[data-act=ntClose]'); p.wait_for_timeout(150)
    assert any('bonjour' in n['body'] for n in st(p)['N'])

@test('Notes', 'Search finds notes; #tags filter the list')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00')
    p.evaluate("""()=>{const s=JSON.parse(localStorage.getItem('__fakedb'));s.notes={a:{id:'a',kind:'idea',title:'Audiobooks',body:'Synced text #itanva',upd:2},b:{id:'b',kind:'note',title:'Retail agents',body:'Points idea #retail',upd:1}};localStorage.setItem('__fakedb',JSON.stringify(s))}""")
    p.reload(); p.wait_for_function("()=>__daybook.state().mode==='db'")
    p.fill('#sr', 'synced text'); p.wait_for_timeout(100); assert 'Audiobooks' in p.inner_text('#main')
    p.fill('#sr', ''); p.goto(URL + '#notes'); p.wait_for_timeout(100)
    p.click('[data-act=ntag][data-k=retail]'); p.wait_for_timeout(100)
    txt = p.inner_text('.nlists'); assert 'Retail agents' in txt and 'Audiobooks' not in txt

@test('Notes', 'Journal, idea and note open at the same time: each keeps its draft and cursor')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00')
    p.goto(URL + '#notes'); p.wait_for_selector('.ncols')
    assert [h.inner_text().split('\n')[0].strip() for h in p.query_selector_all('.ncol .sh h2')] == ['Journal', 'Ideas', 'Notes']
    p.click('.ncol[data-kind=journal] [data-act=journalToday]'); p.wait_for_selector('#nt[open]')
    p.click('#nt-body'); p.keyboard.type('Long day with the Moja team.'); p.wait_for_timeout(100)
    p.click('[data-slot=idea]'); p.wait_for_timeout(100); assert p.input_value('#nt-body') == ''
    p.fill('#nt-title', 'Audio books'); p.click('#nt-body'); p.keyboard.type('Local voices read the classics')
    p.click('[data-slot=note]'); p.fill('#nt-title', 'Board prep'); p.click('#nt-body'); p.keyboard.type('- send deck')
    p.click('[data-slot=journal]'); p.wait_for_timeout(150)
    assert p.input_value('#nt-body') == 'Long day with the Moja team.'
    assert p.evaluate("document.activeElement.id") == 'nt-body' and p.evaluate("document.querySelector('#nt-body').selectionStart") == len('Long day with the Moja team.')
    p.keyboard.type(' Good call.')
    slots = p.inner_text('#nt-slots'); assert 'Audio books' in slots and 'Board prep' in slots
    p.click('[data-slot=idea]'); p.wait_for_timeout(100); assert p.input_value('#nt-body') == 'Local voices read the classics'
    p.click('[data-act=ntClose]'); p.wait_for_timeout(200)
    N = {n['kind']: n for n in st(p)['N']}
    assert N['journal']['body'] == 'Long day with the Moja team. Good call.' and N['idea']['title'] == 'Audio books' and N['note']['body'] == '- send deck'
    assert 'Audio books' in p.inner_text('.ncol[data-kind=idea]') and 'Board prep' in p.inner_text('.ncol[data-kind=note]') and 'Long day' in p.inner_text('.ncol[data-kind=journal]')

@test('Notes', 'Phone: Journal, Ideas and Notes are separate tabs; + starts the right kind')
def _(X):
    c = X.ctx(viewport={'width': 390, 'height': 844}, is_mobile=True, has_touch=True); p = X.page(c, MON + 'T09:00:00')
    p.goto(URL + '#notes'); p.wait_for_selector('[data-act=nf][data-k=idea]')
    assert p.get_attribute('[data-act=nf][data-k=journal]', 'aria-pressed') == 'true'
    p.click('[data-act=nf][data-k=idea]'); p.wait_for_timeout(100); p.click('#fab'); p.wait_for_selector('#nt[open]')
    assert p.get_attribute('[data-slot=idea]', 'aria-selected') == 'true'
    w = p.evaluate('document.documentElement.scrollWidth'); assert w <= 391, w

# ---------------- AI ----------------
def note_with(X, body, kind='note', title='', proj=''):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00')
    p.goto(URL + '#notes'); p.wait_for_selector('#ask-q')
    p.click('.nq [data-act=newNote][data-k=%s]' % kind)
    if title: p.fill('#nt-title', title)
    p.fill('#nt-body', body)
    if proj: p.select_option('#nt-proj', proj)
    p.wait_for_timeout(700)
    return p

def ai_menu(p, label):
    p.click('#nt-ai'); p.click('#pop button:has-text("%s")' % label)
    try: p.wait_for_selector('#ai-ok:not([hidden])', timeout=15000)
    except Exception:
        raise AssertionError('AI sheet stalled: ' + json.dumps(p.evaluate("({open:[...document.querySelectorAll('dialog[open]')].map(d=>d.id),body:(document.querySelector('#ai-body')||{}).innerText,toast:document.querySelector('#tm').textContent,note:document.querySelector('#nt-body').value.slice(0,40),pop:document.querySelector('#pop').className})")))

@test('AI', 'Tidy up dictation: preview, replace, undo')
def _(X):
    p = note_with(X, 'euh bonjour a tous voici le plan pour la semaine')
    ai_menu(p, 'Tidy up the text')
    assert 'Bonjour à tous' in p.input_value('#ai-text')
    p.click('#ai-ok'); p.wait_for_timeout(200)
    assert p.input_value('#nt-body').startswith('Bonjour à tous.')
    p.click('#tu'); p.wait_for_timeout(200)
    assert p.input_value('#nt-body').startswith('euh bonjour')

@test('AI', 'Summary and tasks: summary on top, ticked task added to its project')
def _(X):
    p = note_with(X, 'Réunion avec Moja, il faut les rappeler mercredi.')
    ai_menu(p, 'Summary and tasks')
    p.click('#ai-ok'); p.wait_for_timeout(250)
    assert p.input_value('#nt-body').startswith('Summary: Point sur Moja')
    t = next(t for t in st(p)['T'] if t['title'] == 'Appeler Moja')
    assert t['proj'] == 'p-moja' and t['due'] == '2026-12-16' and t['pri'] == 1

@test('AI', 'Idea → project plan: project, first tasks and link to the note')
def _(X):
    p = note_with(X, 'Audiobooks for Itanva, read by local voices', kind='idea', title='Audiobooks')
    ai_menu(p, 'Turn into a project plan')
    p.fill('#ai-name', 'Itanva Audio'); p.uncheck('#ai-t-1')
    p.click('#ai-ok'); p.wait_for_timeout(250)
    pr = next(x for x in st(p)['P'] if x['name'] == 'Itanva Audio')
    assert pr['mile'] == 'Prototype' and pr['mdate'] == '2027-01-10'
    ts = [t for t in st(p)['T'] if t['proj'] == pr['id']]
    assert [t['title'] for t in ts] == ['Write the one-page spec']
    assert p.input_value('#nt-proj') == pr['id']

@test('AI', 'AI project manager: progress check, meeting lands in the calendar')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00', tasks={'a': T('a', 'Draft contract', proj='p-moja', due='2026-12-10')})
    p.goto(URL + '#projects'); p.click('[data-act=proj][data-pid=p-moja]')
    p.click('[data-act=coach]'); p.wait_for_selector('#ai-ok:not([hidden])')
    assert 'stuck' in p.inner_text('#ai-body') and 'BetPawa is slow' in p.inner_text('#ai-body')
    call = X.ai_calls[-1]; assert call['action'] == 'coach' and 'LATE, was due 2026-12-10' in call['text']
    p.click('#ai-ok'); p.wait_for_timeout(250)
    m = next(t for t in st(p)['T'] if t['title'] == 'Kick-off call with Moja')
    assert m['meet'] and m['time'] == '10:00' and m['due'] == '2026-12-17' and m['proj'] == 'p-moja'
    p.goto(URL + '#week'); p.wait_for_timeout(150)
    assert 'Kick-off call' in p.inner_text('#main') and 'Meeting' in p.inner_text('#main')

@test('AI', 'Ask your notes: answer with the notes it used')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00')
    p.evaluate("""()=>{const s=JSON.parse(localStorage.getItem('__fakedb'));s.notes={a:{id:'a',kind:'idea',title:'Audiobooks',body:'Itanva audio',upd:2}};localStorage.setItem('__fakedb',JSON.stringify(s))}""")
    p.reload(); p.wait_for_function("()=>__daybook.state().mode==='db'")
    p.goto(URL + '#notes'); p.fill('#ask-q', 'what ideas for Itanva?'); p.press('#ask-q', 'Enter')
    p.wait_for_selector('.answer .ans')
    assert 'audiobook idea' in p.inner_text('.answer') and 'Audiobooks' in p.inner_text('.answer .ngrid')
    assert X.ai_calls[-1]['question'] == 'what ideas for Itanva?'

@test('AI', 'With no AI key on the server, AI buttons stay hidden')
def _(X):
    X.ai_on = False
    try:
        c = X.ctx(); p = X.page(c, MON + 'T09:00:00')
        p.goto(URL + '#notes'); p.wait_for_timeout(200)
        assert p.locator('#ask-q').count() == 0 and not p.is_visible('#dumpBtn')
        p.click('.nq [data-act=newNote][data-k=note]'); assert not p.is_visible('#nt-ai')
    finally:
        X.ai_on = True

@test('AI', 'Ask AI: a plain request becomes a meeting and a move in the calendar, after approval')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00', tasks={'nd': T('nd', 'Draft the brief'), 'old': T('old', 'Old thing', due='2026-12-10'), 'busy': T('busy', 'Board call', due='2026-12-17', time='10:00')})
    p.wait_for_selector('#aiask-q')
    p.fill('#aiask-q', 'Set a meeting with Moja Thursday afternoon and plan the brief'); p.press('#aiask-q', 'Enter')
    p.wait_for_selector('#ai-ok:not([hidden])')
    call = X.ai_calls[-1]
    assert call['action'] == 'assist' and 'id:busy' in call['text'] and 'Thu 2026-12-17 10:00' in call['text'] and 'nd' in call['ids'] and 'no date' in call['text']
    body = p.inner_text('#ai-body'); assert 'Meeting' in body and 'Move' in body and 'Mark done' in body
    p.uncheck('#ai-t-2'); p.click('#ai-ok'); p.wait_for_timeout(250)
    m = next(t for t in st(p)['T'] if t['title'] == 'Meeting: launch with Moja')
    assert m['meet'] and m['due'] == '2026-12-17' and m['time'] == '15:00' and m['proj'] == 'p-moja'
    assert task(p, 'nd')['due'] == '2026-12-15' and task(p, 'nd')['time'] == '09:00'
    assert task(p, 'old')['status'] == 'open'  # unticked: left alone
    p.click('#tu'); p.wait_for_timeout(250)
    assert not any(t['title'].startswith('Meeting: launch') for t in st(p)['T']) and task(p, 'nd')['due'] == ''

# ---------------- Roadmap ----------------
def proj_page(X, tasks=None, projects=None):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00', tasks=tasks or {}, projects=projects)
    p.goto(URL + '#projects'); p.click('.prow[data-pid=p-moja]'); p.wait_for_selector('.road, .sec .em')
    return p

@test('Roadmap', 'An old single milestone shows as the first step of the roadmap')
def _(X):
    pr = {**BASE_P, 'p-moja': {**BASE_P['p-moja'], 'mile': 'Platform launch', 'mdate': '2026-12-30'}}
    p = proj_page(X, projects=pr)
    assert 'Platform launch' in p.inner_text('.road') and 'in 16 days' in p.inner_text('.road')

@test('Roadmap', 'Add milestones with dates; tasks added inside one are linked and grouped')
def _(X):
    p = proj_page(X, tasks={'x': T('x', 'Loose task', proj='p-moja')})
    p.click('[data-act=mileNew]'); p.fill('#ml-t', 'Beta live'); p.fill('#ml-d', '2027-01-15')
    p.fill('#ml-new', 'Recruit testers fri'); p.press('#ml-new', 'Enter'); p.wait_for_timeout(150)
    assert 'Recruit testers' in p.inner_text('#ml-ts')
    p.click('#mld button[type=submit]')
    p.click('[data-act=mileNew]'); p.fill('#ml-t', 'Spec signed'); p.fill('#ml-d', '2026-12-22'); p.click('#mld button[type=submit]'); p.wait_for_timeout(150)
    pr = next(x for x in st(p)['P'] if x['id'] == 'p-moja')
    assert [m['title'] for m in pr['miles']] == ['Spec signed', 'Beta live'] and pr['mile'] == 'Spec signed'
    t = next(t for t in st(p)['T'] if t['title'] == 'Recruit testers')
    beta = next(m for m in pr['miles'] if m['title'] == 'Beta live')
    assert t['mile'] == beta['id'] and t['due'] == '2026-12-18' and t['proj'] == 'p-moja'
    grps = [h.inner_text() for h in p.query_selector_all('.grp')]; assert grps[0].startswith('Beta live') and grps[-1] == 'Other tasks', grps
    assert '0/1 tasks' in p.inner_text('.road')

@test('Roadmap', 'Task editor links a task to a milestone; reaching it shows as done')
def _(X):
    pr = {**BASE_P, 'p-moja': {**BASE_P['p-moja'], 'miles': [{'id': 'ma', 'title': 'Beta live', 'date': '2027-01-15', 'desc': '', 'done': False}]}}
    p = proj_page(X, tasks={'x': T('x', 'Loose task', proj='p-moja')}, projects=pr)
    p.click('li[data-id=x] .tb'); p.wait_for_selector('#ed[open]')
    assert p.is_visible('#e-mile'); p.select_option('#e-mile', 'ma'); p.click('#edf button[type=submit]'); p.wait_for_timeout(150)
    assert task(p, 'x')['mile'] == 'ma'
    p.click('[data-act=mileEdit][data-mid=ma]'); p.check('#ml-done'); p.click('#mld button[type=submit]'); p.wait_for_timeout(150)
    assert p.locator('.road li.done').count() == 1

@test('Roadmap', 'Meeting cadence: weekly sync lands in the calendar every week, with its length')
def _(X):
    p = proj_page(X)
    p.click('[data-act=cadNew]'); p.select_option('#cd-f', 'weekly'); p.select_option('#cd-dow', '3'); p.fill('#cd-time', '10:00'); p.select_option('#cd-dur', '45')
    p.click('#cdd button[type=submit]'); p.wait_for_timeout(150)
    m = next(t for t in st(p)['T'] if t.get('meet'))
    assert m['rec'] == {'t': 'weekly', 'dow': [3]} and m['due'] == '2026-12-16' and m['dur'] == 45 and m['proj'] == 'p-moja'
    assert 'Every Wed' in p.inner_text('.mlist') and '10:00–10:45' in p.inner_text('.mlist')
    p.goto(URL + '#week'); p.click('[data-act=wk][data-d="1"]'); p.wait_for_timeout(100)
    assert 'Weekly sync' in p.inner_text('.wk')  # next week's occurrence

@test('Roadmap', 'Milestones show in the Calendar and in the Roadmap view across projects')
def _(X):
    pr = {**BASE_P, 'p-moja': {**BASE_P['p-moja'], 'miles': [{'id': 'ma', 'title': 'Spec signed', 'date': '2026-12-17', 'desc': '', 'done': False}, {'id': 'mb', 'title': 'Beta live', 'date': '2027-02-10', 'desc': '', 'done': False}]}}
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00', projects=pr)
    p.goto(URL + '#week'); assert 'Spec signed' in p.inner_text('.wk')
    p.goto(URL + '#month'); assert 'Spec signed' in p.inner_text('.mo')
    p.goto(URL + '#projects'); p.click('[data-act=projMode][data-m=road]')
    assert p.locator('.rmap .dm').count() == 2 and 'BetPawa' in p.inner_text('#main')  # BetPawa listed as having no dated milestones
    p.click('.rmap .dm >> nth=1'); p.wait_for_selector('#ml-t'); assert p.input_value('#ml-t') == 'Beta live'
    p.keyboard.press('Escape'); p.set_viewport_size({'width': 390, 'height': 844}); p.wait_for_timeout(200)
    assert 'February 2027' in p.inner_text('#main') or 'Février 2027' in p.inner_text('#main')

@test('Roadmap', 'AI builds a roadmap: milestones, weekly meeting and linked tasks, after approval')
def _(X):
    p = proj_page(X)
    p.click('[data-act=roadAI]'); p.fill('#ra-g', 'Launch beta by 20 Jan'); p.click('#rad button[type=submit]')
    p.wait_for_selector('#ai-ok:not([hidden])')
    call = X.ai_calls[-1]; assert call['action'] == 'roadmap' and call['question'] == 'Launch beta by 20 Jan' and 'Name: Moja' in call['text']
    p.uncheck('#ai-t-1'); p.click('#ai-ok'); p.wait_for_timeout(250)
    pr = next(x for x in st(p)['P'] if x['id'] == 'p-moja')
    assert [m['title'] for m in pr['miles']] == ['Spec signed off', 'Beta with 20 testers']
    w = next(t for t in st(p)['T'] if t['title'] == 'Write the spec')
    assert w['mile'] == pr['miles'][0]['id'] and w['due'] == '2026-12-16' and w['pri'] == 1
    sync = next(t for t in st(p)['T'] if t['title'] == 'Weekly sync')
    assert sync['meet'] and sync['rec'] == {'t': 'weekly', 'dow': [1]} and sync['due'] == MON and sync['dur'] == 30
    assert not any(t['title'] == 'Recruit testers' for t in st(p)['T'])
    p.click('#tu'); p.wait_for_timeout(250)
    assert not any(t['title'] in ('Write the spec', 'Weekly sync') for t in st(p)['T']) and not next(x for x in st(p)['P'] if x['id'] == 'p-moja').get('miles')

# ---------------- Language ----------------
FR_META = {'settings': {'id': 'settings', 'defRem': '15', 'morning': '08:00', 'digest': 'off', 'sound': 0, 'lang': 'fr'}}

@test('Language', 'Switch to French in Settings: menus, headings and dates follow')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00')
    p.click('#gear'); p.select_option('#s-lang', 'fr'); p.click('#stf button[type=submit]'); p.wait_for_timeout(200)
    assert p.inner_text('#hd') == 'Lundi 14 décembre'
    nav = p.inner_text('#nav'); assert 'Aujourd’hui' in nav and 'Projets' in nav
    assert p.get_attribute('#qa', 'placeholder') == 'Qu’y a-t-il à faire ?' and p.evaluate('document.documentElement.lang') == 'fr'
    p.click('#gear'); p.select_option('#s-lang', 'en'); p.click('#stf button[type=submit]'); p.wait_for_timeout(200)
    assert p.get_attribute('#qa', 'placeholder') == 'What needs doing?' and 'Today' in p.inner_text('#nav')

@test('Language', 'French quick-add: demain, dans 3 jours, la semaine prochaine, chaque lundi')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00', meta=FR_META)
    cases = {'Appeler Moja demain @10h': ('Appeler Moja', '2026-12-15'), 'Payer loyer dans 3 jours': ('Payer loyer', '2026-12-17'),
             'Bilan la semaine prochaine': ('Bilan', '2026-12-21'), 'Point équipe chaque lundi': ('Point équipe', '2026-12-14'),
             'Tester le jeu vendredi': ('Tester le jeu', '2026-12-18')}
    for txt, (title, due) in cases.items():
        o = p.evaluate('s=>__daybook.parse(s)', txt)
        assert o['title'] == title and o['due'] == due, (txt, o)
    assert p.evaluate("__daybook.parse('Point équipe chaque lundi').rec.dow[0]") == 1
    assert p.evaluate("__daybook.parse('Appeler Moja demain @10h').time") == '10:00'

@test('Language', 'FR/EN button beside Dictate switches the dictation language')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00')
    p.goto(URL + '#notes'); p.click('.nq [data-act=newNote][data-k=note]')
    assert p.inner_text('#nt-lang') == 'EN'
    p.click('#nt-lang'); p.wait_for_timeout(100); assert p.inner_text('#nt-lang') == 'FR'
    p.click('#nt-mic'); p.wait_for_timeout(300); assert p.evaluate('window.__srLang') == 'fr-FR'
    p.click('#nt-lang'); p.wait_for_timeout(500); assert p.inner_text('#nt-lang') == 'EN'

@test('Language', 'AI answers in the app’s language')
def _(X):
    c = X.ctx(); p = X.page(c, MON + 'T09:00:00', meta=FR_META)
    p.goto(URL + '#notes'); p.fill('#ask-q', 'mes idées ?'); p.press('#ask-q', 'Enter'); p.wait_for_selector('.answer .ans')
    assert X.ai_calls[-1]['lang'] == 'fr' and 'Effacer' in p.inner_text('.answer')


def main():
    res = []
    with sync_playwright() as pw:
        X = Ctx(pw)
        for cat, name, fn in sorted(TESTS, key=lambda x: x[1].startswith('No script errors')):
            if name.startswith('No script errors'):
                pass
            try:
                fn(X); res.append((cat, name, True, ''))
            except Exception as e:
                msg = (str(e) or e.__class__.__name__).split('\n')[0][:240]
                res.append((cat, name, False, msg))
        X.b.close()
    WEIGHTS = {'Capture': 11, 'Planning': 11, 'Recurrence': 7, 'Follow-ups': 7, 'Notifications': 11, 'Sync': 7, 'Notes': 11, 'AI': 9, 'Roadmap': 10, 'Language': 7, 'Mobile & quality': 9}
    total = 0
    out = {'categories': {}, 'tests': []}
    for cat, w in WEIGHTS.items():
        rs = [r for r in res if r[0] == cat]
        got = w * sum(r[2] for r in rs) / len(rs)
        total += got
        out['categories'][cat] = {'score': round(got, 1), 'of': w, 'passed': sum(r[2] for r in rs), 'tests': len(rs)}
    for r in res:
        out['tests'].append({'cat': r[0], 'name': r[1], 'pass': r[2], 'why': r[3]})
        print(('PASS ' if r[2] else 'FAIL ') + f'[{r[0]}] {r[1]}' + ('' if r[2] else f'  →  {r[3]}'))
    out['score'] = round(total, 1)
    print('\nCATEGORY SCORES')
    for k, v in out['categories'].items(): print(f"  {k:18s} {v['score']:5.1f}/{v['of']}  ({v['passed']}/{v['tests']})")
    print(f'\nTOTAL SCORE: {out["score"]}/100')
    json.dump(out, open(sys.argv[1] if len(sys.argv) > 1 else 'tests/ui-result.json', 'w'), indent=1)

main()
