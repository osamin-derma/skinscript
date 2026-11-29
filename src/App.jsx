import { useEffect, useReducer, useRef, useState } from 'react'
import { loadBanks, loadBanksFromCache } from './lib/questions'
import AuthScreen from './components/AuthScreen'
import InstallPrompt from './components/InstallPrompt'
import { supabase } from './lib/supabase'
import { onAuthStateChange, signOut } from './lib/auth'
import { initAuthDeepLinks } from './lib/deeplink'
import { initNativeShell } from './lib/native'
import * as userdata from './lib/userdata'
import { nextSchedule, isDue } from './lib/srs'

// The question bank is no longer bundled into the JS. It is fetched from
// Supabase (RLS: authenticated-only) after sign-in and installed here. These
// start empty and are populated by installBanks() once loadBanks() resolves;
// the reducer and getBankQuestions only run after the loading gate below, so
// they always see a populated bank. questions.js already attaches `_bank`,
// `subtopic`, `source`, the id offsets and the combined "all" bank.
let allBanks = null
let combinedAll = []
let ALL_CATEGORIES = []

function installBanks(banks) {
  allBanks = banks
  combinedAll = banks.all.questions
  ALL_CATEGORIES = Array.from(new Set(combinedAll.map(q => q.category).filter(Boolean))).sort()
  // Rebuild the legacy numeric-id → pdf_id index (local ids, offset removed).
  for (const k of Object.keys(_byId)) {
    _byId[k].clear()
    for (const q of banks[k].questions) _byId[k].set(q.id - _BANK_OFFSET[k], q.pdf_id)
  }
}
const SOURCE_BANKS = ['arabBoard', 'boardVitals', 'makki', 'etas2026', 'dse', 'abd']

// Normalize a bank/category selection to an array of chosen values.
// Accepts a single string ('all' or a key) or an array; 'all'/empty → [] (= no filter).
function asList(v) {
  if (Array.isArray(v)) return v.filter(x => x && x !== 'all')
  return v && v !== 'all' ? [v] : []
}

// Build the question pool. `bankKey` and `categoryFilter` may each be a single
// value (unchanged behavior) or an array (multi-select). A SINGLE bank still
// comes from that bank's own array (same ids as before — zero behavior change);
// two or more banks are unioned from the combined pool (offset ids).
function getBankQuestions(bankKey, categoryFilter = null) {
  if (!allBanks) return []   // bank not loaded yet (pre-sign-in / loading)
  const bankArr = asList(bankKey)
  let base
  if (bankArr.length > 1) {
    const set = new Set(bankArr)
    base = combinedAll.filter(q => set.has(q._bank))
  } else if (bankArr.length === 1) {
    base = allBanks[bankArr[0]]?.questions || allBanks.all.questions
  } else {
    base = allBanks.all.questions
  }
  const catArr = asList(categoryFilter)
  if (catArr.length === 1) {
    base = base.filter(q => q.category === catArr[0])
  } else if (catArr.length > 1) {
    const set = new Set(catArr)
    base = base.filter(q => set.has(q.category))
  }
  return base
}

// Serialize the in-progress quiz into a portable, device-independent payload:
// stable pdf_ids instead of bank-array indices, with answers and flags re-keyed
// by pdf_id. Mirrors how history `detail` / RETAKE_EXAM already travel by pdf_id,
// so another device can rebuild and resume the exact quiz.
function serializeActiveQuiz(state) {
  const bankQs = getBankQuestions(state.activeBank, state.categoryFilter)
  if (!bankQs.length || !state.questionOrder?.length) return null
  const idToPdf = new Map()
  const pdfOrder = []
  for (const i of state.questionOrder) {
    const q = bankQs[i]
    if (!q?.pdf_id) continue
    pdfOrder.push(q.pdf_id)
    idToPdf.set(q.id, q.pdf_id)
  }
  if (!pdfOrder.length) return null
  const answersByPdf = {}
  for (const [qid, a] of Object.entries(state.answers || {})) {
    const pdf = idToPdf.get(Number(qid)) ?? idToPdf.get(qid)
    if (pdf) answersByPdf[pdf] = a
  }
  const flaggedPdfs = (state.flagged || [])
    .map((qid) => idToPdf.get(qid) ?? idToPdf.get(Number(qid)))
    .filter(Boolean)
  return {
    v: 1,
    pdfOrder,
    answersByPdf,
    flaggedPdfs,
    currentIndex: Math.min(state.currentIndex || 0, pdfOrder.length - 1),
    mode: state.mode,
    timerSetting: state.timerSetting,
    quizSource: state.quizSource,
    isAssessment: !!state.isAssessment,
    total: pdfOrder.length,
    savedAt: new Date().toISOString(),
  }
}

import StartScreen from './components/StartScreen'
import QuizScreen from './components/QuizScreen'
import ResultsDashboard from './components/ResultsDashboard'
import Watermark from './components/Watermark'

// RFC-4122 v4 uuid. crypto.randomUUID where available; otherwise built from
// crypto.getRandomValues so the result still satisfies a uuid PK column
// (a `${Date.now()}-${rand}` string would NOT — the history upsert would fail).
function uuidv4() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID()
  const b = new Uint8Array(16)
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(b)
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256)
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const h = [...b].map((x) => x.toString(16).padStart(2, '0'))
  return `${h[0]}${h[1]}${h[2]}${h[3]}-${h[4]}${h[5]}-${h[6]}${h[7]}-${h[8]}${h[9]}-${h[10]}${h[11]}${h[12]}${h[13]}${h[14]}${h[15]}`
}

// Map a LEGACY numeric question id (how used/wrong/flagged were keyed before
// 2026-09-18) to the stable pdf_id. Offset ids (from the 'All' bank) map
// exactly; raw ids are inherently ambiguous (every bank starts at 1) — best
// effort: <=1281 Arab Board, otherwise ETAS. Mirrors backfill_pdf_id.py, so a
// device that last synced before the fix restores the same way the DB did.
const _byId = { arabBoard: new Map(), boardVitals: new Map(), makki: new Map(), etas2026: new Map(), dse: new Map(), abd: new Map() }
const _BANK_OFFSET = { arabBoard: 0, boardVitals: 100000, makki: 200000, etas2026: 300000, dse: 400000, abd: 500000 }
// Populated by installBanks() once the bank loads (maps LOCAL ids → pdf_id,
// so legacyIdToPdf below keeps working exactly as before).
function legacyIdToPdf(id) {
  if (typeof id !== 'number' || !Number.isFinite(id)) return null
  if (id >= 500000) return _byId.abd.get(id - 500000) || null
  if (id >= 400000) return _byId.dse.get(id - 400000) || null
  if (id >= 300000) return _byId.etas2026.get(id - 300000) || null
  if (id >= 200000) return _byId.makki.get(id - 200000) || null
  if (id >= 100000) return _byId.boardVitals.get(id - 100000) || null
  if (id <= 1281)   return _byId.arabBoard.get(id) || null
  return _byId.etas2026.get(id) || null
}
// Normalise a used/wrong/flags list: keep pdf_id strings, convert legacy numbers, dedupe.
function toPdfIds(arr) {
  return [...new Set((arr || []).map((x) => (typeof x === 'string' ? x : legacyIdToPdf(x))).filter(Boolean))]
}
const isUuid = (v) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)

// Master Edition 2026 — versioned keys so old user data is preserved
// but new banks start fresh.
const APP_VERSION = 'master2026'
const STORAGE_KEY = `skinscript-${APP_VERSION}-state`
const HISTORY_KEY = `skinscript-${APP_VERSION}-history`
const GLOBAL_FLAGS_KEY = `skinscript-${APP_VERSION}-flags`
const GLOBAL_WRONG_KEY = `skinscript-${APP_VERSION}-wrong`
const GLOBAL_USED_KEY = `skinscript-${APP_VERSION}-used`
const CATEGORY_FILTER_KEY = `skinscript-${APP_VERSION}-category-filter`

// Persist the category-filter selection (array of categories) as JSON; 'all'
// clears it. Read back + validated in the INIT case.
function persistCategoryFilter(val) {
  try {
    if (!val || val === 'all') localStorage.removeItem(CATEGORY_FILTER_KEY)
    else localStorage.setItem(CATEGORY_FILTER_KEY, JSON.stringify(Array.isArray(val) ? val : [val]))
  } catch { /* ignore */ }
}

// DATA_VERSION bumps every time the question bank changes in a way that
// invalidates user history (new IDs, rewritten explanations, etc.). On
// each bump, we show a welcome notice and reset *all* prior app data
// — cleaner than trying to partially migrate references that may be
// stale.  Bump this string in lockstep with content changes.
// Tombstone helpers: record / forget an explicit removal awaiting cloud sync.
const tomb = (t, kind, id) => ({ ...t, [kind]: (t?.[kind] || []).includes(id) ? t[kind] : [...(t?.[kind] || []), id] })
const untomb = (t, kind, id) => (t?.[kind]?.includes(id) ? { ...t, [kind]: t[kind].filter((x) => x !== id) } : t)

const DATA_VERSION = '2026-11-29-report-fixes'
const DATA_VERSION_KEY = 'skinscript-data-version'
// Lightweight one-time announcement shown when students open the app (separate
// from the data-version welcome/migration flow — it never wipes caches). Bump
// ANNOUNCEMENT_ID to show a new announcement to everyone again.
const ANNOUNCEMENT_ID = '2026-10-new-banks'
const ANNOUNCEMENT_KEY = 'skinscript-announcement'

// All localStorage key prefixes the app has ever owned. Used to wipe
// everything cleanly on a data-version bump.
const OWNED_KEY_PREFIXES = ['skinscript-', 'last11-quiz-']

function wipeAllAppData() {
  const toRemove = []
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i)
    if (k && OWNED_KEY_PREFIXES.some(p => k.startsWith(p))) {
      toRemove.push(k)
    }
  }
  toRemove.forEach(k => localStorage.removeItem(k))
}

function shuffleArray(arr) {
  const a = [...arr]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

function loadJSON(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) || fallback }
  catch { return fallback }
}

function saveJSON(key, val) {
  localStorage.setItem(key, JSON.stringify(val))
}

const initialState = {
  screen: 'start',
  mode: 'tutor',
  timerSetting: 90,
  shuffle: false,
  questionCount: 40,
  questionOrder: [],
  // True when a quiz was left via "Go to home page" and can still be resumed
  // (progress is kept in state); cleared when the quiz is resumed, restarted,
  // or ended.
  pausedQuiz: false,
  currentIndex: 0,
  answers: {},
  flagged: [],
  darkMode: false,
  offWhite: false,   // warm off-white (cream) light theme; ignored when darkMode is on
  selectedTopics: [],
  quizSource: 'all', // 'all' | 'flagged' | 'wrong' | 'unused' | 'topics'
  activeBank: 'all', // 'all' | 'arabBoard' | 'boardVitals' | 'makki' | 'etas2026'
  categoryFilter: 'all', // 'all' | <category name>
  history: [],
  globalFlagged: [],
  globalWrong: [],
  globalUsed: [],
  notes: {}, // { [pdf_id]: text } — personal note per question
  // Explicit removals waiting to be synced. Cloud deletions ONLY come from here
  // (a user action) — never from diffing state, which erased content when a
  // device held a stale copy (Oct 2026 incident).
  tombstones: { notes: [], highlights: [], flashcards: [], mistakes: [] },
  highlights: {}, // { [pdf_id]: [{start,end}] } — text highlights per question
  schedule: {}, // { [pdf_id]: { box, interval, due, reps } } — spaced-repetition
  flashcards: {}, // { [id]: { id, pdf_id, front, back, box, interval, due, reps } }
  settings: { examDate: null, dailyGoal: 30, leaderboardOptIn: false, displayName: null }, // synced user_settings
  mistakes: {}, // { [pdf_id]: { reason, note, at } } — why a question was missed
  peerStats: {}, // { [pdf_id]: { n, counts } } — anonymous cohort answer distribution (read-only)
  isAdmin: false,
  isAssessment: false, // current quiz is a timed self-assessment exam
  // A quiz paused on another device, loaded from the cloud on sign-in and
  // offered via the "Resume from your other device" banner. Null when none.
  cloudQuiz: null,
  // Per-quiz-session strikethroughs: { [questionId]: { A: true, C: true } }
  // Lives only for the duration of the current quiz; cleared on START_QUIZ
  // and END_QUIZ.  Independent from `answers` — striking a choice and
  // selecting it as the answer are two unrelated user actions.
  strikethroughs: {},
}

function reducer(state, action) {
  switch (action.type) {
    case 'INIT': {
      // Only restore device-local UI preferences here. Per-user progress
      // (history / flags / wrong / used) is loaded from Supabase by the
      // App component and arrives via INIT_FROM_CLOUD.
      //
      // Validate the persisted category filter: a value left over from an
      // older build (a since-renamed/removed category) would silently filter
      // EVERY bank down to zero questions, hiding the Start button with no
      // visible cause. Keep only currently-known categories; anything else
      // drops back to 'all'. Stored as a JSON array (multi-select) or, from
      // older builds, a plain category string.
      const rawCat = localStorage.getItem(CATEGORY_FILTER_KEY)
      let savedList = []
      if (rawCat && rawCat !== 'all') {
        try { const p = JSON.parse(rawCat); savedList = Array.isArray(p) ? p : [p] }
        catch { savedList = [rawCat] }
      }
      // The bank (and ALL_CATEGORIES) loads after INIT, so only validate the
      // saved filter once we actually know the category list — otherwise keep
      // it as-is rather than wiping a valid selection.
      const validList = ALL_CATEGORIES.length
        ? savedList.filter(c => ALL_CATEGORIES.includes(c))
        : savedList
      if (rawCat && ALL_CATEGORIES.length && validList.length !== savedList.length) {
        if (validList.length) localStorage.setItem(CATEGORY_FILTER_KEY, JSON.stringify(validList))
        else localStorage.removeItem(CATEGORY_FILTER_KEY)
      }
      // Restore the saved theme (light / off-white / dark).
      let savedTheme = 'light'
      try { const t = localStorage.getItem('skinscript-theme'); if (t === 'dark' || t === 'offwhite' || t === 'light') savedTheme = t } catch { /* ignore */ }
      return {
        ...state,
        categoryFilter: validList.length === 0 ? 'all' : (validList.length === 1 ? validList[0] : validList),
        darkMode: savedTheme === 'dark',
        offWhite: savedTheme === 'offwhite',
      }
    }
    case 'INIT_FROM_CLOUD': {
      return {
        ...state,
        history:       action.data?.history || [],
        // Keyed on stable pdf_id; legacy numeric ids (a device that last synced
        // before the 2026-09-18 fix) are CONVERTED, not dropped, so nothing is lost.
        globalFlagged: toPdfIds(action.data?.flags),
        globalWrong:   toPdfIds(action.data?.wrong),
        globalUsed:    toPdfIds(action.data?.used),
        notes:         action.data?.notes   || {},
        highlights:    action.data?.highlights || {},
        schedule:      action.data?.schedule || {},
        flashcards:    action.data?.flashcards || {},
        settings:      { ...state.settings, ...(action.data?.settings || {}) },
        mistakes:      action.data?.mistakes || {},
      }
    }
    case 'SET_SETTINGS':
      return { ...state, settings: { ...state.settings, ...action.patch } }
    case 'SET_MISTAKE':
      return { ...state, mistakes: { ...state.mistakes, [action.pdfId]: { reason: action.reason, note: action.note || '', at: new Date().toISOString() } }, tombstones: untomb(state.tombstones, 'mistakes', action.pdfId) }
    case 'CLEAR_MISTAKE': {
      const mistakes = { ...state.mistakes }; const had = !!mistakes[action.pdfId]; delete mistakes[action.pdfId]
      return { ...state, mistakes, tombstones: had ? tomb(state.tombstones, 'mistakes', action.pdfId) : state.tombstones }
    }
    case 'SET_PEER_STATS':
      return { ...state, peerStats: action.stats || {} }
    case 'SET_ADMIN':
      return { ...state, isAdmin: !!action.isAdmin }
    case 'ADD_FLASHCARD': {
      // Idempotent per source question: if a card already exists for this
      // pdf_id, keep it rather than minting a second UUID-distinct duplicate
      // (revisiting a question — reload, or Next→Prev — must not re-add).
      const card = action.card
      if (card.pdf_id && Object.values(state.flashcards).some((c) => c.pdf_id === card.pdf_id)) return state
      return { ...state, flashcards: { ...state.flashcards, [card.id]: card } }
    }
    case 'DELETE_FLASHCARD': {
      const flashcards = { ...state.flashcards }
      delete flashcards[action.id]
      return { ...state, flashcards, tombstones: tomb(state.tombstones, 'flashcards', action.id) }
    }
    case 'CLEAR_TOMBSTONES': {
      const t = { ...state.tombstones }
      for (const [kind, ids] of Object.entries(action.done || {})) t[kind] = (t[kind] || []).filter((id) => !ids.includes(id))
      return { ...state, tombstones: t }
    }
    case 'REVIEW_FLASHCARD': {
      const c = state.flashcards[action.id]
      if (!c) return state
      const s = nextSchedule(c, action.correct)
      return { ...state, flashcards: { ...state.flashcards, [action.id]: { ...c, box: s.box, interval: s.interval, due: s.due, reps: s.reps } } }
    }
    case 'RECORD_REVIEW': {
      // Advance the spaced-repetition schedule only on a genuine review: the
      // first-ever exposure (no entry) or a question that is actually due.
      // Answering an early/not-yet-due question (cramming) must NOT inflate the
      // ladder, so we leave its schedule untouched.
      const prev = state.schedule[action.pdfId]
      if (prev && !isDue(prev)) return state
      const entry = nextSchedule(prev, action.correct)
      return { ...state, schedule: { ...state.schedule, [action.pdfId]: entry } }
    }
    case 'SET_NOTE': {
      const notes = { ...state.notes }
      const had = !!notes[action.pdfId]
      if ((action.text || '').trim()) { notes[action.pdfId] = action.text; return { ...state, notes, tombstones: untomb(state.tombstones, 'notes', action.pdfId) } }
      delete notes[action.pdfId]
      return { ...state, notes, tombstones: had ? tomb(state.tombstones, 'notes', action.pdfId) : state.tombstones }
    }
    case 'SET_HIGHLIGHTS': {
      const highlights = { ...state.highlights }
      const had = !!highlights[action.pdfId]
      if (Array.isArray(action.ranges) && action.ranges.length) { highlights[action.pdfId] = action.ranges; return { ...state, highlights, tombstones: untomb(state.tombstones, 'highlights', action.pdfId) } }
      delete highlights[action.pdfId]
      return { ...state, highlights, tombstones: had ? tomb(state.tombstones, 'highlights', action.pdfId) : state.tombstones }
    }
    case 'SET_BANK': {
      // Set the active bank(s) directly (single key, 'all', or an array).
      // Guard against a soft-lock: if the category filter leaves the selected
      // bank(s) with zero questions, drop the filter to 'all'.
      const stillHasQuestions = asList(state.categoryFilter).length === 0
        || getBankQuestions(action.bank, state.categoryFilter).length > 0
      return {
        ...state,
        activeBank: action.bank,
        categoryFilter: stillHasQuestions ? state.categoryFilter : 'all',
      }
    }
    case 'TOGGLE_BANK': {
      // Multi-select: tap a bank card to add/remove it. 'all' resets to the
      // whole combined set; selecting none (or every source bank) is also 'all'.
      const key = action.bank
      let activeBank
      if (key === 'all') {
        activeBank = 'all'
      } else {
        const cur = asList(state.activeBank)
        const next = cur.includes(key) ? cur.filter(b => b !== key) : [...cur, key]
        activeBank = (next.length === 0 || next.length >= SOURCE_BANKS.length)
          ? 'all' : (next.length === 1 ? next[0] : next)
      }
      const stillHas = asList(state.categoryFilter).length === 0
        || getBankQuestions(activeBank, state.categoryFilter).length > 0
      return { ...state, activeBank, categoryFilter: stillHas ? state.categoryFilter : 'all' }
    }
    case 'SET_CATEGORY_FILTER': {
      persistCategoryFilter(action.category)
      return { ...state, categoryFilter: action.category }
    }
    case 'TOGGLE_CATEGORY': {
      // Multi-select "Filter by topic" chips. 'all' clears the filter.
      const cat = action.category
      let val
      if (cat === 'all') {
        val = 'all'
      } else {
        const cur = asList(state.categoryFilter)
        const next = cur.includes(cat) ? cur.filter(c => c !== cat) : [...cur, cat]
        val = next.length === 0 ? 'all' : (next.length === 1 ? next[0] : next)
      }
      persistCategoryFilter(val)
      return { ...state, categoryFilter: val }
    }
    case 'START_QUIZ': {
      // Use selected bank — store in state for rendering
      const bankKey = action.bank || state.activeBank || 'all'
      const catFilter = action.categoryFilter !== undefined ? action.categoryFilter : state.categoryFilter
      const bankQuestions = getBankQuestions(bankKey, catFilter)

      // Quizzable = MCQ items only. Non-MCQ rows (short-answer /
      // "answer not clearly provided in source") are still in the data
      // so bank counts reflect the source PDFs, but the timed/tutor quiz
      // only draws from items with full A-E choices.
      const isQuizzable = (q) => q.choices && Object.keys(q.choices).length >= 2 && q.correct_answer
      let pool = bankQuestions
        .map((_, i) => i)
        .filter(i => isQuizzable(bankQuestions[i]))

      // Filter by source
      if (action.source === 'flagged') {
        pool = pool.filter(i => state.globalFlagged.includes(bankQuestions[i].pdf_id))
      } else if (action.source === 'wrong') {
        pool = pool.filter(i => state.globalWrong.includes(bankQuestions[i].pdf_id))
      } else if (action.source === 'unused') {
        pool = pool.filter(i => !state.globalUsed.includes(bankQuestions[i].pdf_id))
      } else if (action.source === 'due') {
        pool = pool.filter(i => isDue(state.schedule[bankQuestions[i].pdf_id]))
      } else if (action.source === 'images') {
        // Spot-diagnosis drill: only questions that carry a clinical image
        pool = pool.filter(i => Array.isArray(bankQuestions[i].images) && bankQuestions[i].images.length > 0)
      } else if (action.source === 'subtopic' && action.subtopics?.length > 0) {
        const want = new Set(action.subtopics)
        pool = pool.filter(i => want.has(bankQuestions[i].subtopic))
      } else if (action.source === 'topics' && action.topics?.length > 0) {
        // The question field is `category` (not `topic`). Without this
        // fix the pool was always empty and the quiz never started.
        pool = pool.filter(i => action.topics.includes(bankQuestions[i].category))
      }

      // If selected source has no questions, don't start the quiz
      if (pool.length === 0) return state

      if (action.shuffle) pool = shuffleArray(pool)

      const count = Math.min(action.count || pool.length, pool.length)
      const order = pool.slice(0, count)

      return {
        ...state,
        screen: 'quiz',
        mode: action.mode,
        timerSetting: action.timer,
        shuffle: action.shuffle,
        questionCount: count,
        questionOrder: order,
        currentIndex: 0,
        answers: {},
        flagged: [],
        strikethroughs: {},
        quizSource: action.source || 'all',
        activeBank: bankKey,
        isAssessment: !!action.assessment,
        pausedQuiz: false,
        // Persist the category filter the pool was actually built with, so the
        // render array (getBankQuestions(activeBank, categoryFilter)) matches
        // the questionOrder indices — otherwise a programmatic categoryFilter
        // (e.g. Due/Practice using 'all') renders the wrong questions.
        categoryFilter: catFilter,
      }
    }
    case 'EXIT_TO_HOME': {
      // Leave the quiz but KEEP its progress so it can be resumed. Distinct
      // from END_QUIZ (which scores it) and RESTART (which discards it).
      return { ...state, screen: 'start', pausedQuiz: true }
    }
    case 'RESUME_PAUSED_QUIZ': {
      // Return to the in-progress quiz left via "Go to home page".
      if (!state.questionOrder?.length) return { ...state, pausedQuiz: false }
      return { ...state, screen: 'quiz', pausedQuiz: false, cloudQuiz: null }
    }
    case 'SET_CLOUD_QUIZ':
      // A paused quiz fetched from the cloud (saved on another device).
      return { ...state, cloudQuiz: action.payload || null }
    case 'RESUME_CLOUD_QUIZ': {
      // Rebuild a quiz paused on another device from its portable payload,
      // resolving pdf_ids against the combined "all" bank (every pdf resolves
      // there) exactly like RETAKE_EXAM — but keeping answers, flags and the
      // saved position so you continue where you left off.
      const p = action.payload || state.cloudQuiz
      if (!p?.pdfOrder?.length) return { ...state, cloudQuiz: null }
      const bankQs = getBankQuestions('all')
      const byPdf = new Map(bankQs.map((q, i) => [q.pdf_id, i]))
      const order = []
      for (const pid of p.pdfOrder) {
        const i = byPdf.get(pid)
        if (i !== undefined) order.push(i)
      }
      if (!order.length) return { ...state, cloudQuiz: null }
      const answers = {}
      for (const [pid, a] of Object.entries(p.answersByPdf || {})) {
        const i = byPdf.get(pid)
        if (i !== undefined) answers[bankQs[i].id] = a
      }
      const flagged = (p.flaggedPdfs || [])
        .map((pid) => { const i = byPdf.get(pid); return i !== undefined ? bankQs[i].id : null })
        .filter((x) => x != null)
      return {
        ...state,
        screen: 'quiz',
        mode: p.mode || 'tutor',
        timerSetting: p.timerSetting ?? 0,
        shuffle: false,
        questionCount: order.length,
        questionOrder: order,
        currentIndex: Math.min(p.currentIndex || 0, order.length - 1),
        answers,
        flagged,
        strikethroughs: {},
        quizSource: p.quizSource || 'all',
        activeBank: 'all',
        categoryFilter: 'all',
        isAssessment: !!p.isAssessment,
        pausedQuiz: false,
        cloudQuiz: null,
      }
    }
    case 'RETAKE_EXAM': {
      // Redo a past exam with the exact same questions, in the same order.
      // History detail stores stable, globally-unique pdf_ids, so resolve them
      // against the combined "all" bank (every pdf_id resolves there) — a retake
      // then works no matter which single bank the original exam was drawn from.
      const bankQs = getBankQuestions('all')
      const byPdf = new Map(bankQs.map((q, i) => [q.pdf_id, i]))
      const order = (action.detail || [])
        .map((d) => byPdf.get(d.pdf_id))
        .filter((i) => i !== undefined)
      if (order.length === 0) return state
      return {
        ...state,
        screen: 'quiz',
        mode: action.mode === 'timed' ? 'timed' : 'tutor',
        timerSetting: action.timer ?? 0,
        shuffle: false,
        questionCount: order.length,
        questionOrder: order,
        currentIndex: 0,
        answers: {},
        flagged: [],
        strikethroughs: {},
        quizSource: 'retake',
        activeBank: 'all',
        isAssessment: !!action.assessment,
        pausedQuiz: false,
        categoryFilter: 'all',
      }
    }
    case 'ANSWER': {
      // Cloud sync for globalUsed / globalWrong is handled by the
      // watch-and-diff effects in App() — no localStorage write here.
      const newAnswers = { ...state.answers, [action.questionId]: { selected: action.selected, correct: action.correct, submitted: true, confidence: action.confidence ?? null } }
      // Persistent used/wrong are keyed on the stable, globally-unique pdf_id
      // (numeric ids collide across banks and are offset in the 'All' bank).
      const pid = action.pdfId
      const newUsed = pid ? [...new Set([...state.globalUsed, pid])] : state.globalUsed
      const newWrong = !pid ? state.globalWrong
        : action.correct ? state.globalWrong.filter(id => id !== pid)
        : [...new Set([...state.globalWrong, pid])]
      return { ...state, answers: newAnswers, globalUsed: newUsed, globalWrong: newWrong }
    }
    case 'TOGGLE_STRIKE': {
      // Per-question, per-letter strikethrough.  Lives in memory for the
      // current quiz session; cleared on START_QUIZ and END_QUIZ.
      const qid = action.questionId
      const letter = action.letter
      const current = state.strikethroughs[qid] || {}
      const next = { ...current }
      if (next[letter]) delete next[letter]
      else next[letter] = true
      return {
        ...state,
        strikethroughs: {
          ...state.strikethroughs,
          [qid]: next,
        },
      }
    }
    case 'NAVIGATE':
      return { ...state, currentIndex: action.index }
    case 'NEXT':
      return { ...state, currentIndex: Math.min(state.currentIndex + 1, state.questionOrder.length - 1) }
    case 'PREV':
      return { ...state, currentIndex: Math.max(state.currentIndex - 1, 0) }
    case 'FLAG': {
      const f = [...state.flagged]
      const gf = [...state.globalFlagged]
      const idx = f.indexOf(action.questionId)
      const pid = action.pdfId
      const gIdx = pid ? gf.indexOf(pid) : -1

      if (idx >= 0) f.splice(idx, 1)
      else f.push(action.questionId)

      if (pid) { if (gIdx >= 0) gf.splice(gIdx, 1); else gf.push(pid) }
      return { ...state, flagged: f, globalFlagged: gf }
    }
    case 'END_QUIZ': {
      const total = state.questionOrder.length
      const answered = Object.values(state.answers).filter(a => a.submitted).length
      const correct = Object.values(state.answers).filter(a => a.correct).length
      const score = total > 0 ? Math.round((correct / total) * 100) : 0

      // Compact per-question detail so this exam can be reopened/reviewed later.
      // Only the question id + the user's pick is stored; everything else
      // (text, choices, correct answer, explanation) is re-resolved from the
      // bank at review time. `action.questions` is the bank array passed by the
      // QuizScreen so we can map order-indices → stable question ids.
      // Key on pdf_id (globally unique + stable across banks) rather than the
      // numeric id, which is offset-remapped in the combined "All" bank.
      const reviewQs = action.questions || []
      const detail = state.questionOrder
        .map((qi) => {
          const q = reviewQs[qi]
          if (!q) return null
          const a = state.answers[q.id]
          return { pdf_id: q.pdf_id, selected: a?.selected ?? null, conf: a?.confidence ?? null }
        })
        .filter((d) => d && d.pdf_id)

      const historyEntry = {
        // Client-generated uuid (stable across offline→online) so the cloud
        // upsert is idempotent and never needs a temp-id swap.
        id: uuidv4(),
        date: new Date().toISOString(),
        mode: state.mode,
        source: state.quizSource,
        totalQuestions: total,
        answered,
        correct,
        incorrect: answered - correct,
        score,
        timePerQ: state.timerSetting,
        isAssessment: state.isAssessment,
        detail,
      }

      const newHistory = [historyEntry, ...state.history].slice(0, 50)
      return { ...state, screen: 'results', history: newHistory, strikethroughs: {}, pausedQuiz: false }
    }
    case 'RESTART':
      localStorage.removeItem(STORAGE_KEY)
      return {
        ...initialState,
        darkMode: state.darkMode,
        offWhite: state.offWhite,
        history: state.history,
        globalFlagged: state.globalFlagged,
        globalWrong: state.globalWrong,
        globalUsed: state.globalUsed,
      }
    case 'TOGGLE_DARK':
      // Cycle the theme: light → off-white → dark → light.
      if (state.darkMode) return { ...state, darkMode: false, offWhite: false }
      if (state.offWhite) return { ...state, darkMode: true, offWhite: false }
      return { ...state, darkMode: false, offWhite: true }
    case 'RESUME':
      return { ...action.saved, history: state.history, globalFlagged: state.globalFlagged, globalWrong: state.globalWrong, globalUsed: state.globalUsed }
    case 'REVIEW_FLAGGED': {
      const bankQs = getBankQuestions(state.activeBank)
      const flaggedOrder = bankQs.map((_, i) => i).filter(i => state.globalFlagged.includes(bankQs[i]?.pdf_id))
      if (flaggedOrder.length === 0) return state
      return { ...state, screen: 'quiz', mode: 'tutor', questionOrder: flaggedOrder, currentIndex: 0, answers: {}, flagged: [], quizSource: 'flagged' }
    }
    case 'OPEN_SINGLE_QUESTION': {
      // Jump directly to a single question (from search results or the Atlas).
      const bankKey = action.bank || state.activeBank
      const bankQs = getBankQuestions(bankKey)          // unfiltered — idx is into THIS array
      const idx = bankQs.findIndex(q => q.id === action.questionId)
      if (idx < 0) return state
      return {
        ...state,
        screen: 'quiz',
        mode: 'review',           // review mode = show answer/explanation immediately
        questionOrder: [idx],
        currentIndex: 0,
        answers: {},
        flagged: [],
        quizSource: 'search',
        activeBank: bankKey,
        // idx is computed against the UNFILTERED bank, so the render array must
        // be unfiltered too — otherwise a sticky category filter makes
        // QuizScreen index the wrong (or no) question. Mirrors START_QUIZ.
        categoryFilter: 'all',
      }
    }
    case 'REVIEW_WRONG': {
      const bankQs = getBankQuestions(state.activeBank)
      const wrongOrder = bankQs.map((_, i) => i).filter(i => state.globalWrong.includes(bankQs[i]?.pdf_id))
      if (wrongOrder.length === 0) return state
      return { ...state, screen: 'quiz', mode: 'tutor', questionOrder: shuffleArray(wrongOrder), currentIndex: 0, answers: {}, flagged: [], quizSource: 'wrong' }
    }
    case 'CLEAR_HISTORY':
      // Cloud sync handled by the history-watch effect in App().
      return { ...state, history: [] }
    case 'RESET_PERFORMANCE':
      // Cloud sync handled by the wrong/used/flags watch effects in App().
      return { ...state, globalWrong: [], globalUsed: [], globalFlagged: [] }
    case 'RESET_ALL': {
      // Nuclear option: clear ALL progress on this device. Cloud sync
      // for each list is handled by its watch effect in App().
      localStorage.removeItem(STORAGE_KEY)
      return {
        ...initialState,
        darkMode: state.darkMode, // keep dark mode preference
        offWhite: state.offWhite,
        activeBank: 'all',
      }
    }
    default:
      return state
  }
}

export default function App() {
  const [state, dispatch] = useReducer(reducer, initialState)
  const [showWelcome, setShowWelcome] = useState(false)
  const [showAnnounce, setShowAnnounce] = useState(false)

  // ── Auth gate ──────────────────────────────────────────────────────────
  // null = still resolving the initial session; false = no session;
  // {user,…} = signed in. We show a brief splash while resolving so we
  // never flash the AuthScreen at a returning logged-in user.
  const [session, setSession] = useState(null)
  const [sessionResolved, setSessionResolved] = useState(false)
  // The question bank loads from Supabase after sign-in (auth-gated), not from
  // the JS bundle. `banks` stays null until it's in memory.
  const [banks, setBanks] = useState(null)
  const [bankError, setBankError] = useState(null)
  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session)
      setSessionResolved(true)
    })
    const unsubscribe = onAuthStateChange((s) => setSession(s))
    // Native only: finish Supabase email links (confirm sign-up / reset /
    // email change) that open the app via its custom URL scheme. On success
    // setSession fires onAuthStateChange above, logging the user in.
    const stopDeepLinks = initAuthDeepLinks()
    initNativeShell()
    return () => { unsubscribe(); stopDeepLinks() }
  }, [])

  // Load the question bank once the user is signed in (cached offline after
  // the first load). installBanks() fills the module-level allBanks/combinedAll
  // the reducer reads; setBanks() unblocks the render gate below.
  useEffect(() => {
    if (!session?.user?.id || banks) return
    let cancelled = false
    loadBanks(DATA_VERSION)
      .then((b) => { if (!cancelled) { installBanks(b); setBanks(b); setBankError(null) } })
      .catch((e) => { if (!cancelled) setBankError(e) })
    return () => { cancelled = true }
  }, [session, banks])

  // Warm-cache fast path: paint the question bank from the local IndexedDB
  // cache immediately on launch, in PARALLEL with auth resolution, so a
  // returning user isn't gated on the network/sign-in before the home screen
  // appears. On a cache miss this does nothing and the auth-gated loader above
  // fetches from Supabase as before.
  useEffect(() => {
    let cancelled = false
    loadBanksFromCache(DATA_VERSION)
      .then((b) => { if (!cancelled && b) { installBanks(b); setBanks((prev) => prev || b) } })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])

  // Dismiss the instant boot splash (Heartbeat Halo, painted from index.html)
  // once the first real screen is ready to show: the sign-in form (no session)
  // or the app itself (signed in + bank loaded), or the bank-load error. The
  // splash enforces its own minimum display time so the animation is seen, and
  // has a hard fallback timeout so it can never stick.
  useEffect(() => {
    if (sessionResolved && (!session || banks || bankError)) {
      window.__hideBootSplash?.()
    }
  }, [sessionResolved, session, banks, bankError])

  const handleSignOut = async () => {
    try {
      await signOut()
    } catch {/* ignore */}
    // Clean up per-user device caches but keep DATA_VERSION_KEY (so the
    // welcome modal doesn't re-fire on the next sign-in) and the dark-mode
    // preference. Cloud data is preserved — sign-out is not deletion.
    localStorage.removeItem(STORAGE_KEY)
    localStorage.removeItem(CATEGORY_FILTER_KEY)
    window.location.reload()
  }

  // ── Cloud sync (Phase 2b) ───────────────────────────────────────────────
  // On session change, hydrate per-user state from Supabase. The four refs
  // below mirror the state at the moment of the last successful sync so the
  // watch effects can compute a diff and push only the change to the cloud.
  // Pre-setting the refs to the incoming data BEFORE dispatch keeps the
  // initial load from looping back to the cloud.
  const prevFlagsRef   = useRef([])
  const prevWrongRef   = useRef([])
  const prevUsedRef    = useRef([])
  const prevHistoryRef = useRef([])
  const prevNotesRef   = useRef({})
  const prevHlRef      = useRef({})
  const prevSchedRef   = useRef({})
  const prevFcRef      = useRef({})
  const prevSettingsRef = useRef(null)
  const prevMistakesRef = useRef({})
  const cloudReadyRef  = useRef(false)
  // Live mirrors of the debounced text slices (declared up here so the boot /
  // reconnect sync can preserve an in-flight edit).
  const latestNotesRef = useRef({})
  const latestHlRef    = useRef({})
  const stateRef = useRef(state); stateRef.current = state

  // Seed the diff baselines so the watch effects don't re-send a freshly
  // hydrated snapshot back to the cloud.
  const seedPrevRefs = (data) => {
    prevFlagsRef.current   = data.flags || []
    prevWrongRef.current   = data.wrong || []
    prevUsedRef.current    = data.used || []
    prevHistoryRef.current = data.history || []
    prevNotesRef.current   = data.notes || {}
    prevHlRef.current      = data.highlights || {}
    prevSchedRef.current   = data.schedule || {}
    prevFcRef.current      = data.flashcards || {}
    prevSettingsRef.current = data.settings || null
    prevMistakesRef.current = data.mistakes || {}
  }

  // Apply authoritative cloud data WITHOUT clobbering a note/highlight the user
  // is editing right now (still inside the 700ms debounce, not yet synced).
  // Such in-flight edits are merged on top of the cloud data; baselines are
  // seeded to the pure cloud data so the watch effects then sync those edits.
  const EMPTY_SYNC = { flags: [], wrong: [], used: [], history: [], notes: {}, highlights: {}, schedule: {}, flashcards: {}, settings: null, mistakes: {} }
  const applyAuthoritative = (data, userId, localSnap) => {
    // ── Safeguard: never let an EMPTY cloud erase a device that has progress ──
    // If the cloud holds no progress at all but this device's snapshot does
    // (the account was wiped server-side, or this device never managed to
    // sync), the device copy is the valuable one: keep it and push it back up.
    // Seeding the diff baselines to EMPTY makes every watch effect treat each
    // local item as new and re-upload it (all writes are idempotent upserts).
    // History is re-sent explicitly — its effect only ever sends the newest
    // entry. (Only trade-off: a deliberate "Reset ALL" on another device is
    // undone by this device's copy — rare, and re-resettable.)
    const cloudEmpty = !((data.used || []).length || (data.wrong || []).length || (data.flags || []).length || (data.history || []).length)
    const localHas = !!localSnap && (toPdfIds(localSnap.used).length + toPdfIds(localSnap.wrong).length + toPdfIds(localSnap.flags).length + (localSnap.history || []).length) > 0
    if (cloudEmpty && localHas) {
      console.warn('[sync] cloud has no progress but this device does — restoring the cloud from this device')
      // Pre-2026-06 history entries carried numeric Date.now() ids; the cloud key
      // is a uuid, so coerce before they're re-sent (by the effect and below).
      const fixed = { ...localSnap, history: (localSnap.history || []).map((h) => (isUuid(h.id) ? h : { ...h, id: uuidv4() })) }
      seedPrevRefs(EMPTY_SYNC)
      dispatch({ type: 'INIT_FROM_CLOUD', data: fixed })
      for (const h of fixed.history) userdata.insertHistory(h)
      userdata.saveSnapshot(userId, fixed)
      return
    }
    const pendNotes = {}, pendHl = {}
    const ln = latestNotesRef.current || {}, pn = prevNotesRef.current || {}
    for (const pid of Object.keys(ln)) if ((ln[pid] || '') !== (pn[pid] || '')) pendNotes[pid] = ln[pid]
    const lh = latestHlRef.current || {}, ph = prevHlRef.current || {}
    for (const pid of Object.keys(lh)) if (JSON.stringify(lh[pid] || []) !== JSON.stringify(ph[pid] || [])) pendHl[pid] = lh[pid]
    const merged = {
      ...data,
      notes: { ...(data.notes || {}), ...pendNotes },
      highlights: { ...(data.highlights || {}), ...pendHl },
    }
    seedPrevRefs(data)                                  // baseline = pure cloud
    dispatch({ type: 'INIT_FROM_CLOUD', data: merged }) // UI = cloud + in-flight edits
    userdata.saveSnapshot(userId, merged)
  }

  // ── Local-first boot ──
  // 1. Hydrate instantly from the on-device snapshot (works fully offline).
  // 2. If online: flush any queued offline writes, THEN pull the authoritative
  //    cloud state (so it already includes the just-flushed edits) and cache it.
  useEffect(() => {
    if (!session?.user?.id) {
      cloudReadyRef.current = false
      return
    }
    const userId = session.user.id
    let cancelled = false
    cloudReadyRef.current = false
    ;(async () => {
      try {
        const snap = await userdata.loadSnapshot()
        if (cancelled) return
        if (snap) {
          seedPrevRefs(snap)
          dispatch({ type: 'INIT_FROM_CLOUD', data: snap })
          cloudReadyRef.current = true   // capture edits even before/without network
        }
        const online = typeof navigator === 'undefined' || navigator.onLine
        if (online) {
          await userdata.flushOutbox()
          if (cancelled) return
          const data = await userdata.fetchAllUserData()
          if (cancelled) return
          applyAuthoritative(data, userId, snap)
          // Read-only extras (not part of the sync/snapshot model)
          userdata.fetchPeerStats().then((stats) => { if (!cancelled) dispatch({ type: 'SET_PEER_STATS', stats }) })
          userdata.checkIsAdmin().then((isAdmin) => { if (!cancelled) dispatch({ type: 'SET_ADMIN', isAdmin }) })
          userdata.fetchActiveQuiz().then((payload) => { if (!cancelled && payload) dispatch({ type: 'SET_CLOUD_QUIZ', payload }) })
        }
      } catch (e) {
        console.warn('[boot] sync failed', e)
      } finally {
        // Always allow edits to flow (to local cache + outbox) even if the
        // initial cloud sync errored — never leave the user unable to save.
        if (!cancelled) cloudReadyRef.current = true
      }
    })()
    return () => { cancelled = true }
  }, [session?.user?.id])

  // ── Cross-device paused quiz: push on pause, clear when the quiz ends ──
  const prevPausedRef = useRef(false)
  useEffect(() => {
    const was = prevPausedRef.current
    prevPausedRef.current = state.pausedQuiz
    if (!session?.user?.id) return
    // Just paused ("Go to home page") → save a portable snapshot so another
    // device can resume it.
    if (state.pausedQuiz && !was && state.questionOrder?.length) {
      const payload = serializeActiveQuiz(state)
      if (payload) userdata.saveActiveQuiz(payload)
    }
  }, [state.pausedQuiz, session?.user?.id])

  const prevScreenRef = useRef(state.screen)
  useEffect(() => {
    const was = prevScreenRef.current
    prevScreenRef.current = state.screen
    if (!session?.user?.id) return
    // Finished the quiz (reached results) → the cloud paused copy is done.
    if (state.screen === 'results' && was !== 'results') userdata.clearActiveQuiz()
  }, [state.screen, session?.user?.id])

  // ── Reconnect: flush queued writes, then re-pull authoritative state ──
  useEffect(() => {
    if (!session?.user?.id) return
    const userId = session.user.id
    let cancelled = false
    const onOnline = async () => {
      try {
        await userdata.flushOutbox()
        const data = await userdata.fetchAllUserData()
        const snap = await userdata.loadSnapshot()
        if (cancelled) return
        applyAuthoritative(data, userId, snap)
      } catch (e) { console.warn('[reconnect] sync failed', e) }
    }
    window.addEventListener('online', onOnline)
    return () => { cancelled = true; window.removeEventListener('online', onOnline) }
  }, [session?.user?.id])

  // ── Keep the offline snapshot current as synced state changes (debounced) ──
  useEffect(() => {
    if (!cloudReadyRef.current || !session?.user?.id) return
    const userId = session.user.id
    const t = setTimeout(() => {
      userdata.saveSnapshot(userId, {
        flags: state.globalFlagged, wrong: state.globalWrong, used: state.globalUsed,
        history: state.history, notes: state.notes, highlights: state.highlights,
        schedule: state.schedule, flashcards: state.flashcards,
        settings: state.settings, mistakes: state.mistakes,
      })
    }, 500)
    return () => clearTimeout(t)
  }, [session?.user?.id, state.globalFlagged, state.globalWrong, state.globalUsed, state.history, state.notes, state.highlights, state.schedule, state.flashcards, state.settings, state.mistakes])

  // ── Watch notes → cloud (debounced; persist only changed pdf_ids) ──
  useEffect(() => { latestNotesRef.current = state.notes || {} }, [state.notes])
  const flushNotes = () => {
    if (!cloudReadyRef.current) return
    const prev = prevNotesRef.current || {}
    const curr = latestNotesRef.current || {}
    const ids = new Set([...Object.keys(prev), ...Object.keys(curr)])
    // Upsert-only: a note missing locally is NEVER deleted from the cloud here.
    for (const pid of ids) {
      if ((curr[pid] || '') && curr[pid] !== (prev[pid] || '')) userdata.saveNote(pid, curr[pid])
    }
    prevNotesRef.current = { ...curr }
    flushTombstones()
  }
  useEffect(() => {
    if (!cloudReadyRef.current) return
    const t = setTimeout(flushNotes, 700)
    return () => clearTimeout(t)
  }, [state.notes])
  // ── Watch highlights → cloud (debounced; persist only changed pdf_ids) ──
  useEffect(() => { latestHlRef.current = state.highlights || {} }, [state.highlights])
  const flushHighlights = () => {
    if (!cloudReadyRef.current) return
    const prev = prevHlRef.current || {}
    const curr = latestHlRef.current || {}
    const ids = new Set([...Object.keys(prev), ...Object.keys(curr)])
    for (const pid of ids) {
      if ((curr[pid] || []).length && JSON.stringify(prev[pid] || []) !== JSON.stringify(curr[pid])) userdata.saveHighlights(pid, curr[pid])
    }
    prevHlRef.current = { ...curr }
    flushTombstones()
  }
  useEffect(() => {
    if (!cloudReadyRef.current) return
    const t = setTimeout(flushHighlights, 700)
    return () => clearTimeout(t)
  }, [state.highlights])

  // ── Watch spaced-repetition schedule → cloud (changed entries only) ──
  useEffect(() => {
    if (!cloudReadyRef.current) return
    const prev = prevSchedRef.current || {}
    const curr = state.schedule || {}
    for (const pid of Object.keys(curr)) {
      if (JSON.stringify(prev[pid] || null) !== JSON.stringify(curr[pid])) userdata.saveScheduleEntry(pid, curr[pid])
    }
    prevSchedRef.current = curr
  }, [state.schedule])

  // ── Watch flashcards → cloud (add/update + delete) ──
  useEffect(() => {
    if (!cloudReadyRef.current) return
    const prev = prevFcRef.current || {}
    const curr = state.flashcards || {}
    for (const id of Object.keys(curr)) {
      if (JSON.stringify(prev[id] || null) !== JSON.stringify(curr[id])) userdata.saveFlashcard(curr[id])
    }
    // Deletions go through tombstones (DELETE_FLASHCARD) — never by absence.
    prevFcRef.current = curr
  }, [state.flashcards])

  // ── Watch settings → cloud (debounced; whole row) ──
  useEffect(() => {
    if (!cloudReadyRef.current) return
    const t = setTimeout(() => {
      if (JSON.stringify(prevSettingsRef.current) !== JSON.stringify(state.settings)) {
        userdata.saveSettings(state.settings)
        prevSettingsRef.current = state.settings
      }
    }, 500)
    return () => clearTimeout(t)
  }, [state.settings])

  // ── Watch mistakes → cloud (set + delete) ──
  useEffect(() => {
    if (!cloudReadyRef.current) return
    const prev = prevMistakesRef.current || {}
    const curr = state.mistakes || {}
    for (const pid of Object.keys(curr)) {
      if (JSON.stringify(prev[pid] || null) !== JSON.stringify(curr[pid])) userdata.saveMistake(pid, curr[pid].reason, curr[pid].note)
    }
    // Deletions go through tombstones (CLEAR_MISTAKE) — never by absence.
    prevMistakesRef.current = curr
  }, [state.mistakes])

  // ── Explicit removals → cloud soft-deletes (debounced; skipped if re-added) ──
  const flushTombstones = () => {
    if (!cloudReadyRef.current) return
    const st = stateRef.current
    const t = st.tombstones || {}
    const done = {}
    for (const pid of t.notes || []) { if (!(st.notes || {})[pid]) userdata.saveNote(pid, ''); (done.notes ||= []).push(pid) }
    for (const pid of t.highlights || []) { if (!(st.highlights || {})[pid]?.length) userdata.saveHighlights(pid, []); (done.highlights ||= []).push(pid) }
    for (const id of t.flashcards || []) { if (!(st.flashcards || {})[id]) userdata.deleteFlashcard(id); (done.flashcards ||= []).push(id) }
    for (const pid of t.mistakes || []) { if (!(st.mistakes || {})[pid]) userdata.deleteMistake(pid); (done.mistakes ||= []).push(pid) }
    if (Object.keys(done).length) dispatch({ type: 'CLEAR_TOMBSTONES', done })
  }
  useEffect(() => {
    if (!cloudReadyRef.current) return
    const t = state.tombstones || {}
    if (!Object.values(t).some((a) => a?.length)) return
    const h = setTimeout(flushTombstones, 700)
    return () => clearTimeout(h)
  }, [state.tombstones])

  // Don't lose a trailing edit if the page is hidden/closed within the debounce.
  useEffect(() => {
    const onHide = () => { if (document.visibilityState === 'hidden') { flushNotes(); flushHighlights(); flushTombstones() } }
    document.addEventListener('visibilitychange', onHide)
    const onPageHide = () => { flushNotes(); flushHighlights(); flushTombstones() }
    window.addEventListener('pagehide', onPageHide)
    return () => {
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', onPageHide)
    }
  }, [])

  // ── Watch flags → cloud (additions + removals) ──
  useEffect(() => {
    if (!cloudReadyRef.current) return
    const prev = new Set(prevFlagsRef.current)
    const curr = new Set(state.globalFlagged)
    for (const id of curr) if (!prev.has(id)) userdata.addFlag(id)
    for (const id of prev) if (!curr.has(id)) userdata.removeFlag(id)
    prevFlagsRef.current = state.globalFlagged
  }, [state.globalFlagged])

  // ── Watch wrong → cloud ──
  useEffect(() => {
    if (!cloudReadyRef.current) return
    const prev = new Set(prevWrongRef.current)
    const curr = new Set(state.globalWrong)
    for (const id of curr) if (!prev.has(id)) userdata.addWrong(id)
    for (const id of prev) if (!curr.has(id)) userdata.removeWrong(id)
    prevWrongRef.current = state.globalWrong
  }, [state.globalWrong])

  // ── Watch used → cloud (insert-only) ──
  useEffect(() => {
    if (!cloudReadyRef.current) return
    const prev = new Set(prevUsedRef.current)
    for (const id of state.globalUsed) if (!prev.has(id)) userdata.addUsed(id)
    prevUsedRef.current = state.globalUsed
  }, [state.globalUsed])

  // ── Watch history → cloud (new entries + clear-all) ──
  useEffect(() => {
    if (!cloudReadyRef.current) return
    const prev = prevHistoryRef.current
    const curr = state.history
    // New entry inserted at the front by END_QUIZ? Its id is a stable client
    // uuid, so insertHistory upserts idempotently — no temp-id swap needed.
    if (curr.length > 0 && (prev.length === 0 || curr[0]?.id !== prev[0]?.id)) {
      userdata.insertHistory(curr[0])
    } else if (prev.length > 0 && curr.length === 0) {
      // CLEAR_HISTORY / RESET_ALL emptied the list
      userdata.clearHistory()
    }
    prevHistoryRef.current = curr
  }, [state.history])

  // Show the welcome/reset notice once per data version. If the user's
  // recorded data version doesn't match the current one, we surface the
  // modal BEFORE rehydrating any reducer state — so stale history/flags
  // don't briefly flash on screen.
  const [hadPriorData, setHadPriorData] = useState(false)
  // The data version this device was on before (null = brand-new device /
  // cleared storage). Only a genuine OLD->NEW version migration may reset.
  const [priorVersion, setPriorVersion] = useState(null)
  useEffect(() => {
    const seenVersion = localStorage.getItem(DATA_VERSION_KEY)
    if (seenVersion !== DATA_VERSION) {
      setPriorVersion(seenVersion)
      // First visit to this data version. Check whether they had any
      // prior app data so the modal copy can adapt.
      let hadAny = false
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i)
        if (k && OWNED_KEY_PREFIXES.some(p => k.startsWith(p))) {
          hadAny = true
          break
        }
      }
      setHadPriorData(hadAny)
      setShowWelcome(true)
    } else {
      // Already on the current data version — just rehydrate.
      dispatch({ type: 'INIT' })
    }
  }, [])

  // One-time "app updated / new banks" announcement (no cache wipe).
  useEffect(() => {
    try {
      if (localStorage.getItem(ANNOUNCEMENT_KEY) !== ANNOUNCEMENT_ID) setShowAnnounce(true)
    } catch { /* ignore */ }
  }, [])
  const dismissAnnounce = () => {
    try { localStorage.setItem(ANNOUNCEMENT_KEY, ANNOUNCEMENT_ID) } catch { /* ignore */ }
    setShowAnnounce(false)
  }

  const dismissWelcome = async () => {
    // A brand-new device (or cleared site data) has no DATA_VERSION key and
    // no local data. That is NOT a reason to touch the user's cloud progress:
    // a returning student signing in on a new phone must keep everything.
    // (This path used to call clearEverything() unconditionally and wiped
    // real accounts — see the 2026-09-18 incident.)
    const genuineMigration = priorVersion !== null && hadPriorData
    if (!genuineMigration) {
      localStorage.setItem(DATA_VERSION_KEY, DATA_VERSION)
      setShowWelcome(false)
      dispatch({ type: 'INIT' })
      return
    }
    // Genuine OLD->NEW data-version migration with prior local data: only the
    // DEVICE caches are cleared. Cloud progress is keyed on stable pdf_ids and
    // survives bank updates, so it is never wiped from here (a "Reset ALL" is
    // an explicit, separate action on the Start screen).
    wipeAllAppData()
    localStorage.setItem(DATA_VERSION_KEY, DATA_VERSION)
    setShowWelcome(false)
    // 3) Reload — guaranteed clean memory + freshly empty cloud fetch.
    window.location.reload()
  }

  // Same pattern for the in-app "Reset ALL progress" button on
  // StartScreen. The reducer change alone would be propagated to the
  // cloud by the watch-and-diff effects, but only as fire-and-forget
  // network calls — closing the tab mid-flush leaves stale rows in
  // Supabase.  Awaiting the cloud delete first removes the race.
  const handleResetAll = async () => {
    try {
      await userdata.clearEverything()
    } catch (e) {
      console.warn('[reset-all] cloud clear failed', e)
    }
    localStorage.removeItem(STORAGE_KEY)
    localStorage.removeItem(CATEGORY_FILTER_KEY)
    window.location.reload()
  }

  useEffect(() => {
    document.documentElement.classList.toggle('dark', state.darkMode)
    document.documentElement.classList.toggle('offwhite', !state.darkMode && state.offWhite)
    try { localStorage.setItem('skinscript-theme', state.darkMode ? 'dark' : state.offWhite ? 'offwhite' : 'light') } catch { /* ignore */ }
  }, [state.darkMode, state.offWhite])

  useEffect(() => {
    if (state.screen === 'quiz') {
      const toSave = { ...state }
      delete toSave.history
      localStorage.setItem(STORAGE_KEY, JSON.stringify(toSave))
    }
  }, [state.screen, state.currentIndex, state.answers, state.flagged])

  useEffect(() => {
    const saved = localStorage.getItem(STORAGE_KEY)
    if (saved) {
      try {
        const parsed = JSON.parse(saved)
        if (parsed.screen === 'quiz' && parsed.questionOrder?.length > 0) {
          if (confirm('Resume where you left off?')) {
            dispatch({ type: 'RESUME', saved: parsed })
          } else {
            localStorage.removeItem(STORAGE_KEY)
          }
        }
      } catch { /* ignore */ }
    }
  }, [])

  // Derive active questions from state.activeBank + categoryFilter
  const activeQuestions = getBankQuestions(state.activeBank, state.categoryFilter)
  const topics = [...new Set(activeQuestions.map(q => q.category).filter(Boolean))].sort()

  // ── AUTH GATE ──
  // While we resolve the initial session, show a minimal splash so a
  // returning user doesn't see the login form flash.
  if (!sessionResolved) {
    return (
      <div className={`min-h-screen flex items-center justify-center ${state.darkMode ? 'bg-gray-900 text-gray-200' : 'bg-gray-50 text-gray-700'}`}>
        <div className="text-center">
          <div className="relative inline-flex items-center justify-center mb-4">
            <span className="absolute inline-block w-16 h-16 rounded-full border-2 border-current opacity-20 animate-ping" style={{ color: '#2c3e3f' }} />
            <img
              src={`${import.meta.env.BASE_URL}icon.png`}
              alt="SkinScript"
              className="w-14 h-14 rounded-full shadow-md object-cover"
              onError={(e) => { e.currentTarget.style.display = 'none' }}
            />
          </div>
          <p className="text-sm font-semibold tracking-wide" style={{ color: state.darkMode ? '#7fb5b5' : '#2c3e3f' }}>SkinScript</p>
          <p className="text-xs text-gray-400 mt-0.5">Loading your study session…</p>
        </div>
      </div>
    )
  }
  // No session = require login.
  if (!session) {
    return (
      <AuthScreen
        darkMode={state.darkMode}
        offWhite={state.offWhite}
        onToggleDark={() => dispatch({ type: 'TOGGLE_DARK' })}
      />
    )
  }

  // Signed in, but the question bank hasn't loaded yet (or failed to).
  if (!banks) {
    return (
      <div className={`min-h-screen flex items-center justify-center p-6 ${state.darkMode ? 'bg-gray-900 text-gray-200' : 'bg-gray-50 text-gray-700'}`}>
        <div className="text-center max-w-sm">
          <div className="relative inline-flex items-center justify-center mb-4">
            {!bankError && <span className="absolute inline-block w-16 h-16 rounded-full border-2 border-current opacity-20 animate-ping" style={{ color: '#2c3e3f' }} />}
            <img
              src={`${import.meta.env.BASE_URL}icon.png`}
              alt="SkinScript"
              className="w-14 h-14 rounded-full shadow-md object-cover"
              onError={(e) => { e.currentTarget.style.display = 'none' }}
            />
          </div>
          <p className="text-sm font-semibold tracking-wide" style={{ color: state.darkMode ? '#7fb5b5' : '#2c3e3f' }}>SkinScript</p>
          {bankError ? (
            <>
              <p className="text-xs text-gray-400 mt-1">Couldn’t load the question bank. Connect to the internet once and try again.</p>
              <button
                onClick={() => { setBankError(null); setBanks(null) }}
                className="mt-4 text-xs font-semibold text-white px-4 py-2 rounded-lg"
                style={{ backgroundColor: '#2c3e3f' }}
              >Retry</button>
            </>
          ) : (
            <p className="text-xs text-gray-400 mt-0.5">Loading the question bank…</p>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className={`min-h-screen transition-colors duration-300 ${state.darkMode ? 'bg-gray-900 text-gray-100' : 'bg-gray-50 text-gray-900'}`}>
      {/* Identity watermark — traceable overlay for every signed-in screen */}
      <Watermark email={session?.user?.email} />

      {/* WELCOME / RESET NOTICE — shown once per DATA_VERSION */}
      {showWelcome && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
          <div className={`max-w-md w-full rounded-2xl shadow-2xl p-6 ${state.darkMode ? 'bg-gray-800' : 'bg-white'}`}>
            <div className="text-center mb-5">
              <div className="inline-block px-3 py-1 rounded-full mb-3" style={{ backgroundColor: '#fdf6e3', color: '#c9a84c' }}>
                <span className="text-[10px] font-bold tracking-wider uppercase">Master Edition · 2026</span>
              </div>
              <h2 className="text-2xl font-extrabold tracking-tight mb-2" style={{ color: '#2c3e3f' }}>
                {hadPriorData ? 'SkinScript has been updated' : 'Welcome to SkinScript'}
              </h2>
              <p className="text-sm text-gray-600 dark:text-gray-300 leading-relaxed">
                Your dermatology board prep is powered by{' '}
                <strong>12,723 verified questions</strong> across 6 question banks:
                Arab Board, Board Vitals, Makki, ETAS 2026, DSE (Al-Niaimi), and ABD.
              </p>
            </div>

            <div className="rounded-xl p-4 mb-5" style={{ backgroundColor: state.darkMode ? '#374151' : '#f3f4f6' }}>
              {hadPriorData ? (
                <>
                  <p className="text-xs font-semibold mb-2" style={{ color: '#2c3e3f' }}>
                    🔄 Fresh start
                  </p>
                  <p className="text-xs leading-relaxed text-gray-700 dark:text-gray-300">
                    The question bank was updated. Your <strong>quiz history</strong>, <strong>flags</strong>,{' '}
                    <strong>notes</strong>, <strong>flashcards</strong> and <strong>progress</strong> are safe in
                    your account — tapping <em>Continue</em> only refreshes this device's cache.
                  </p>
                </>
              ) : (
                <>
                  <p className="text-xs font-semibold mb-2" style={{ color: '#2c3e3f' }}>
                    👋 First-time setup
                  </p>
                  <p className="text-xs leading-relaxed text-gray-700 dark:text-gray-300">
                    Your progress, notes, highlights and flashcards are saved to your account and
                    sync across your devices. Nothing is reset when the question bank is updated.
                  </p>
                </>
              )}
            </div>

            <button
              onClick={dismissWelcome}
              className="w-full py-3 rounded-xl text-white font-bold text-base transition hover:opacity-90 shadow"
              style={{ backgroundColor: '#2c3e3f' }}
            >
              {hadPriorData ? 'Continue' : 'Get Started'}
            </button>

            <p className="text-[10px] text-center text-gray-400 mt-3">
              Data version {DATA_VERSION}
            </p>
          </div>
        </div>
      )}

      {/* One-time "app updated / new question banks" announcement */}
      {showAnnounce && !showWelcome && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
          <div className={`max-w-md w-full rounded-2xl shadow-2xl p-6 ${state.darkMode ? 'bg-gray-800' : 'bg-white'}`}>
            <div className="text-center mb-5">
              <div className="inline-block px-3 py-1 rounded-full mb-3" style={{ backgroundColor: '#fdf6e3', color: '#c9a84c' }}>
                <span className="text-[10px] font-bold tracking-wider uppercase">What's New</span>
              </div>
              <div className="text-4xl mb-2">🎉</div>
              <h2 className="text-2xl font-extrabold tracking-tight mb-2" style={{ color: state.darkMode ? '#9ec9c9' : '#2c3e3f' }}>
                The app has been updated
              </h2>
              <p className="text-sm text-gray-600 dark:text-gray-300 leading-relaxed">
                New question banks have been added. Explore the latest content and keep up your board prep.
              </p>
            </div>

            <div className="rounded-xl p-4 mb-5 text-center" style={{ backgroundColor: state.darkMode ? '#374151' : '#f3f4f6' }}>
              <p className="text-xs text-gray-500 dark:text-gray-400 mb-1">With best regards,</p>
              <p className="text-base font-bold" style={{ color: state.darkMode ? '#9ec9c9' : '#2c3e3f' }}>
                Dr. Osama Al Rawi
              </p>
            </div>

            <button
              onClick={dismissAnnounce}
              className="w-full py-3 rounded-xl text-white font-bold text-base transition hover:opacity-90 shadow"
              style={{ backgroundColor: '#2c3e3f' }}
            >
              Let's study
            </button>
          </div>
        </div>
      )}

      {/* Soft install banner — only renders on mobile, when not already installed */}
      {state.screen === 'start' && <InstallPrompt darkMode={state.darkMode} />}

      {state.screen === 'start' && (
        <StartScreen
          totalQuestions={activeQuestions.length}
          activeQuestions={activeQuestions}
          topics={topics}
          darkMode={state.darkMode}
          state={state}
          onToggleDark={() => dispatch({ type: 'TOGGLE_DARK' })}
          onStart={(opts) => dispatch({ type: 'START_QUIZ', ...opts })}
          dispatch={dispatch}
          banks={{
            all: { label: 'All Questions', count: allBanks.all.count, questions: allBanks.all.questions },
            arabBoard: { label: 'Arab Board', count: allBanks.arabBoard.count, questions: allBanks.arabBoard.questions },
            boardVitals: { label: 'Board Vitals', count: allBanks.boardVitals.count, questions: allBanks.boardVitals.questions },
            makki: { label: 'Makki', count: allBanks.makki.count, questions: allBanks.makki.questions },
            etas2026: { label: 'ETAS 2026', count: allBanks.etas2026.count, questions: allBanks.etas2026.questions },
            dse: { label: 'DSE – Al-Niaimi', count: allBanks.dse.count, questions: allBanks.dse.questions },
            abd: { label: 'ABD – Dermatology', count: allBanks.abd.count, questions: allBanks.abd.questions },
          }}
          activeBank={state.activeBank}
          setActiveBank={(bank) => dispatch({ type: 'SET_BANK', bank })}
          categoryFilter={state.categoryFilter}
          setCategoryFilter={(category) => dispatch({ type: 'SET_CATEGORY_FILTER', category })}
          allCategories={ALL_CATEGORIES}
          currentUser={{
            email: session?.user?.email,
            username: session?.user?.user_metadata?.username,
            phone: session?.user?.phone,
            createdAt: session?.user?.created_at,
          }}
          onSignOut={handleSignOut}
          onResetAll={handleResetAll}
        />
      )}
      {state.screen === 'quiz' && (
        <QuizScreen state={state} questions={activeQuestions} dispatch={dispatch} />
      )}
      {state.screen === 'results' && (
        <ResultsDashboard state={state} questions={activeQuestions} dispatch={dispatch} />
      )}
    </div>
  )
}
