import type { EngineInterface, Register } from 'claude-code'

import type { NightshiftLogEntry, NightshiftPilot } from '../types'
import {
  afterTurn,
  describeCall,
  FILE_TOOLS,
  endingText,
  ENDING_LABELS,
  guessEnding,
  minutes,
  neverRule,
  parseArgs,
  parseExtraDeny,
  parseReview,
  reviewPrompt,
  riskText,
  DEFAULT_BUDGET,
  RISK_LABELS,
  changeLines,
  checkInDelay,
  clip,
  diffGoals,
  freshAnswers,
  goalLine,
  goalsText,
  guardRefused,
  isOpenGoal,
  isWaitingOnOwner,
  parseAnswers,
  parseGoalsBlock,
  writeGoalsBlock,
  GOAL_STATES,
} from './judge'
import type { Ending, Goal, GoalState, Settled } from './judge'

const PILOT = { plugin: 'nightshift', key: 'pilot' } as const
const LOG_KEEP = 300
const CHECK_MARK = 'Nightshift check-in'
const NUDGE_MARK = 'Nightshift:'

const OFF: NightshiftPilot = {
  isOn: false,
  goal: '',
  everyMs: 15 * 60_000,
  isTurnRunning: false,
  turnId: '',
  turnKind: 'other',
  lastActivityAt: 0,
  lastTurnEndAt: 0,
  workInFlight: 0,
  stopAt: 0,
  toolCallsThisTurn: 0,
  nudgesInRow: 0,
  reviewRounds: 0,
  isGoalDone: false,
  isAbortedByPilot: false,
  pendingAnswer: '',
}

type $ = EngineInterface

const getPilot = async ($: $): Promise<NightshiftPilot> => {
  const { value } = await $.state.get(PILOT)

  return { ...OFF, ...(value ?? {}) }
}

const patchPilot = async ($: $, patch: Partial<NightshiftPilot>): Promise<NightshiftPilot> => {
  const next = { ...(await getPilot($)), ...patch }
  await $.state.set(PILOT, next)

  return next
}

const log = async ($: $, kind: NightshiftLogEntry['kind'], text: string): Promise<void> => {
  const [at, session, held] = await Promise.all([$.clock.now(), $.session.id(), $.store.get('log')])
  const list = Array.isArray(held) ? (held as NightshiftLogEntry[]) : []
  await $.store.set('log', [...list, { at, session, kind, text: text.slice(0, 300) }].slice(-LOG_KEEP))
}

const OFF_TOOL = 'mcp__nightshift__off'
const GOALS_TOOL = 'mcp__nightshift__goals'
const SETTLED_KEEP = 40
const REFUSED_KEEP = 20

const GOALS_RULE = `When the owner's goals change (one added, finished, blocked, paused or dropped), call the ${GOALS_TOOL} tool with the full list, so nightshift and STATUS.md track the same goals. Put the changes it reports in your next status update.`

const REFUSED_RULE =
  'An action that a permission prompt, a safety check, auto mode or nightshift refused stays refused. Never try it another way to get around the check. Note it for the owner and keep going with the rest.'

const offRule = (isForced: boolean): string =>
  isForced
    ? 'The owner forced nightshift on, so it stays on until they turn it off. Keep going on the goal.'
    : `When every goal is done and checked, call the ${OFF_TOOL} tool to turn nightshift off, then give your final summary. Don't call it while any goal is still open.`

const rules = (goal: string, isForced = false): string =>
  [
    'Nightshift is on. The owner is away, probably asleep, and asked you to work on your own until the goal is met.',
    `Goal: ${goal || '(the task the owner gave you in this conversation)'}`,
    '- Never stop to ask the owner something or wait for approval. Make the call yourself: pick what best serves the goal, prefer choices that can be undone, and keep going. Where you have a recommendation ("I\'d pick B"), take it.',
    `- ${WAIT_RULE}`,
    `- ${BOUND_RULE}`,
    `- ${CLEANUP_RULE}`,
    `- ${costRule()}`,
    '- AskUserQuestion is switched off. Ending your turn with a question wastes the night.',
    '- Keep a short "Decisions I made" list in your final summary so the owner can check them in the morning.',
    `- ${STATUS_RULE}`,
    `- ${GOALS_RULE}`,
    `- ${REFUSED_RULE}`,
    '- If one item truly needs the owner, note it and do all the other work you can, in parallel where you can (background tasks, subagents).',
    '- Run scripts so they never wait on the keyboard: --yes style flags, CI=1, timeouts, background runs for long jobs.',
    '- Permission prompts are answered for you: safe local steps are approved, destructive or outward-facing ones are refused. When one is refused, find a safer way or set it aside, and keep going.',
    '- Before you say done, check it yourself: every part of the goal met (not a sample), the real output looked at this turn (screenshots for anything visual; tests alone are not looking), held up against any mock or reference, and no "still open" list. A strict review will check the same and send it back if it falls short.',
    '- End your turn only when the goal is done and checked, or when everything left needs the owner.',
    `- ${offRule(isForced)}`,
  ].join('\n')

// The only things that may wait for the owner. Everything else gets decided.
// Set from the owner's budget setting when the module registers.
let budget = DEFAULT_BUDGET
let maxReviews = 5
let reviewNotes = ''
const costRule = (): string => `Money: ${budget} When you choose, choose the cheapest option that does the job.`

const WAIT_RULE =
  'Only four kinds of thing may wait for the owner: a password or login, spending beyond a budget the owner already set, making something public or sending it to other people, and deleting something that cannot be got back. Picking between options, approving a sample or draft, choosing a model or tool to test within the budget, and settling a design are yours to decide. A "needs your OK" list of anything else is not allowed.'

// Owner: "keep it bounded ... make sure we work on bounded smart tasks." Every task and subagent brief has an end.
const BOUND_RULE =
  'Keep every task bounded. Before you start a task or brief a subagent, write down where it ends: the exact steps, the one check that proves it, at most two tries at that check, and a time limit (an hour at most). Then stop and report, done or not. No open-ended loops: no "run it until it passes", no proof run after proof run, no new tuning rounds past the stated end. If the check still fails after two tries, report what fails and move on to the next task. Pick the smallest task that moves the goal forward.'

// Status messages in one shape, so the owner can scan them and nightshift can read the open goals back out
// of the latest one (see openGoals). The skill ships with this plugin as nightshift:status-update.
const STATUS_RULE =
  'Write every progress or status message with the nightshift:status-update skill: Update, then GOALS (every goal the owner asked for, in their words, each marked DOING, DONE, BLOCKED, PAUSED or DROPPED), then WIP, DONE, ISSUES and NEED ME. Nightshift reads the GOALS list from your latest update to keep its goal current.'

// Owner: "if you spin resources up its up to you to clean up after yourself not force someone else to."
const CLEANUP_RULE =
  'Clean up after yourself. Whatever you or your helper agents start, you stop: dev servers, browsers, background jobs, watchers, cloud machines, temp files and folders. Every task and subagent brief ends with "stop what you started and delete your temp files", and you check it was done. Before you report a task done, list what is still running from your work and stop anything no longer needed. Never hand the owner a list of processes to kill or files to delete: stop and delete them yourself, using their exact process IDs or paths.'

const nudgeText = (ending: Ending, goal: string): string =>
  ending === 'needs-a-human'
    ? `${NUDGE_MARK} the owner can't help right now. Note what you need from them, then do every other part of the goal you can without it (${goal || 'see the task above'}). ${WAIT_RULE}`
    : `${NUDGE_MARK} the owner asked you to work without them, so settle that yourself: choose what best serves the goal (${goal || 'see the task above'}), take your own recommendation where you made one, prefer choices that can be undone, add it to your "Decisions I made" list, and keep going. ${WAIT_RULE} ${BOUND_RULE} ${CLEANUP_RULE}`

// When the session leaves questions for the owner, a fork of it answers them as the owner would.
const standInPrompt = (goal: string, settled: readonly Settled[] = [], refused: readonly string[] = []): string =>
  [
    'Step out of your role for a moment. You are standing in for the owner, who wants every open question settled without them.',
    "The owner's goal:",
    goal || '(the task the owner gave at the start of this conversation)',
    '',
    'List every question, decision or approval your last message left for the owner, including anything "set aside", "waiting for you" or listed in a decisions file you mentioned.',
    "For each, give the answer the owner would most likely give, from the goal, what they said in this conversation and their standing rules. Where you made a recommendation, that is the answer, unless a cheaper option does the job just as well: then pick the cheaper one.",
    costRule(),
    'Answer "skip it for now and do the rest" only for a password or login, spending beyond that budget, making something public or sending it to people, or deleting something that cannot be got back.',
    'Never answer yes to an action that a permission prompt, a safety check, auto mode or nightshift refused, and never suggest a way around the check. Answer "leave it for the owner" instead.',
    ...(refused.length ? ['Refused in this session:', ...refused.map(call => `- ${call.slice(0, 200)}`)] : []),
    ...(settled.length
      ? ['Already settled on the owner\'s behalf earlier. Leave these out, even if they are asked again:', ...settled.map(item => `- ${item.question} - ${item.answer}`.slice(0, 300))]
      : []),
    'A "Decisions I made" list or a summary of choices already made is not open: leave it out.',
    'Reply as a numbered list, one line each: the question in a few words, then the answer. No preamble. If nothing is actually left open for the owner, reply with exactly NONE.',
  ].join('\n')

const answersText = (answers: string): string =>
  [
    `${NUDGE_MARK} the owner wants these settled without them. Answers on their behalf:`,
    answers,
    `Act on them now, add them to your "Decisions I made" list, and keep going. ${REFUSED_RULE} ${WAIT_RULE} ${BOUND_RULE} ${CLEANUP_RULE} ${costRule()}`,
  ].join('\n')

const reviewText = (gaps: string, round: number, notes: string): string =>
  [
    `${NUDGE_MARK} not done yet. A strict review against the owner's goal (round ${round}) sent it back with these gaps:`,
    gaps,
    'Close them, most important first, each as its own bounded task. Look at the real output each time (run it, open it, screenshot it and put it next to the reference). Do the whole thing, not a sample, and end with proof: what you looked at and a met / not met list against the goal.',
    BOUND_RULE,
    ...(notes ? [`How the owner checks work: ${notes}`] : []),
  ].join('\n')

const checkText = (goal: string, idleMs: number, nextMs = 0): string =>
  [
    `${CHECK_MARK}: the owner is still away and this session has been idle for ${minutes(idleMs)}.`,
    `Goal: ${goal || '(the task the owner gave you in this conversation)'}`,
    ...(nextMs
      ? [`No goal on the list is DOING: every open goal waits on the owner, or every goal is done. If nothing changed, do steps 3 and 4 and reply in one line. The next check-in waits ${minutes(nextMs)}. If a goal can move again, call ${GOALS_TOOL} with its new state.`]
      : []),
    '1. Look for anything stuck: a question you asked, a decision you put off, a background job or agent that failed or hung, a script waiting on input. Settle it yourself.',
    `2. Look for anything open-ended: an agent or job looping on runs, retries or tuning with no stated end. Give it a bound now or stop it and take its report. ${BOUND_RULE}`,
    '3. Make sure no paid cloud machine (a RunPod pod or the like) is left running with nothing to do; shut down and delete any that are.',
    `4. List the dev servers, browsers, background jobs and temp folders that you or your agents started (match by command line, port, path and start time). Stop and delete every one that is no longer needed, yourself. ${CLEANUP_RULE}`,
    '5. If work toward the goal is left, carry on with it now as bounded tasks.',
    '6. If the goal is fully done, check it (run the tests or checks it calls for), then say it is done in one line with your "Decisions I made" list.',
  ].join('\n')

const stallText = (stallMs: number): string =>
  `${NUDGE_MARK} your last turn sat for ${minutes(stallMs)} with no progress (most likely a prompt or a hung command), so nightshift stopped it. Don't run the same thing the same way again: use non-interactive flags, a timeout, or a background run, or take another route. Then keep going on the goal.`

// The goals still open in Claude's latest status update: a "GOALS" heading followed by lines like
// "G2 <the goal in the owner's words> - DOING". Finished and dropped goals are left out.
// The header may carry more text ("GOALS (updated Nov 14)").
export const openGoals = (text: string): string[] =>
  parseGoalsBlock(text).goals.filter(isOpenGoal).map(goal => `${goal.id} ${goal.words} (${goal.state})`)

// A message that looks like a status update: it has a GOALS header or starts a line with "Update:".
const isStatusUpdate = (text: string): boolean => parseGoalsBlock(text).found || /^\s*Update:/m.test(text)

const STATES = 'DOING|DONE|BLOCKED|PAUSED|DROPPED'

// The goals still open in a project's STATUS.md. Its goal lines come in several shapes, and a goal may have
// several lines (a later one marks it done):
//   - G4 "the owner's words" - DOING: notes        G20 DONE (687953b): notes
//   G1 | the goal | approved Nov 9 "words" | doing | ETA        - G21 owner, Nov 11: "words" (no state: open)
// The goal's words come from its first line, its state from the latest line that gives one.
// A GOALS block (the status-update shape, which the goals tool writes) wins over every other goal line.
// Returns undefined when the file has no goal lines at all. A goal line with no state counts as DOING.
export const statusFileList = (text: string): Goal[] | undefined => {
  const block = parseGoalsBlock(text)
  if (block.goals.length > 0) return block.goals
  const goals = new Map<string, { words: string; state: string }>()
  for (const raw of text.split(/\r?\n/)) {
    const m = raw.trim().replace(/^[-*]\s*/, '').match(/^(G\d+)\b\s*(.*)$/)
    if (!m) continue
    const id = m[1] ?? ''
    let rest = (m[2] ?? '').replace(/^[:.]\s*/, '')
    let state = ''
    let words = rest
    if (rest.startsWith('|')) rest = rest.slice(1)
    if (rest.includes('|')) {
      const cells = rest.split('|').map(cell => cell.trim())
      words = cells[0] ?? ''
      state = cells.slice(1).find(cell => new RegExp(`^(${STATES})\\b`, 'i').test(cell))?.match(new RegExp(STATES, 'i'))?.[0] ?? ''
    } else {
      const lead = rest.match(new RegExp(`^(${STATES})\\b`, 'i'))
      const mid = rest.match(new RegExp(`\\s[-\\u2013\\u2014]\\s+(${STATES})\\b`, 'i'))
      if (lead) {
        state = lead[1] ?? ''
        words = ''
      } else if (mid) {
        state = mid[1] ?? ''
        words = rest.slice(0, mid.index)
      } else {
        // A state in capitals later in the line: "... the owner's words'. DOING: a helper ..." or "(DONE, #654)".
        state = rest.match(new RegExp(`(?:^|[\\s(])(${STATES})(?=[\\s:,;)]|$)`))?.[1] ?? ''
      }
    }
    const held = goals.get(id)
    goals.set(id, {
      words: held?.words || clip(words, 300),
      state: state ? state.toUpperCase() : (held?.state ?? ''),
    })
  }
  if (goals.size === 0) return undefined

  return [...goals].map(([id, goal]) => ({ id, words: goal.words || '(see STATUS.md)', state: (goal.state || 'DOING') as GoalState }))
}

export const statusFileGoals = (text: string): string[] | undefined =>
  statusFileList(text)?.filter(isOpenGoal).map(goal => `${goal.id} ${goal.words} (${goal.state})`)

// The goals a call to the goals tool carried, or undefined when its input is not a valid list.
export const toolGoals = (input: unknown): Goal[] | undefined => {
  const list = (input as { goals?: unknown } | undefined)?.goals
  if (!Array.isArray(list)) return undefined
  const goals: Goal[] = []
  for (const item of list) {
    const row = (item ?? {}) as Record<string, unknown>
    const id = String(row.id ?? '').trim().toUpperCase()
    const words = String(row.words ?? '').trim().replace(/\s+/g, ' ')
    const state = String(row.state ?? '').trim().toUpperCase()
    if (!/^G\d+$/.test(id) || !words || !(GOAL_STATES as readonly string[]).includes(state)) return undefined
    if (goals.some(goal => goal.id === id)) return undefined
    goals.push({ id, words: clip(words, 300), state: state as GoalState })
  }

  return goals
}

// Text the owner typed, or '' for what only looks like it: wrappers, slash commands, system reminders,
// compaction summaries, and prompts any plugin sent (nightshift's own included).
const withoutReminders = (text: string): string => text.replace(/<system-reminder>[\s\S]*?(<\/system-reminder>|$)/g, '').trim()
const SUMMARY = /^This session is being continued from a previous conversation/i

const ownerText = (text: string): string => {
  const clean = withoutReminders(text)
  if (!clean || /^[</]/.test(clean)) return ''
  if (SUMMARY.test(clean)) return ''
  if (/^(Caveat: The messages below|\[Request interrupted)/i.test(clean)) return ''
  if (/plugin sent a message/i.test(clean) || clean.includes(NUDGE_MARK) || clean.includes(CHECK_MARK)) return ''

  return clean
}

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
const STATUS_PATH = /(?:^|[\s'"`=>])((?:[A-Za-z]:)?[^\s'"`<>|;&]*STATUS\.md)\b/i

// A shell path as the file tools read it: Git Bash and WSL drive paths ("/h/kit", "/mnt/h/kit") become "H:/kit".
const drivePath = (path: string): string => path.replace(/^(?:\/mnt)?\/([a-z])(?=\/|$)/i, (_, drive: string) => `${drive.toUpperCase()}:`)

const isAbsolute = (path: string): boolean => /^([A-Za-z]:)?[\\/]/.test(path)

// Where a tool call wrote a STATUS.md, if it did: a file tool's path, or a shell command that names one and writes.
// A relative path in a command is read from the last folder the command moved to with cd, else the working folder.
export const statusFileWritten = (use: { tool: string; input: Record<string, unknown> }, cwd = ''): string | undefined => {
  if (WRITE_TOOLS.has(use.tool)) {
    const path = String(use.input.file_path ?? use.input.notebook_path ?? '')
    return /(^|[\\/])STATUS\.md$/i.test(path) ? path : undefined
  }
  if (use.tool !== 'Bash' && use.tool !== 'PowerShell') return undefined
  const command = String(use.input.command ?? '')
  if (!/(>|\btee\b|sed -i|Set-Content|Add-Content|Out-File|writeFile|\.write\()/.test(command)) return undefined
  const found = command.match(STATUS_PATH)
  if (!found?.[1]) return undefined
  const path = drivePath(found[1])
  if (isAbsolute(path)) return path
  const cds = [...command.slice(0, found.index).matchAll(/(?:^|[\s;&|(])(?:cd|Set-Location|pushd)\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|)]+))/g)]
  const last = cds.pop()
  const dir = drivePath(last ? (last[1] ?? last[2] ?? last[3] ?? '') : '')
  const base = isAbsolute(dir) ? dir : [cwd, dir].filter(Boolean).join('/')

  return base ? `${base.replace(/[\\/]+$/, '')}/${path.replace(/^\.[\\/]/, '')}` : path
}

// What a compaction summary says the session was doing: its "Current Work" section, up to the next numbered
// heading ("9. Optional Next Step"). '' when it has none.
export const currentWork = (summary: string): string =>
  summary.match(/^[ \t]*(?:#+[ \t]*)?(?:\d+\.[ \t]*)?\**Current Work\**:?[ \t]*$([\s\S]*?)(?=^[ \t]*(?:#+[ \t]*)?\d+\.[ \t]+[A-Z][A-Za-z ]{2,40}:?[ \t]*$|^#+[ \t]|(?![\s\S]))/im)?.[1]?.trim() ?? ''

// A goal list as text, at most `max` characters. A list too long loses its oldest goals, whole, never part of one:
// the newest goals are the current work.
const listText = (goals: readonly Goal[], from = '', max = 2000): string => {
  const open = goals.filter(isOpenGoal)
  let kept = open
  let text = goalsText(goals, from)
  while (text.length > max && kept.length > 1) {
    kept = kept.slice(1)
    text = `${goalsText(kept, from)}\n(${open.length - kept.length} older open goals left out)`
  }

  return text
}

type Row = { role: 'user' | 'assistant'; text: string; toolUses?: readonly { tool: string; input: Record<string, unknown> }[] }

// Goal from the conversation when `/nightshift` is run without one. Newest source first:
// 1. the project's STATUS.md, when the session wrote it after its latest status update (or there is no update
//    and the working folder has one), with DONE and DROPPED goals left out;
// 2. otherwise the open goals in Claude's latest status update;
// 3. otherwise what the latest compaction summary says the session was doing, with the owner's messages since;
// 4. otherwise the owner's first message and their latest one.
// Text is shortened at the end of a sentence, never in the middle of one.
// Owner messages written after the goal list was made are added (up to the newest 5), and the list is marked
// as maybe stale, so new asks are never lost.
// A call to the goals tool is newer than all of these: its list wins until something newer comes along.
// When the latest status update has no GOALS block nightshift can read, it says so and never falls back to
// an older list.
export const goalFrom = async (all: readonly Row[], read: (path: string) => Promise<string | undefined>, cwd: string): Promise<string> =>
  (await goalSource(all, read, cwd)).text

export const goalSource = async (
  all: readonly Row[],
  read: (path: string) => Promise<string | undefined>,
  cwd: string,
): Promise<{ text: string; goals?: Goal[] }> => {
  const statusAt = all.findLastIndex(row => row.role === 'assistant' && isStatusUpdate(row.text))
  let toolAt = -1
  let toolList: Goal[] | undefined
  all.forEach((row, at) => {
    for (const use of row.toolUses ?? []) {
      const goals = use.tool === GOALS_TOOL ? toolGoals(use.input) : undefined
      if (goals) {
        toolAt = at
        toolList = goals
      }
    }
  })
  let fileAt = -1
  let filePath = ''
  all.forEach((row, at) => {
    for (const use of row.toolUses ?? []) {
      const path = statusFileWritten(use, cwd)
      if (path) {
        fileAt = at
        filePath = path
      }
    }
  })
  if (!filePath && statusAt < 0 && cwd) filePath = `${cwd.replace(/[\\/]$/, '')}/STATUS.md`

  const owner = all.map((row, at) => ({ at, text: row.role === 'user' ? ownerText(row.text) : '' })).filter(row => row.text)
  const since = (at: number, lead = 'after that list was made, so it may be stale'): string => {
    const later = owner.filter(row => row.at > at).slice(-5)
    if (later.length === 0) return ''
    return `\nThe owner wrote ${lead}:\n${later.map(row => `- ${clip(row.text, 300)}`).join('\n')}`
  }

  if (toolList && toolAt >= statusAt && toolAt >= fileAt) {
    return { text: `${listText(toolList, `the ${GOALS_TOOL} tool`)}${since(toolAt)}`, goals: toolList }
  }
  if (filePath && fileAt >= statusAt) {
    const text = await read(filePath)
    const goals = text === undefined ? undefined : statusFileList(text)
    if (goals) return { text: `${listText(goals, filePath)}${since(fileAt)}`, goals }
  }
  const status = all[statusAt]
  const first = owner[0]
  const last = owner.length > 1 ? owner[owner.length - 1] : undefined
  // A compaction summary is newer than every owner message before it, so its current work wins over the first one.
  const summaryAt = all.findLastIndex(row => row.role === 'user' && SUMMARY.test(withoutReminders(row.text)))
  const work = summaryAt < 0 ? '' : currentWork(withoutReminders(all[summaryAt]?.text ?? ''))
  const fromOwner = work
    ? `What the session was doing at its last compaction: ${clip(work, 800)}${since(summaryAt, 'since then')}`
    : !first ? '' : last ? `${clip(first.text, 800)}\n(Latest from the owner: ${clip(last.text, 600)})` : clip(first.text, 800)
  if (status) {
    const goals = parseGoalsBlock(status.text).goals
    if (goals.length > 0) return { text: `${listText(goals)}${since(statusAt)}`, goals }
    const note = `No goal list: Claude's latest status update has no GOALS block nightshift can read (a line starting with GOALS, then lines like "G1 <the goal> - DOING"). Older lists are not used. Write the GOALS block, or call ${GOALS_TOOL}.`
    return { text: fromOwner ? `${note}\nFrom the owner: ${fromOwner}` : note }
  }

  return { text: fromOwner }
}

const readText = ($: $, path: string): Promise<string | undefined> =>
  $.fs.read(path).then(text => (typeof text === 'string' ? text : undefined)).catch(() => undefined)

const goalFromConversation = async ($: $): Promise<{ text: string; goals?: Goal[] }> => {
  const [all, cwd] = await Promise.all([$.session.messages(), $.session.cwd().catch(() => '')])

  return goalSource(all, path => readText($, path), cwd)
}

// The goals tool: the session hands over the full list. Nightshift tracks it and rewrites the GOALS block of
// the project's STATUS.md, then says exactly what changed, in the status-update shape.
export const goalsReport = (goals: readonly Goal[], lines: readonly string[], where: string): string =>
  [
    `Nightshift goals updated. ${where}`,
    '',
    'GOALS',
    ...(goals.length ? goals.map(goal => goalLine(goal)) : ['Nothing.']),
    '',
    'CHANGED',
    ...(lines.length ? lines : ['Nothing.']),
  ].join('\n')

const setGoals = async ($: $, input: unknown): Promise<string> => {
  const goals = toolGoals(input)
  if (!goals) {
    return `Nothing changed: "goals" must be the full list, each with an id like G1, the owner's words, and a state (${GOAL_STATES.join(', ')}), with no id twice.`
  }
  const cwd = await $.session.cwd().catch(() => '')
  const asked = String((input as { path?: unknown }).path ?? '').trim()
  const path = asked || `${cwd.replace(/[\\/]$/, '')}/STATUS.md`
  const before = await readText($, path)
  const pilot = await getPilot($)
  const old = pilot.goals ?? (before === undefined ? undefined : statusFileList(before)) ?? []
  const lines = changeLines(diffGoals(old, goals))

  let where: string
  try {
    const hadBlock = before !== undefined && parseGoalsBlock(before).found
    await $.fs.write(path, writeGoalsBlock(before, goals))
    where = `${before === undefined ? 'Created' : hadBlock ? 'Rewrote the GOALS block in' : 'Added a GOALS block to'} ${path}.`
  } catch (error) {
    where = `Could not write ${path} (${String((error as Error)?.message ?? error).slice(0, 120)}), so only nightshift has the new list.`
  }

  const next = await patchPilot($, {
    goals,
    goal: goalsText(goals, `the ${GOALS_TOOL} tool`),
    isGoalGiven: false,
    idleChecks: 0,
    ...(goals.some(goal => goal.state === 'DOING') ? { isGoalDone: false } : {}),
  })
  if (next.isOn) await remember($, next)
  const summary = lines.length ? lines.map(line => line.replace(/^- /, '')).join('; ') : 'no change'
  await log($, 'goals', summary)
  void $.ui.toast(`nightshift goals: ${summary}`.slice(0, 200))

  return goalsReport(goals, lines, where)
}

// The stand-in's answers, with anything a check refused handed back to the owner and anything settled
// before left out.
export const settleAnswers = (reply: string, settled: readonly Settled[], refused: readonly string[]): Settled[] =>
  freshAnswers(guardRefused(parseAnswers(reply), refused), settled)

const classify = async ($: $, text: string, labels: readonly string[]): Promise<string | undefined> => {
  try {
    return await $.model.classify(text, labels)
  } catch {
    return undefined
  }
}

// Work still in flight wakes the session when it reports, so waiting on it is not being stuck.
// The Stop event lists every kind (background commands, agents, monitors, workflows,
// scheduled wake-ups); the agent list backs it up.
const hasFreshStop = (pilot: NightshiftPilot): boolean => pilot.stopAt >= pilot.lastTurnEndAt - 3000

const isWorkRunning = async ($: $, pilot: NightshiftPilot): Promise<boolean> => {
  if (hasFreshStop(pilot) && pilot.workInFlight > 0) return true
  try {
    return (await $.agent.list()).some(agent => agent.status === 'running' || agent.status === 'pending')
  } catch {
    return false
  }
}

// The last sign of life: a turn ending, or any tool call, subagents' included.
const quietSince = (pilot: NightshiftPilot): number => Math.max(pilot.lastTurnEndAt, pilot.lastActivityAt)

const showStatus = async ($: $): Promise<void> => {
  const pilot = await getPilot($)
  if (!pilot.isOn) return $.ui.status(undefined)
  if (pilot.isGoalDone) return $.ui.status('nightshift: goal done')
  if (pilot.isTurnRunning) return $.ui.status('nightshift on')

  $.ui.status('nightshift on · watching')
}

// Remembered per session, so nightshift stays on when the session restarts.
const remember = async ($: $, pilot: NightshiftPilot | undefined): Promise<void> => {
  const session = await $.session.id()
  const held = await $.store.get('sessions')
  const all = (held && typeof held === 'object' ? held : {}) as Record<string, { goal: string; everyMs: number; at: number }>
  const now = await $.clock.now()
  const kept = Object.fromEntries(Object.entries(all).filter(([id, row]) => id !== session && now - row.at < 7 * 86_400_000))
  const row = pilot ? { goal: pilot.goal, everyMs: pilot.everyMs, isForced: Boolean(pilot.isForced), at: now } : undefined
  await $.store.set('sessions', row ? { ...kept, [session]: row } : kept)
}

// The agent's own off switch, refused while the owner has forced nightshift on.
const turnOffByAgent = async ($: $, done: string): Promise<string> => {
  const pilot = await getPilot($)
  if (!pilot.isOn) return 'Nightshift is already off.'
  if (pilot.isForced) {
    await log($, 'deny', `off tool refused (forced on): ${done}`)
    return 'Nightshift stays on: the owner forced it on, and only they can turn it off. Keep going on the goal.'
  }
  await patchPilot($, { isOn: false, pendingAnswer: '' })
  await remember($, undefined)
  await log($, 'off', `by the agent: ${done}`)
  await showStatus($)
  return 'Nightshift is off. In your final message, list each goal and how you checked it is done.'
}

const noteRefused = async ($: $, call: string): Promise<void> => {
  const pilot = await getPilot($)
  const refused = pilot.refused ?? []
  if (refused.includes(call)) return
  await patchPilot($, { refused: [...refused, call.slice(0, 300)].slice(-REFUSED_KEEP) })
}

// Sends only while the session is still quiet: the owner may have typed during a slow review.
const send = async ($: $, text: string): Promise<boolean> => {
  if ((await getPilot($)).isTurnRunning) return false
  void $.prompt.submit({ text })
  return true
}

// `pilot` is the state from before the tick reset the idle clock, so background work still shows.
const followUp = async ($: $, answer: string, pilot: NightshiftPilot): Promise<boolean> => {
  const ending = ((await classify($, endingText(answer), ENDING_LABELS)) ?? guessEnding(answer)) as Ending
  const step = afterTurn({ ending, ...pilot, maxReviews, isWorkRunning: await isWorkRunning($, pilot) })
  await patchPilot($, { nudgesInRow: step.nudgesInRow })

  if (step.action === 'review') {
    const reply = await $.model.fork({ prompt: reviewPrompt(pilot.goal, reviewNotes, budget) })
    const review = reply.isAnswered ? parseReview(reply.text) : undefined
    const round = pilot.reviewRounds + 1
    await patchPilot($, { reviewRounds: round })

    if (review === undefined) {
      await log($, 'review', `round ${round}: no review (${reply.isAnswered ? '' : reply.reason}); next check-in will retry`)
      return false
    }
    if (review.isPass) {
      await patchPilot($, { isGoalDone: true })
      await log($, 'done', `review round ${round} passed; check-ins paused`)
      return false
    }
    await log($, 'review', `round ${round} failed: ${review.gaps.replace(/\s+/g, ' ')}`)
    return send($, reviewText(review.gaps, round, reviewNotes))
  }
  if (step.action === 'hold') {
    await log($, 'nudge', `holding: ${pilot.nudgesInRow} nudges with no work done; next check-in will retry`)
    return false
  }
  if (step.action === 'nudge' && ending === 'asks-a-question') {
    const settled = pilot.settled ?? []
    const refused = pilot.refused ?? []
    const reply = await $.model.fork({ prompt: standInPrompt(pilot.goal, settled, refused) })
    const answers = reply.isAnswered ? reply.text.trim() : ''
    if (/^NONE/i.test(answers)) {
      // Nothing was really left open (a summary of decisions read as questions): say nothing.
      await patchPilot($, { nudgesInRow: pilot.nudgesInRow })
      await log($, 'answer', 'nothing left open; no message sent')
      return false
    }
    if (!answers) {
      await log($, 'answer', `no stand-in answer (${reply.isAnswered ? 'empty' : reply.reason})`)
      return send($, nudgeText(ending, pilot.goal))
    }
    const fresh = settleAnswers(answers, settled, refused)
    if (fresh.length === 0) {
      // Every question was settled before: never answer it again. It stays for the owner.
      await patchPilot($, { nudgesInRow: pilot.nudgesInRow })
      await log($, 'answer', 'only questions settled before; no message sent')
      return false
    }
    await patchPilot($, { settled: [...settled, ...fresh].slice(-SETTLED_KEEP) })
    const text = fresh.map((item, at) => `${at + 1}. ${item.question}${item.answer ? ` - ${item.answer}` : ''}`).join('\n')
    await log($, 'answer', text.replace(/\s+/g, ' '))
    return send($, answersText(text))
  }
  if (step.action === 'nudge') {
    await log($, 'nudge', `${ending}: ${answer.slice(-160).replace(/\s+/g, ' ')}`)
    return send($, nudgeText(ending, pilot.goal))
  }

  return false
}

const tick = async ($: $, stallMs: number): Promise<void> => {
  const pilot = await getPilot($)
  if (!pilot.isOn || pilot.isGoalDone) return showStatus($)

  const now = await $.clock.now()

  if (pilot.isTurnRunning && now - pilot.lastActivityAt >= stallMs && !pilot.isAbortedByPilot) {
    await patchPilot($, { isAbortedByPilot: true })
    await log($, 'stall', `no activity for ${minutes(now - pilot.lastActivityAt)}; stopping the turn`)
    try {
      await $.turn.abort({ turnId: pilot.turnId })
    } catch {
      await patchPilot($, { isAbortedByPilot: false, lastActivityAt: now })
    }
    return showStatus($)
  }

  // Check in only when nothing at all has happened for the whole interval: no turn, no tool
  // call from any agent. A session whose agents are busy is left alone.
  // With work still in flight, give it until the stall limit before asking what's stuck.
  const quietMs = now - quietSince(pilot)
  const baseMs = hasFreshStop(pilot) && pilot.workInFlight > 0 ? Math.max(pilot.everyMs, stallMs) : pilot.everyMs
  const limitFor = (p: NightshiftPilot): number => (isWaitingOnOwner(p.goals) ? checkInDelay(baseMs, p.idleChecks ?? 0) : baseMs)
  if (!pilot.isTurnRunning && quietMs >= limitFor(pilot)) {
    // The goal follows the latest status update, STATUS.md or goals tool call, unless the owner typed it.
    const current = pilot.isGoalGiven ? pilot : await refreshGoal($, pilot)
    if (quietMs < limitFor(current)) return showStatus($)
    const isWaiting = isWaitingOnOwner(current.goals)
    const idleChecks = isWaiting ? (current.idleChecks ?? 0) + 1 : 0
    // Stamp now so a slow start doesn't fire a second check.
    await patchPilot($, { lastTurnEndAt: now, pendingAnswer: '', idleChecks })
    // The last answer is followed up only now, after a whole quiet interval, so the owner
    // gets the chance to reply first.
    if (pilot.pendingAnswer && (await followUp($, pilot.pendingAnswer, current))) return showStatus($)
    const after = await getPilot($)
    if (after.isGoalDone || after.isTurnRunning) return showStatus($)
    const nextMs = isWaiting ? checkInDelay(baseMs, idleChecks) : 0
    await log($, 'check', `nothing happened for ${minutes(quietMs)}${isWaiting ? `; every open goal waits on the owner, next check-in after ${minutes(nextMs)}` : ''}`)
    void $.prompt.submit({ text: checkText(current.goal, quietMs, nextMs) })
  }

  return showStatus($)
}

const refreshGoal = async ($: $, pilot: NightshiftPilot): Promise<NightshiftPilot> => {
  const found = await goalFromConversation($).catch(() => undefined)
  if (!found?.text) return pilot
  const goals = found.goals
  const isSame = found.text === pilot.goal && JSON.stringify(goals) === JSON.stringify(pilot.goals)
  if (isSame) return pilot
  // A new list starts the back-off afresh.
  return patchPilot($, { goal: found.text, goals, idleChecks: 0 })
}

export const register: Register = (on, options) => {
  const everyDefaultMs = Math.max(1, Number(options.everyMinutes ?? 15)) * 60_000
  const stallMs = Math.max(5, Number(options.stallMinutes ?? 30)) * 60_000
  const extraDeny = parseExtraDeny(options.extraDeny)
  maxReviews = Math.max(0, Number(options.maxReviews ?? 5))
  reviewNotes = String(options.reviewNotes ?? '').trim()
  budget = String(options.budget ?? '').trim() || DEFAULT_BUDGET
  // The owner's setting: every /nightshift is forced on.
  const forceSetting = options.force === true

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'nightshift',
      description: 'Keep working while I\'m away: no questions, prompts settled, check-ins',
      argumentHint: '[off|status|log|<minutes>m] [goal]',
      immediate: true,
    })
    // Without the tool nightshift still runs; the agent just can't turn it off.
    await $.tool.register({
      name: 'off',
      description:
        'Turns nightshift off. Call it only when nightshift is on and every goal is done and checked. Refused when the owner forced nightshift on.',
      inputSchema: {
        type: 'object',
        properties: { done: { type: 'string', description: 'Each goal, and how you checked it is done.' } },
        required: ['done'],
      },
    }).catch(() => undefined)
    // The session's way to keep nightshift's goal list, and STATUS.md's GOALS block, current.
    await $.tool.register({
      name: 'goals',
      description:
        "Sets the goal list nightshift tracks and rewrites the GOALS block of the project's STATUS.md to match. Pass the full list every time, each goal with its id (G1), the owner's own words and its state. Goals left out are removed. Returns what changed: goals added, removed, and moved from one state to another. Works whether nightshift is on or off.",
      inputSchema: {
        type: 'object',
        properties: {
          goals: {
            type: 'array',
            description: 'Every goal the owner asked for, finished ones included (marked DONE).',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'The goal id, like G7. Ids never change.' },
                words: { type: 'string', description: "The goal in the owner's words." },
                state: { type: 'string', enum: [...GOAL_STATES] },
              },
              required: ['id', 'words', 'state'],
            },
          },
          path: { type: 'string', description: "The STATUS.md to rewrite. Defaults to STATUS.md in the session's working folder." },
        },
        required: ['goals'],
      },
    }).catch(() => undefined)
    $.clock.every(60_000, () => void tick($, stallMs))

    // A restarted session picks up where it left off.
    const pilot = await getPilot($)
    const held = (await $.store.get('sessions')) as Record<string, { goal: string; everyMs: number; isForced?: boolean }> | undefined
    const saved = held?.[await $.session.id()]
    if (!pilot.isOn && saved) {
      const now = await $.clock.now()
      await patchPilot($, { isOn: true, goal: saved.goal, everyMs: saved.everyMs, isForced: Boolean(saved.isForced), lastTurnEndAt: now, lastActivityAt: now })
      await log($, 'on', 'back on after a restart')
    }
    await showStatus($)

    return next(e)
  })

  on('command.run', { command: 'nightshift' }, async ($, e) => {
    const parsed = parseArgs(e.args)
    const pilot = await getPilot($)

    if (parsed.kind === 'help') {
      return {
        text: [
          '/nightshift [goal]        turn on; the goal defaults to what you asked earlier',
          '/nightshift 10m [goal]    turn on with a 10-minute check-in',
          '/nightshift force [goal]  turn on so only you can turn it off',
          '/nightshift status        what it is doing',
          '/nightshift log           what it approved, refused and nudged',
          '/nightshift off           turn off',
        ].join('\n'),
      }
    }

    if (parsed.kind === 'off') {
      await patchPilot($, { isOn: false, isForced: false, pendingAnswer: '' })
      await remember($, undefined)
      await log($, 'off', '')
      await showStatus($)
      return { text: 'Nightshift off.', context: ['Nightshift is off: the owner is back. Ask them what you need to.'] }
    }

    if (parsed.kind === 'status') {
      if (!pilot.isOn) return { text: 'Nightshift is off.' }
      const now = await $.clock.now()
      return {
        text: [
          pilot.isGoalDone ? 'Nightshift on: goal reported done; check-ins paused.' : 'Nightshift on.',
          `Goal: ${pilot.goal || '(from the conversation)'}`,
          pilot.isForced ? 'Forced on: only you can turn it off.' : 'Claude can turn it off when every goal is done.',
          pilot.isTurnRunning
            ? `Working; last activity ${minutes(now - pilot.lastActivityAt)} ago.`
            : `Idle ${minutes(now - pilot.lastTurnEndAt)}; checks in after ${minutes(pilot.everyMs)} idle.`,
          `Nudges in a row: ${pilot.nudgesInRow}.`,
        ].join('\n'),
      }
    }

    if (parsed.kind === 'log') {
      const session = await $.session.id()
      const held = await $.store.get('log')
      const rows = (Array.isArray(held) ? (held as NightshiftLogEntry[]) : [])
        .filter(row => row.session === session)
        .slice(-40)
      if (rows.length === 0) return { text: 'Nothing logged in this session yet.' }
      return {
        text: rows
          .map(row => `${new Date(row.at).toISOString().slice(11, 16)}  ${row.kind.padEnd(5)}  ${row.text}`)
          .join('\n'),
      }
    }

    // A goal the owner typed is kept while that run is on; one taken from the conversation is rebuilt, so it follows
    // the latest status. A goal stored by an earlier run that has ended never wins over the conversation.
    const keepsGiven = Boolean(pilot.isGoalGiven) && pilot.isOn
    const found = parsed.goal || keepsGiven ? undefined : await goalFromConversation($)
    const goal = parsed.goal || (keepsGiven ? pilot.goal : '') || found?.text || pilot.goal
    const goals = parsed.goal ? undefined : keepsGiven ? pilot.goals : (found?.goals ?? pilot.goals)
    const everyMs = parsed.everyMinutes ? parsed.everyMinutes * 60_000 : everyDefaultMs
    const now = await $.clock.now()
    const hasConversation = (await $.session.messages()).length > 0
    const isForced = Boolean(parsed.isForced) || forceSetting
    const next = await patchPilot($, {
      isOn: true,
      isForced,
      goal,
      goals,
      idleChecks: 0,
      isGoalGiven: Boolean(parsed.goal) || (Boolean(pilot.isGoalGiven) && goal === pilot.goal),
      everyMs,
      isGoalDone: false,
      nudgesInRow: 0,
      reviewRounds: 0,
      lastTurnEndAt: pilot.isTurnRunning ? pilot.lastTurnEndAt : now,
      lastActivityAt: now,
    })
    await remember($, next)
    await log($, 'on', `every ${minutes(everyMs)}: ${goal.slice(0, 200)}`)
    await showStatus($)

    // Submitting from inside the command would wait on itself, so hand it to a timer.
    if (!next.isTurnRunning) {
      $.clock.after(500, () => void $.prompt.submit(
        hasConversation || !parsed.goal
          ? { text: `${NUDGE_MARK} nightshift is now on and the owner is going away. If you were waiting on them, decide yourself and carry on toward the goal: ${goal || 'see the task above'}` }
          : { text: parsed.goal, asUser: true },
      ))
    }

    return {
      text: `Nightshift on${isForced ? ' (forced: only you can turn it off)' : ''}. Check-ins after ${minutes(everyMs)} idle; /nightshift off to stop.\nGoal: ${goal || '(none found; it will use the conversation)'}`,
    }
  })

  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    const pilot = await getPilot($)
    if (!pilot.isOn) return composed

    return {
      sections: [...composed.sections, { id: 'nightshift:rules', text: rules(pilot.goal, Boolean(pilot.isForced)), scope: 'session' }],
    }
  })

  on('prompt.submit', async ($, e, next) => {
    // The owner typed something: they're here, so start the nudge count afresh.
    if (e.origin.kind === 'composer' || e.origin.kind === 'bridge') {
      const pilot = await getPilot($)
      if (pilot.isOn) await patchPilot($, { nudgesInRow: 0, reviewRounds: 0, isGoalDone: false, idleChecks: 0 })
    }

    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)

    // A plugin's prompt reaches the turn framed ("The nightshift plugin sent a message: ...").
    const turnKind = e.text.includes(CHECK_MARK) ? 'check' : e.text.includes(NUDGE_MARK) ? 'nudge' : 'other'
    await patchPilot($, {
      isTurnRunning: true,
      turnId: e.turnId,
      turnKind,
      toolCallsThisTurn: 0,
      lastActivityAt: await $.clock.now(),
      pendingAnswer: '',
    })
    void showStatus($)

    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    if (e.tool === OFF_TOOL) {
      const input = e.input as { done?: unknown } | undefined
      return { result: await turnOffByAgent($, String(input?.done ?? '')) }
    }
    if (e.tool === GOALS_TOOL) return { result: await setGoals($, e.input) }
    const pilot = await getPilot($)
    if (pilot.isOn) {
      await patchPilot($, {
        lastActivityAt: await $.clock.now(),
        toolCallsThisTurn: pilot.toolCallsThisTurn + 1,
      })
    }

    return next(e)
  })

  on('tool.check', async ($, e, next) => {
    // Turning nightshift off is the session's own business: never a prompt.
    if (e.tool === OFF_TOOL || e.tool === GOALS_TOOL) return { decision: 'allow' }
    const pilot = await getPilot($)
    if (!pilot.isOn) return next(e)

    if (e.tool === 'AskUserQuestion') {
      await log($, 'deny', 'AskUserQuestion')
      return {
        decision: 'deny',
        reason: 'Nightshift is on and the owner is away, so nobody can answer. Pick the option you would recommend, add it to your "Decisions I made" list, and keep going.',
      }
    }
    if (e.tool === 'EnterPlanMode') {
      return { decision: 'deny', reason: 'Nightshift is on: nobody can approve a plan. Skip plan mode and do the work.' }
    }

    // A real call the session's rules or checks refused stays for the owner: the stand-in never answers it.
    const verdict = await next(e)
    if (verdict.decision === 'deny' && e.tool_use_id) await noteRefused($, `${describeCall(e.tool, e.input)} (${verdict.reason ?? 'refused'})`)

    return verdict
  }).catch(($, e, next) => next(e))

  // Auto mode's safety check refused a call.
  on('classic.PermissionDenied', async ($, e, next) => {
    const pilot = await getPilot($)
    if (pilot.isOn) await noteRefused($, `${describeCall(e.tool_name, e.tool_input)} (${e.reason || 'refused by a safety check'})`)

    return next(e)
  }).catch(($, e, next) => next(e))

  // Only a prompt that would really wait for the owner gets here: rules and auto mode's own
  // classifier have already had their say.
  on('classic.PermissionRequest', async ($, e, next) => {
    const pilot = await getPilot($)
    if (!pilot.isOn) return next(e)

    const call = describeCall(e.tool_name, e.tool_input)
    const rule = neverRule(call, extraDeny)
    const risk = rule ? 'risky' : FILE_TOOLS.has(e.tool_name) ? 'safe' : await classify($, riskText(call, budget), RISK_LABELS)

    if (risk === 'risky') {
      await log($, 'deny', call)
      await noteRefused($, `${call} (refused by nightshift)`)
      return {
        decision: {
          behavior: 'deny',
          message: `Nightshift refused this because it looks destructive or outward-facing${rule ? ` (matches ${rule.source})` : ''}, and the owner is away. Find a safer way to do it, or set it aside for the owner, note it, and keep going with the rest.`,
        },
      }
    }

    await log($, 'allow', call)
    return { decision: { behavior: 'allow' } }
  }).catch(($, e, next) => next(e))

  on('classic.Stop', async ($, e, next) => {
    const result = await next(e)
    await patchPilot($, {
      workInFlight: (e.background_tasks?.length ?? 0) + (e.session_crons?.length ?? 0),
      stopAt: await $.clock.now(),
    })

    return result
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (e.agentId !== undefined) return done

    const before = await getPilot($)
    const now = await $.clock.now()
    const pilot = await patchPilot($, { isTurnRunning: false, lastTurnEndAt: now, isAbortedByPilot: false, pendingAnswer: '' })
    if (!pilot.isOn) return done

    if (e.isAborted) {
      if (before.isAbortedByPilot) {
        await log($, 'nudge', 'restart after stall')
        void $.prompt.submit({ text: stallText(stallMs) })
      }
      return done
    }
    if (e.reason !== 'answer') return done

    // Say nothing yet: the owner may be about to reply. The tick follows up once the session
    // has been quiet for the whole check-in interval.
    await patchPilot($, { pendingAnswer: e.answer })
    void showStatus($)

    return done
  })
}
