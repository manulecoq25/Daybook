'use strict';
/* Daybook's AI helpers: tidy dictation, pull out a summary and tasks, draft a project plan, and
   answer questions across your notes. Uses the Claude API with ANTHROPIC_API_KEY (set in Render,
   never in the code). Each action forces one tool call, so the answer is always structured JSON. */

// Tolerate a key pasted with spaces, line breaks or quotes around it.
const KEY = () => String(process.env.ANTHROPIC_API_KEY || '').trim().replace(/^["']+|["']+$/g, '').trim();
/* A safe description of the key for the logs: its kind and length, never the key itself. */
function keyShape() {
  const raw = String(process.env.ANTHROPIC_API_KEY || ''), k = KEY();
  if (!raw) return 'not set';
  const kind = k.startsWith('sk-ant-api') ? 'API key' : k.startsWith('sk-ant-admin') ? 'ADMIN key (wrong kind: use an API key)' : 'not the usual sk-ant-api start (fine if calls work)';
  return `${kind}, ${k.length} characters${raw !== k ? ', spaces or quotes were removed' : ''}${/\s/.test(k) ? ', contains spaces inside (broken copy?)' : ''}`;
}
const BASE = () => (process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/$/, '');
const FAST = () => process.env.AI_MODEL_FAST || 'claude-haiku-5-5';
const SMART = () => process.env.AI_MODEL || 'claude-sonnet-5-5';
const enabled = () => !!KEY();

const LANGS = { fr: 'French', en: 'English' };
const str = (v, n) => (typeof v === 'string' ? v : '').slice(0, n);
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const isTime = (s) => typeof s === 'string' && /^\d{2}:\d{2}$/.test(s);

const TASK = {
  type: 'object',
  properties: {
    title: { type: 'string', description: 'Short task, starting with a verb' },
    project: { type: 'string', description: 'Exact existing project name, a short new name, or empty' },
    due: { type: 'string', description: 'YYYY-MM-DD, or empty when no date is said or clearly implied' },
    time: { type: 'string', description: 'HH:MM 24h, or empty' },
    pri: { type: 'integer', enum: [0, 1, 2], description: '0 normal, 1 high, 2 urgent' },
    wait: { type: 'string', description: 'Person or company we are waiting on, or empty' },
  },
  required: ['title'],
};

const ACTIONS = {
  clean: {
    model: FAST,
    tool: {
      name: 'tidy_text', description: 'Return the tidied text.',
      input_schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    },
    system: () => `You tidy text that someone dictated or typed in a hurry into their personal notebook.
Fix punctuation, capitals, spelling and obvious speech-recognition mistakes. Remove filler words (um, euh, ben, like, you know) and accidental repeats.
Break it into short paragraphs where the topic changes. Keep lines that start with "- " as list lines, and keep #tags exactly.
Never translate: French stays French, English stays English, mixed stays mixed. Never add ideas, headings or comments, and never drop content.`,
    user: (b) => `Tidy this text:\n"""${str(b.text, 20000)}"""`,
    clean: (r) => ({ text: str(r.text, 40000) }),
  },
  extract: {
    model: FAST,
    tool: {
      name: 'summary_and_tasks', description: 'Return the summary and the action items.',
      input_schema: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: 'At most three short sentences' },
          tasks: { type: 'array', items: TASK },
        },
        required: ['summary', 'tasks'],
      },
    },
    system: (b) => `You read a note from a busy founder and manager's notebook and pull out what needs doing.
Today is ${b.today}. Existing projects: ${JSON.stringify(b.projects || [])}.
Write the summary and task titles in ${LANGS[b.lang] || 'the same language as the note'}.
Only include real actions for the note's author: things to do, send, call, decide or chase. Split combined actions. Skip anything already marked done (✓).
Only set a date, time or priority when the note says or clearly implies it ("tomorrow", "Friday", "by the 20th", "urgent"). Use "wait" when the author is waiting on someone else.`,
    user: (b) => `Note title: ${str(b.title, 200) || '(none)'}\nNote:\n"""${str(b.text, 20000)}"""`,
    clean: (r) => ({ summary: str(r.summary, 1200), tasks: cleanTasks(r.tasks) }),
  },
  dump: {
    model: FAST,
    tool: {
      name: 'tasks', description: 'Return the tasks.',
      input_schema: {
        type: 'object',
        properties: {
          tasks: {
            type: 'array',
            items: {
              ...TASK,
              properties: {
                ...TASK.properties,
                rec: { type: 'string', enum: ['', 'daily', 'weekdays', 'weekly', 'biweekly', 'monthly'], description: 'Repeat, only when said' },
              },
            },
          },
        },
        required: ['tasks'],
      },
    },
    system: (b) => `You turn messy work notes (meeting notes, a WhatsApp message, a list) into a clean task list for a busy manager.
Today is ${b.today}. Existing projects: ${JSON.stringify(b.projects || [])}.
Write task titles in ${LANGS[b.lang] || 'the same language as the notes'}. Only set dates, times, repeats and priority when the notes say or clearly imply them. Split combined items. Skip chit-chat.`,
    user: (b) => `Notes:\n"""${str(b.text, 12000)}"""`,
    clean: (r) => ({ tasks: cleanTasks(r.tasks, true) }),
  },
  plan: {
    model: SMART,
    tool: {
      name: 'project_plan', description: 'Return the draft project.',
      input_schema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Project name, 2 to 5 words' },
          summary: { type: 'string', description: 'What the project is and what done looks like, 2 or 3 sentences' },
          mile: { type: 'string', description: 'First meaningful milestone' },
          mdate: { type: 'string', description: 'YYYY-MM-DD for that milestone, realistic' },
          tasks: { type: 'array', items: TASK, description: '4 to 8 concrete first tasks, in order' },
        },
        required: ['name', 'summary', 'tasks'],
      },
    },
    system: (b) => `You help a busy founder in West Africa turn a raw idea into a small, realistic project plan he can start this week.
Today is ${b.today}. Write everything in ${LANGS[b.lang] || 'the same language as the idea'}.
Keep it practical and lean: the first milestone should be reachable in 2 to 6 weeks. Tasks must be concrete next actions (call, draft, test, decide), not vague goals.
Give dates to the first two or three tasks only, spread over the coming days. Don't invent facts about people or numbers that aren't in the idea.`,
    user: (b) => `Idea title: ${str(b.title, 200) || '(none)'}\nIdea:\n"""${str(b.text, 12000)}"""`,
    clean: (r) => ({
      name: str(r.name, 60), summary: str(r.summary, 1500), mile: str(r.mile, 120),
      mdate: isDate(r.mdate) ? r.mdate : '', tasks: cleanTasks(r.tasks).slice(0, 12),
    }),
  },
  coach: {
    model: SMART,
    tool: {
      name: 'project_review', description: 'Return the progress check and the proposed next steps.',
      input_schema: {
        type: 'object',
        properties: {
          status: { type: 'string', description: 'Where the project stands, 2 or 3 plain sentences' },
          risks: { type: 'array', items: { type: 'string' }, description: 'Up to 3 risks or blockers, one short line each' },
          tasks: {
            type: 'array', description: '3 to 7 next steps in order, including meetings when they would move things',
            items: { ...TASK, properties: { ...TASK.properties, meeting: { type: 'boolean', description: 'true for a meeting or call to put in the agenda' } } },
          },
        },
        required: ['status', 'tasks'],
      },
    },
    system: (b) => `You are a seasoned project manager working alongside a busy founder in West Africa. You keep projects moving with small, concrete steps.
Today is ${b.today}. Write in ${LANGS[b.lang] || 'the language of the project'}.
Read the project, its tasks and notes. Judge progress honestly: what is done, what is late, what is stuck waiting on others, and whether the milestone is realistic.
Then propose the next steps: concrete tasks with realistic dates over the next two weeks, chases for people who owe something, and meetings or calls when a decision or alignment is needed (set meeting true, give a date and a time in working hours, avoid weekends).
Don't repeat tasks that already exist. Don't invent facts, names or numbers that aren't in the project.`,
    user: (b) => `Project:\n"""${str(b.text, 30000)}"""`,
    clean: (r) => ({
      status: str(r.status, 1500), risks: (Array.isArray(r.risks) ? r.risks : []).filter((x) => typeof x === 'string').slice(0, 3).map((x) => x.slice(0, 200)),
      tasks: cleanTasks(r.tasks, false, true).slice(0, 10),
    }),
  },
  thread: {
    model: SMART,
    tool: {
      name: 'catch_up', description: 'Return the catch-up.',
      input_schema: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: 'What was discussed, 2 to 4 short sentences' },
          decisions: { type: 'array', items: { type: 'string' }, description: 'Decisions taken, one short line each' },
          ideas: { type: 'array', items: { type: 'string' }, description: 'Ideas worth keeping from a brainstorm, one line each' },
          tasks: {
            type: 'array', description: 'Action items agreed or clearly needed',
            items: { ...TASK, properties: { ...TASK.properties, who: { type: 'string', description: 'Exact name of the team member who owns it, or empty' }, meeting: { type: 'boolean' } } },
          },
        },
        required: ['summary', 'decisions', 'tasks'],
      },
    },
    system: (b) => `You help a small team keep up with their conversations and turn talk into action. Today is ${b.today}.
Team members: ${JSON.stringify(b.people || [])}. Write in ${LANGS[b.lang] || 'the language of the conversation'}.
Read the conversation. Summarise it briefly, list decisions actually taken, keep good ideas if it was a brainstorm, and list action items with an owner (exact member name) when the conversation says or clearly implies who, and dates only when said. Mark meetings or calls with meeting true. Don't invent anything.`,
    user: (b) => `Conversation:\n"""${str(b.text, 40000)}"""`,
    clean: (r, b) => ({
      summary: str(r.summary, 2000),
      decisions: (Array.isArray(r.decisions) ? r.decisions : []).filter((x) => typeof x === 'string').slice(0, 10).map((x) => x.slice(0, 300)),
      ideas: (Array.isArray(r.ideas) ? r.ideas : []).filter((x) => typeof x === 'string').slice(0, 10).map((x) => x.slice(0, 300)),
      tasks: (Array.isArray(r.tasks) ? r.tasks : []).slice(0, 20).map((x, i) => ({ ...cleanTasks([x], false, true)[0], who: (b.people || []).includes(x && x.who) ? x.who : '' })).filter((x) => x.title),
    }),
  },
  assist: {
    model: SMART,
    tool: {
      name: 'agenda_plan', description: 'Return the reply and the proposed changes.',
      input_schema: {
        type: 'object',
        properties: {
          reply: { type: 'string', description: 'One or two short sentences to the user about what you propose' },
          actions: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                op: { type: 'string', enum: ['add', 'move', 'done'], description: 'add a new task or meeting, move an existing task (new date/time), or mark one done' },
                id: { type: 'string', description: 'For move/done: the exact id of an existing task from the list; empty for add' },
                title: { type: 'string', description: 'For add: short title starting with a verb or "Meeting:"; for move/done: the task title' },
                due: { type: 'string', description: 'YYYY-MM-DD or empty' },
                time: { type: 'string', description: 'HH:MM 24h or empty' },
                project: { type: 'string', description: 'Exact existing project name or empty' },
                who: { type: 'string', description: 'Exact team member name it is assigned to, or empty' },
                meeting: { type: 'boolean', description: 'true for a meeting or call' },
                pri: { type: 'integer', enum: [0, 1, 2] },
              },
              required: ['op', 'id', 'title', 'due', 'time', 'project', 'who', 'meeting', 'pri'],
            },
          },
        },
        required: ['reply', 'actions'],
      },
    },
    system: (b) => `You are the planning assistant inside Daybook, the user's task and calendar app. The user is a busy founder in West Africa.
Today is ${b.today}. Working hours are 08:00 to 18:00, Monday to Friday, unless the user says otherwise. Write the reply and new titles in ${LANGS[b.lang] || 'the language of the request'}.
Turn the request into concrete changes to the agenda: add tasks or meetings, move existing tasks to a date and time, or mark tasks done.
Check the agenda below before choosing times: don't overlap timed items (count meetings as 1 hour and timed tasks as 30 minutes unless said), keep some room each day, and put the most urgent or late work first.
For "plan my day/week" requests, spread the open tasks without dates and the late ones over the coming days, at most about 6 timed items a day.
Only use ids that appear in the agenda for move and done. Only use project names and team member names from the lists. Never invent people, facts or numbers.
If the request is unclear or impossible, propose nothing and say what you need in the reply.`,
    user: (b) => `Agenda and open tasks:\n"""${str(b.text, 30000)}"""\n\nProjects: ${JSON.stringify(b.projects || [])}\nTeam members: ${JSON.stringify(b.people || [])}\n\nRequest: ${str(b.question, 1500)}`,
    clean: (r, b) => {
      const ids = new Set(b.ids || []);
      const actions = (Array.isArray(r.actions) ? r.actions : []).filter((x) => x && ['add', 'move', 'done'].includes(x.op)).slice(0, 30).map((x) => ({
        op: x.op, id: x.op === 'add' ? '' : str(x.id, 100), title: str(x.title, 300).trim(),
        due: isDate(x.due) ? x.due : '', time: isTime(x.time) ? x.time : '',
        project: (b.projects || []).includes(x.project) ? x.project : '', who: (b.people || []).includes(x.who) ? x.who : '',
        meet: x.meeting === true, pri: [0, 1, 2].includes(x.pri) ? x.pri : 0,
      })).filter((x) => (x.op === 'add' ? !!x.title : ids.has(x.id)) && (x.op !== 'move' || x.due));
      return { reply: str(r.reply, 1500), actions };
    },
  },
  roadmap: {
    model: SMART,
    tool: {
      name: 'roadmap', description: 'Return the draft roadmap.',
      input_schema: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: 'The plan in 2 or 3 sentences: goal, phases, end date' },
          milestones: {
            type: 'array', description: '3 to 7 milestones in date order',
            items: {
              type: 'object',
              properties: {
                key: { type: 'string', description: 'Short unique key like m1, m2' },
                title: { type: 'string', description: 'Outcome-style milestone, e.g. "Beta in 20 testers’ hands"' },
                date: { type: 'string', description: 'YYYY-MM-DD target date' },
                desc: { type: 'string', description: 'What done means, one sentence' },
              },
              required: ['key', 'title', 'date', 'desc'],
            },
          },
          cadence: {
            type: 'array', description: '1 to 3 recurring meetings that fit the project rhythm',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                freq: { type: 'string', enum: ['daily', 'weekdays', 'weekly', 'biweekly', 'monthly'] },
                dow: { type: 'integer', description: '0 Sunday … 6 Saturday, for weekly/biweekly' },
                dom: { type: 'integer', description: 'Day of month 1–28, for monthly' },
                time: { type: 'string', description: 'HH:MM 24h' },
                dur: { type: 'integer', enum: [15, 30, 45, 60, 90] },
                agenda: { type: 'string', description: 'Standing agenda, one short line' },
              },
              required: ['title', 'freq', 'dow', 'dom', 'time', 'dur', 'agenda'],
            },
          },
          tasks: {
            type: 'array', description: 'Concrete tasks, 2 to 5 per milestone, the first ones dated',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                milestone: { type: 'string', description: 'key of its milestone' },
                due: { type: 'string', description: 'YYYY-MM-DD or empty' },
                pri: { type: 'integer', enum: [0, 1, 2] },
                who: { type: 'string', description: 'Exact team member name or empty' },
              },
              required: ['title', 'milestone', 'due', 'pri', 'who'],
            },
          },
        },
        required: ['summary', 'milestones', 'cadence', 'tasks'],
      },
    },
    system: (b) => `You are a senior project manager helping a busy founder in West Africa turn a project into a realistic roadmap.
Today is ${b.today}. Write in ${LANGS[b.lang] || 'the language of the project'}.
Build: outcome-based milestones with realistic dates (respect any deadline the user gives; otherwise plan 1 to 4 months), a meeting cadence that fits the team size and pace (for example a weekly team sync, a short daily check-in only if it is intense, a monthly review with partners), and concrete tasks for each milestone with the first ones dated in the next two weeks.
Working days are Monday to Friday, meetings in working hours. Keep what already exists in mind: don't duplicate existing milestones or tasks, and build on what is done.
Only assign tasks to team members listed: ${JSON.stringify(b.people || [])}. Don't invent facts, names or numbers.`,
    user: (b) => `Project:\n"""${str(b.text, 30000)}"""\n\nGoal and constraints from the user: ${str(b.question, 2000) || '(none given)'}`,
    clean: (r, b) => {
      const miles = (Array.isArray(r.milestones) ? r.milestones : []).filter((m) => m && m.title).slice(0, 10).map((m, i) => ({
        key: str(m.key, 20) || 'm' + (i + 1), title: str(m.title, 120).trim(), date: isDate(m.date) ? m.date : '', desc: str(m.desc, 400) }));
      const keys = new Set(miles.map((m) => m.key));
      const cadence = (Array.isArray(r.cadence) ? r.cadence : []).filter((c) => c && c.title && ['daily', 'weekdays', 'weekly', 'biweekly', 'monthly'].includes(c.freq)).slice(0, 4).map((c) => ({
        title: str(c.title, 120).trim(), freq: c.freq, dow: Number.isInteger(c.dow) && c.dow >= 0 && c.dow <= 6 ? c.dow : 1,
        dom: Number.isInteger(c.dom) && c.dom >= 1 && c.dom <= 28 ? c.dom : 1, time: isTime(c.time) ? c.time : '09:00',
        dur: [15, 30, 45, 60, 90].includes(c.dur) ? c.dur : 30, agenda: str(c.agenda, 300) }));
      const tasks = (Array.isArray(r.tasks) ? r.tasks : []).filter((t) => t && t.title).slice(0, 40).map((t) => ({
        title: str(t.title, 300).trim(), milestone: keys.has(t.milestone) ? t.milestone : '', due: isDate(t.due) ? t.due : '',
        pri: [0, 1, 2].includes(t.pri) ? t.pri : 0, who: (b.people || []).includes(t.who) ? t.who : '' }));
      return { summary: str(r.summary, 1500), milestones: miles, cadence, tasks };
    },
  },
  ask: {
    model: SMART,
    tool: {
      name: 'answer', description: 'Return the answer and the notes it relies on.',
      input_schema: {
        type: 'object',
        properties: {
          answer: { type: 'string', description: 'Direct answer, short paragraphs or "- " lines' },
          notes: { type: 'array', items: { type: 'string' }, description: 'ids of the notes the answer uses, most useful first' },
        },
        required: ['answer', 'notes'],
      },
    },
    system: (b) => `You answer questions about the user's own notebook: journal entries, ideas and notes. Today is ${b.today}.
Answer only from the notes given. If they don't hold the answer, say so plainly. Be brief and concrete, and mention dates when they help.
Reply in ${LANGS[b.lang] || 'the language of the question'}. List the ids of the notes you used.`,
    user: (b) => `My notes:\n${b.context}\n\nQuestion: ${str(b.question, 1000)}`,
    clean: (r, b) => ({ answer: str(r.answer, 6000), notes: (Array.isArray(r.notes) ? r.notes : []).filter((id) => b.ids.has(id)).slice(0, 8) }),
  },
};

function cleanTasks(list, withRec, withMeet) {
  return (Array.isArray(list) ? list : []).filter((x) => x && typeof x.title === 'string' && x.title.trim()).slice(0, 40).map((x) => ({
    title: x.title.trim().slice(0, 300), project: str(x.project, 60).trim(), due: isDate(x.due) ? x.due : '',
    time: isTime(x.time) ? x.time : '', pri: [0, 1, 2].includes(x.pri) ? x.pri : 0, wait: str(x.wait, 80).trim(),
    ...(withMeet && x.meeting === true ? { meet: true } : {}),
    ...(withRec && ['daily', 'weekdays', 'weekly', 'biweekly', 'monthly'].includes(x.rec) ? { rec: x.rec } : {}),
  }));
}

/* The notes sent with a question: newest first, about 60,000 characters at most. */
function notesContext(notes, projects) {
  const names = new Map(projects.map((p) => [p.id, p.name]));
  const ids = new Set();
  let out = '', left = 60000;
  for (const n of notes) {
    const date = n.day || (n.upd ? new Date(n.upd).toISOString().slice(0, 10) : '');
    const head = `<note id="${n.id}" kind="${n.kind || 'note'}" date="${date}"${names.get(n.proj) ? ` project="${String(names.get(n.proj)).replace(/"/g, "'")}"` : ''}>`;
    const body = `${n.title ? n.title + '\n' : ''}${String(n.body || '').slice(0, 6000)}`;
    const piece = `${head}\n${body}\n</note>\n`;
    if (piece.length > left) break;
    out += piece; left -= piece.length; ids.add(n.id);
  }
  return { context: out || '(no notes yet)', ids };
}

/* Strict JSON schemas need every object closed (no extra keys). */
function strict(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  const out = Array.isArray(schema) ? schema.map(strict) : { ...schema };
  if (!Array.isArray(out)) {
    if (out.type === 'object') { out.additionalProperties = false; for (const k of Object.keys(out.properties || {})) out.properties[k] = strict(out.properties[k]); }
    if (out.items) out.items = strict(out.items);
  }
  return out;
}
function firstJson(text) {
  try { return JSON.parse(text); } catch (e) { /* fall through */ }
  const m = String(text || '').match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch (e) { /* fall through */ } }
  return null;
}
async function call(a, b, structured) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000);
  const body = {
    model: a.model(), max_tokens: 4000,
    system: a.system(b) + (structured ? '' : `\nReply with one JSON object only, no prose, matching this JSON schema: ${JSON.stringify(a.tool.input_schema)}`),
    messages: [{ role: 'user', content: a.user(b) }],
  };
  if (structured) body.output_config = { format: { type: 'json_schema', schema: strict(a.tool.input_schema) } };
  try {
    return await fetch(BASE() + '/v1/messages', {
      method: 'POST', signal: ctrl.signal,
      headers: { 'content-type': 'application/json', 'x-api-key': KEY(), 'anthropic-version': '2023-06-01' },
      body: JSON.stringify(body),
    });
  } catch (e) {
    throw Object.assign(new Error('The AI service didn’t answer. Try again.'), { code: 502 });
  } finally { clearTimeout(timer); }
}
async function run(action, b) {
  const a = ACTIONS[action];
  if (!a) throw Object.assign(new Error('Unknown action'), { code: 400 });
  let r = await call(a, b, true), detail = '';
  if (r.status === 400) { // a schema the API won't take: ask for plain JSON instead
    detail = await r.text().catch(() => '');
    if (/output_config|schema|json/i.test(detail)) { console.error('AI schema refused, retrying as plain JSON:', detail.slice(0, 200)); r = await call(a, b, false); detail = ''; }
  }
  if (!r.ok) {
    if (!detail) detail = await r.text().catch(() => '');
    console.error('AI', r.status, detail.slice(0, 300));
    const msg = r.status === 401 ? 'The AI key in Render isn’t valid.' : r.status === 429 ? 'The AI is busy. Try again in a minute.'
      : /credit|billing/i.test(detail) ? 'The AI account has no credit left.' : 'The AI couldn’t do that right now.';
    throw Object.assign(new Error(msg), { code: 502 });
  }
  const data = await r.json();
  const text = (data.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
  const use = (data.content || []).find((c) => c.type === 'tool_use');
  const out = use && use.input ? use.input : firstJson(text);
  if (!out || typeof out !== 'object') { console.error('AI unreadable answer', data.stop_reason, text.slice(0, 200)); throw Object.assign(new Error('The AI gave an unreadable answer. Try again.'), { code: 502 }); }
  return a.clean(out, b);
}

module.exports = { enabled, keyShape, run, notesContext, cleanTasks, ACTIONS };
