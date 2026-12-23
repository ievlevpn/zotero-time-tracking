/* Reading Time — a tiny Zotero plugin (bootstrapped, Zotero 10).
 *
 * Adds a clock button to the reader toolbar — and to a note opened in its own
 * tab or window — with a stopwatch, a pomodoro timer and manual time entry.
 *
 * Storage is the plugin's own `time-tracker.sqlite`, next to zotero.sqlite in
 * the Zotero data directory: one append-only row per reading session, so
 * "how much did I read today" is a SUM away. The whole table is mirrored in
 * memory at startup, which keeps every read (item totals, today, this week)
 * a synchronous array scan.
 * ponytail: linear scans over that mirror — a few thousand rows a year is
 * nothing. If the log ever gets big, query SQLite instead of scanning.
 *
 * No build step: plain bootstrapped plugin. Zip the folder — see README.md.
 */

// Pomodoro phase lengths, in minutes. The focus length is adjustable from the
// popup in 5-minute steps and remembered in a Zotero pref; the break isn't.
const FOCUS_MIN = 25;     // default, before the pref is read
const BREAK_MIN = 5;
const FOCUS_PREF = "readingTime.focusMin";
// Three states on purpose: undefined = never asked, "" = asked and declined,
// anything else = the tag to apply.
const TAG_PREF = "readingTime.readTag";
// Which goal piles are collapsed, comma-joined. Undefined means never touched,
// which is where "Finished starts out of the way" comes from — it is a log of
// what is behind you, not a list of what to do next.
const FOLD_PREF = "readingTime.foldedGoals";
const FOCUS_RANGE = [5, 120];

const CHECK_IN = 3600;    // seconds of counted time between "still reading?" prompts
const FLUSH_EVERY = 60;   // seconds between DB writes while a timer runs
const DAY_PAGE = 30;      // days the history lists at once, and per "Show more"
const ORPHAN_EVERY = 5;   // seconds between "is the book still open?" checks
const MAX_STEP = 5;       // seconds; longer gaps mean the machine slept
const MIN_SESSION = 60;   // seconds; anything shorter is a misclick, not reading
const GOALS_SHOWN = 3;    // goals on an item's popup before the rest fold away
const MAX_MIDNIGHT_SPLITS = 31; // cap overnight splitting so a huge edit cannot hang
const MATCHER_TTL = 60000;      // ms before a popup refreshes collection-goal membership
const PICKER_DEBOUNCE_MS = 80;  // debounce goal picker filtering on large libraries
const DAY = 86400000;

let active = false;       // between startup() and shutdown()
let focusMin = FOCUS_MIN;
let onRenderToolbar;
let infoRowID = null;     // registration IDs come back namespaced with the
let columnKey = null;     // plugin ID, so keep what register*() returns
let menuID = null;
let itemMenuID = null;
let collectionMenuID = null;
let notifierID = null;
let collectionsRev = 0;   // bumped on collection changes to invalidate goal matchers
let db = null;            // the usable connection, or null
let dbConn = null;        // every connection we open, usable or not — see openDB()
const log = [];           // every session row, mirrored from the DB
const totalsByItem = new Map(); // "libraryID/itemKey" → total seconds, kept O(1)
const rowTotals = new WeakMap(); // row → { id, seconds } currently reflected in totalsByItem
const goals = [];         // every goal row, likewise — there are only ever a few
let timer = null;         // the single active timer, or null — see start()
let ticker = null;        // the one interval, running for the whole session
let ticks = 0;
let asking = false;       // a modal prompt is up; a modal spins the event loop,
                          // so the ticker can fire again while we wait
const bars = new Map();   // container element → { reader, doc, btn, label, host, id }
let panel = null;         // the single open popup: { el, btn, cleanup, refresh }

// --- duration parse/format -------------------------------------------------

// "1h 23m", "90", "45s", "-10" → seconds. A bare number means minutes.
function parseDuration(str) {
	let total = 0;
	for (const m of String(str || "").matchAll(/(-?\d+(?:\.\d+)?)\s*([hms])?/gi)) {
		const unit = (m[2] || "m").toLowerCase();
		total += parseFloat(m[1]) * (unit === "h" ? 3600 : unit === "s" ? 1 : 60);
	}
	return total;
}

// Human form: "", "45s", "25m", "1h 23m".
function fmtTotal(sec) {
	if (Math.abs(sec) < 60) return sec ? Math.round(sec) + "s" : "";
	const min = Math.round(sec / 60);
	if (Math.abs(min) < 60) return `${min}m`;
	const rest = Math.abs(min % 60);
	return rest ? `${(min / 60 | 0)}h ${rest}m` : `${(min / 60 | 0)}h`;   // "20h", not "20h 0m"
}

// The item tree compares cells as strings, so the library column's cell value
// has to be lexically ordered: zero-padded seconds. Always a number, never "" —
// an empty cell is special-cased to sort last ascending, which flips it to the
// top when you sort descending. Unread items belong at the bottom either way.
function sortKey(sec) {
	return String(Math.round(Math.max(0, sec))).padStart(9, "0");
}

// Live form: 12:34 / 1:02:05
function fmtClock(sec) {
	sec = Math.max(0, Math.round(sec));
	const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
	const p = (n) => String(n).padStart(2, "0");
	return h ? `${h}:${p(m)}:${p(s)}` : `${m}:${p(s)}`;
}

// --- the session log -------------------------------------------------------

const SCHEMA = [
	`CREATE TABLE IF NOT EXISTS sessions (
		id TEXT PRIMARY KEY,
		libraryID INTEGER NOT NULL,
		itemKey TEXT NOT NULL,
		title TEXT,
		mode TEXT NOT NULL,        -- stopwatch | pomodoro | manual
		started INTEGER NOT NULL,  -- unix ms
		seconds INTEGER NOT NULL,  -- countable time; manual entries may be negative
		note    TEXT               -- optional line about what you read
	)`,
	`CREATE INDEX IF NOT EXISTS sessions_item ON sessions (libraryID, itemKey)`,
	`CREATE INDEX IF NOT EXISTS sessions_started ON sessions (started)`,
];

const COLS = ["id", "libraryID", "itemKey", "title", "mode", "started", "seconds", "note"];

// One row per goal. Keyed by item/collection key rather than a numeric id so a
// goal survives anything that renumbers rows, and matching `sessions` in using
// libraryID: whatever translates one table for another machine translates both.
const GOAL_SCHEMA = [
	`CREATE TABLE IF NOT EXISTS goals (
		id         TEXT PRIMARY KEY,
		libraryID  INTEGER NOT NULL,
		scope      TEXT NOT NULL CHECK (scope IN ('item', 'collection', 'all')),
		key        TEXT,                      -- item/collection key; NULL for 'all'
		seconds    INTEGER NOT NULL CHECK (seconds > 0),
		period     TEXT NOT NULL CHECK (period IN ('total', 'day', 'week', 'month')),
		deadline   INTEGER,                   -- unix ms; only meaningful with 'total'
		notifiedAt  INTEGER,                  -- when this goal was last announced
		completedAt INTEGER,                  -- marked read early; done regardless of time
		updatedAt   INTEGER NOT NULL
	)`,
	// One goal per target per period. IFNULL, because SQLite counts NULLs as
	// distinct and 'all' goals would otherwise multiply freely.
	`CREATE UNIQUE INDEX IF NOT EXISTS goals_target
		ON goals (libraryID, scope, IFNULL(key, ''), period)`,
];

const GOAL_COLS = ["id", "libraryID", "scope", "key", "seconds", "period", "deadline", "notifiedAt", "completedAt", "updatedAt"];

// Bump when the shape changes; the stamp is a marker for migrations that can't
// be made idempotent. Adding a column doesn't need one — see migrate().
const DB_VERSION = 3;

// <Zotero data dir>/time-tracker.sqlite — ours alone, next to zotero.sqlite.
//
// Opened by absolute path on purpose: that marks it an "external" DB, which
// keeps Zotero from treating it like the library — no WAL, no idle backups, no
// "Checking database integrity…" dialog on the next launch after a force-quit,
// and no corruption handler that could interrupt startup over a time log.
//
// `dbConn` tracks the connection from the moment it exists; `db` is only set
// once it's usable. They are separate because Gecko's Sqlite.sys.mjs holds a
// shutdown blocker that "waits for all connections to be closed before
// shutdown" — an open connection nobody has a reference to hangs Zotero's quit
// forever, and a killed Zotero loses the add-on state it hadn't flushed yet.
// So: every connection we open must be reachable by closeDB(), always.
async function openDB() {
	if (dbConn) await closeDB();   // never run two connections at once
	const conn = new Zotero.DBConnection(Zotero.DataDirectory.getDatabase("time-tracker"));
	dbConn = conn;
	log.length = 0;    // a reopen must not double every session
	totalsByItem.clear();
	goals.length = 0;
	try {
		// Best effort: an old version's leftover -wal can make this fail with
		// SQLITE_BUSY, and that must not take the rest of the open down with it.
		await conn.queryAsync("PRAGMA journal_mode = DELETE").catch(oops);
		for (const sql of SCHEMA.concat(GOAL_SCHEMA)) await conn.queryAsync(sql);
		await migrate(conn);
		const version = Number(await conn.valueQueryAsync("PRAGMA user_version")) || 0;
		if (version !== DB_VERSION) await conn.queryAsync(`PRAGMA user_version = ${DB_VERSION}`);
		for (const row of await conn.queryAsync("SELECT * FROM sessions ORDER BY started")) {
			log.push(Object.fromEntries(COLS.map((c) => [c, row[c]])));  // rows are proxies
		}
		rebuildTotals();
		for (const row of await conn.queryAsync("SELECT * FROM goals")) {
			goals.push(Object.fromEntries(GOAL_COLS.map((c) => [c, row[c]])));
		}
	}
	catch (e) {
		await closeDB();
		throw e;
	}
	if (!active) return closeDB();   // shut down while we were opening
	db = conn;                       // only now can anything else use it
	safe(splitOldOvernights);        // one-off repair of sessions logged before the cut existed
	refreshViews();
	paint();
}

// Columns added to an existing table. Driven by what the file actually has
// rather than by the version stamp: CREATE TABLE IF NOT EXISTS gives a fresh
// database every column already, so a version-driven ALTER would fail on it.
const ADDED_COLUMNS = [
	["goals", "completedAt", "INTEGER"],
	["sessions", "note", "TEXT"],
];

async function migrate(conn) {
	for (const [table, column, type] of ADDED_COLUMNS) {
		const columns = (await conn.queryAsync(`PRAGMA table_info(${table})`)).map((r) => r.name);
		if (!columns.includes(column)) {
			await conn.queryAsync(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
		}
	}
}

async function closeDB() {
	const conn = dbConn;
	db = dbConn = null;
	if (conn) await conn.closeDatabase().catch(oops);
}

// Zotero's debug viewer turns debug output on globally while it is open and
// renders one DOM node per line, so anything failing repeatedly on the 1 Hz
// pulse would bury the log someone is trying to read. Identical messages are
// reported at most once a minute; a different one always gets through.
let lastOops = "", lastOopsAt = 0;
function oops(e) {
	const message = String((e && e.message) || e);
	const now = Date.now();
	if (message === lastOops && now - lastOopsAt < 60000) return;
	lastOops = message;
	lastOopsAt = now;
	Zotero.logError(e);
}

// Zotero dispatches renderToolbar to every plugin from one unguarded loop, so a
// throw in our hook silently kills the toolbar buttons of every plugin after us
// — and inside the 1 Hz tick it would stop the live time updating at all.
// Nothing on those paths is allowed to escape.
function safe(fn, fallback) {
	try { return fn(); } catch (e) { oops(e); return fallback; }
}
const idOf = (item) => item.libraryID + "/" + item.key;

// Modal, on purpose: both callers are guardrails, and a notification you can
// miss is not a guardrail. But never without a window to parent it to — a
// parentless modal can end up invisible and block the app from ever quitting,
// and a quit that never finishes is the next launch failing. No window means
// "no", which stops the timer rather than leaving it running.
function confirm(text) {
	const win = Zotero.getMainWindow();
	if (!win) return false;
	return safe(() => Services.prompt.confirm(win, "Reading time", text), false);
}

// Same rules as confirm(), but with an editable value. Returns null on cancel.
function promptValue(text, initial) {
	const win = Zotero.getMainWindow();
	if (!win) return null;
	return safe(() => {
		const out = { value: initial };
		return Services.prompt.prompt(win, "Reading time", text, out, null, {}) ? out.value : null;
	}, null);
}

// Pure, so test.js can exercise it: total seconds in `rows`, optionally
// limited to one item and/or to sessions started at or after `since`.
function sumSeconds(rows, { since = 0, id = null } = {}) {
	let total = 0;
	for (const r of rows) {
		if (r.started >= since && (!id || r.libraryID + "/" + r.itemKey === id)) total += r.seconds;
	}
	return total;
}

const startOfDay = (ms) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
// The calendar date <input type="date"> wants, read off the local clock.
// toISOString() would answer in UTC, and a deadline stored as local midnight is
// the day before in UTC anywhere east of it — so reopening a goal showed
// yesterday, and saving again walked the deadline back a day each time.
const isoDay = (ms) => {
	const d = new Date(ms);
	const p = (n) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
// Walked with setDate() rather than adding 86400000, so the clocks going back
// doesn't put two midnights in one day or skip the one after they go forward.
const nextMidnight = (ms) => {
	const d = new Date(ms);
	d.setHours(0, 0, 0, 0);
	d.setDate(d.getDate() + 1);
	return d.getTime();
};

// Where a row's span crosses midnight, and how it divides. A session records
// when it began and how much time it counted, never a minute-by-minute trace,
// so the only reading available is the plain one: it ran from `started` for
// `seconds` without a gap. Returns the pieces in order, or null for a row that
// sits inside one day — and null too when a cut would leave a scrap under the
// session floor, because that is exactly where the plain reading is least
// trustworthy and the scrap would be beneath keeping anywhere else.
function cutAtMidnights(row) {
	if (!(row.seconds >= MIN_SESSION)) return null;   // glances and subtractions stay put
	// A manual entry records when it was *typed*, not when the reading happened,
	// so its span means nothing: "8h" entered at 20:00 is a claim about the day,
	// not about the four hours after midnight. Nothing to divide honestly.
	if (row.mode === "manual") return null;
	if (!Number.isFinite(row.started) || !Number.isFinite(row.seconds)) return null;
	const pieces = [];
	let started = row.started, left = row.seconds;
	while (started + left * 1000 > nextMidnight(started)) {
		// A bogus or hand-edited multi-month duration must not loop thousands of
		// times or spray fake sessions across years of history.
		if (pieces.length >= MAX_MIDNIGHT_SPLITS) return null;
		const next = nextMidnight(started);
		if (!(next > started)) return null;
		const head = Math.round((next - started) / 1000);
		pieces.push({ started, seconds: head });
		left -= head;
		started = next;
	}
	if (!pieces.length) return null;
	pieces.push({ started, seconds: left });
	return pieces.some((p) => p.seconds < MIN_SESSION) ? null : pieces;
}

const rowKey = (r) => r.libraryID + "/" + r.itemKey;

function addTotal(id, delta) {
	if (!delta) return;
	const next = (totalsByItem.get(id) || 0) + delta;
	if (next) totalsByItem.set(id, next);
	else totalsByItem.delete(id);
}

function rebuildTotals() {
	totalsByItem.clear();
	for (const r of log) {
		const id = rowKey(r);
		rowTotals.set(r, { id, seconds: r.seconds });
		addTotal(id, r.seconds);
	}
}

function syncRowTotal(row) {
	const prev = rowTotals.get(row);
	const id = rowKey(row);
	if (prev) {
		if (prev.id === id && prev.seconds === row.seconds) return;
		addTotal(prev.id, -prev.seconds);
	}
	rowTotals.set(row, { id, seconds: row.seconds });
	addTotal(id, row.seconds);
}

function dropRowTotal(row) {
	const prev = rowTotals.get(row);
	if (!prev) return;
	addTotal(prev.id, -prev.seconds);
	rowTotals.delete(row);
}

// O(1) lookup for the item-tree column and item-pane row. Includes any live
// unsaved delta on the active timer's row so running and paused time stay exact.
function totalFor(item) {
	if (!item) return 0;
	const id = idOf(item);
	let total = totalsByItem.get(id) || 0;
	if (timer && timer.row && rowKey(timer.row) === id) {
		const prev = rowTotals.get(timer.row);
		const banked = prev && prev.id === id ? prev.seconds : 0;
		total += timer.row.seconds - banked;
	}
	return total;
}

// Execute a multi-row DB batch inside one SQLite transaction so repairs
// (splitOldOvernights, reparentRows) commit once instead of per row.
function runTx(ops) {
	if (!db || !ops.length) return;
	const conn = db;
	if (typeof conn.executeTransaction === "function") {
		conn.executeTransaction(async () => {
			for (const [sql, params] of ops) await conn.queryAsync(sql, params);
		}).catch(oops);
		return;
	}
	(async () => {
		await conn.queryAsync("BEGIN");
		try {
			for (const [sql, params] of ops) await conn.queryAsync(sql, params);
			await conn.queryAsync("COMMIT");
		}
		catch (e) {
			await conn.queryAsync("ROLLBACK").catch(() => {});
			throw e;
		}
	})().catch(oops);
}

function addRow(item, mode, seconds, started = Date.now(), note = null) {
	if (!db) return null;
	const row = {
		id: Zotero.Utilities.randomString(12),
		libraryID: item.libraryID, itemKey: item.key,
		title: item.getDisplayTitle(), mode, started, seconds: Math.round(seconds), note: note || null,
	};
	log.push(row);
	syncRowTotal(row);
	db.queryAsync(`INSERT INTO sessions (${COLS.join(", ")}) VALUES (${COLS.map(() => "?").join(", ")})`,
		COLS.map((c) => row[c])).catch(oops);
	return row;
}

// Feed reading belongs to no single item: skimming a deck is one sitting, and
// most of what it touches you discarded rather than kept. So it logs against a
// stand-in target. The log only ever reads these three off whatever it is given,
// and every later lookup by key is null-guarded, so a key no item has costs
// nothing. Lowercase, which a real eight-character Zotero key can never be.
const FEEDS = {
	get libraryID() { return Zotero.Libraries.userLibraryID; },
	key: "feeds",
	getDisplayTitle: () => "Feed reading",
};

// What other plugins may call, published on Zotero as `Zotero.ReadingTime` and
// deleted again on shutdown — a global left behind is a live function in a dead
// scope, which hangs whoever calls it. Callers feature-detect the function they
// want and carry on without it: we are an optional extra, never a dependency.
const API = {
	apiVersion: 1,
	// Time measured by someone else, banked in one go rather than ticked here.
	// Whoever did the measuring knows what counts — a riffle deck pauses when
	// you walk away, which a clock in this process cannot see. Returns whether
	// the session was kept; short ones are dropped, exactly as a timer's are.
	// The note is optional and is the same field a timer's note lands in.
	addFeedSession(seconds, started = Date.now(), note = null) {
		return safe(() => {
			if (!db || !(seconds >= MIN_SESSION)) return false;
			addRow(FEEDS, "feed", seconds, started, note);
			refreshViews();
			return true;
		}, false);
	},
};

// Most saves have nothing new in them: the row is rewritten on a timer, on
// every pause, and on every blur of the note field — none of which mean the row
// changed. What was last written is kept on the row itself, under a name that
// is not one of COLS and so never reaches SQL, and a save that would change
// nothing is simply not made.
function saveRow(row) {
	syncRowTotal(row);
	if (!db) return;   // nothing to write to; the in-memory log still has it
	const written = [row.seconds, row.started, row.title, row.note || null].join("\u0000");
	if (row.saved === written) return;
	row.saved = written;
	db.queryAsync("UPDATE sessions SET seconds = ?, started = ?, title = ?, note = ? WHERE id = ?",
		[row.seconds, row.started, row.title, row.note || null, row.id]).catch(oops);
}

// Upsert: the unique index makes "set a goal" replace the one already on that
// target for that period, rather than quietly stacking a second.
function saveGoal(goal) {
	goal.updatedAt = Date.now();
	if (!goals.includes(goal)) goals.push(goal);
	if (!db) return;
	db.queryAsync(`INSERT OR REPLACE INTO goals (${GOAL_COLS.join(", ")}) VALUES (${GOAL_COLS.map(() => "?").join(", ")})`,
		GOAL_COLS.map((c) => goal[c] === undefined ? null : goal[c])).catch(oops);
}

function dropGoal(goal) {
	const i = goals.indexOf(goal);
	if (i >= 0) goals.splice(i, 1);
	if (!db) return;
	db.queryAsync("DELETE FROM goals WHERE id = ?", [goal.id]).catch(oops);
}

function dropRow(row) {
	const i = log.indexOf(row);
	if (i >= 0) log.splice(i, 1);
	dropRowTotal(row);
	if (!db) return;
	db.queryAsync("DELETE FROM sessions WHERE id = ?", [row.id]).catch(oops);
}

// Time belongs to the parent item — that is what itemOf() resolves to. So when
// a standalone PDF gains a parent (Zotero's "Create Parent Item"), the sessions
// already logged against the attachment have to follow, or they sit apart from
// everything logged afterwards, filed under the PDF's filename. Idempotent, and
// anything Zotero can't resolve right now is left alone rather than guessed at.
function reparentRows(resolve) {
	let moved = 0;
	const ops = [];
	const goalUpsertSQL = `INSERT OR REPLACE INTO goals (${GOAL_COLS.join(", ")}) VALUES (${GOAL_COLS.map(() => "?").join(", ")})`;
	for (const id of new Set(log.map((r) => r.libraryID + "/" + r.itemKey))) {
		const cut = id.indexOf("/");
		const libraryID = Number(id.slice(0, cut));
		const key = id.slice(cut + 1);
		const parent = resolve(libraryID, key);
		if (!parent) continue;

		for (const r of log) {
			if (r.libraryID !== libraryID || r.itemKey !== key) continue;
			r.libraryID = parent.libraryID;
			r.itemKey = parent.key;
			r.title = parent.title;
			syncRowTotal(r);
			moved++;
		}
		// A goal set on the standalone PDF moves too — unless the parent already
		// has one for that period, in which case the parent's wins.
		for (const g of goals.slice()) {
			if (g.scope !== "item" || g.libraryID !== libraryID || g.key !== key) continue;
			const clash = goals.find((x) => x !== g && x.scope === "item" && x.period === g.period
				&& x.libraryID === parent.libraryID && x.key === parent.key);
			if (clash) {
				const gi = goals.indexOf(g);
				if (gi >= 0) goals.splice(gi, 1);
				ops.push(["DELETE FROM goals WHERE id = ?", [g.id]]);
			}
			else {
				g.libraryID = parent.libraryID;
				g.key = parent.key;
				g.updatedAt = Date.now();
				ops.push([goalUpsertSQL, GOAL_COLS.map((c) => g[c] === undefined ? null : g[c])]);
			}
		}
		ops.push(["UPDATE sessions SET libraryID = ?, itemKey = ?, title = ? WHERE libraryID = ? AND itemKey = ?",
			[parent.libraryID, parent.key, parent.title, libraryID, key]]);
	}
	if (ops.length) runTx(ops);
	return moved;
}

const parentOf = (libraryID, key) => safe(() => {
	const item = Zotero.Items.getByLibraryAndKey(libraryID, key);
	const parent = item && item.isAttachment() && item.parentItem;
	return parent ? { libraryID: parent.libraryID, key: parent.key, title: parent.getDisplayTitle() } : null;
}, null);

// A view is on an attachment or a note; time belongs on its parent, if any, so
// an hour of writing about a book lands on the book beside the hour reading it.
// Zotero.Items.get() throws UnloadedDataException when an id is known but the
// object isn't in the cache yet — routine while tabs are still settling.
function itemOf(reader) {
	return safe(() => {
		const att = reader && Zotero.Items.get(reader.itemID);
		return (att && att.parentItem) || att || null;
	}, null);
}

// --- timer -----------------------------------------------------------------

const phaseLen = () => (timer.phase === "focus" ? focusMin : BREAK_MIN) * 60;

// Adjusting a running focus phase changes what's left of it right away — down
// far enough and it simply ends, which is the honest reading of "make it
// shorter" while you're already past the new length.
function bumpFocus(delta) {
	focusMin = Math.min(FOCUS_RANGE[1], Math.max(FOCUS_RANGE[0], focusMin + delta));
	safe(() => Zotero.Prefs.set(FOCUS_PREF, focusMin));
	paint();
}

// Fold the currently-running segment into the accumulators, so everything else
// can just read them — including the live row, which keeps today's total honest
// while a timer is still running.
function absorb() {
	if (!timer) return;
	if (timer.running) {
		// Clamped: the ticker runs every second, so a longer gap means the
		// machine slept or the timer stalled — that time wasn't spent reading.
		const d = Math.min((Date.now() - timer.segStart) / 1000, MAX_STEP);
		timer.segStart = Date.now();
		timer.phaseElapsed += d;
		if (timer.phase === "focus") timer.counted += d;  // breaks don't count
	}
	// ponytail: clamped rather than reconciled — a check-in that trims the sitting
	// below what a previous day already banked shrinks today's row to nothing and
	// leaves yesterday's alone, which is the reading that needs no extra state.
	timer.row.seconds = Math.round(Math.max(0, timer.counted - timer.rowBase));
	syncRowTotal(timer.row);
}

// A sitting that runs through midnight belongs to both days. Close the row at
// the boundary and open the next one there, so neither day borrows the other's
// time. Only the row being written right now is ever touched: everything
// already logged keeps the day it was filed under, so old cross-midnight
// sessions read exactly as they always have and nothing needs migrating.
function splitAtMidnight() {
	const midnight = startOfDay(Date.now());
	if (!timer || timer.row.started >= midnight) return;
	const prev = timer.row;
	// The same floor stop() uses: a fragment of a minute either side of midnight
	// is noise, and a note means someone thought it was worth keeping anyway.
	if (prev.seconds < MIN_SESSION && !prev.note) dropRow(prev);
	else saveRow(prev);
	// A stand-in for the item, which may not be in Zotero's cache at 4am — the
	// log only ever reads these three off whatever it is handed.
	timer.row = addRow({ libraryID: prev.libraryID, key: prev.itemKey, getDisplayTitle: () => prev.title },
		timer.mode, 0, midnight);
	timer.rowBase = timer.counted;
	refreshViews();
}

// The same cut, for sessions logged before the timer knew to make it: a night's
// reading sat entirely on the day it began, so the morning after showed nothing.
// Idempotent — a pass leaves no row crossing a boundary, so every later startup
// finds nothing to do and writes nothing.
function splitOldOvernights() {
	if (!db) return 0;
	let cut = 0;
	const ops = [];
	const insertSQL = `INSERT INTO sessions (${COLS.join(", ")}) VALUES (${COLS.map(() => "?").join(", ")})`;
	for (const row of log.slice()) {
		const pieces = cutAtMidnights(row);
		if (!pieces) continue;
		row.seconds = pieces[0].seconds;   // pieces[0] starts where the row already did
		syncRowTotal(row);
		row.saved = [row.seconds, row.started, row.title, row.note || null].join("\u0000");
		ops.push(["UPDATE sessions SET seconds = ?, started = ?, title = ?, note = ? WHERE id = ?",
			[row.seconds, row.started, row.title, row.note || null, row.id]]);
		for (const p of pieces.slice(1)) {
			const extra = {
				id: Zotero.Utilities.randomString(12),
				libraryID: row.libraryID, itemKey: row.itemKey,
				title: row.title, mode: row.mode, started: p.started,
				seconds: Math.round(p.seconds), note: null,
			};
			log.push(extra);
			syncRowTotal(extra);
			ops.push([insertSQL, COLS.map((c) => extra[c])]);
		}
		cut++;
	}
	// The log is loaded in started order and the new halves were appended; put it
	// back, so a day's sessions still read down the page in the order they ran.
	if (cut) log.sort((a, b) => a.started - b.started);
	if (ops.length) runTx(ops);
	return cut;
}

// One timer, ever: two running at once would double-count the same stretch of
// time, and the second one to stop would be the one you didn't mean to keep.
// Taking over from another item is allowed, but never silently.
function start(mode, item) {
	if (!db) return;
	if (timer && !isMine(item)) {
		const other = timer.row.title || "another item";
		if (!confirm(`A ${timer.mode} has been running on “${other}” for ${fmtTotal(timer.counted)}.\n\nStop it and start timing this item instead?`)) return;
	}
	if (timer) stop();  // flush the old one first
	timer = {
		id: idOf(item), mode, row: addRow(item, mode, 0), capAt: CHECK_IN,
		counted: 0, rowBase: 0, running: true, segStart: Date.now(),
		phase: "focus", phaseElapsed: 0,
	};
	ticks = 0;
	paint();
}

function setPaused(paused) {
	if (!timer) return;   // stopped between the paint that drew the button and the click
	absorb();
	timer.running = !paused;
	// Midnight opens a row whether or not anything is running, so a pause carried
	// across one leaves a row stamped 00:00 that nothing has happened in yet.
	// Resuming is when that row really starts; until then it has no time to move.
	if (!paused && !timer.row.seconds) timer.row.started = Date.now();
	timer.segStart = Date.now();
	saveRow(timer.row);
	paint();
	refreshViews();
}

function stop(discard) {
	if (!timer) return;
	safe(() => panel && panel.flush());   // typed text belongs to the session it was typed during
	absorb();
	// A minute of reading is the floor: shorter is a misclick or a glance, and
	// keeping those turns the history into noise. A note is the exception —
	// someone typed it, so the session was worth something to them.
	if (discard || (timer.row.seconds < MIN_SESSION && !timer.row.note)) dropRow(timer.row);
	else saveRow(timer.row);
	timer = null;
	paint();
	refreshViews();
}

function nextPhase(auto) {
	if (!timer) return;
	absorb();
	timer.phase = timer.phase === "focus" ? "break" : "focus";
	timer.phaseElapsed = 0;
	timer.segStart = Date.now();
	saveRow(timer.row);
	if (auto) alertPhase();
	paint();
}

// One interval for the session, not just while a timer runs: paint() is also
// what notices a missing toolbar button and puts it back, and buttons go
// missing whether or not you happen to be timing something.
// ponytail: a fixed 1 Hz walk over at most a handful of open readers — make it
// adaptive only if it ever shows up in a profile.
function pulse() {
	// Zotero deletes a plugin's scope on shutdown but does not nuke the sandbox,
	// so an interval that outlives us keeps running. `active` is cleared first
	// thing in shutdown, which stops an old instance from redrawing — or from
	// putting its own toolbar button back next to the new instance's.
	if (!active) return;
	safe(adoptOpenNotes);
	safe(() => (timer ? tick() : paint()));
}

function tick() {
	ticks++;
	safe(absorb);
	if (ticks % ORPHAN_EVERY === 0) safe(checkOrphaned);
	if (!timer) return paint();   // the check may have stopped it
	safe(splitAtMidnight);
	// Each step can drop the timer (a check-in answered with "stop"), so re-test
	// it — and reach paint() no matter which of them did what.
	if (timer && timer.running && timer.counted >= timer.capAt) askCheckIn();
	else if (timer && timer.mode === "pomodoro" && timer.running && timer.phaseElapsed >= phaseLen()) safe(() => nextPhase(true));
	if (timer && timer.running && ticks % FLUSH_EVERY === 0) {
		safe(() => saveRow(timer.row));
		safe(checkGoals);   // a goal met mid-session shouldn't wait for the stop
	}
	paint();
}

// A timer left running logs a walk away from the desk as reading. Every hour we
// pause first — so answering never costs time — and ask what to actually keep.
// The prompt is pre-filled with the elapsed time: confirm it, correct it, or
// cancel to stop the timer with what's already counted.
function askCheckIn() {
	if (asking) return;
	asking = true;
	setPaused(true);
	const counted = timer.counted;
	const answer = promptValue(
		`This timer has been running for ${fmtTotal(counted)} without a stop.\n\n`
		+ `How much of it was actually reading? Cancel stops the timer and keeps ${fmtTotal(counted)}.`,
		fmtTotal(counted));
	asking = false;
	if (!timer) return;              // stopped from elsewhere while the prompt was up
	if (answer === null) return stop();
	const keep = parseDuration(answer);
	if (keep <= 0) return stop(true);   // nothing worth keeping — drop the session
	timer.counted = keep;
	timer.capAt = keep + CHECK_IN;
	setPaused(false);
}

function notify(text, beep) {
	try {
		const pw = new Zotero.ProgressWindow({ closeOnClick: true });
		pw.changeHeadline(text);
		pw.show();
		pw.startCloseTimer(6000);
		if (beep) Components.classes["@mozilla.org/sound;1"].getService(Components.interfaces.nsISound).beep();
	} catch (e) { oops(e); }
}

function alertPhase() {
	notify(timer.phase === "focus"
		? `🍅 Break over — ${focusMin} min of reading`
		: `☕ Time for a ${BREAK_MIN} min break`, true);
}

// Notes opened in their own tab or window only. One in the item pane or the
// reader's sidebar is a glance, not a sitting — and in the sidebar the reader's
// own timer is already counting the same time onto the same parent item.
const noteViews = () => ((Zotero.Notes && Zotero.Notes._editorInstances) || [])
	.filter((e) => e.viewMode === "tab" || e.viewMode === "window");

// Everywhere a timer can be running: a reader tab, or a note in its own tab.
const openViews = () => [...(Zotero.Reader._readers || []), ...noteViews()];

// Closing the book ends the sitting. A timer whose item has no view open
// anywhere is counting time nobody is spending, and with its toolbar gone there
// is nothing on screen to notice it by. Two strikes a few seconds apart, so a
// view that is merely mid-initialisation doesn't count as closed.
// Three answers, not two: open, not open, or "can't tell". A view whose item
// isn't in Zotero's cache right now resolves to null, and counting that as
// closed would stop a timer on a tab sitting right in front of you — which is
// easy to hit while switching tabs, since that is when items load and unload.
function readerOpenFor(id) {
	const views = openViews();
	if (!views.length) return false;                      // nothing open anywhere
	const ids = views.map((r) => safe(() => idFor(r), null));
	if (ids.includes(id)) return true;
	return ids.some(Boolean) ? false : null;              // none resolved → unknown
}

function checkOrphaned() {
	const open = readerOpenFor(timer.id);
	if (open !== false) {
		if (open) timer.orphaned = 0;   // null: hold the count, we simply don't know
		return;
	}
	if ((timer.orphaned = (timer.orphaned || 0) + 1) < 2) return;
	const kept = fmtTotal(timer.counted);
	const what = timer.row && timer.row.title;
	stop();
	notify(`⏹ Timer stopped — ${what ? `“${what}” was closed` : "the tab was closed"}${kept ? `, kept ${kept}` : ""}`);
}

// Text shown next to the clock button (and big inside the popup).
function liveText() {
	const pre = timer.running ? "" : "⏸ ";
	if (timer.mode === "stopwatch") return pre + "⏱ " + fmtClock(timer.counted);
	return pre + (timer.phase === "focus" ? "🍅 " : "☕ ") + fmtClock(phaseLen() - timer.phaseElapsed);
}

const isMine = (item) => !!(timer && item && timer.id === idOf(item));

// --- toolbar ---------------------------------------------------------------

// The calendar, drawn the same in both windows — Firefox's own panel can't be
// styled, so this is ours, and there is no reason to have two of it. The day
// and nav cells carry their own class rather than being selected as bare
// buttons: each window already styles `button`, and a class outranks that
// wherever this sheet happens to land in the order.
const CAL_CSS = `
.cal { position:absolute; top:calc(100% + 4px); left:0; z-index:10; padding:8px;
	background:Canvas; color:CanvasText; border:1px solid GrayText; border-radius:6px;
	box-shadow:0 4px 14px rgba(0,0,0,.25); }
.cal-head { display:flex; align-items:center; gap:4px; margin-bottom:6px; font-size:12px; }
.cal-head .m { flex:1; text-align:center; white-space:nowrap; }
.cal-grid { display:grid; grid-template-columns:repeat(7, 24px); gap:2px; }
.cal-grid span { font-size:9px; color:GrayText; text-align:center; }
.cal .d, .cal .n { flex:0 0 auto; width:24px; height:22px; font:11px sans-serif; padding:0;
	border:1px solid transparent; border-radius:4px; background:transparent; color:CanvasText; cursor:pointer; }
.cal .d:hover:not(:disabled), .cal .n:hover:not(:disabled) { background:Highlight; color:HighlightText; }
.cal .d.on { font-weight:700; background:var(--l1, transparent); }   /* days with reading on them */
/* Today: a ring on the border the cell already reserves, so nothing shifts and
   it still reads as today under a marked day's background and under hover. */
.cal .d.today { border-color:Highlight; font-weight:700; }
.cal .d:disabled, .cal .n:disabled { color:GrayText; opacity:.45; cursor:default; }
`;

const CSS = `
/* The live time rides inside the button, so the toolbar's fixed-size grid
   doesn't wrap it onto a second row. */
.rt-btn { display:inline-flex; align-items:center; gap:4px;
	width:auto !important; min-width:auto !important; flex:0 0 auto;
	padding:0 5px; font-size:15px; background:none; border:none; cursor:pointer; }
.rt-live { font:12px/1 sans-serif; opacity:.85; white-space:nowrap; }
.rt-live:empty { display:none; }
/* The same greens as the history heatmap, and the same swap: dark mode wants
   the *finished* bar brighter than the running one, or a completed goal reads
   as an empty bar against a dark panel. */
.rt-panel { --rt-bar:#40c463; --rt-bar-done:#216e39; }
@media (prefers-color-scheme: dark) {
	.rt-panel { --rt-bar:#26a641; --rt-bar-done:#39d353; }
}
.rt-panel { position:fixed; z-index:99999; width:260px; box-sizing:border-box;
	background:Canvas; color:CanvasText; border:1px solid GrayText; border-radius:6px;
	box-shadow:0 2px 10px rgba(0,0,0,.25); font:13px sans-serif; padding:10px; }
.rt-panel .rt-row { display:flex; align-items:baseline; justify-content:space-between; gap:8px; }
.rt-panel .rt-muted { color:GrayText; font-size:11px; }
.rt-panel .rt-total { font-weight:700; }
.rt-panel .rt-big { font:600 22px/1.3 sans-serif; text-align:center; padding:6px 0 2px; }
.rt-panel .rt-actions { display:flex; gap:6px; margin-top:8px; }
.rt-panel button { flex:1; font:12px sans-serif; padding:5px 6px; border:1px solid GrayText;
	border-radius:5px; background:transparent; color:CanvasText; cursor:pointer; white-space:nowrap; }
.rt-panel button:hover { background:Highlight; color:HighlightText; }
.rt-panel .rt-add { display:flex; gap:6px; margin-top:8px; border-top:1px solid GrayText; padding-top:8px; }
.rt-panel .rt-add input { flex:1; min-width:0; box-sizing:border-box; padding:4px 6px; font:12px sans-serif; }
.rt-panel .rt-add button { flex:0 0 auto; }
.rt-panel .rt-goal { margin-top:8px; }
.rt-panel .rt-moregoals { margin-top:6px; font-size:11px; color:GrayText; cursor:pointer; }
.rt-panel .rt-moregoals:hover { color:CanvasText; text-decoration:underline; }
.rt-panel .rt-when { position:relative; margin-top:4px; }
.rt-panel .rt-when .day { font-size:11px; color:GrayText; cursor:pointer; }
.rt-panel .rt-when .day:hover { color:CanvasText; text-decoration:underline; }
${CAL_CSS}
.rt-panel .rt-note { margin-top:8px; }
.rt-panel .rt-note textarea { display:block; width:100%; box-sizing:border-box; padding:4px 6px;
	font:12px/1.4 sans-serif; background:Canvas; color:CanvasText; border:1px solid GrayText;
	border-radius:4px;
	/* Ours to size, and only downwards: no drag handle, no sideways growth, and
	   a ceiling past which it scrolls rather than eating the whole popup. */
	resize:none; overflow-y:auto; max-height:96px; }
.rt-panel .rt-goal .rt-row .rt-muted { flex:1; min-width:0; overflow:hidden;
	text-overflow:ellipsis; white-space:nowrap; }
.rt-panel .rt-mark { flex:0 0 auto; font:12px/1 sans-serif; padding:1px 4px; margin-left:2px;
	border:1px solid transparent; border-radius:4px; background:transparent;
	color:GrayText; cursor:pointer; }
.rt-panel .rt-goal:hover .rt-mark { color:CanvasText; border-color:GrayText; }
.rt-panel .rt-goaledit { margin-top:8px; border-top:1px solid GrayText; padding-top:8px; }
.rt-panel .rt-seg { display:flex; gap:4px; margin-top:6px; }
.rt-panel .rt-seg button.on { background:Highlight; color:HighlightText; }
.rt-panel .bar { height:6px; border-radius:3px; background:color-mix(in srgb, CanvasText 15%, Canvas);
	overflow:hidden; margin-top:3px; }
.rt-panel .bar i { display:block; height:100%; background:var(--rt-bar); }
.rt-panel .bar i.done { background:var(--rt-bar-done); }
.rt-panel .rt-pom { display:flex; align-items:center; gap:6px; margin-top:8px; }
/* a class rule with display beats the UA's [hidden], so say it again */
.rt-panel .rt-pom[hidden] { display:none; }
.rt-panel .rt-pom .rt-muted { flex:1; cursor:pointer; }
.rt-panel .rt-pom button { flex:0 0 auto; padding:2px 8px; }
.rt-panel .rt-pom button[hidden] { display:none; }   /* same trap as above */
/* The floating clock: pinned to the corner rather than hung off a button, and
   only as wide as it needs to be while folded. */
.rt-panel.rt-corner { bottom:12px; right:12px; }
.rt-panel.rt-folded { width:auto; }
.rt-panel .rt-mini { display:flex; align-items:center; gap:6px; white-space:nowrap; }
.rt-panel .rt-mini b { flex:0 0 auto; font-variant-numeric:tabular-nums; }
.rt-panel .rt-mini .rt-back { flex:1; min-width:0; max-width:170px; overflow:hidden;
	text-overflow:ellipsis; text-decoration:underline; cursor:pointer; }
.rt-panel .rt-mini button { flex:0 0 auto; font:11px/1.6 sans-serif; padding:0 4px; background:none;
	border:1px solid transparent; border-radius:4px; color:GrayText; cursor:pointer; }
.rt-panel .rt-mini button:hover { color:CanvasText; border-color:GrayText; }
.rt-panel:not(.rt-folded) .rt-mini { border-bottom:1px solid GrayText; padding-bottom:6px; margin-bottom:2px; }
`;

function injectCSS(doc) {
	let style = doc.getElementById("rt-css");
	if (!style) {
		style = doc.createElement("style");
		style.id = "rt-css";
		(doc.head || doc.documentElement).append(style);
	}
	// Replace the contents rather than bailing when the element exists: after an
	// upgrade a reader tab still holds the previous version's stylesheet, and
	// every rule added since would be missing until the tab was reopened.
	if (style.textContent !== CSS) style.textContent = CSS;
}

// A stray from an older instance: drop the wrapper we put it in, if any, never
// the toolbar section it sits in directly.
function dropStray(btn) {
	const wrap = btn.parentElement;
	(wrap && wrap.classList.contains("section") ? wrap : btn).remove();
}

// A toolbar's item, resolved once and kept. Resolving it per tick meant a
// single Items.get() miss — it throws UnloadedDataException for an id that is
// known but not in the cache — blanked the live time in both the button and the
// popup while the timer went on counting. The id can't change for a given
// reader, so there is nothing to re-resolve.
function idFor(reader) {
	const item = itemOf(reader);
	return item ? idOf(item) : null;
}

// Build the clock button and its live-time label.
function makeButton(doc, reader) {
	const btn = doc.createElement("button");
	btn.className = "toolbar-button rt-btn";
	btn.title = "Reading time";
	const label = el(doc, "span", "rt-live");
	btn.append(el(doc, "span", null, "🕐"), label);
	btn.addEventListener("click", () => togglePanel(reader, doc, btn));
	return { btn, label };
}

// The reader wipes its custom-section container and re-fires this on every
// render, so a bar is only ever as current as the last render. Key by that
// container: re-renders replace the entry instead of piling up, and paint()
// has something stable to put the button back into.
function renderButton(event) {
	const { reader, doc, append } = event;
	injectCSS(doc);
	const { btn, label } = makeButton(doc, reader);
	append(btn);
	const host = (btn.parentElement && btn.parentElement.parentElement) || null;
	bars.set(host || doc, { reader, doc, btn, label, host, id: idFor(reader) });
	paint();
}

// Put a button back into a container that still exists but no longer has ours.
function restoreButton(bar) {
	const { btn, label } = makeButton(bar.doc, bar.reader);
	// The reader's container holds sections; the note toolbar holds buttons.
	if (bar.bare) bar.host.append(btn);
	else {
		const section = el(bar.doc, "div", "section");
		section.append(btn);
		bar.host.append(section);
	}
	bar.btn = btn;
	bar.label = label;
}

// After an upgrade our buttons left with the old sandbox, and Zotero only
// re-fires renderToolbar when the reader next renders — which may be never for
// a tab you are already looking at. Claim the open ones now.
function adoptOpenReaders() {
	for (const reader of (Zotero.Reader._readers || [])) safe(() => {
		const doc = reader._iframeWindow && reader._iframeWindow.document;
		const host = doc && doc.querySelector(".toolbar .custom-sections");
		if (!host || bars.has(host)) return;
		for (const stray of host.querySelectorAll(".rt-btn")) dropStray(stray);
		injectCSS(doc);
		const bar = { reader, doc, host, btn: null, label: null, id: idFor(reader) };
		restoreButton(bar);
		bars.set(host, bar);
	});
	paint();
}

// Notes get no renderToolbar event — no plugin API for that toolbar at all — so
// we look for them ourselves. React owns the container and may drop our button
// on a re-render; the same 1 Hz pass that notices puts it back.
// ponytail: two querySelectors a second per open note tab. Hook a real event
// here the day Zotero grows one.
function adoptOpenNotes() {
	for (const view of noteViews()) safe(() => {
		const doc = view._iframeWindow && view._iframeWindow.document;
		const host = doc && doc.querySelector(".toolbar .end");
		if (!host || bars.has(host)) return;
		for (const stray of host.querySelectorAll(".rt-btn")) dropStray(stray);
		injectCSS(doc);
		const bar = { reader: view, doc, host, btn: null, label: null, id: idFor(view), bare: true };
		restoreButton(bar);
		bars.set(host, bar);
	});
}

// One toolbar. Returns false when the bar is finished with, for any reason.
function paintBar(bar) {
	if (!bar.doc.defaultView) return false;              // reader tab closed
	if (!bar.id) bar.id = idFor(bar.reader);             // wasn't loaded when we rendered
	if (!bar.btn.isConnected) {
		// Zotero dispatches renderToolbar to every plugin from a single
		// unguarded loop, so if a peer registered before us throws, our turn
		// never comes and the button stays missing until some later render.
		// If the container is still there, put it back ourselves.
		if (!bar.host || !bar.host.isConnected) return false;
		restoreButton(bar);
	}
	// An older instance whose shutdown didn't finish can keep re-adding its own
	// button beside ours. One toolbar, one clock: ours is the one in `bars`.
	if (bar.host) {
		for (const other of bar.host.querySelectorAll(".rt-btn")) {
			if (other !== bar.btn) dropStray(other);
		}
	}
	bar.label.textContent = (timer && bar.id === timer.id) ? liveText() : "";
	return true;
}

// The library column and the item-pane row cache their values, so nudge them
// when a total settles. Never on the 1 Hz tick — refreshing the column rebuilds
// the tree; the live count belongs in the toolbar button, not the library view.
function refreshViews() {
	if (!active) return;  // don't rebuild the item tree while Zotero is tearing down
	try { if (columnKey) Zotero.ItemTreeManager.refreshColumns(); } catch (e) { oops(e); }
	try { if (infoRowID) Zotero.ItemPaneManager.refreshInfoRow(infoRowID); } catch (e) { oops(e); }
	safe(checkGoals);
}

function paint() {
	for (const [key, bar] of [...bars]) {
		// Every property read above can throw "can't access dead object" once a
		// reader tab is closed and its document is collected. Unguarded, one dead
		// bar ends the whole loop before the live toolbar or the popup is
		// reached — and since it is never removed, it does that again every
		// second: both displays freeze for good. Guard per bar, drop on failure.
		if (!safe(() => paintBar(bar), false)) bars.delete(key);
	}
	if (panel) {
		if (safe(() => !!panel.el.isConnected, false)) safe(() => panel.refresh());
		else closePanel();
	}
	if (historyWin && !historyWin.closed) safe(historyTick);
	safe(autoMini);
}

// --- popup -----------------------------------------------------------------

function el(doc, tag, cls, text) {
	const e = doc.createElement(tag);
	if (cls) e.className = cls;
	if (text != null) e.textContent = text;
	return e;
}

// The only keystroke a field in the reader has to keep to itself: a bare
// character, which the reader would otherwise take for one of its own
// single-key shortcuts. Everything else belongs to the text editor — arrows,
// Home, Backspace, ⌘A, ⌘Z — and Gecko binds those at the window, so a field
// that stops keys from bubbling silently takes them all away. Swallowing every
// key to stay clear of the reader is what left the caret unable to move.
const typed = (e) => e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey;

// A one-line field that gets taller as its text wraps, and never wider. Returns
// the resizer, because the height has to be taken again whenever the value is
// set from code — typing is not the only way text arrives. Height is cleared
// before scrollHeight is read, or it only ever ratchets upwards.
function autoGrow(field) {
	const fit = () => safe(() => {
		field.style.height = "auto";
		// scrollHeight is content plus padding, but box-sizing:border-box means
		// the height we set has to cover the border too. Leave it out and the
		// field overflows by exactly one border, which is a scrollbar.
		const border = field.offsetHeight - field.clientHeight;
		field.style.height = field.scrollHeight + border + "px";
	});
	field.addEventListener("input", fit);
	return fit;
}

function togglePanel(reader, doc, btn) {
	const same = panel && panel.btn === btn;
	closePanel();
	if (!same) openPanel(reader, doc, btn);
}

function closePanel() {
	if (!panel) return;
	// Clear `panel` before touching any DOM node or listener: if the document
	// was already torn down into a Gecko DeadObject, throwing here would wedge
	// `panel` forever and keep every 1 Hz tick failing on it.
	const p = panel;
	panel = null;
	safe(p.flush);   // a half-typed note is still a note
	safe(() => p.cleanup());
	safe(() => p.el.remove());
}

function openPanel(reader, doc, btn) {
	// One panel, one slot. Reassigning `panel` over a live one would leave that
	// one on screen for good — unclosable, because closePanel() only ever acts
	// on what `panel` points at, and frozen, for the same reason. Enforced here
	// rather than trusted to every caller: the corner clock is opened from the
	// 1 Hz pass, which has no idea what else might be up.
	closePanel();
	// And sweep anything an earlier open left behind in this document — a stray
	// box has the same two problems and nothing else would ever remove it.
	for (const stray of doc.querySelectorAll(".rt-panel")) stray.remove();

	const box = el(doc, "div", btn.corner ? "rt-panel rt-corner" : "rt-panel");
	if (!btn.corner) {
		const rect = btn.getBoundingClientRect();
		const vw = (doc.defaultView && doc.defaultView.innerWidth) || 800;
		box.style.top = rect.bottom + 4 + "px";
		box.style.left = Math.max(8, Math.min(rect.left, vw - 268)) + "px";
	}
	// The main window is a XUL <window>: no <body> to append to, but an HTML div
	// renders there fine — Zotero's own tab bar is one.
	(doc.body || doc.documentElement).append(box);

	// Publish the panel before filling it, so however the rest of this function
	// goes, what is on screen is always what closePanel() and paint() act on.
	panel = { el: box, btn, cleanup: () => {}, refresh: () => {}, flush: () => {} };
	// The corner panel is not a popup: it shows itself, so a click anywhere else
	// must not dismiss it — it would only come back a second later.
	if (!btn.corner) panel.cleanup = watchOutside(reader, doc, box, btn);
	tryFill(doc, box, reader);
}

// The floating clock, bottom right. A running timer is otherwise invisible the
// moment you leave the tab it is on, so this shows itself wherever you go in
// Zotero — the library, another book, a note. The one exception is the tab of
// the very thing being timed: there the clock is already in the toolbar, and a
// second one floating over the page would only be in the way.
const mainAnchor = { corner: true, getBoundingClientRect: () => ({ bottom: 0, left: 0 }) };
let miniFolded = true;      // a line with the time; unfold for the whole panel
let miniDismissed = null;   // the timer ✕ was pressed for — the timer object, not
                            // its row, which midnight replaces underneath it

// Called from paint(), so it settles within a second of anything changing —
// a timer starting or stopping, or a tab being switched.
// Is the tab in front of us the one the timer is on? Its own toolbar has the
// clock, so ours stays out. Asked of the selected tab rather than its type: a
// *different* book's tab is somewhere the timer is just as invisible.
function onTimedTab(win) {
	const tabID = safe(() => win.Zotero_Tabs.selectedID, null);
	if (!tabID) return false;
	const view = safe(() => Zotero.Reader.getByTabID(tabID), null)
		|| noteViews().find((e) => e.tabID === tabID);
	return !!view && safe(() => idFor(view), null) === timer.id;
}

// The tab the timer is on, if it is still open — the folded line's title takes
// you back to it, and to the library copy when nothing is open any more.
function backToTimed(win, item) {
	// A tab to go to, if there is one — a note open in its own window has no
	// tabID, and picking that would take you nowhere.
	const view = !timer ? null
		: openViews().find((v) => v.tabID && safe(() => idFor(v), null) === timer.id);
	if (view) return safe(() => win.Zotero_Tabs.select(view.tabID));
	safe(() => win.ZoteroPane.selectItem(item.id));
}

function autoMini() {
	const win = Zotero.getMainWindow();
	const want = !!win && !!timer && miniDismissed !== timer && !onTimedTab(win);
	const have = !!panel && panel.btn === mainAnchor;
	// A popup someone actually asked for outranks this one: it gets the slot
	// until it is closed, and the clock comes back after.
	if (panel && !have) return;
	if (want === have) return;
	if (!want) return closePanel();
	// Not in the cache this instant — routine while tabs settle. Next second.
	const itemID = safe(() => Zotero.Items.getIDFromLibraryAndKey(
		timer.row.libraryID, timer.row.itemKey), null);
	if (!itemID) return;
	injectCSS(win.document);
	openPanel({ itemID }, win.document, mainAnchor);
}

// The corner panel's own line: the live time, fold, and hide. Returns its
// ticker rather than setting panel.refresh, so it can be chained in front of
// whatever fillPanel sets when the panel is unfolded.
function miniHead(doc, item, rebuild) {
	const head = el(doc, "div", "rt-mini");
	const live = el(doc, "b");
	// The title is a way back: whatever is being timed is, by definition, not
	// what you are looking at.
	const back = el(doc, "span", "rt-back", item.getDisplayTitle());
	back.title = "Back to this item";
	back.addEventListener("click", () => safe(() => backToTimed(Zotero.getMainWindow(), item)));
	const fold = el(doc, "button", null, miniFolded ? "▴" : "▾");
	const shut = el(doc, "button", null, "✕");
	fold.title = miniFolded ? "Show the timer controls" : "Fold to one line";
	shut.title = "Hide until the next session";
	fold.addEventListener("click", () => safe(() => { miniFolded = !miniFolded; rebuild(); }));
	shut.addEventListener("click", () => safe(() => {
		miniDismissed = timer;
		closePanel();
	}));
	head.append(live, back, fold, shut);
	const tick = () => { live.textContent = timer ? liveText() : ""; };
	return { el: head, tick };
}

// The item may not be in Zotero's cache the instant you open the popup on a tab
// you just switched to, and the database may still be loading. Neither is a
// dead end, so wait for them on the 1 Hz pulse instead of showing a refusal.
function tryFill(doc, box, reader) {
	const item = itemOf(reader);
	if (!item || !db) {
		box.replaceChildren(el(doc, "div", "rt-muted", db ? "Loading item…" : "Loading sessions…"));
		panel.refresh = () => safe(() => tryFill(doc, box, reader));
		return;
	}
	safe(panel.flush);          // rebuilding is a close, as far as pending text goes
	box.replaceChildren();
	panel.refresh = () => {};
	panel.flush = () => {};
	const mini = panel.btn === mainAnchor ? miniHead(doc, item, () => tryFill(doc, box, reader)) : null;
	if (mini) {
		box.className = "rt-panel rt-corner" + (miniFolded ? " rt-folded" : "");
		box.append(mini.el);
		if (miniFolded) { panel.refresh = mini.tick; return mini.tick(); }
	}
	safe(() => fillPanel(doc, box, item, reader));   // sets panel.refresh when it succeeds
	if (mini) { const inner = panel.refresh; panel.refresh = () => { mini.tick(); inner(); }; }
	safe(() => panel.refresh());
}

// Close on a click outside or on Escape. The document sits in a nested iframe,
// so events there never reach the reader document — listen on both. Touching a
// torn-down view's window can throw ("dead object"), hence the guard.
function watchOutside(reader, doc, box, btn) {
	const onDown = (e) => { if (!box.contains(e.target) && e.target !== btn) closePanel(); };
	const onKey = (e) => { if (e.key === "Escape") closePanel(); };
	const docs = [doc];
	const inner = safe(() => reader._internalReader._primaryView._iframeWindow.document, null);
	if (inner && inner !== doc) docs.push(inner);
	for (const d of docs) {
		d.addEventListener("pointerdown", onDown, true);
		d.addEventListener("keydown", onKey, true);
	}
	return () => {
		for (const d of docs) {
			safe(() => {
				d.removeEventListener("pointerdown", onDown, true);
				d.removeEventListener("keydown", onKey, true);
			});
		}
	};
}

function fillPanel(doc, box, item, reader) {
	// Stats: this item, plus today and the last 7 days across the whole library.
	const stats = [["This item", () => totalFor(item)],
		["Today", () => sumSeconds(log, { since: startOfDay(Date.now()) })],
		["Last 7 days", () => sumSeconds(log, { since: startOfDay(Date.now() - 6 * DAY) })]];
	const values = stats.map(([name]) => {
		const row = el(doc, "div", "rt-row");
		const value = el(doc, "span", "rt-total");
		row.append(el(doc, "span", "rt-muted", name), value);
		box.append(row);
		return value;
	});

	const big = el(doc, "div", "rt-big");
	const actions = el(doc, "div", "rt-actions");
	const note = el(doc, "div", "rt-muted");
	box.append(big, actions, note);

	const add = el(doc, "div", "rt-add");
	const input = doc.createElement("input");
	input.type = "text";
	input.placeholder = "25m, 1h 30m, -10m";
	input.addEventListener("keydown", (e) => {
		if (typed(e)) e.stopPropagation();   // a bare character is a reader shortcut
		if (e.key === "Enter") submit();
	});
	const addBtn = el(doc, "button", null, "Add");
	addBtn.addEventListener("click", () => submit());
	add.append(input, addBtn);

	// Time typed in by hand is not always time spent just now: "I read this
	// yesterday and forgot to start the clock" is the whole reason to type it.
	// So the day sits under the amount, quiet until it is not today, and opens
	// the same calendar the history window uses.
	// ponytail: a year back is as far as the picker pages. Widen the floor if
	// anyone ever wants to import a shelf's worth of history by hand.
	let when = Date.now();
	const whenWrap = el(doc, "div", "rt-when");
	const whenDay = el(doc, "div", "day");
	const drawWhen = () => {
		whenDay.textContent = "▾ " + dayLabel(startOfDay(when));
		whenDay.title = "Which day this time belongs to";
	};
	const whenCal = dayCalendar(doc, whenWrap, {
		floor: startOfDay(Date.now() - 365 * DAY),
		ceil: startOfDay(Date.now()),
		// Midday, not midnight: nobody knows the hour any more, and the middle of
		// the day cannot be read as the edge of the one before it.
		pick: (day) => { when = day + 12 * 3600e3; drawWhen(); },
	});
	whenDay.addEventListener("click", whenCal.toggle);
	drawWhen();
	whenWrap.append(whenDay);

	const more = el(doc, "button", null, "📊 History for this item…");
	more.style.marginTop = "8px";
	more.addEventListener("click", () => { closePanel(); openHistory(itemFilter(item)); });
	box.append(add, whenWrap, more);

	// Manual time is just another row in the log — negative to subtract.
	const submit = () => {
		const delta = parseDuration(input.value);
		if (!delta) return;
		input.value = "";
		addRow(item, "manual", delta, when);
		// Back to today. A day that stayed picked would silently misfile whatever
		// was typed next, and nothing on screen would be obviously wrong.
		when = Date.now();
		drawWhen();
		whenCal.close();
		paint();
		refreshViews();
	};

	const button = (text, fn) => {
		const b = el(doc, "button", null, text);
		b.addEventListener("click", fn);
		return b;
	};

	// Goals covering this item. Membership is resolved once, here — not on every
	// repaint. The popup is 260px, so only the most specific few are on show and
	// the rest are a click away: built either way, because hiding a row is
	// cheaper than rebuilding the panel to reveal it.
	const mine = goalsFor(item);
	const bars = mine.map((g, i) => {
		const wrap = el(doc, "div", "rt-goal");
		const head = el(doc, "div", "rt-row");
		const label = el(doc, "span", "rt-muted");
		const value = el(doc, "span", "rt-total");
		head.append(label, value);
		const bar = el(doc, "div", "bar");
		const fill = el(doc, "i");
		bar.append(fill);
		let mark = null;
		if (canComplete(g)) {
			mark = el(doc, "button", "rt-mark");
			mark.addEventListener("click", (e) => {
				e.stopPropagation();          // don't open the editor as well
				toggleComplete(g);
				rebuild();
			});
			head.append(mark);
		}
		wrap.append(head, bar);
		if (g.scope === "item") {
			wrap.title = "Change this goal";
			wrap.style.cursor = "pointer";
			wrap.addEventListener("click", () => editing(true));
		}
		wrap.hidden = i >= GOALS_SHOWN;
		box.insertBefore(wrap, add);
		return { g, wrap, label, value, fill, mark, matches: null, title: null, matcherAt: 0, rev: -1 };
	});

	if (mine.length > GOALS_SHOWN) {
		const hidden = mine.length - GOALS_SHOWN;
		// Quiet text, not a button: this is a way to look at the panel, not one of
		// the things the panel does. The same weight the history window gives its
		// own aside.
		const moreGoals = el(doc, "div", "rt-moregoals");
		moreGoals.title = "Every goal covering this book";
		let open = false;
		const applyFold = () => {
			bars.forEach((b, i) => { b.wrap.hidden = !open && i >= GOALS_SHOWN; });
			moreGoals.textContent = open ? "▴ Fewer goals" : `▾ ${hidden} more goal${hidden === 1 ? "" : "s"}`;
		};
		moreGoals.addEventListener("click", () => safe(() => { open = !open; applyFold(); }));
		applyFold();
		box.insertBefore(moreGoals, add);
	}

	// The note belongs to the session being timed and to nothing else. Stopping
	// commits it and empties the field, so what is on screen is always the note
	// for what is running now — never a leftover that looks unsaved.
	const notable = () => (timer && timer.id === idOf(item) && timer.row) || null;

	const noteBox = el(doc, "div", "rt-note");
	// A textarea, not an input: a note longer than the popup is 260px wide should
	// wrap into view rather than scroll sideways out of it.
	const noteInput = doc.createElement("textarea");
	noteInput.rows = 1;
	noteInput.placeholder = "📝 Note for this session…";
	const growNote = autoGrow(noteInput);
	// Typed-but-uncommitted text, tracked explicitly: the 1 Hz refresh must not
	// overwrite what is being typed, and relying on activeElement is fragile
	// once the popup can be torn out from under a focused field.
	let noteDirty = false;
	const saveNote = () => {
		noteDirty = false;
		const r = notable();
		if (!r) return;
		const value = noteInput.value.trim() || null;
		if (value === (r.note || null)) return;
		r.note = value;
		saveRow(r);
	};
	noteInput.addEventListener("input", () => { noteDirty = true; });
	noteInput.addEventListener("keydown", (e) => {
		if (typed(e)) e.stopPropagation();   // a bare character is a reader shortcut
		// A textarea takes ⏎ as a second line. This field commits on it, the way
		// it did as an input, and leaves ⇧⏎ for a note that wants the break.
		if (e.key !== "Enter" || e.shiftKey) return;
		e.preventDefault();
		saveNote();
	});
	noteInput.addEventListener("blur", saveNote);
	noteBox.append(noteInput);
	box.insertBefore(noteBox, add);

	// Setting a goal without leaving the book. The item's own goal is the one
	// worth having here; collection and library-wide goals live in the Goals tab.
	const rebuild = () => safe(() => tryFill(doc, box, reader));
	const ownGoal = (period) => goals.find((g) => g.scope === "item" && g.libraryID === item.libraryID
		&& g.key === item.key && (!period || g.period === period));

	const buttons = el(doc, "div", "rt-actions");
	const goalBtn = el(doc, "button", null, ownGoal() ? "🎯 Change goal…" : "🎯 Set a goal…");
	const readBtn = el(doc, "button", null, "✓ Mark as read");
	readBtn.addEventListener("click", () => { toggleRead(item); rebuild(); });
	buttons.append(goalBtn, readBtn);
	const editor = el(doc, "div", "rt-goaledit");
	const gInput = doc.createElement("input");
	gInput.type = "text";
	gInput.placeholder = "3h, 45m, 20h";
	const gPeriod = periodPicker(doc, "total");
	const gFields = el(doc, "div", "rt-add");
	gFields.append(gInput);
	const gButtons = el(doc, "div", "rt-actions");
	const gSave = el(doc, "button", null, "Save");
	const gDrop = el(doc, "button", null, "Remove");
	const gCancel = el(doc, "button", null, "Cancel");
	gButtons.append(gSave, gDrop, gCancel);
	editor.append(gFields, gPeriod.el, gButtons);
	editor.hidden = true;
	box.insertBefore(buttons, add);
	box.insertBefore(editor, add);

	const editing = (on) => {
		editor.hidden = !on;
		buttons.hidden = on;
		if (!on) return;
		const g = ownGoal();
		gInput.value = g ? fmtTotal(g.seconds) : "";
		gPeriod.value = g ? g.period : "total";
		gDrop.hidden = !g;
		gInput.focus();
	};
	goalBtn.addEventListener("click", () => editing(true));
	gCancel.addEventListener("click", () => editing(false));
	gInput.addEventListener("keydown", (e) => {
		if (typed(e)) e.stopPropagation();   // a bare character is a reader shortcut
		if (e.key === "Enter") gSave.click();
	});
	gSave.addEventListener("click", () => safe(() => {
		const seconds = Math.round(parseDuration(gInput.value));
		if (seconds <= 0) { gInput.focus(); return; }
		// Same upsert rule as the Goals tab: one goal per target per period.
		const g = ownGoal(gPeriod.value)
			|| { id: Zotero.Utilities.randomString(12), libraryID: item.libraryID, scope: "item", key: item.key };
		Object.assign(g, { seconds, period: gPeriod.value, deadline: null, notifiedAt: null });
		saveGoal(g);
		rebuild();          // the new bar has to come from a fresh goalsFor()
	}));
	gDrop.addEventListener("click", () => safe(() => {
		const g = ownGoal();
		if (g) dropGoal(g);
		rebuild();
	}));

	// Focus length, adjustable before or during a run — but the adjusters stay
	// out of the way until asked for. It is a setting, changed about twice ever,
	// and it was sitting permanently on the face of a running clock.
	const pom = el(doc, "div", "rt-pom");
	const pomLabel = el(doc, "span", "rt-muted");
	pomLabel.title = "Change the focus length";
	const less = button("−5", () => bumpFocus(-5));
	const more5 = button("+5", () => bumpFocus(5));
	less.hidden = more5.hidden = true;
	less.title = more5.title = "Pomodoro focus length";
	pomLabel.addEventListener("click", () => { less.hidden = more5.hidden = !less.hidden; });
	pom.append(pomLabel, less, more5);
	box.insertBefore(pom, add);

	// "Armed" is pomodoro chosen but not started: the length is on screen to be
	// adjusted, and nothing is counting until Start.
	let armed = false;
	let key = null;
	let noteSized = false;
	const refresh = () => {
		const now = Date.now();
		for (const b of bars) {
			// Cache collection-goal membership across 1 Hz ticks; recompute only
			// when the popup opens, collections change, or the TTL expires.
			if (!b.matcherAt || b.rev !== collectionsRev || now - b.matcherAt >= MATCHER_TTL) {
				b.matches = goalMatcher(b.g);
				b.title = b.g.scope === "item" ? "Goal" : goalTitle(b.g) || "Goal";
				b.matcherAt = now;
				b.rev = collectionsRev;
			}
			const { done, ratio } = b.matches ? goalProgress(log, b.g, b.matches, now) : { done: 0, ratio: 0 };
			b.label.textContent = `${b.title} ${periodLabel[b.g.period]}`;
			b.value.textContent = `${fmtTotal(done) || "0m"} / ${fmtTotal(b.g.seconds)}`;
			b.fill.style.width = Math.round(ratio * 100) + "%";
			b.fill.className = ratio >= 1 ? "done" : "";
			if (b.mark) {
				b.mark.textContent = b.g.completedAt ? "↺" : "✓";
				b.mark.title = b.g.completedAt ? "Reopen this goal" : "Mark as read — finished early";
			}
		}
		const jotting = notable();
		// While the caret is in it the field is the reader's, not the refresh's.
		// Rewriting its value or re-measuring its height once a second puts the
		// caret back at the end, which is indistinguishable from the arrow keys
		// and ⌘A doing nothing: you press ←, it moves, and a tick later it is
		// back where it was. Typing looks fine throughout, because typing happens
		// at the end anyway. Nothing here is urgent enough to interrupt someone
		// mid-sentence — it can all wait for the blur.
		const held = safe(() => doc.activeElement === noteInput, false);
		const wasHidden = noteBox.hidden;
		noteBox.hidden = !jotting;
		let noteChanged = false;
		if (!jotting) {
			if (noteInput.value !== "") { noteInput.value = ""; noteChanged = true; }
			noteDirty = false;
			noteSized = false;
		}
		else if (!held && !noteDirty && noteInput.value !== (jotting.note || "")) {
			noteInput.value = jotting.note || "";
			noteChanged = true;
		}
		// Only measure/resize when the box is visible and just appeared or its
		// text changed, avoiding a forced layout reflow every second while idle.
		if (jotting && !held && (wasHidden || noteChanged || !noteSized)) {
			growNote();
			noteSized = true;
		}
		const tagName = readTag();
		const isRead = tagName && safe(() => item.hasTag(tagName), false);
		readBtn.textContent = isRead ? `✓ Read` : "✓ Mark as read";
		readBtn.title = isRead ? `Remove the “${tagName}” tag` : "Tag this item as read in Zotero";
		pomLabel.textContent = `🍅 Focus ${focusMin}m`;
		stats.forEach(([, get], i) => { values[i].textContent = fmtTotal(safe(get, 0)) || "0m"; });
		const mine = isMine(item);
		const pomo = armed || (mine && timer.mode === "pomodoro");
		big.textContent = mine ? liveText() : (armed ? "🍅 " + fmtClock(focusMin * 60) : "");
		big.style.display = mine || armed ? "" : "none";
		pom.hidden = !pomo;
		// Rebuild the buttons only when the state they depend on changes.
		const k = mine ? `${timer.mode}/${timer.running}/${timer.phase}`
			: timer ? "other" : armed ? "armed" : "idle";
		if (k === key) return;
		key = k;
		actions.replaceChildren();
		if (mine) {
			actions.append(
				button(timer.running ? "⏸ Pause" : "▶ Resume", () => setPaused(timer.running)),
				button("⏹ Stop", () => stop()));
			if (timer.mode === "pomodoro") actions.append(button("⏭ Skip", () => nextPhase(false)));
		} else if (armed) {
			actions.append(
				button("▶ Start", () => { armed = false; start("pomodoro", item); }),
				button("Cancel", () => { armed = false; refresh(); }));
		} else {
			actions.append(
				button("⏱ Stopwatch", () => start("stopwatch", item)),
				button("🍅 Pomodoro", () => { armed = true; refresh(); }));
		}
		note.textContent = k === "other" ? "A timer is running on another item." : "";
	};

	panel.refresh = refresh;
	panel.flush = saveNote;
}

// --- history window --------------------------------------------------------

// Roll the flat session log up into days, and each day into items. Pure, so
// test.js can check it; the window is just this shape turned into DOM.
function historyByDay(rows) {
	const days = new Map();
	for (const r of rows) {
		const day = startOfDay(r.started);
		if (!days.has(day)) days.set(day, new Map());
		const items = days.get(day);
		const id = r.libraryID + "/" + r.itemKey;
		const e = items.get(id) || { id, libraryID: r.libraryID, itemKey: r.itemKey, title: "", seconds: 0, sessions: 0, rows: [] };
		e.seconds += r.seconds;
		e.sessions += 1;
		e.rows.push(r);
		if (r.title) e.title = r.title;   // the most recent title wins
		items.set(id, e);
	}
	return [...days.keys()].sort((a, b) => b - a).map((day) => {
		const items = [...days.get(day).values()].sort((a, b) => b.seconds - a.seconds);
		return { day, seconds: items.reduce((t, e) => t + e.seconds, 0), items };
	});
}

// A GitHub-style calendar: `weeks` columns of 7 days ending with the current
// week, Monday first. Future days in the current week come back null so the
// last column stops at today. Walks with setDate() rather than adding 86400000
// so a DST change doesn't skip or repeat a day.
function heatmapWeeks(rows, now, weeks = 53) {
	const byDay = new Map();
	for (const r of rows) {
		const d = startOfDay(r.started);
		byDay.set(d, (byDay.get(d) || 0) + r.seconds);
	}
	const today = startOfDay(now);
	const cur = new Date(today);
	cur.setDate(cur.getDate() - ((cur.getDay() + 6) % 7) - (weeks - 1) * 7);  // Monday of the first week
	const out = [];
	for (let w = 0; w < weeks; w++) {
		const week = [];
		for (let i = 0; i < 7; i++) {
			const day = cur.getTime();
			week.push(day > today ? null : { day, seconds: byDay.get(day) || 0 });
			cur.setDate(cur.getDate() + 1);
		}
		out.push(week);
	}
	return out;
}

// Days read in a row, now and at best. Walks with setDate() rather than adding
// 86400000, for the same reason the heatmap does: a DST change would otherwise
// skip a day and break the run. Yesterday counts as current — a streak that
// dies at midnight would be broken every morning before you sit down.
function streaks(rows, now) {
	const days = new Set(rows.map((r) => startOfDay(r.started)));
	const step = (ms, by) => { const d = new Date(ms); d.setDate(d.getDate() + by); return d.getTime(); };
	let longest = 0, run = 0, prev = null;
	for (const day of [...days].sort((a, b) => a - b)) {
		run = prev !== null && step(prev, 1) === day ? run + 1 : 1;
		if (run > longest) longest = run;
		prev = day;
	}
	const today = startOfDay(now);
	let at = days.has(today) ? today : step(today, -1);
	let current = 0;
	while (days.has(at)) { current++; at = step(at, -1); }
	return { current, longest };
}

// Five buckets, GitHub-style: nothing, a look, a sitting, a session, a day of it.
const level = (sec) => sec <= 0 ? 0 : sec < 900 ? 1 : sec < 2700 ? 2 : sec < 7200 ? 3 : 4;

// Session rows carry the title the item had when they were logged, so renaming
// an item in Zotero would leave its past sessions showing the old name. Ask the
// item what it is called now, and fall back to the stored name for items that
// no longer exist — which is the reason to keep storing it at all.
function currentTitle(e) {
	return safe(() => {
		const id = Zotero.Items.getIDFromLibraryAndKey(e.libraryID, e.itemKey);
		const item = id && Zotero.Items.get(id);
		return (item && item.getDisplayTitle()) || null;
	}, null);
}

// --- goals -----------------------------------------------------------------

// Start of the window a goal is measured over. Local time, weeks from Monday —
// the same conventions as the heatmap, or the numbers wouldn't agree.
function periodStart(period, now) {
	if (period === "total") return 0;
	if (period === "day") return startOfDay(now);
	if (period === "month") {
		const d = new Date(now);
		d.setDate(1); d.setHours(0, 0, 0, 0);
		return d.getTime();
	}
	const d = new Date(startOfDay(now));       // week
	d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
	return d.getTime();
}

// Pure: `matches` decides which sessions count, so the Zotero lookups stay out.
function goalProgress(rows, goal, matches, now) {
	const since = periodStart(goal.period, now);
	let done = 0;
	for (const r of rows) {
		if (r.started >= since && matches(r)) done += r.seconds;
	}
	// Marked read counts as finished however much time it took — reading faster
	// than you estimated is a good outcome, not an unmet goal.
	const complete = !!goal.completedAt;
	return {
		done, target: goal.seconds, complete,
		ratio: complete ? 1 : Math.max(0, Math.min(1, done / goal.seconds)),
	};
}

// What you'd have to average from now on to land a deadline. null when there is
// nothing to pace: no deadline, already done, or the day has arrived.
function goalPace(goal, done, now) {
	if (goal.completedAt || goal.period !== "total" || !goal.deadline || done >= goal.seconds) return null;
	const days = Math.ceil((startOfDay(goal.deadline) - startOfDay(now)) / DAY) + 1;
	return days > 0 ? { perDay: (goal.seconds - done) / days, days } : null;
}

const periodLabel = { total: "once", day: "per day", week: "per week", month: "per month" };

// A recurring goal resets; there is nothing to finish early.
const canComplete = (g) => g.period === "total";

function toggleComplete(g) {
	const marking = !g.completedAt;
	// Finished is finished: if what's being timed counts toward this goal, it
	// stops — and stops first, so its last seconds land before the goal closes.
	// The goal's own matcher decides, so this reads the same for a book, a
	// collection, or all reading.
	if (marking && timer) {
		const matches = safe(() => goalMatcher(g), null);
		if (matches && safe(() => matches(timer.row), false)) stop();
	}
	g.completedAt = marking ? Date.now() : null;
	saveGoal(g);
	if (g.scope === "item") applyReadTag(g, marking);
}

const readTag = () => safe(() => Zotero.Prefs.get(TAG_PREF), undefined);

function foldedPiles() {
	const raw = safe(() => Zotero.Prefs.get(FOLD_PREF), undefined);
	return new Set(String(raw === undefined ? "finished" : raw).split(",").filter(Boolean));
}
const saveFolds = (set) => safe(() => Zotero.Prefs.set(FOLD_PREF, [...set].join(",")));

// Asked once, the first time you mark something read, and changeable from the
// Goals view afterwards. Cancelling is taken as "no tag" so it isn't asked
// again on every book — the setting is right there to change.
function askReadTag() {
	const current = readTag();
	const answer = promptValue(
		"Tag items you mark as read?\n\nEnter a tag name, or leave it empty for none.",
		current === undefined ? "read" : current);
	const tag = answer === null ? (current || "") : answer.trim();
	safe(() => Zotero.Prefs.set(TAG_PREF, tag));
	return tag;
}

// Only ever from a click on ✓ or ↺: nothing tags an item on its own, however
// much time it has had.
function applyReadTag(g, marking) {
	const tag = readTag() === undefined ? askReadTag() : readTag();
	if (!tag) return;
	safe(() => {
		const item = Zotero.Items.getByLibraryAndKey(g.libraryID, g.key);
		if (item) setTag(item, tag, marking);
	});
}

function setTag(item, tag, on) {
	if (on === item.hasTag(tag)) return;      // already how it should be
	if (on) item.addTag(tag);
	else item.removeTag(tag);
	item.saveTx();
}

// The reader's own "I have read this", with no goal involved. An explicit click
// asks for the tag even if it was declined earlier — declining was an answer
// about goals marking things read, and this is someone asking for it directly.
function toggleRead(item) {
	const tag = readTag() || askReadTag();
	if (!tag) return;
	safe(() => setTag(item, tag, !item.hasTag(tag)));
}

// The sessions a goal counts. Resolved when asked, never stored: collection
// membership changes, and an orphaned goal must report itself rather than
// silently matching nothing.
function goalMatcher(g) {
	if (g.scope === "all") return (r) => r.libraryID === g.libraryID;
	if (g.scope === "item") return (r) => r.libraryID === g.libraryID && r.itemKey === g.key;
	const collection = safe(() => Zotero.Collections.getByLibraryAndKey(g.libraryID, g.key), null);
	return collection ? collectionFilter(collection).match : null;   // null → orphan
}

function goalTitle(g) {
	if (g.scope === "all") return "All reading";
	return safe(() => {
		if (g.scope === "collection") {
			const c = Zotero.Collections.getByLibraryAndKey(g.libraryID, g.key);
			return c ? c.name : null;
		}
		const item = Zotero.Items.getByLibraryAndKey(g.libraryID, g.key);
		return item ? item.getDisplayTitle() : null;
	}, null);
}

// Goals covering one item: its own, its collections', and any library-wide one.
// Membership is asked once by the caller, not on every repaint.
function goalsFor(item) {
	const cols = collectionsOf(item);
	const keys = new Set();
	for (const id of cols) {
		const c = safe(() => Zotero.Collections.get(id), null);
		if (c) keys.add(c.key);
	}
	return goals.filter((g) => g.libraryID === item.libraryID && (
		g.scope === "all"
		|| (g.scope === "item" && g.key === item.key)
		|| (g.scope === "collection" && keys.has(g.key))))
		.sort((a, b) => ({ item: 0, collection: 1, all: 2 })[a.scope] - ({ item: 0, collection: 1, all: 2 })[b.scope]);
}

// Announce a goal the moment it is met, once per period.
function checkGoals() {
	const now = Date.now();
	for (const g of goals) {
		if (g.completedAt) continue;   // already settled, by hand
		const matches = goalMatcher(g);
		if (!matches) continue;
		const { done, ratio } = goalProgress(log, g, matches, now);
		const since = periodStart(g.period, now);
		if (ratio < 1) continue;
		if (g.notifiedAt && g.notifiedAt >= since) continue;   // already said so this period
		g.notifiedAt = now;
		saveGoal(g);
		notify(`🎯 Goal reached — ${fmtTotal(done)} ${periodLabel[g.period]} on ${goalTitle(g) || "a deleted item"}`);
	}
}

// Classic subsequence match: every character of the query appears in the text,
// in order, not necessarily adjacent. "mdv" finds "Medieval Europe".
function fuzzy(q, text) {
	if (!q) return true;
	let i = 0;
	for (let j = 0; j < text.length && i < q.length; j++) {
		if (text[j] === q[i]) i++;
	}
	return i === q.length;
}

// Sum seconds per group, given a lookup from a row to the groups it belongs to.
// An item in several collections counts in each of them, so these totals can
// add up to more than the time actually spent — that is the honest answer to
// "how much have I read in this collection". Pure, so test.js can check it.
function rollUp(rows, groupsOf) {
	const totals = new Map();
	for (const r of rows) {
		for (const g of groupsOf(r)) totals.set(g, (totals.get(g) || 0) + r.seconds);
	}
	return totals;
}

// Every collection an item sits in, plus their ancestors: time in a
// sub-collection counts towards the parent, which is what people mean by
// "how much have I read in this project".
function collectionsOf(item) {
	const out = new Set();
	for (const id of safe(() => item.getCollections(), [])) {
		let c = Zotero.Collections.get(id);
		// Stop at the first ancestor already seen — its own ancestors are in too.
		while (c && !out.has(c.id)) {
			out.add(c.id);
			c = c.parentID ? Zotero.Collections.get(c.parentID) : null;
		}
	}
	return out;
}

// Collections with time in `rows`, biggest first. Membership is asked of Zotero
// now rather than stored per session: collections change, sessions don't.
function byCollection(rows) {
	const cache = new Map();
	const groupsOf = (r) => {
		const key = r.libraryID + "/" + r.itemKey;
		if (!cache.has(key)) {
			cache.set(key, safe(() => {
				const id = Zotero.Items.getIDFromLibraryAndKey(r.libraryID, r.itemKey);
				const item = id && Zotero.Items.get(id);
				return item ? collectionsOf(item) : [];
			}, []));
		}
		return cache.get(key);
	};
	return [...rollUp(rows, groupsOf)]
		.map(([id, seconds]) => ({ id, seconds, name: safe(() => Zotero.Collections.get(id).name, null) }))
		.filter((c) => c.name && c.seconds > 0)
		.sort((a, b) => b.seconds - a.seconds);
}

function dayLabel(ms) {
	if (ms === startOfDay(Date.now())) return "Today";
	if (ms === startOfDay(Date.now() - DAY)) return "Yesterday";
	return new Date(ms).toLocaleDateString(undefined,
		{ weekday: "long", year: "numeric", month: "long", day: "numeric" });
}

const HISTORY_CSS = `
body { margin:0; padding:16px; font:13px sans-serif; background:Canvas; color:CanvasText; }
h1 { font-size:15px; margin:0; flex:1 0 100%; }  /* its own row inside .top */
.sums { display:flex; gap:8px; margin-bottom:16px; }
.sums div { flex:1; border:1px solid GrayText; border-radius:6px; padding:8px; text-align:center; }
.sums b { display:block; font-size:15px; }
.sums span { color:GrayText; font-size:11px; }
.day { display:flex; justify-content:space-between; align-items:baseline; gap:8px;
	margin:16px 0 4px; padding-bottom:3px; border-bottom:1px solid GrayText; font-weight:700; }
.item { display:flex; align-items:baseline; gap:8px; padding:3px 4px; border-radius:4px; cursor:pointer; }
.item:hover { background:Highlight; color:HighlightText; }
.item .t { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.item .n { color:GrayText; font-size:11px; white-space:nowrap; }
.item:hover .n { color:HighlightText; }
.item b { font-variant-numeric:tabular-nums; white-space:nowrap; }
.empty { color:GrayText; padding:24px 0; text-align:center; }
.top { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between;
	gap:10px 8px; margin-bottom:4px; }
.item button { font:10px sans-serif; padding:0 5px; border:1px solid transparent;
	border-radius:4px; background:transparent; color:inherit; cursor:pointer; }
.item:hover button { border-color:HighlightText; }
.item button:disabled { opacity:.35; cursor:default; border-color:transparent; }
.top button, .session button { font:11px sans-serif; padding:2px 8px; border:1px solid GrayText;
	border-radius:5px; background:transparent; color:CanvasText; cursor:pointer; }
.top button:hover, .session button:hover { background:Highlight; color:HighlightText; }
.item .caret { color:GrayText; font-size:9px; width:9px; }
.day.fold { cursor:pointer; }
.day.fold:hover { background:Highlight; color:HighlightText; }
.coll { padding-left:10px; }
.nav { display:flex; gap:4px; margin-left:auto; }
.jump { position:relative; display:flex; }
.more { display:block; margin:4px 0 16px; font:11px sans-serif; padding:3px 10px;
	border:1px solid GrayText; border-radius:5px; background:transparent; color:CanvasText; cursor:pointer; }
.more:hover { background:Highlight; color:HighlightText; }  /* stays right with no timer beside it */
.live { display:flex; align-items:center; gap:6px; min-width:0; font-size:12px; }
.live .t { font-variant-numeric:tabular-nums; white-space:nowrap; }
.live .w { min-width:0; max-width:min(340px, 40vw); overflow:hidden; text-overflow:ellipsis;
	white-space:nowrap; color:GrayText; }   /* capped: .top wraps before it would shrink */
.top button.on { background:Highlight; color:HighlightText; }
.goal { margin:14px 0; }
.picker { max-height:260px; overflow-y:auto; margin:8px 0; }
.setting { margin-left:auto; align-self:center; font-size:11px; color:GrayText; cursor:pointer; }
.setting:hover { text-decoration:underline; color:CanvasText; }
.goal-head .link { cursor:pointer; }
.goal-head .link:hover { text-decoration:underline; }
.goal-head { display:flex; align-items:baseline; gap:8px; }
.goal-head .t { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:600; }
.goal-head button { font:11px sans-serif; padding:0 5px; border:1px solid transparent; border-radius:4px;
	background:transparent; color:CanvasText; cursor:pointer; }
.goal-head button:hover { border-color:GrayText; }
.bar { height:8px; border-radius:4px; background:var(--l0); overflow:hidden; margin:5px 0 3px; }
.bar i { display:block; height:100%; background:var(--l2); }
.bar i.done { background:var(--l4); }
.editor { border:1px solid GrayText; border-radius:6px; padding:10px; margin:14px 0; }
.editor-line { display:flex; gap:6px; margin-top:8px; align-items:center; }
.rt-seg { display:flex; gap:4px; }
.rt-seg button { font:12px sans-serif; padding:4px 10px; border:1px solid GrayText; border-radius:5px;
	background:transparent; color:CanvasText; cursor:pointer; }
.rt-seg button.on { background:Highlight; color:HighlightText; }
.editor input, .editor select { padding:4px 6px; font:12px sans-serif;
	background:Canvas; color:CanvasText; border:1px solid GrayText; border-radius:4px; }
.editor input[type=text] { flex:1; min-width:0; }
.editor button { font:12px sans-serif; padding:4px 10px; border:1px solid GrayText; border-radius:5px;
	background:transparent; color:CanvasText; cursor:pointer; }
.editor button:hover { background:Highlight; color:HighlightText; }
.search { width:100%; box-sizing:border-box; margin:12px 0 0; padding:5px 8px;
	font:13px sans-serif; background:Canvas; color:CanvasText; border:1px solid GrayText; border-radius:5px; }
.day .rt-muted { font-weight:400; }
.item:hover .caret { color:HighlightText; }
.sessions { margin:0 0 4px 18px; }
.session { display:flex; align-items:baseline; gap:8px; padding:2px 4px; font-size:12px; color:GrayText; }
.session .when { font-variant-numeric:tabular-nums; }
.session .mode { color:GrayText; }
.session b { color:CanvasText; font-variant-numeric:tabular-nums; }
.session .act { display:flex; gap:4px; align-items:center; }
.snote { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
	color:CanvasText; cursor:text; }
.snote-blank { color:GrayText; opacity:0; }
.session:hover .snote-blank { opacity:1; }
/* border-box, like the popup's: autoGrow adds the border back to a scrollHeight
   that leaves it out, and that arithmetic only lands on a border-box field. */
.snote-input { flex:1; min-width:0; box-sizing:border-box; padding:1px 5px; font:11px/1.5 sans-serif;
	background:Canvas; color:CanvasText; border:1px solid GrayText; border-radius:4px;
	resize:none; overflow-y:auto; max-height:140px; }
/* A session whose note has grown is no longer a single line of text, so the
   time and the buttons sit at the top of it rather than floating mid-note. */
.session:has(.snote-input) { align-items:flex-start; }

.streak { font-size:12px; color:CanvasText; margin:6px 0 10px; }

/* heatmap */
body { --l0:#ebedf0; --l1:#9be9a8; --l2:#40c463; --l3:#30a14e; --l4:#216e39; }
@media (prefers-color-scheme: dark) {
	body { --l0:#2a2f35; --l1:#0e4429; --l2:#006d32; --l3:#26a641; --l4:#39d353; }
}
.hm { display:flex; gap:4px; align-items:flex-start; justify-content:safe center;
	overflow-x:auto; padding-bottom:4px; margin-bottom:16px; }
.hm > * { flex:none; }  /* narrow window scrolls the calendar, never squeezes it */
.hm-wd, .hm-cols { display:grid; grid-template-rows:repeat(7, 10px); gap:3px; }
.hm-cols { grid-auto-flow:column; grid-auto-columns:10px; }
.hm-wd { margin-top:12px; }  /* clear the month row so the rows line up */
.hm-wd span { font-size:9px; line-height:10px; color:GrayText; padding-right:2px; }
.hm-months { display:grid; grid-auto-flow:column; grid-auto-columns:10px; gap:3px; height:12px; }
.hm-months span { font-size:9px; color:GrayText; white-space:nowrap; overflow:visible; }
.hm-cols i { border-radius:2px; background:var(--l0); }
i[data-l="1"] { background:var(--l1); }
i[data-l="2"] { background:var(--l2); }
i[data-l="3"] { background:var(--l3); }
i[data-l="4"] { background:var(--l4); }
.hm-cols i[data-l] { cursor:pointer; }
.hm-cols i.blank { background:transparent; }

${CAL_CSS}
.jump .cal { left:auto; right:0; }   /* hangs off the right edge of the window */
`;

let historyWin = null;
let historyTick = () => {};   // set by buildHistory: keeps its live clock moving
let dayLimit = DAY_PAGE;      // days listed before "Show more" — see showDay()
let historyView = "days";   // "days" | "collections" | "goals"
let goalDraft = null;       // the goal being edited, or a target waiting for one
let goalPick = null;        // "item" | "collection" while choosing what a new goal is about
let historyFilter = null;   // { title, match(row) } — one item, one collection, or null

const inFilter = (r) => !historyFilter || historyFilter.match(r);

function itemFilter(item) {
	const id = idOf(item);
	return { title: item.getDisplayTitle(), match: (r) => r.libraryID + "/" + r.itemKey === id };
}

// Membership is resolved once, when the filter is made: every item in the
// collection and in everything below it.
function collectionFilter(collection) {
	const keys = new Set();
	const add = (c) => {
		for (const it of safe(() => c.getChildItems(), [])) keys.add(it.libraryID + "/" + it.key);
	};
	add(collection);
	for (const sub of safe(() => collection.getDescendents(false, "collection"), [])) {
		const c = Zotero.Collections.get(sub.id);
		if (c) add(c);
	}
	return { title: collection.name, match: (r) => keys.has(r.libraryID + "/" + r.itemKey) };
}

function openHistory(filter) {
	const main = Zotero.getMainWindow();
	if (!main) return;
	historyFilter = filter || null;
	dayLimit = DAY_PAGE;
	safe(() => reparentRows(parentOf));   // items unloaded at startup get their chance here
	if (historyWin && !historyWin.closed) {
		historyWin.focus();
		return safe(() => buildHistory(historyWin));
	}
	// about:blank rather than a packaged XHTML: opened from a chrome window it
	// inherits chrome privileges, and the whole document is built here anyway.
	historyWin = main.openDialog("about:blank", "reading-time-history",
		"chrome,centerscreen,resizable,scrollbars,width=800,height=700");
	if (!historyWin) return;
	const build = () => safe(() => buildHistory(historyWin));
	if (historyWin.document.readyState === "complete") build();
	else historyWin.addEventListener("load", build, { once: true });
}

// The calendar and its month row. Squares carry a tooltip saying how long that
// day was, which is the whole legend anyone needed.
function heatmapEls(doc, rows) {
	const weeks = heatmapWeeks(rows, Date.now());

	const months = el(doc, "div", "hm-months");
	const cols = el(doc, "div", "hm-cols");
	let lastMonth = -1, lastLabel = -99;
	weeks.forEach((week, w) => {
		const first = week.find(Boolean);
		const month = first ? new Date(first.day).getMonth() : lastMonth;
		// Label a column when its month is new, except in the last two columns
		// where the text would run off the end. A label overflows its 10px track,
		// so hold off unless there is room since the last one — a short month at
		// the edge of the window would otherwise print on top of its neighbour.
		const label = month !== lastMonth && w < weeks.length - 2 && w - lastLabel >= 3
			? new Date(first.day).toLocaleDateString(undefined, { month: "short" }) : "";
		months.append(el(doc, "span", null, label));
		if (label) lastLabel = w;
		lastMonth = month;

		for (const cell of week) {
			const box = el(doc, "i");
			cols.append(box);
			if (!cell) { box.className = "blank"; continue; }  // future days in this week
			box.dataset.l = level(cell.seconds);
			box.title = (fmtTotal(cell.seconds) || "Nothing") + " — " + new Date(cell.day)
				.toLocaleDateString(undefined, { weekday: "short", year: "numeric", month: "short", day: "numeric" });
			box.addEventListener("click", () => safe(() => showDay(doc.defaultView, cell.day)));
		}
	});

	const wd = el(doc, "div", "hm-wd");
	for (const d of ["Mon", "", "Wed", "", "Fri", "", ""]) wd.append(el(doc, "span", null, d));

	const stack = el(doc, "div");
	stack.append(months, cols);
	const grid = el(doc, "div", "hm");
	grid.append(wd, stack);

	return grid;
}

// One logged session: when it started, how it was tracked, how long — and the
// two things you can do to it. Editing writes an absolute duration; 0 deletes.
function sessionRow(doc, win, r) {
	const line = el(doc, "div", "session");
	const live = !!(timer && timer.row === r);
	line.append(
		el(doc, "span", "when", new Date(r.started).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })),
		el(doc, "span", "mode", r.mode));

	const act = el(doc, "span", "act");
	if (live) {
		act.append(el(doc, "span", "n", "stop the timer to edit"));
	} else {
		const edit = el(doc, "button", null, "✎");
		edit.title = "Change this session's duration";
		edit.addEventListener("click", (e) => { e.stopPropagation(); editSession(win, r); });
		const del = el(doc, "button", null, "✕");
		del.title = "Delete this session";
		del.addEventListener("click", (e) => { e.stopPropagation(); deleteSession(win, r); });
		act.append(edit, del);
	}
	// The note shares the session's line — most sessions have none, and a blank
	// row each would be all the eye saw. It is edited where it sits, no dialog
	// for one line of text.
	const note = el(doc, "div", "snote");
	const show = () => {
		note.textContent = r.note || "Add a note…";
		note.className = r.note ? "snote" : "snote snote-blank";
		// One line is the right default here — a list of sessions should read as
		// a list — so the rest of a long note lives in the tooltip until clicked.
		note.title = r.note || "Add a note…";
	};
	const edit = () => {
		// Editing is where the whole note should be visible, so this grows to fit
		// rather than making you scroll a one-line box sideways to read it.
		const input = doc.createElement("textarea");
		input.rows = 1;
		input.className = "snote-input";
		input.value = r.note || "";
		input.placeholder = "What did you read?";
		const grow = autoGrow(input);
		let closed = false;
		const close = (save) => {
			if (closed) return;
			closed = true;
			if (save) { r.note = input.value.trim() || null; saveRow(r); }
			input.replaceWith(note);
			show();
		};
		// Nothing to stop here: this window has no single-key shortcuts of its own
		// to stay clear of, so every key the editor wants simply reaches it.
		input.addEventListener("keydown", (e) => {
			if (e.key === "Escape") { close(false); return; }
			if (e.key !== "Enter" || e.shiftKey) return;   // ⇧⏎ leaves a newline
			e.preventDefault();
			close(true);
		});
		input.addEventListener("blur", () => close(true));
		note.replaceWith(input);
		grow();
		input.focus();
	};
	note.addEventListener("click", (e) => { e.stopPropagation(); edit(); });
	show();

	line.append(note, el(doc, "b", null, live ? "running" : (fmtTotal(r.seconds) || "0s")), act);
	line.addEventListener("click", (e) => e.stopPropagation());  // don't collapse the list
	return line;
}

function editSession(win, r) {
	const answer = promptValue(
		`Session on ${new Date(r.started).toLocaleString()}.\n\nNew duration (0 deletes it):`,
		fmtTotal(r.seconds) || "0s");
	if (answer === null) return;
	const sec = Math.round(parseDuration(answer));
	// Only an explicit zero deletes, as the prompt says. `<= 0` also swallowed
	// every manual subtraction: its own prefill parses back to a negative, so
	// confirming the dialog unchanged deleted the row it was meant to leave alone.
	if (sec === 0) dropRow(r);
	else { r.seconds = sec; saveRow(r); }
	refreshViews();
	paint();
	safe(() => buildHistory(win));
}

function deleteSession(win, r) {
	if (!confirm(`Delete this ${fmtTotal(r.seconds) || "0s"} session from ${new Date(r.started).toLocaleString()}?`)) return;
	dropRow(r);
	refreshViews();
	paint();
	safe(() => buildHistory(win));
}

// A row of buttons rather than a <select>: native dropdowns don't reliably open
// inside the reader's document, and this matches every other control we draw.
// "once" is the default — a goal is a target to reach, not a treadmill, unless
// you say otherwise.
function periodPicker(doc, initial, onChange) {
	const box = el(doc, "div", "rt-seg");
	const buttons = [];
	let value = initial || "total";
	const paint = () => { for (const [v, b] of buttons) b.className = v === value ? "on" : ""; };
	for (const [v, label] of [["total", "once"], ["day", "day"], ["week", "week"], ["month", "month"]]) {
		const b = el(doc, "button", null, label);
		b.addEventListener("click", () => { value = v; paint(); if (onChange) onChange(v); });
		buttons.push([v, b]);
		box.append(b);
	}
	paint();
	return {
		el: box,
		get value() { return value; },
		set value(v) { value = v; paint(); },
	};
}

// Start (or resume) editing the goal for one target.
function startGoal(target) {
	const same = (g) => g.libraryID === target.libraryID && g.scope === target.scope
		&& (g.key || null) === (target.key || null);
	const existing = goals.filter(same);
	goalDraft = existing.length
		? Object.assign({}, existing[0], { title: target.title })
		: Object.assign({ seconds: 3600, period: "total", deadline: null }, target);
	historyView = "goals";
	goalPick = null;
	if (historyWin && !historyWin.closed) return safe(() => buildHistory(historyWin));
	openHistory(null);
}

// Save a draft as a goal. One goal per target per period — except "all
// reading", where a second would just be a competing answer to the same
// question, so it replaces whatever was there.
function commitGoal(draft, seconds, period, deadline) {
	const g = goals.find((x) => x.libraryID === draft.libraryID && x.scope === draft.scope
		&& (x.key || null) === (draft.key || null)
		&& (x.scope === "all" || x.period === period))
		|| { id: Zotero.Utilities.randomString(12), libraryID: draft.libraryID, scope: draft.scope, key: draft.key || null };
	Object.assign(g, { seconds, period, deadline: deadline || null, notifiedAt: null });
	saveGoal(g);
	if (g.scope === "all") {
		for (const other of goals.slice()) {
			if (other !== g && other.scope === "all" && other.libraryID === g.libraryID) dropGoal(other);
		}
	}
	return g;
}

function goalEditor(doc, win) {
	const box = el(doc, "div", "editor");
	const title = goalDraft.title || goalTitle(goalDraft) || "this item";
	box.append(el(doc, "div", "rt-muted", `Goal for “${title}”`));

	const line = el(doc, "div", "editor-line");
	const target = doc.createElement("input");
	target.type = "text";
	target.value = fmtTotal(goalDraft.seconds) || "1h";
	target.placeholder = "3h, 45m, 20h";

	const by = doc.createElement("input");
	by.type = "date";
	by.title = "Deadline (optional)";
	if (goalDraft.deadline) by.value = isoDay(goalDraft.deadline);
	const period = periodPicker(doc, goalDraft.period, (v) => { by.hidden = v !== "total"; });
	by.hidden = period.value !== "total";

	line.append(target, period.el, by);
	box.append(line);

	const buttons = el(doc, "div", "editor-line");
	const save = el(doc, "button", null, "Save goal");
	save.addEventListener("click", () => safe(() => {
		const seconds = Math.round(parseDuration(target.value));
		if (seconds <= 0) { target.focus(); return; }
		commitGoal(goalDraft, seconds, period.value,
			period.value === "total" && by.value ? new Date(by.value + "T00:00:00").getTime() : null);
		goalDraft = null;
		buildHistory(win);
	}));
	const cancel = el(doc, "button", null, "Cancel");
	cancel.addEventListener("click", () => { goalDraft = null; safe(() => buildHistory(win)); });
	buttons.append(save, cancel);
	box.append(buttons);
	return box;
}

// Which pile a goal belongs in. A one-off that is done is finished, whether you
// marked it read or simply reached the time; a recurring one never is, because
// it starts again.
function goalDone(g, done) {
	return g.period === "total" && (!!g.completedAt || done >= g.seconds);
}

// Open the book rather than point at it — the same thing a double-click in the
// library does: the best attachment in a reader tab, the editor for a note.
// Opening is the whole job. A selectItem alongside it only fought this: it is
// async, so it finished *after* the tab had opened and pulled the pane back to
// the library, which is the one place you were not asking to go.
function openItem(main, itemID) {
	const item = safe(() => Zotero.Items.get(itemID), null);
	if (!item) return;
	// Contained: a rejection needs catching separately from a throw.
	safe(() => Promise.resolve(main.ZoteroPane.viewItems([item])).catch(oops));
}

// Take me to the thing this goal is about.
function reveal(g) {
	safe(() => {
		const main = Zotero.getMainWindow();
		if (!main) return;
		if (g.scope === "collection") {
			const collection = Zotero.Collections.getByLibraryAndKey(g.libraryID, g.key);
			if (!collection) return;
			// The collections tree lives in the library pane, so selecting a row
			// in it is invisible while a reader tab is in front — and since the
			// links here open books in reader tabs, that is usually where you
			// are clicking from. Show the pane first, then select.
			safe(() => main.Zotero_Tabs.select("zotero-pane"));
			Promise.resolve(main.ZoteroPane.collectionsView.selectCollection(collection.id)).catch(oops);
		} else {
			const itemID = Zotero.Items.getIDFromLibraryAndKey(g.libraryID, g.key);
			if (itemID) openItem(main, itemID);
		}
		main.focus();
	});
}

function goalRow(doc, win, g, now, cachedMatches) {
	const matches = cachedMatches !== undefined ? cachedMatches : goalMatcher(g);
	const name = goalTitle(g);
	const { done, ratio, complete } = matches ? goalProgress(log, g, matches, now) : { done: 0, ratio: 0 };

	const box = el(doc, "div", "goal");
	const head = el(doc, "div", "goal-head");
	const title = el(doc, "span", "t", name || "(deleted)");
	if (name && g.scope !== "all") {
		title.className = "t link";
		title.title = g.scope === "collection" ? "Show this collection" : "Open this book";
		title.addEventListener("click", () => reveal(g));
	}
	head.append(title,
		el(doc, "span", "rt-muted", `${fmtTotal(g.seconds)} ${periodLabel[g.period]}`),
		el(doc, "b", null, `${fmtTotal(done) || "0m"} / ${fmtTotal(g.seconds)}`));

	if (canComplete(g)) {
		const mark = el(doc, "button", null, g.completedAt ? "↺" : "✓");
		mark.title = g.completedAt ? "Not finished after all — reopen this goal"
			: "Mark as read — finished early";
		mark.addEventListener("click", () => { toggleComplete(g); safe(() => buildHistory(win)); });
		head.append(mark);
	}
	const edit = el(doc, "button", null, "✎");
	edit.title = "Change this goal";
	edit.addEventListener("click", () => { goalDraft = Object.assign({}, g, { title: name }); safe(() => buildHistory(win)); });
	const del = el(doc, "button", null, "✕");
	del.title = "Delete this goal";
	del.addEventListener("click", () => { dropGoal(g); safe(() => buildHistory(win)); });
	head.append(edit, del);
	box.append(head);

	const bar = el(doc, "div", "bar");
	const fill = el(doc, "i");
	fill.style.width = Math.round(ratio * 100) + "%";
	if (ratio >= 1 || complete) fill.className = "done";
	bar.append(fill);
	box.append(bar);

	const pace = matches && goalPace(g, done, now);
	// Two ways to be orphaned, and they are not the same answer. A collection
	// that is gone takes its membership with it, so there is no progress left to
	// report. A deleted book takes nothing: the sessions are still in the log and
	// the hours were still spent, so the bar above stays honest and only the
	// name is missing. Only collections were saying anything at all.
	const foot = !matches ? "The collection this goal was set on is gone."
		: !name ? `The book this goal was set on is gone · ${fmtTotal(done) || "0m"} still counted`
		: g.completedAt ? `Marked read ${new Date(g.completedAt).toLocaleDateString()} · ${fmtTotal(done) || "0m"} of ${fmtTotal(g.seconds)}`
		: pace ? `${fmtTotal(pace.perDay)} a day to finish by ${new Date(g.deadline).toLocaleDateString()}`
		: ratio >= 1 ? "Done ✓" : `${fmtTotal(g.seconds - done)} to go`;
	box.append(el(doc, "div", "rt-muted", foot));
	return box;
}

// Pick what a new goal is about. The whole library, not only what has been read
// — a goal is usually set on the book you are about to start.
function goalPicker(doc, win) {
	const wanted = goalPick;
	const taken = new Set(goals.filter((g) => g.scope === wanted).map((g) => g.libraryID + "/" + g.key));
	const libraryID = safe(() => Zotero.Libraries.userLibraryID, 1);

	const box = el(doc, "div", "editor");
	box.append(el(doc, "div", "rt-muted", wanted === "collection" ? "Which collection?" : "Which book?"));
	const search = doc.createElement("input");
	search.type = "search";
	search.className = "search";
	search.placeholder = "Filter…";
	const list = el(doc, "div", "picker");
	const cancel = el(doc, "button", null, "Cancel");
	let filterTimer = null;
	cancel.addEventListener("click", () => {
		if (filterTimer) { safe(() => win.clearTimeout(filterTimer)); filterTimer = null; }
		goalPick = null;
		safe(() => buildHistory(win));
	});
	box.append(search, list, cancel);

	let choices = null;   // null while loading
	const render = () => {
		if (!box.isConnected) return;
		list.replaceChildren();
		if (!choices) return list.append(el(doc, "div", "rt-muted", "Loading…"));
		const q = search.value.trim().toLowerCase();
		const shown = q ? choices.filter((c) => fuzzy(q, c.lower)) : choices;
		if (!shown.length) {
			list.append(el(doc, "div", "rt-muted", choices.length ? "Nothing matches." : "Nothing to choose from."));
			return;
		}
		for (const c of shown.slice(0, 40)) {
			const row = el(doc, "div", "item");
			row.append(el(doc, "span", "t", c.title));
			row.addEventListener("click", () => {
				if (filterTimer) { safe(() => win.clearTimeout(filterTimer)); filterTimer = null; }
				goalPick = null;
				startGoal({ libraryID: c.libraryID, scope: wanted, key: c.key, title: c.title });
			});
			list.append(row);
		}
		// No silent truncation: say what the filter is hiding.
		if (shown.length > 40) list.append(el(doc, "div", "rt-muted", `+${shown.length - 40} more — keep typing`));
	};
	search.addEventListener("input", () => {
		if (filterTimer) { safe(() => win.clearTimeout(filterTimer)); filterTimer = null; }
		if (win && win.setTimeout) filterTimer = win.setTimeout(() => { filterTimer = null; safe(render); }, PICKER_DEBOUNCE_MS);
		else safe(render);
	});
	render();

	const ready = (found) => {
		if (!box.isConnected) return;
		choices = found
			.filter((c) => c.title && !taken.has(c.libraryID + "/" + c.key))
			.map((c) => ({ ...c, lower: c.title.toLowerCase() }));
		choices.sort((a, b) => a.title.localeCompare(b.title));
		safe(render);
		safe(() => search.focus());
	};
	if (wanted === "collection") {
		ready(safe(() => Zotero.Collections.getByLibrary(libraryID, true)
			.map((c) => ({ libraryID: c.libraryID, key: c.key, title: c.name })), []));
	} else {
		// Query titles directly via SQL rather than calling Zotero.Items.getAll(),
		// which would hydrate the entire library into Zotero's item cache.
		const sql = "SELECT i.itemID AS itemID, i.libraryID AS libraryID, i.key AS key, "
			+ "COALESCE(t.title, st.title, '') AS title "
			+ "FROM items i "
			+ "LEFT JOIN ("
			+ "SELECT d.itemID AS itemID, v.value AS title "
			+ "FROM itemData d JOIN itemDataValues v ON v.valueID = d.valueID "
			+ "WHERE d.fieldID IN (SELECT fieldID FROM fields WHERE fieldName IN ('title','caseName','nameOfAct','subject')) "
			+ "GROUP BY d.itemID"
			+ ") t ON t.itemID = i.itemID "
			+ "LEFT JOIN ("
			+ "SELECT d.itemID AS itemID, v.value AS title "
			+ "FROM itemData d JOIN itemDataValues v ON v.valueID = d.valueID "
			+ "WHERE d.fieldID = (SELECT fieldID FROM fields WHERE fieldName = 'shortTitle') "
			+ "GROUP BY d.itemID"
			+ ") st ON st.itemID = i.itemID "
			+ "WHERE i.libraryID = ? "
			+ "AND i.itemTypeID NOT IN (SELECT itemTypeID FROM itemTypes WHERE typeName IN ('attachment','note','annotation')) "
			+ "AND i.itemID NOT IN (SELECT itemID FROM deletedItems)";
		safe(() => Zotero.DB.queryAsync(sql, [libraryID]).then(
			(rows) => safe(() => ready((rows || []).map((r) => ({
				libraryID: r.libraryID, key: r.key, title: r.title || "",
			})))),
			oops));
	}
	return box;
}

function buildGoals(doc, win) {
	const bar = el(doc, "div", "editor-line");
	const adder = (label, fn) => {
		const b = el(doc, "button", null, label);
		b.addEventListener("click", () => safe(fn));
		bar.append(b);
	};
	adder("＋ Book", () => { goalPick = "item"; goalDraft = null; buildHistory(win); });
	adder("＋ Collection", () => { goalPick = "collection"; goalDraft = null; buildHistory(win); });
	adder("＋ All reading", () => {
		goalPick = null;
		startGoal({ libraryID: Zotero.Libraries.userLibraryID, scope: "all", key: null, title: "All reading" });
	});
	// A setting, not a fourth way to add a goal: off to the side, in the quiet
	// type used for asides elsewhere in this window.
	const tag = readTag();
	const setting = el(doc, "span", "setting",
		tag === undefined ? "🏷 Tag books you mark as read?"
		: tag ? `🏷 Marking read adds the tag “${tag}”` : "🏷 Marking read adds no tag");
	setting.title = "Change what marking a book read does";
	setting.addEventListener("click", () => safe(() => { askReadTag(); buildHistory(win); }));
	bar.append(setting);
	doc.body.append(bar);

	if (goalPick) doc.body.append(goalPicker(doc, win));
	else if (goalDraft) doc.body.append(goalEditor(doc, win));

	const now = Date.now();
	if (!goals.length) {
		doc.body.append(el(doc, "div", "empty",
			"No goals yet. Add one above, or right-click a book or collection in your library."));
		return;
	}

	// Separate piles, because they answer different questions: what am I working
	// through, what is a project taking, how much am I reading at all — and what
	// is already behind me.
	const finished = [], sections = { item: [], collection: [], all: [] };
	const matchers = new Map();
	for (const g of goals) {
		const matches = goalMatcher(g);
		matchers.set(g, matches);
		const { done } = matches ? goalProgress(log, g, matches, now) : { done: 0 };
		(goalDone(g, done) ? finished : sections[g.scope]).push(g);
	}

	const folds = foldedPiles();
	const pile = (key, title, list, order) => {
		if (!list.length) return;
		let folded = folds.has(key);
		const head = el(doc, "div", "day fold");
		// Caret and title in one node: the whole label is rewritten on a toggle,
		// which is less to keep in step than a caret that lives on its own.
		const label = el(doc, "span");
		const draw = () => { label.textContent = (folded ? "▸ " : "▾ ") + title; };
		draw();
		head.append(label, el(doc, "span", "rt-muted", String(list.length)));
		const body = el(doc, "div");
		body.hidden = folded;
		for (const g of list.sort(order)) body.append(goalRow(doc, win, g, now, matchers.get(g)));
		head.addEventListener("click", () => safe(() => {
			folded = !folded;
			body.hidden = folded;
			draw();
			if (folded) folds.add(key); else folds.delete(key);
			saveFolds(folds);
		}));
		doc.body.append(head, body);
	};
	const byTarget = (a, b) => b.seconds - a.seconds;
	// Finished reads as a log, so newest first. A goal marked read carries the
	// moment; one that simply reached its time carries only the save that
	// recorded it, which is the same moment.
	const closedAt = (g) => g.completedAt || g.notifiedAt || g.updatedAt || 0;
	const byRecent = (a, b) => closedAt(b) - closedAt(a);
	pile("all", "All reading", sections.all, byTarget);   // the one covering everything leads
	pile("collection", "Collections", sections.collection, byTarget);
	pile("item", "Books", sections.item, byTarget);
	pile("finished", "Finished", finished, byRecent);
}

// Its own view rather than a block in the day list: collections answer a
// different question, and the day list is long enough already.
function buildCollections(doc, win, rows) {
	const colls = byCollection(rows);
	const search = doc.createElement("input");
	search.type = "search";
	search.className = "search";
	search.placeholder = "Filter collections…";
	const list = el(doc, "div");
	const note = el(doc, "div", "day");
	note.append(el(doc, "span", null, "By collection"),
		el(doc, "span", "rt-muted", "sub-collections included"));
	doc.body.append(search, note, list);

	const render = () => {
		list.replaceChildren();
		const shown = colls.filter((c) => fuzzy(search.value.trim().toLowerCase(), c.name.toLowerCase()));
		if (!shown.length) {
			list.append(el(doc, "div", "empty", colls.length ? "No collections match." : "No reading in any collection yet."));
			return;
		}
		for (const c of shown) {
			const row = el(doc, "div", "item coll");
			row.append(el(doc, "span", "t", c.name), el(doc, "b", null, fmtTotal(c.seconds) || "0m"));
			row.title = "Show only this collection";
			row.addEventListener("click", () => safe(() => {
				const collection = Zotero.Collections.get(c.id);
				if (!collection) return;
				historyFilter = collectionFilter(collection);
				historyView = "days";          // narrowed: show it on the timeline
				buildHistory(win);
			}));
			list.append(row);
		}
	};
	search.addEventListener("input", render);
	render();
	search.focus();
}

// Scroll the list to a day, listing as much of the past as it takes to get
// there: clicking last January in the heatmap shouldn't land on nothing.
// Days without sessions aren't in the list, so aim at the first one at or
// before the date asked for.
function showDay(win, day) {
	const days = historyByDay(log.filter(inFilter));
	const i = days.findIndex((d) => d.day <= day);
	if (i < 0) return;
	if (i >= dayLimit) { dayLimit = i + 1; buildHistory(win); }
	const anchor = win.document.getElementById("d" + days[i].day);
	if (anchor) anchor.scrollIntoView({ block: "center", behavior: "smooth" });
}

// A month grid under the button. Firefox's native date panel can't be styled
// and looked like a visitor from another program, so this draws its own.
// A month grid that hangs under whatever opens it. Two places want one — jump
// to a day you read, and say which day some time you are typing in belongs to —
// and neither wants Firefox's own panel, which cannot be styled. So the drawing
// lives here once and the differences are arguments: what can be picked, what
// is worth marking, and what picking does. `wrap` must be position:relative.
function dayCalendar(doc, wrap, { floor, ceil, mark, pick }) {
	const monthOf = (ms) => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), 1); };
	let cal = null, month = monthOf(ceil);

	const away = (ev) => { if (!wrap.contains(ev.target)) close(); };
	const esc = (ev) => { if (ev.key === "Escape") close(); };
	function close() {
		if (!cal) return;
		cal.remove();
		cal = null;
		doc.removeEventListener("mousedown", away);
		doc.removeEventListener("keydown", esc);
	}

	function draw() {
		close();
		cal = el(doc, "div", "cal");
		const step = (by) => () => safe(() => { month.setMonth(month.getMonth() + by); draw(); });
		const back = el(doc, "button", "n", "\u2039"), fwd = el(doc, "button", "n", "\u203a");
		back.disabled = month <= monthOf(floor);
		fwd.disabled = month >= monthOf(ceil);
		back.addEventListener("click", step(-1));
		fwd.addEventListener("click", step(1));
		cal.append(el(doc, "div", "cal-head"));
		cal.firstChild.append(back,
			el(doc, "span", "m", month.toLocaleDateString(undefined, { month: "long", year: "numeric" })), fwd);

		const grid = el(doc, "div", "cal-grid");
		for (const d of ["M", "T", "W", "T", "F", "S", "S"]) grid.append(el(doc, "span", null, d));
		const lead = (new Date(month.getFullYear(), month.getMonth(), 1).getDay() + 6) % 7;  // Monday first
		for (let i = 0; i < lead; i++) grid.append(el(doc, "span"));
		const last = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
		// Read the clock on every draw, not once when the picker was built: a
		// window left open overnight should ring the new day, not the old one.
		const today = startOfDay(Date.now());
		for (let n = 1; n <= last; n++) {
			const day = new Date(month.getFullYear(), month.getMonth(), n).getTime();
			const note = mark && mark(day);
			const cell = el(doc, "button", (note ? "d on" : "d") + (day === today ? " today" : ""), String(n));
			cell.disabled = day > ceil || day < floor;
			if (note || day === today) cell.title = [day === today ? "Today" : null, note].filter(Boolean).join(" \u2014 ");
			cell.addEventListener("click", () => { close(); safe(() => pick(day)); });
			grid.append(cell);
		}
		cal.append(grid);
		wrap.append(cal);
		doc.addEventListener("mousedown", away);   // close() above took the old pair off
		doc.addEventListener("keydown", esc);
	}

	return { toggle: () => safe(() => (cal ? close() : draw())), close };
}

// The history window's own: jump to a day, and only to one with reading on it.
function dayPicker(doc, win, days) {
	const wrap = el(doc, "div", "jump");
	const btn = el(doc, "button", null, "\u{1F4C5}");
	btn.title = "Jump to a date";
	const has = new Set(days.map((d) => d.day));
	const today = startOfDay(Date.now());
	const cal = dayCalendar(doc, wrap, {
		floor: days.length ? days[days.length - 1].day : today,   // nothing logged further back
		ceil: today,
		mark: (day) => (has.has(day) ? "Read on this day" : null),
		pick: (day) => showDay(win, day),
	});
	btn.addEventListener("click", cal.toggle);
	wrap.append(btn);
	return wrap;
}

// The running timer in the history window's header — the same clock the reader
// toolbar shows, with the two controls worth having from this far away.
function liveChip(doc, win) {
	const chip = el(doc, "div", "live");
	const time = el(doc, "span", "t");
	const what = el(doc, "span", "w");
	const hold = el(doc, "button");
	const end = el(doc, "button", null, "⏹");
	end.title = "Stop and log this session";
	const draw = () => {
		if (!timer) return;
		time.textContent = liveText();
		what.textContent = currentTitle(timer.row) || timer.row.title || "";
		hold.textContent = timer.running ? "⏸" : "▶";
		hold.title = timer.running ? "Pause" : "Resume";
	};
	hold.addEventListener("click", () => safe(() => { setPaused(timer && timer.running); draw(); }));
	// Stopping changes every total on the page, so redraw the lot rather than
	// leaving yesterday's numbers under a chip that is no longer there.
	end.addEventListener("click", () => safe(() => { stop(); buildHistory(win); }));
	chip.append(time, what, hold, end);
	draw();
	return { el: chip, draw };
}

function buildHistory(win) {
	const doc = win.document;
	const main = Zotero.getMainWindow();
	const rows = log.filter(inFilter);
	doc.title = "Reading time";
	doc.head.replaceChildren(el(doc, "style", null, HISTORY_CSS));

	const head = el(doc, "div", "top");
	head.append(el(doc, "h1", null, historyFilter ? historyFilter.title : "Reading time"));
	const nav = el(doc, "div", "nav");
	if (historyFilter) {
		const all = el(doc, "button", null, "← All");
		all.addEventListener("click", () => { historyFilter = null; safe(() => buildHistory(win)); });
		nav.append(all);
	}
	if (historyView === "days") nav.append(dayPicker(doc, win, historyByDay(rows)));
	for (const [id, label] of [["days", "Days"], ["collections", "Collections"], ["goals", "Goals"]]) {
		const tab = el(doc, "button", historyView === id ? "on" : null, label);
		tab.addEventListener("click", () => { historyView = id; safe(() => buildHistory(win)); });
		nav.append(tab);
	}
	if (timer) {
		const chip = liveChip(doc, win);
		head.append(chip.el);
		historyTick = () => (timer ? chip.draw() : buildHistory(win));
	} else {
		historyTick = () => { if (timer) buildHistory(win); };   // one started elsewhere
	}
	head.append(nav);
	doc.body.replaceChildren(head);

	if (historyView === "goals") return buildGoals(doc, win);

	const sums = el(doc, "div", "sums");
	const spans = [["Today", 0], ["Last 7 days", 6], ["Last 30 days", 29], ["All time", null]];
	for (const [name, back] of spans) {
		const box = el(doc, "div");
		const since = back === null ? 0 : startOfDay(Date.now() - back * DAY);
		box.append(el(doc, "b", null, fmtTotal(sumSeconds(rows, { since })) || "0m"),
			el(doc, "span", null, name));
		sums.append(box);
	}
	doc.body.append(sums);

	// Only while a streak is alive: "longest 31" on its own, the morning after
	// one breaks, is a scolding rather than a fact worth reading.
	const { current, longest } = streaks(rows, Date.now());
	if (current) {
		doc.body.append(el(doc, "div", "streak", `🔥 ${current}-day streak`
			+ (longest > current ? ` · longest ${longest}` : "")));
	}
	if (historyView === "collections") return buildCollections(doc, win, rows);
	doc.body.append(heatmapEls(doc, rows));

	const days = historyByDay(rows);
	if (!days.length) {
		doc.body.append(el(doc, "div", "empty", "No reading sessions yet."));
		return;
	}
	for (const d of days.slice(0, dayLimit)) {
		const head = el(doc, "div", "day");
		head.id = "d" + d.day;
		head.append(el(doc, "span", null, dayLabel(d.day)), el(doc, "span", null, fmtTotal(d.seconds) || "0m"));
		doc.body.append(head);
		for (const e of d.items) {
			const row = el(doc, "div", "item");
			const caret = el(doc, "span", "caret", "▸");
			// null when the item has left the library — the same signal a goal's
			// title uses. The row keeps the name it was logged under either way.
			const stillHere = currentTitle(e);
			row.append(caret, el(doc, "span", "t", stillHere || e.title || "(untitled)"),
				el(doc, "span", "n", e.sessions + (e.sessions === 1 ? " session" : " sessions")),
				el(doc, "b", null, fmtTotal(e.seconds) || "0m"));
			row.title = "Show this day's sessions";
			const show = el(doc, "button", null, "↗");
			// Greyed rather than silently doing nothing: there is nothing to open,
			// and a button that swallows the click says that far worse than a
			// button that plainly cannot be pressed.
			show.disabled = !stillHere;
			show.title = stillHere ? "Open this item"
				: "No longer in your library — its time is still counted here";
			show.addEventListener("click", (ev) => safe(() => {
				ev.stopPropagation();
				const itemID = Zotero.Items.getIDFromLibraryAndKey(e.libraryID, e.itemKey);
				if (!itemID) return;
				openItem(main, itemID);
				main.focus();
			}));
			row.append(show);

			const list = el(doc, "div", "sessions");
			list.hidden = true;
			// Populate session rows lazily on first expand so rendering hundreds
			// of days (or jumping to an old date) does not eagerly build thousands
			// of hidden DOM nodes and Intl time formatters.
			let filled = false;
			row.addEventListener("click", () => {
				if (!filled) {
					filled = true;
					for (const r of e.rows.slice().sort((a, b) => a.started - b.started)) {
						list.append(sessionRow(doc, win, r));
					}
				}
				list.hidden = !list.hidden;
				caret.textContent = list.hidden ? "▸" : "▾";
			});
			doc.body.append(row, list);
		}
	}
	if (days.length > dayLimit) {
		const left = days.length - dayLimit;
		const more = el(doc, "button", "more", `Show ${Math.min(DAY_PAGE, left)} more days · ${left} left`);
		more.addEventListener("click", () => safe(() => {
			const here = days[dayLimit - 1].day;   // rebuilding scrolls to the top otherwise
			dayLimit += DAY_PAGE;
			buildHistory(win);
			const anchor = doc.getElementById("d" + here);
			if (anchor) anchor.scrollIntoView({ block: "start" });
		}));
		doc.body.append(more);
	}
}

// --- plugin lifecycle ------------------------------------------------------

// Not async, and nothing here waits on I/O: Zotero awaits every plugin's
// startup() in sequence inside its own init, so anything slow here delays the
// launch and anything that hangs stops it. The database loads in the
// background — until it lands, `db` is null and every writer bails.
function startup({ id }) {
	active = true;
	Zotero.ReadingTime = API;
	// Before any of the registrations below: everything they put on screen is
	// labelled from the .ftl, and an element added before the file is there
	// stays blank.
	for (const win of Zotero.getMainWindows()) safe(() => onMainWindowLoad({ window: win }));
	focusMin = safe(() => Number(Zotero.Prefs.get(FOCUS_PREF)), 0) || FOCUS_MIN;
	openDB().catch(oops);
	onRenderToolbar = renderButton;
	Zotero.Reader.registerEventListener("renderToolbar", onRenderToolbar, id);
	if (Zotero.Notifier && Zotero.Notifier.registerObserver) {
		notifierID = safe(() => Zotero.Notifier.registerObserver(
			{ notify: () => { collectionsRev++; } }, ["collection", "collection-item"]), null);
	}
	ticker = setInterval(pulse, 1000);
	infoRowID = Zotero.ItemPaneManager.registerInfoRow({
		rowID: "reading-time",
		pluginID: id,
		label: { l10nID: "reading-time-row-label" },
		position: "end",
		editable: true,
		onGetData: ({ item }) => fmtTotal(totalFor(item)),
		// Editing the field logs the difference, so history stays append-only.
		onSetData: ({ item, value }) => {
			const delta = parseDuration(value) - totalFor(item);
			if (Math.abs(delta) >= 1) { addRow(item, "manual", delta); refreshViews(); }
		},
	});
	columnKey = Zotero.ItemTreeManager.registerColumn({
		dataKey: "readingTime",
		label: "Reading time",
		pluginID: id,
		flex: 0,
		width: "90",   // string, not a number — the API validator rejects the column otherwise
		dataProvider: (item) => sortKey(totalFor(item)),
		renderCell: (index, data, column, isFirstColumn, doc) => {
			const cell = doc.createElement("span");
			cell.className = `cell ${column.className}`;
			cell.textContent = fmtTotal(parseInt(data, 10) || 0);  // 0 → blank cell
			return cell;
		},
		zoteroPersist: ["width", "hidden", "sortDirection"],
	});
	if (!columnKey) Zotero.logError(new Error("Reading Time: item tree column was rejected"));
	menuID = Zotero.MenuManager.registerMenu({
		menuID: "reading-time-history",
		pluginID: id,
		target: "main/menubar/tools",
		menus: [{ menuType: "menuitem", l10nID: "reading-time-history-menu", onCommand: () => openHistory() }],
	});
	collectionMenuID = Zotero.MenuManager.registerMenu({
		menuID: "reading-time-collection-history",
		pluginID: id,
		target: "main/library/collection",
		menus: [{
			menuType: "menuitem",
			l10nID: "reading-time-collection-goal-menu",
			onCommand: (ev, ctx) => safe(() => {
				const row = ctx && ctx.collectionTreeRows && ctx.collectionTreeRows[0];
				if (!(row && row.isCollection && row.isCollection())) return;
				const c = row.ref;
				startGoal({ libraryID: c.libraryID, scope: "collection", key: c.key, title: c.name });
			}),
		}, {
			menuType: "menuitem",
			l10nID: "reading-time-collection-history-menu",
			// ZoteroPane.getSelectedCollection() was removed in Zotero 10 and now
			// throws, which safe() swallowed — the menu item simply did nothing.
			// The row the menu was opened on is better evidence than the selection
			// anyway. A library root or a saved search isn't a collection, so
			// those open the window unscoped rather than doing nothing.
			onCommand: (ev, ctx) => safe(() => {
				const row = ctx && ctx.collectionTreeRows && ctx.collectionTreeRows[0];
				const collection = row && row.isCollection && row.isCollection() ? row.ref : null;
				openHistory(collection ? collectionFilter(collection) : null);
			}),
		}],
	});
	itemMenuID = Zotero.MenuManager.registerMenu({
		menuID: "reading-time-item-history",
		pluginID: id,
		target: "main/library/item",
		menus: [{
			menuType: "menuitem",
			l10nID: "reading-time-item-goal-menu",
			onCommand: (ev, ctx) => safe(() => {
				const item = ctx && ctx.items && ctx.items[0];
				const target = item && (item.parentItem || item);
				if (!target) return;
				startGoal({ libraryID: target.libraryID, scope: "item", key: target.key, title: target.getDisplayTitle() });
			}),
		}, {
			menuType: "menuitem",
			l10nID: "reading-time-item-history-menu",
			// Same reasoning: take the item from the menu's own context rather
			// than re-deriving it from the pane's selection.
			onCommand: (ev, ctx) => safe(() => {
				const item = ctx && ctx.items && ctx.items[0];
				const target = item && (item.parentItem || item);
				openHistory(target ? itemFilter(target) : null);
			}),
		}],
	});
	safe(adoptOpenReaders);
}

// Zotero tears the plugin l10n source down and builds a new one whenever a
// plugin is upgraded or disabled, which leaves an already-open window holding
// empty bundles: the menu items come back with no label at all. Re-inserting
// alone doesn't fix it — insertFTLIfNeeded finds the link the old version left
// behind and returns. Drop that link first, so Fluent really re-fetches.
function onMainWindowLoad({ window }) {
	for (const link of window.document.querySelectorAll('link[href="reading-time.ftl"]')) link.remove();
	window.MozXULElement.insertFTLIfNeeded("reading-time.ftl");
}

function onMainWindowUnload() {}

async function shutdown() {
	// Order matters: stopping the clock cannot be left to code that might throw
	// on the way there, or the old instance keeps ticking and redrawing.
	active = false;
	if (Zotero.ReadingTime === API) delete Zotero.ReadingTime;
	if (ticker) { clearInterval(ticker); ticker = null; }
	safe(stop);
	safe(closePanel);
	for (const bar of bars.values()) safe(() => bar.btn.remove());
	bars.clear();
	if (onRenderToolbar && Zotero.Reader.unregisterEventListener) {
		Zotero.Reader.unregisterEventListener("renderToolbar", onRenderToolbar);
	}
	onRenderToolbar = null;
	if (notifierID && Zotero.Notifier && Zotero.Notifier.unregisterObserver) {
		safe(() => Zotero.Notifier.unregisterObserver(notifierID));
	}
	notifierID = null;
	if (infoRowID) Zotero.ItemPaneManager.unregisterInfoRow(infoRowID);
	if (columnKey) Zotero.ItemTreeManager.unregisterColumn(columnKey);
	if (menuID) Zotero.MenuManager.unregisterMenu(menuID);
	if (itemMenuID) Zotero.MenuManager.unregisterMenu(itemMenuID);
	if (collectionMenuID) Zotero.MenuManager.unregisterMenu(collectionMenuID);
	if (historyWin && !historyWin.closed) historyWin.close();
	historyWin = null;
	infoRowID = columnKey = menuID = itemMenuID = collectionMenuID = null;
	// Must actually complete: Gecko will not finish shutting down until every
	// SQLite connection is closed. Racing this against a setTimeout only looked
	// like a bound — timers may already be dead this late in shutdown, and
	// walking away from an open connection is what hangs the quit.
	await closeDB();
	log.length = 0;
	totalsByItem.clear();
}

function install() {}
function uninstall() {}

// node-only: lets test.js import the pure helpers; no-op inside Zotero.
if (typeof module !== "undefined") {
	module.exports = { parseDuration, fmtTotal, fmtClock, sortKey, sumSeconds, startOfDay, isoDay, cutAtMidnights, historyByDay, heatmapWeeks, streaks, level, rollUp, fuzzy, periodStart, goalProgress, goalPace, canComplete, goalDone };
	// Enough of the machinery for test.js to drive a whole session. A smoke test
	// is what catches an edit that quietly deletes a function everything calls.
	module.exports.__internals = {
		start, stop, tick, paint, setPaused, nextPhase, checkOrphaned, buildHistory, openPanel, closePanel,
		reparentRows, splitOldOvernights, saveRow, addRow, dropRow, totalFor, rebuildTotals, totalsByItem,
		idFor, readerOpenFor, adoptOpenNotes, shutdown, log, goals, bars,
		setView: (v) => { historyView = v; },
		setPick: (v) => { goalPick = v; },
		toggleRead, autoMini, reveal,
		setFolded: (v) => { miniFolded = v; },
		commitGoal, toggleComplete, applyReadTag, checkGoals, editSession, splitAtMidnight,
		setActive: (v) => { active = v; }, setDB: (v) => { db = v; }, getTimer: () => timer,
		getPanel: () => panel,
		setRegistered: (col, row) => { columnKey = col; infoRowID = row; },
		API,
	};
}
