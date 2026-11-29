/*
 * storage.js
 *
 * The only file that knows how data is persisted. Everything else in the app
 * talks to the `Store` object below, and every Store method returns a Promise.
 * Data lives in IndexedDB, one record per workout, exercise, PR and weigh-in
 * (older versions used one localStorage key; it is copied over once and kept
 * as a backup). One rolling auto-backup sits beside the data (Store.autoBackup).
 * A sync backend can replace it later without touching the rest
 * of the app: write a backend with the same load()/save() shape (plus peek()
 * and watch() for other copies) and pass it to Store.init().
 *
 * Units: every weight is stored in kilograms at full precision. Conversion to
 * pounds happens only for display and input, outside this file.
 *
 * Data shape (schemaVersion 1):
 *   settings      units, theme, RPE, rest timer, weekly schedule
 *   exercises     preset + custom lifts; referenced everywhere by id, so a
 *                 rename keeps all history attached
 *   sessionTypes  the user's split (Push, Pull, ...), each with an ordered
 *                 list of { exerciseId, targetSets }. Empty until the user
 *                 creates one.
 *   sessions      one per workout. `date` is the local calendar day the session
 *                 was started on and does not change when it is resumed later.
 *                 Sets live inside their session.
 *   milestones    saved PRs (weight and rep records)
 *   bodyweights   weigh-ins, either from a finished session or logged on their own
 */
(function (global) {
  'use strict';

  const SCHEMA_VERSION = 1;
  const STORAGE_KEY = 'workoutTracker.v1';

  /* ------------------------------------------------------------------ */
  /* Backend: localStorage                                               */
  /* ------------------------------------------------------------------ */

  function createLocalBackend(key = STORAGE_KEY, storage = global.localStorage) {
    let lastRaw = null;          // the text we last read or wrote, so unchanged data isn't parsed again
    return {
      /** The saved data if it changed since we last read or wrote it, else null. */
      async peek() {
        const raw = storage.getItem(key);
        if (raw == null || raw === lastRaw) return null;
        try {
          const parsed = normalise(JSON.parse(raw));
          lastRaw = raw;
          return parsed;
        } catch (_) {
          return null;           // unreadable: keep what is in memory; load() reports it on the next start
        }
      },
      /** Calls `fn` when another copy of the app (another tab or window) saves. */
      watch(fn) {
        if (!global.addEventListener) return;
        global.addEventListener('storage', (ev) => {
          if (ev.key === key || ev.key === null) fn();
        });
      },
      async load() {
        const raw = storage.getItem(key);
        if (raw == null) return null;
        try {
          const parsed = JSON.parse(raw);
          lastRaw = raw;
          return parsed;
        } catch (err) {
          // Never overwrite data we couldn't read. Keep a copy and stop.
          const backupKey = `${key}.unreadable.${Date.now()}`;
          try { storage.setItem(backupKey, raw); } catch (_) { /* storage full */ }
          throw new StoreError(
            `Saved data could not be read. A copy was kept under "${backupKey}".`,
            'unreadable'
          );
        }
      },
      /** Small side records (the auto-backup) kept apart from the main data. */
      async getExtra(name) {
        const raw = storage.getItem(`${key}.${name}`);
        try { return raw == null ? null : JSON.parse(raw); } catch (_) { return null; }
      },
      async setExtra(name, value) {
        try {
          if (value == null) storage.removeItem(`${key}.${name}`);
          else storage.setItem(`${key}.${name}`, JSON.stringify(value));
        } catch (err) {
          throw new StoreError('Could not save the backup: browser storage is full.', 'quota');
        }
      },
      async save(db) {
        try {
          const raw = JSON.stringify(db);
          storage.setItem(key, raw);
          lastRaw = raw;
        } catch (err) {
          throw new StoreError(
            'Could not save: browser storage is full. Export your data, then delete old sessions.',
            'quota'
          );
        }
      },
    };
  }

  /* ------------------------------------------------------------------ */
  /* Backend: IndexedDB (the default from 0.24)                          */
  /* Each workout, exercise, PR and weigh-in is its own record, so a     */
  /* save only writes the records that changed instead of the whole      */
  /* history, and there is no 5 MB ceiling. Settings and the order of    */
  /* each list live in one "meta" record. "rev" changes on every save,   */
  /* which is how another copy of the app notices new data.              */
  /* ------------------------------------------------------------------ */

  const LISTS = ['exercises', 'sessionTypes', 'sessions', 'milestones', 'bodyweights'];

  function createIdbBackend({ name = 'hercules', legacyKey = STORAGE_KEY, idb = global.indexedDB, local = global.localStorage } = {}) {
    let conn = null;
    let rev = null;                                  // the rev we last loaded or saved
    let prints = null;                               // list -> Map(id -> JSON), what is saved now
    let metaPrint = '';
    const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(`${name}-data`) : null;

    const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const done = (tx) => new Promise((res, rej) => {
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
      tx.onabort = () => rej(tx.error || new Error('Saving was cancelled.'));
    });
    function open() {
      if (!conn) {
        conn = new Promise((res, rej) => {
          const r = idb.open(name, 1);
          r.onupgradeneeded = () => {
            const d = r.result;
            for (const s of LISTS) if (!d.objectStoreNames.contains(s)) d.createObjectStore(s, { keyPath: 'id' });
            if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta');
          };
          r.onsuccess = () => res(r.result);
          r.onerror = () => rej(r.error);
          r.onblocked = () => rej(new Error('The app is open in an older version somewhere else. Close it and reload.'));
        });
        conn.catch(() => { conn = null; });
      }
      return conn;
    }

    /** Remembers what is saved, record by record, so the next save can skip unchanged ones. */
    function remember(data) {
      prints = {};
      for (const s of LISTS) prints[s] = new Map((data[s] || []).map((r) => [r.id, JSON.stringify(r)]));
    }

    async function readAll() {
      const d = await open();
      const tx = d.transaction([...LISTS, 'meta'], 'readonly');
      const metaP = req(tx.objectStore('meta').get('main'));
      const revP = req(tx.objectStore('meta').get('rev'));
      const lists = await Promise.all(LISTS.map((s) => req(tx.objectStore(s).getAll())));
      const meta = await metaP;
      const savedRev = await revP;
      if (!meta) return null;
      const data = { schemaVersion: meta.schemaVersion, settings: meta.settings, migrations: meta.migrations };
      LISTS.forEach((s, i) => {
        // Records come back sorted by id; put them back in the order they were saved.
        const byId = new Map(lists[i].map((r) => [r.id, r]));
        const ordered = (meta.order[s] || []).map((id) => byId.get(id)).filter(Boolean);
        const seen = new Set(meta.order[s] || []);
        data[s] = ordered.concat(lists[i].filter((r) => !seen.has(r.id)));
      });
      rev = savedRev || null;
      remember(data);
      metaPrint = JSON.stringify(meta);
      return data;
    }

    const backend = {
      kind: 'indexeddb',

      async load() {
        const data = await readAll();
        if (data) return data;
        // First start on IndexedDB: copy the data saved by older versions, and keep that copy as a backup.
        const raw = local && local.getItem(legacyKey);
        if (raw == null) return null;
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch (_) {
          const backupKey = `${legacyKey}.unreadable.${Date.now()}`;
          try { local.setItem(backupKey, raw); } catch (__) { /* storage full */ }
          throw new StoreError(`Saved data could not be read. A copy was kept under "${backupKey}".`, 'unreadable');
        }
        const moved = normalise(parsed);
        await backend.save(moved);
        try {
          local.setItem(`${legacyKey}.before-indexeddb`, raw);
          local.removeItem(legacyKey);
        } catch (_) { /* the copy in IndexedDB is what counts now */ }
        return moved;
      },

      async save(next) {
        const d = await open();
        const tx = d.transaction([...LISTS, 'meta'], 'readwrite');
        const fresh = {};
        try {
          for (const s of LISTS) {
            const os = tx.objectStore(s);
            const before = (prints && prints[s]) || new Map();
            const now = new Map();
            for (const r of next[s] || []) {
              const json = JSON.stringify(r);
              now.set(r.id, json);
              if (before.get(r.id) !== json) os.put(r);
            }
            for (const id of before.keys()) if (!now.has(id)) os.delete(id);
            fresh[s] = now;
          }
          const meta = {
            schemaVersion: next.schemaVersion,
            settings: next.settings,
            migrations: next.migrations,
            order: Object.fromEntries(LISTS.map((s) => [s, (next[s] || []).map((r) => r.id)])),
          };
          const mp = JSON.stringify(meta);
          if (mp !== metaPrint) tx.objectStore('meta').put(meta, 'main');
          const newRev = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
          tx.objectStore('meta').put(newRev, 'rev');
          await done(tx);
          prints = fresh;
          metaPrint = mp;
          rev = newRev;
          if (channel) channel.postMessage(newRev);
        } catch (err) {
          try { tx.abort(); } catch (_) { /* already finished */ }
          const full = err && (err.name === 'QuotaExceededError' || /quota/i.test(err.message || ''));
          throw new StoreError(full
            ? 'Could not save: the phone is out of space for this app. Export your data, then delete old sessions.'
            : `Could not save: ${(err && err.message) || 'unknown error'}`, full ? 'quota' : 'save');
        }
      },

      /**
       * Small side records (the auto-backup), kept in the meta store under their
       * own key. Saving or wiping the main data never touches them.
       */
      async getExtra(key) {
        const d = await open();
        const v = await req(d.transaction('meta', 'readonly').objectStore('meta').get(`extra:${key}`));
        return v === undefined ? null : v;
      },
      async setExtra(key, value) {
        const d = await open();
        const tx = d.transaction('meta', 'readwrite');
        try {
          if (value == null) tx.objectStore('meta').delete(`extra:${key}`);
          else tx.objectStore('meta').put(value, `extra:${key}`);
          await done(tx);
        } catch (err) {
          const full = err && (err.name === 'QuotaExceededError' || /quota/i.test(err.message || ''));
          throw new StoreError(full ? 'Could not save the backup: the phone is out of space for this app.'
            : `Could not save the backup: ${(err && err.message) || 'unknown error'}`, full ? 'quota' : 'save');
        }
      },

      /** The saved data if another copy saved since we last loaded or saved, else null. */
      async peek() {
        const d = await open();
        const savedRev = await req(d.transaction('meta', 'readonly').objectStore('meta').get('rev'));
        if (!savedRev || savedRev === rev) return null;
        const data = await readAll();
        return data ? normalise(data) : null;
      },

      /** Calls `fn` when another copy of the app (another tab or the home-screen app) saves. */
      watch(fn) {
        if (channel) channel.addEventListener('message', () => fn());
      },
    };
    return backend;
  }

  /* ------------------------------------------------------------------ */
  /* Helpers                                                             */
  /* ------------------------------------------------------------------ */

  class StoreError extends Error {
    constructor(message, code = 'invalid') {
      super(message);
      this.name = 'StoreError';
      this.code = code;
    }
  }

  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

  function newId(prefix) {
    const rand = global.crypto && global.crypto.randomUUID
      ? global.crypto.randomUUID().replace(/-/g, '').slice(0, 16)
      : Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    return `${prefix}_${rand}`;
  }

  /** Local calendar day as YYYY-MM-DD (not UTC, so late-night sessions land on the right day). */
  function dateKey(d = new Date()) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  const isDateKey = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
  const nowIso = () => new Date().toISOString();
  const cleanName = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();

  function slug(s) {
    return cleanName(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  }

  function assert(cond, message) {
    if (!cond) throw new StoreError(message);
  }

  function checkWeight(w) {
    assert(w === null || (typeof w === 'number' && Number.isFinite(w)),
      'Weight must be a number, or blank for bodyweight.');
  }
  function checkReps(r) {
    assert(Number.isInteger(r) && r >= 1 && r <= 1000, 'Reps must be a whole number of 1 or more.');
  }
  /** A built-in group id, or a custom group name of up to 24 characters. */
  function checkGroup(group) {
    const g = cleanName(group);
    assert(g, 'Pick a group.');
    assert(g.length <= 24, 'Keep the group name to 24 characters or fewer.');
    return g;
  }
  function checkDuration(sec) {
    assert(Number.isInteger(sec) && sec >= 1 && sec <= 86400, 'Time must be at least 1 second.');
  }
  function checkRpe(r) {
    assert(r === null || (typeof r === 'number' && r >= 6 && r <= 10 && Math.round(r * 2) === r * 2),
      'RPE must be between 6 and 10 in steps of 0.5.');
  }

  /* ------------------------------------------------------------------ */
  /* Defaults                                                            */
  /* ------------------------------------------------------------------ */

  const ACCENTS = ['green', 'blue', 'red', 'orange', 'yellow', 'graphite'];
  /**
   * Built-in groups (ids; the app shows them as Chest, Back, ...). Exercises can
   * also use a custom group, stored as its own name, e.g. "Mobility".
   */
  const MUSCLE_GROUPS = ['chest', 'back', 'shoulders', 'legs', 'arms', 'core', 'other'];

  // [name, group, timed, id]. The id is kept when a preset is renamed, so history stays attached.
  const PRESET_EXERCISES = [
    ['Bench Press', 'chest'], ['Incline Bench Press', 'chest'],
    ['Dumbbell Chest Press', 'chest', false, 'ex_dumbbell-bench-press'],
    ['Incline Dumbbell Press', 'chest'], ['Pec Deck Fly', 'chest', false, 'ex_cable-chest-fly'],
    ['Dips', 'chest'], ['Push-up', 'chest'],
    ['Overhead Press', 'shoulders'], ['Dumbbell Shoulder Press', 'shoulders'], ['Lateral Raise', 'shoulders'],
    ['Rear Delt Fly', 'shoulders'],
    ['Deadlift', 'back'], ['Pull-up', 'back'], ['Lat Pulldown', 'back'],
    ['Dumbbell Row', 'back'], ['Seated Cable Row', 'back'], ['Chest-Supported Row', 'back', false, 'ex_t-bar-row'],
    ['Back Squat', 'legs'], ['Front Squat', 'legs'], ['Romanian Deadlift', 'legs'], ['Leg Press', 'legs'],
    ['Bulgarian Split Squat', 'legs'], ['Leg Extension', 'legs'],
    ['Leg Curl', 'legs'], ['Hip Thrust', 'legs'], ['Standing Calf Raise', 'legs'],
    ['Barbell Curl', 'arms'], ['Dumbbell Curl', 'arms'], ['Hammer Curl', 'arms'],
    ['Triceps Pushdown', 'arms'], ['Skull Crusher', 'arms'], ['Overhead Triceps Extension', 'arms'],
    ['Hanging Leg Raise', 'core'], ['Cable Crunch', 'core'],
    // Logged by time instead of reps
    ['Plank', 'core', true], ['Side Plank', 'core', true],
    ['Dead Hang', 'back', true], ['Wall Sit', 'legs', true],
  ].map(([name, group, timed, id]) => ({
    id: id || `ex_${slug(name)}`, name, group, custom: false, archived: false, timed: !!timed,
  }));

  /**
   * One-time changes to the preset list for data saved by older versions.
   * renamed: id -> [old name, new name] (only renamed if the user kept the old name).
   * removed: ids taken out of the presets. Unused ones are deleted; ones with
   * logged sets or in a split are hidden instead, so history is never lost.
   */
  const PRESET_MIGRATIONS = [
    {
      id: 'presets-2026-11-24',
      renamed: {
        'ex_dumbbell-bench-press': ['Dumbbell Bench Press', 'Dumbbell Chest Press'],
        'ex_cable-chest-fly': ['Cable Chest Fly', 'Pec Deck Fly'],
        'ex_t-bar-row': ['T-Bar Row', 'Chest-Supported Row'],
      },
      removed: ['ex_face-pull', 'ex_chin-up', 'ex_barbell-row', 'ex_walking-lunge',
        'ex_close-grip-bench-press', 'ex_ab-wheel-rollout', 'ex_hollow-hold'],
    },
  ];

  function runPresetMigrations(db) {
    for (const m of PRESET_MIGRATIONS) {
      if (db.migrations.includes(m.id)) continue;
      for (const [id, [oldName, newName]] of Object.entries(m.renamed)) {
        const ex = db.exercises.find((e) => e.id === id);
        const clash = db.exercises.some((e) => e.id !== id && !e.archived && e.name.toLowerCase() === newName.toLowerCase());
        if (ex && !ex.custom && ex.name === oldName && !clash) ex.name = newName;
      }
      const used = new Set();
      for (const s of db.sessions) for (const set of s.sets || []) used.add(set.exerciseId);
      for (const t of db.sessionTypes) for (const it of t.items || []) used.add(it.exerciseId);
      for (const id of m.removed) {
        const ex = db.exercises.find((e) => e.id === id);
        if (!ex || ex.custom) continue;
        if (used.has(id)) ex.archived = true;
        else db.exercises = db.exercises.filter((e) => e.id !== id);
      }
      db.migrations.push(m.id);
    }
  }

  function defaultSettings() {
    return {
      units: 'kg',            // 'kg' | 'lb'
      theme: 'system',        // 'system' | 'light' | 'dark'
      accent: 'green',        // colour option: green (default), blue, red, orange, yellow, graphite
      plateBar: { kg: 20, lb: 45 },   // bar used by the plate calculator, per unit
      plateSmall: { kg: 1.25, lb: 2.5 },   // smallest plate the gym has, per unit
      timerAddSec: 15,        // what the timers' + / − buttons add or take off
      setupDone: false,       // the first-launch "set up your split" card was used or skipped
      rpeEnabled: false,
      // placement: 'panel' (a row above the set entry) or 'corner' (an hourglass button)
      restTimer: { enabled: false, autoStart: false, durationSec: 120, placement: 'panel' },
      // days: keyed by JS weekday (0 = Sunday) -> sessionTypeId or null
      schedule: { enabled: false, days: { 0: null, 1: null, 2: null, 3: null, 4: null, 5: null, 6: null } },
    };
  }

  function emptyDb() {
    return {
      schemaVersion: SCHEMA_VERSION,
      settings: defaultSettings(),
      exercises: PRESET_EXERCISES.map((e) => ({ ...e })),
      sessionTypes: [],
      sessions: [],
      milestones: [],
      bodyweights: [],
      migrations: PRESET_MIGRATIONS.map((m) => m.id),   // a fresh install already has the current presets
    };
  }

  /* ------------------------------------------------------------------ */
  /* Validation / migration                                              */
  /* ------------------------------------------------------------------ */

  /** Fills gaps in an older or partial db and adds any new preset exercises. */
  function normalise(db) {
    const base = emptyDb();
    const out = {
      schemaVersion: SCHEMA_VERSION,
      settings: { ...base.settings, ...(db.settings || {}) },
      exercises: Array.isArray(db.exercises) ? db.exercises : base.exercises,
      sessionTypes: Array.isArray(db.sessionTypes) ? db.sessionTypes : [],
      sessions: Array.isArray(db.sessions) ? db.sessions : [],
      milestones: Array.isArray(db.milestones) ? db.milestones : [],
      bodyweights: Array.isArray(db.bodyweights) ? db.bodyweights : [],
      migrations: Array.isArray(db.migrations) ? db.migrations.slice() : [],
    };
    runPresetMigrations(out);
    out.settings.restTimer = { ...base.settings.restTimer, ...(out.settings.restTimer || {}) };
    out.settings.schedule = {
      ...base.settings.schedule,
      ...(out.settings.schedule || {}),
      days: { ...base.settings.schedule.days, ...((out.settings.schedule || {}).days || {}) },
    };
    const known = new Set(out.exercises.map((e) => e.id));
    for (const p of PRESET_EXERCISES) if (!known.has(p.id)) out.exercises.push({ ...p });
    for (const s of out.sessions) {
      if (!Array.isArray(s.sets)) s.sets = [];
      if (!Array.isArray(s.exerciseOrder)) s.exerciseOrder = [];
    }
    return out;
  }

  /** Returns a list of human-readable problems; empty means the data looks usable. */
  function validate(db) {
    const problems = [];
    if (!db || typeof db !== 'object') return ['The file does not contain workout data.'];
    if (typeof db.schemaVersion === 'number' && db.schemaVersion > SCHEMA_VERSION) {
      problems.push('This file was made by a newer version of the app.');
    }
    for (const key of ['exercises', 'sessions']) {
      if (!Array.isArray(db[key])) problems.push(`Missing the "${key}" list.`);
    }
    if (problems.length) return problems;
    const exIds = new Set(db.exercises.map((e) => e && e.id));
    db.sessions.forEach((s, i) => {
      if (!s || typeof s.id !== 'string') { problems.push(`Session ${i + 1} has no id.`); return; }
      if (!isDateKey(s.date)) problems.push(`Session ${s.id} has an invalid date.`);
      (s.sets || []).forEach((set) => {
        if (!set || typeof set.id !== 'string') problems.push(`A set in session ${s.date} has no id.`);
        else if (!exIds.has(set.exerciseId)) problems.push(`A set on ${s.date} points to an unknown exercise.`);
      });
    });
    return problems.slice(0, 20);
  }

  /* ------------------------------------------------------------------ */
  /* Store                                                               */
  /* ------------------------------------------------------------------ */

  let backend = null;
  let db = null;
  let queue = Promise.resolve();

  function ready() {
    if (!db) throw new StoreError('Store.init() must finish before the store is used.', 'not-ready');
  }

  /**
   * Applies `mutate` to a copy of the data, saves it, and only then makes it
   * current, so a failed save leaves the in-memory data untouched. Writes run
   * one at a time in call order.
   */
  function write(mutate) {
    const run = async () => {
      ready();
      // Start from what is saved right now, not from memory: another copy of the
      // app (a browser tab and the home-screen app) may have saved since we loaded.
      if (backend.peek) {
        const latest = await backend.peek();
        if (latest) db = latest;
      }
      const draft = clone(db);
      const result = mutate(draft);
      await backend.save(draft);
      db = draft;
      return clone(result);
    };
    const p = queue.then(run, run);
    queue = p.catch(() => {});
    return p;
  }

  const read = async (fn) => { ready(); return clone(fn(db)); };

  // Side records go through the backend when it can keep them, else stay in memory (tests).
  let extras = new Map();
  const extraGet = async (k) => (backend.getExtra ? backend.getExtra(k) : clone(extras.get(k) ?? null));
  const extraSet = async (k, v) => (backend.setExtra ? backend.setExtra(k, v) : void extras.set(k, clone(v)));

  const findSession = (d, id) => {
    const s = d.sessions.find((x) => x.id === id);
    assert(s, 'That session no longer exists.');
    return s;
  };
  const findExercise = (d, id) => {
    const e = d.exercises.find((x) => x.id === id);
    assert(e, 'That exercise no longer exists.');
    return e;
  };
  const sessionSort = (a, b) =>
    a.date < b.date ? -1 : a.date > b.date ? 1 : (a.startedAt || '').localeCompare(b.startedAt || '');

  /** The visible exercise already using this name (any case), or undefined. */
  function nameTaken(d, name, exceptId) {
    const n = name.toLowerCase();
    return d.exercises.find((e) => !e.archived && e.id !== exceptId && e.name.toLowerCase() === n);
  }

  const Store = {
    SCHEMA_VERSION,
    MUSCLE_GROUPS,
    ACCENTS,
    StoreError,
    util: { dateKey, newId },
    createLocalBackend,
    createIdbBackend,
    /** 'indexeddb' or 'localstorage': where this copy keeps its data. */
    get backendKind() { return backend ? (backend.kind || 'localstorage') : null; },

    /** Loads data (or creates an empty store). Call once before anything else. */
    async init(customBackend) {
      let loaded;
      if (customBackend) {
        backend = customBackend;
        loaded = await backend.load();
      } else {
        // IndexedDB when the browser allows it; the older localStorage store otherwise.
        try {
          if (!global.indexedDB) throw new Error('no IndexedDB');
          backend = createIdbBackend();
          loaded = await backend.load();
        } catch (err) {
          if (err instanceof StoreError) throw err;      // data problems are reported, never papered over
          // The data already moved to IndexedDB: starting empty here would look like it was lost.
          let moved = false;
          try { moved = global.localStorage.getItem(`${STORAGE_KEY}.before-indexeddb`) != null; } catch (_) { /* blocked */ }
          if (moved) throw new StoreError(`The app's storage could not be opened (${err.message || err}).`, 'unavailable');
          console.warn('IndexedDB unavailable, using localStorage:', err);
          backend = createLocalBackend();
          loaded = await backend.load();
        }
      }
      if (loaded) {
        db = normalise(loaded);
      } else {
        db = emptyDb();
        await backend.save(db);
      }
      queue = Promise.resolve();
      extras = new Map();
      return true;
    },

    /**
     * Calls `fn` after another copy of the app saved, once this store has taken
     * in the new data. Writes already re-read the latest data, so nothing is lost.
     */
    onExternalChange(fn) {
      if (!backend || !backend.watch) return;
      backend.watch(() => {
        const run = async () => {
          const latest = backend.peek ? await backend.peek() : null;
          if (latest) { db = latest; fn(); }
        };
        queue = queue.then(run, run).catch(() => {});
      });
    },

    /**
     * Running stopwatches and timers, saved so they survive the app being
     * closed. Small and separate from the workout data; never exported.
     */
    clocks: {
      load() {
        try { return JSON.parse(global.localStorage.getItem(`${STORAGE_KEY}.clocks`) || 'null'); } catch (_) { return null; }
      },
      save(obj) {
        try { global.localStorage.setItem(`${STORAGE_KEY}.clocks`, JSON.stringify(obj)); } catch (_) { /* full or blocked */ }
      },
    },

    /**
     * One rolling copy of all data, kept beside it in the same storage and
     * replaced every EVERY finished workouts, so it never grows. It survives
     * Delete all and Import (it is how you undo them), but not the browser's
     * data being cleared: that is what an exported file is for.
     */
    autoBackup: {
      EVERY: 3,
      /** { savedAt, sessions, data } or null. */
      async get() {
        ready();
        const b = await extraGet('backup');
        return b && b.data && Array.isArray(b.data.sessions) ? b : null;
      },
      /** Replaces the backup with the data as it is now. */
      async save() {
        const data = await Store.exportData();
        const record = { savedAt: data.exportedAt, sessions: data.sessions.filter((s) => s.finishedAt).length, data };
        const info = { savedAt: record.savedAt, sessions: record.sessions };
        await extraSet('backup', record);
        await extraSet('backup-info', info);
        await extraSet('backup-count', 0);
        return info;
      },
      /**
       * Call after a new workout is finished. Saves a backup when there is none
       * yet or this is the EVERY-th workout since the last one. Returns the new
       * backup's summary, or null if none was due.
       */
      async noteFinished() {
        ready();
        const has = await Store.autoBackup.info();
        const n = ((await extraGet('backup-count')) || 0) + 1;
        if (!has || n >= Store.autoBackup.EVERY) return Store.autoBackup.save();
        await extraSet('backup-count', n);
        return null;
      },
      /** { savedAt, sessions } of the backup without reading the whole copy, or null. */
      async info() { ready(); return extraGet('backup-info'); },
      /** Workouts finished since the last backup. */
      async pending() { ready(); return (await extraGet('backup-count')) || 0; },
      /** Replaces all data with the backup. The backup itself is kept. */
      async restore() {
        const b = await Store.autoBackup.get();
        assert(b, 'There is no backup to restore.');
        return Store.importData(b.data);
      },
    },

    /* ---------- Settings ---------- */

    getSettings() { return read((d) => d.settings); },

    /** Shallow-merges `patch`; restTimer, schedule and schedule.days merge one level deeper. */
    updateSettings(patch) {
      return write((d) => {
        const s = d.settings;
        const { restTimer, schedule, ...rest } = patch || {};
        if (rest.units !== undefined) assert(['kg', 'lb'].includes(rest.units), 'Units must be kg or lb.');
        if (rest.theme !== undefined) assert(['system', 'light', 'dark'].includes(rest.theme), 'Unknown theme.');
        if (rest.accent !== undefined) assert(ACCENTS.includes(rest.accent), 'Unknown colour.');
        if (rest.timerAddSec !== undefined) assert([10, 15, 30, 60].includes(rest.timerAddSec), 'Add time must be 10, 15, 30 or 60 seconds.');
        Object.assign(s, rest);
        if (restTimer) {
          Object.assign(s.restTimer, restTimer);
          assert(['panel', 'corner'].includes(s.restTimer.placement), 'Unknown timer position.');
          const sec = s.restTimer.durationSec;
          assert(Number.isInteger(sec) && sec >= 5 && sec <= 3600, 'Rest time must be between 5 seconds and 60 minutes.');
        }
        if (schedule) {
          const { days, ...sched } = schedule;
          Object.assign(s.schedule, sched);
          if (days) {
            for (const [k, v] of Object.entries(days)) {
              assert(v === null || d.sessionTypes.some((t) => t.id === v), 'That session type no longer exists.');
              s.schedule.days[k] = v;
            }
          }
        }
        return s;
      });
    },

    /* ---------- Exercises ---------- */

    listExercises({ includeArchived = false } = {}) {
      return read((d) => d.exercises
        .filter((e) => includeArchived || !e.archived)
        .sort((a, b) => a.name.localeCompare(b.name)));
    },

    getExercise(id) { return read((d) => d.exercises.find((e) => e.id === id) || null); },

    /** timed: true logs this exercise by time (planks, dead hangs) instead of reps. */
    addExercise({ name, group = 'other', timed = false }) {
      return write((d) => {
        const n = cleanName(name);
        assert(n, 'Give the exercise a name.');
        const clash = nameTaken(d, n);
        assert(!clash, `You already have an exercise called "${clash && clash.name}".`);
        group = checkGroup(group);
        const ex = { id: newId('ex'), name: n, group, custom: true, archived: false, timed: !!timed };
        d.exercises.push(ex);
        return ex;
      });
    },

    /** Renames keep history: sets reference the id, not the name. */
    updateExercise(id, { name, group, timed }) {
      return write((d) => {
        const ex = findExercise(d, id);
        if (name !== undefined) {
          const n = cleanName(name);
          assert(n, 'Give the exercise a name.');
          const clash = nameTaken(d, n, id);
          assert(!clash, `You already have an exercise called "${clash && clash.name}".`);
          ex.name = n;
        }
        if (group !== undefined) {
          ex.group = checkGroup(group);
        }
        if (timed !== undefined) ex.timed = !!timed;
        return ex;
      });
    },

    /** Hides an exercise from pickers. History and milestones are kept. */
    setExerciseArchived(id, archived) {
      return write((d) => {
        const ex = findExercise(d, id);
        if (!archived) assert(!nameTaken(d, ex.name, id), `You already have another exercise called "${ex.name}". Rename one first.`);
        ex.archived = !!archived;
        return ex;
      });
    },

    /* ---------- Split (session types) ---------- */

    listSessionTypes() { return read((d) => d.sessionTypes); },

    /** Creates (no id) or replaces (with id) a session type. items: [{ exerciseId, targetSets }] */
    saveSessionType({ id, name, items = [] }) {
      return write((d) => {
        const n = cleanName(name);
        assert(n, 'Give the session a name, like Push or Legs.');
        const clash = d.sessionTypes.find((t) => t.id !== id && t.name.toLowerCase() === n.toLowerCase());
        assert(!clash, `You already have a session called "${clash && clash.name}".`);
        const cleanItems = items.map((it) => {
          findExercise(d, it.exerciseId);
          const t = Number(it.targetSets);
          assert(Number.isInteger(t) && t >= 1 && t <= 20, 'Target sets must be between 1 and 20.');
          return { exerciseId: it.exerciseId, targetSets: t };
        });
        if (id) {
          const st = d.sessionTypes.find((t) => t.id === id);
          assert(st, 'That session type no longer exists.');
          st.name = n;
          st.items = cleanItems;
          return st;
        }
        const st = { id: newId('st'), name: n, items: cleanItems };
        d.sessionTypes.push(st);
        return st;
      });
    },

    /** Past sessions keep their data; they just show as Freestyle afterwards. */
    deleteSessionType(id) {
      return write((d) => {
        d.sessionTypes = d.sessionTypes.filter((t) => t.id !== id);
        for (const k of Object.keys(d.settings.schedule.days)) {
          if (d.settings.schedule.days[k] === id) d.settings.schedule.days[k] = null;
        }
        return true;
      });
    },

    reorderSessionTypes(ids) {
      return write((d) => {
        const byId = new Map(d.sessionTypes.map((t) => [t.id, t]));
        const ordered = ids.map((i) => byId.get(i)).filter(Boolean);
        const rest = d.sessionTypes.filter((t) => !ids.includes(t.id));
        d.sessionTypes = [...ordered, ...rest];
        return d.sessionTypes;
      });
    },

    /* ---------- Sessions ---------- */

    /** Sorted oldest first. Optional inclusive date range as YYYY-MM-DD. */
    listSessions({ from, to } = {}) {
      return read((d) => d.sessions
        .filter((s) => (!from || s.date >= from) && (!to || s.date <= to))
        .sort(sessionSort));
    },

    getSession(id) { return read((d) => d.sessions.find((s) => s.id === id) || null); },

    /** The unfinished session, if any. Its date stays the day it was started. */
    getActiveSession() {
      return read((d) => d.sessions.filter((s) => !s.finishedAt).sort(sessionSort).pop() || null);
    },

    startSession({ sessionTypeId = null, date } = {}) {
      return write((d) => {
        assert(!d.sessions.some((s) => !s.finishedAt), 'Finish the current session before starting a new one.');
        if (sessionTypeId) assert(d.sessionTypes.some((t) => t.id === sessionTypeId), 'That session type no longer exists.');
        const st = d.sessionTypes.find((t) => t.id === sessionTypeId);
        const order = st ? st.items.map((i) => i.exerciseId) : [];
        const s = {
          id: newId('s'),
          date: date || dateKey(),
          startedAt: nowIso(),
          finishedAt: null,
          sessionTypeId: sessionTypeId || null,
          exerciseOrder: [],          // exercises actually opened this session, in order
          currentExerciseId: order[0] || null,
          sets: [],
        };
        if (s.currentExerciseId) s.exerciseOrder.push(s.currentExerciseId);
        assert(isDateKey(s.date), 'Invalid date.');
        d.sessions.push(s);
        return s;
      });
    },

    /** Editable fields: date, sessionTypeId, currentExerciseId, exerciseOrder. */
    updateSession(id, patch) {
      return write((d) => {
        const s = findSession(d, id);
        const p = patch || {};
        if (p.date !== undefined) { assert(isDateKey(p.date), 'Invalid date.'); s.date = p.date; }
        if (p.sessionTypeId !== undefined) {
          assert(p.sessionTypeId === null || d.sessionTypes.some((t) => t.id === p.sessionTypeId),
            'That session type no longer exists.');
          s.sessionTypeId = p.sessionTypeId;
        }
        if (p.currentExerciseId !== undefined) {
          if (p.currentExerciseId !== null) {
            findExercise(d, p.currentExerciseId);
            if (!s.exerciseOrder.includes(p.currentExerciseId)) s.exerciseOrder.push(p.currentExerciseId);
          }
          s.currentExerciseId = p.currentExerciseId;
        }
        if (p.exerciseOrder !== undefined) {
          assert(Array.isArray(p.exerciseOrder), 'Invalid exercise order.');
          s.exerciseOrder = p.exerciseOrder.slice();
        }
        return s;
      });
    },

    finishSession(id, { finishedAt } = {}) {
      return write((d) => {
        const s = findSession(d, id);
        // A reopened (edited) workout keeps its original end time.
        s.finishedAt = finishedAt || s.reopenedFinishedAt || nowIso();
        delete s.reopenedFinishedAt;
        return s;
      });
    },

    /** Reopens a finished session for editing. */
    reopenSession(id) {
      return write((d) => {
        assert(!d.sessions.some((s) => !s.finishedAt && s.id !== id), 'Finish the current session first.');
        const s = findSession(d, id);
        if (s.finishedAt) s.reopenedFinishedAt = s.finishedAt;
        s.finishedAt = null;
        return s;
      });
    },

    /** Deletes the session with its sets, milestones and its bodyweight entry. */
    deleteSession(id) {
      return write((d) => {
        d.sessions = d.sessions.filter((s) => s.id !== id);
        d.milestones = d.milestones.filter((m) => m.sessionId !== id);
        d.bodyweights = d.bodyweights.filter((b) => b.sessionId !== id);
        return true;
      });
    },

    /* ---------- Sets ---------- */

    /**
     * Main set: { exerciseId, weightKg (null = bodyweight, negative = assisted), reps, rpe?, note? }
     *   or for a timed exercise: { exerciseId, weightKg, durationSec } (reps left out).
     * Drop set: { parentId, weightKg, reps } (exercise comes from the parent).
     */
    addSet(sessionId, input) {
      return write((d) => {
        const s = findSession(d, sessionId);
        const set = {
          id: newId('set'),
          kind: input.parentId ? 'drop' : 'main',
          parentId: input.parentId || null,
          exerciseId: input.exerciseId,
          weightKg: input.weightKg === undefined ? null : input.weightKg,
          reps: input.reps == null ? null : input.reps,
          durationSec: input.durationSec == null ? null : input.durationSec,
          rpe: input.rpe === undefined ? null : input.rpe,
          note: cleanName(input.note || ''),
          loggedAt: input.loggedAt || nowIso(),
        };
        if (set.kind === 'drop') {
          const parent = s.sets.find((x) => x.id === set.parentId);
          assert(parent && parent.kind === 'main', 'A drop set must belong to a main set.');
          set.exerciseId = parent.exerciseId;
          set.rpe = null;
        } else {
          findExercise(d, set.exerciseId);
          checkRpe(set.rpe);
        }
        checkWeight(set.weightKg);
        if (set.durationSec != null) checkDuration(set.durationSec);
        if (set.durationSec == null || set.reps != null) checkReps(set.reps);
        s.sets.push(set);
        if (!s.exerciseOrder.includes(set.exerciseId)) s.exerciseOrder.push(set.exerciseId);
        return set;
      });
    },

    /** Editable fields: weightKg, reps, durationSec, rpe, note. */
    updateSet(sessionId, setId, patch) {
      return write((d) => {
        const s = findSession(d, sessionId);
        const set = s.sets.find((x) => x.id === setId);
        assert(set, 'That set no longer exists.');
        const p = patch || {};
        if (p.weightKg !== undefined) { checkWeight(p.weightKg); set.weightKg = p.weightKg; }
        if (p.durationSec !== undefined) {
          if (p.durationSec !== null) checkDuration(p.durationSec);
          set.durationSec = p.durationSec;
        }
        if (p.reps !== undefined) {
          if (p.reps !== null || set.durationSec == null) checkReps(p.reps);
          set.reps = p.reps;
        }
        if (p.rpe !== undefined && set.kind === 'main') { checkRpe(p.rpe); set.rpe = p.rpe; }
        if (p.note !== undefined) set.note = cleanName(p.note);
        return set;
      });
    },

    /**
     * Puts deleted sets back where they were (for Undo).
     * entries: [{ set, index }] with the set exactly as it was and its old position.
     */
    restoreSets(sessionId, entries) {
      return write((d) => {
        const s = findSession(d, sessionId);
        const sorted = entries.slice().sort((a, b) => a.index - b.index);
        for (const { set, index } of sorted) {
          assert(set && typeof set.id === 'string', 'Nothing to restore.');
          if (s.sets.some((x) => x.id === set.id)) continue;
          s.sets.splice(Math.min(index, s.sets.length), 0, clone(set));
        }
        return s;
      });
    },

    /** Deleting a main set also deletes its drop sets. */
    deleteSet(sessionId, setId) {
      return write((d) => {
        const s = findSession(d, sessionId);
        const removed = s.sets.filter((x) => x.id === setId || x.parentId === setId).map((x) => x.id);
        s.sets = s.sets.filter((x) => !removed.includes(x.id));
        return removed;
      });
    },

    /* ---------- Milestones (saved PRs) ---------- */

    /** Sorted oldest first. */
    listMilestones({ exerciseId } = {}) {
      return read((d) => d.milestones
        .filter((m) => !exerciseId || m.exerciseId === exerciseId)
        .sort((a, b) => (a.date + (a.loggedAt || '')).localeCompare(b.date + (b.loggedAt || ''))));
    },

    /** Adds milestones found when a set is logged live. */
    addMilestones(list) {
      return write((d) => {
        const added = list.map((m) => ({ id: newId('pr'), ...m }));
        d.milestones.push(...added);
        return added;
      });
    },

    /**
     * Replaces every milestone for one exercise, used after a set is edited or
     * deleted. Milestones that still match the same set and type keep their id.
     */
    replaceExerciseMilestones(exerciseId, list) {
      return write((d) => {
        const old = d.milestones.filter((m) => m.exerciseId === exerciseId);
        const key = (m) => `${m.setId}|${m.type}`;
        const oldByKey = new Map(old.map((m) => [key(m), m]));
        const next = list.map((m) => ({ ...m, exerciseId, id: (oldByKey.get(key(m)) || {}).id || newId('pr') }));
        d.milestones = d.milestones.filter((m) => m.exerciseId !== exerciseId).concat(next);
        return next;
      });
    },

    /* ---------- Bodyweight ---------- */

    listBodyweights() {
      return read((d) => d.bodyweights.slice().sort((a, b) => a.date.localeCompare(b.date)));
    },

    /** With a sessionId, replaces that session's weigh-in. Without, adds a stand-alone weigh-in. */
    logBodyweight({ date, kg, sessionId = null }) {
      return write((d) => {
        assert(typeof kg === 'number' && kg > 0 && kg < 700, 'Enter a bodyweight above 0.');
        let entryDate = date;
        if (sessionId) {
          const s = findSession(d, sessionId);
          entryDate = s.date;
          d.bodyweights = d.bodyweights.filter((b) => b.sessionId !== sessionId);
        }
        entryDate = entryDate || dateKey();
        assert(isDateKey(entryDate), 'Invalid date.');
        const entry = { id: newId('bw'), date: entryDate, kg, sessionId, loggedAt: nowIso() };
        d.bodyweights.push(entry);
        return entry;
      });
    },

    deleteBodyweight(id) {
      return write((d) => { d.bodyweights = d.bodyweights.filter((b) => b.id !== id); return true; });
    },

    /* ---------- Export / import ---------- */

    exportData() {
      return read((d) => ({
        app: 'workout-tracker',
        exportedAt: nowIso(),
        ...d,
      }));
    },

    /** Problems that would stop `obj` from importing (empty array = fine). Does not change anything. */
    checkImport(obj) { return Promise.resolve(validate(obj)); },

    /** Replaces everything with the file's data after checking it. Throws a StoreError listing problems. */
    importData(obj) {
      const problems = validate(obj);
      if (problems.length) {
        return Promise.reject(new StoreError(`This file can't be imported:\n${problems.join('\n')}`));
      }
      return write((d) => {
        const { app, exportedAt, ...data } = obj;
        const next = normalise(data);
        Object.keys(d).forEach((k) => delete d[k]);
        Object.assign(d, next);
        return { sessions: next.sessions.length, exercises: next.exercises.length };
      });
    },

    /** Wipes everything back to a fresh install. */
    resetAll() {
      return write((d) => {
        const fresh = emptyDb();
        Object.keys(d).forEach((k) => delete d[k]);
        Object.assign(d, fresh);
        return true;
      });
    },
  };

  global.Store = Store;
  if (typeof module !== 'undefined' && module.exports) module.exports = Store;
})(typeof window !== 'undefined' ? window : globalThis);
