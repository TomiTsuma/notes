/** Single source of truth for the SQLite schema (also used by the tests with an in-memory DB). */
export function initSchema(db) {
  db.exec(`
  CREATE TABLE IF NOT EXISTS app_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    payload TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS file_blobs (
    file_id TEXT PRIMARY KEY,
    mime_type TEXT,
    storage_path TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  INSERT OR IGNORE INTO app_state (id, payload) VALUES (1, '{}');

  -- Authentication (see server/auth.js). Secrets are only ever stored as SHA-256 hashes.
  CREATE TABLE IF NOT EXISTS auth_sessions (
    id_hash TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    name TEXT,
    picture TEXT,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS api_tokens (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    prefix TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT 'write',
    created_by TEXT,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    expires_at INTEGER,
    revoked_at INTEGER
  );

  -- One row per in-flight Google login (state -> PKCE verifier + nonce), deleted on use.
  CREATE TABLE IF NOT EXISTS auth_flows (
    state_hash TEXT PRIMARY KEY,
    code_verifier TEXT NOT NULL,
    nonce TEXT NOT NULL,
    return_to TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS kv_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);
  initScreeningSchema(db);
  initWritingSchema(db);

  // Optimistic concurrency for the synced state: every successful write bumps `revision`; the browser
  // must present the revision it last saw (If-Match) and the MCP server writes through mutateState().
  const cols = db.prepare('PRAGMA table_info(app_state)').all().map((c) => c.name);
  if (!cols.includes('revision')) {
    try {
      db.exec('ALTER TABLE app_state ADD COLUMN revision INTEGER NOT NULL DEFAULT 0');
    } catch (err) {
      // the API and MCP containers can start at the same moment; if the other one added it first that is fine
      if (!/duplicate column name/i.test(String(err.message))) throw err;
    }
  }
}

/**
 * Paper writing planner (server/writing/service.js). A paper is a tree of sections; sections hold paragraph plans,
 * paragraphs hold sentence plans (writing_units.parent_id); citations hang off a section or a unit.
 */
function initWritingSchema(db) {
  db.exec(`
  CREATE TABLE IF NOT EXISTS writing_docs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    project_id TEXT,
    review_id INTEGER,
    template_name TEXT NOT NULL DEFAULT '',
    paper_type TEXT NOT NULL DEFAULT '',
    venue TEXT NOT NULL DEFAULT '',
    audience TEXT NOT NULL DEFAULT '',
    thesis TEXT NOT NULL DEFAULT '',
    word_target INTEGER,
    citation_style TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS writing_sections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    doc_id INTEGER NOT NULL,
    parent_id INTEGER,
    position INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL,
    purpose TEXT NOT NULL DEFAULT '',
    guidance TEXT NOT NULL DEFAULT '',
    word_target INTEGER,
    status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','drafting','done')),
    notes TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS idx_ws_doc ON writing_sections (doc_id, parent_id, position);
  CREATE TABLE IF NOT EXISTS writing_units (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    doc_id INTEGER NOT NULL,
    section_id INTEGER NOT NULL,
    parent_id INTEGER,                         -- the paragraph a sentence belongs to
    level TEXT NOT NULL CHECK (level IN ('paragraph','sentence')),
    position INTEGER NOT NULL DEFAULT 0,
    role TEXT,
    point TEXT NOT NULL DEFAULT '',            -- what it must establish
    text TEXT NOT NULL DEFAULT '',             -- draft prose, if any
    evidence TEXT NOT NULL DEFAULT '',         -- what evidence it needs
    status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','drafting','done'))
  );
  CREATE INDEX IF NOT EXISTS idx_wu_section ON writing_units (section_id, level, parent_id, position);
  CREATE TABLE IF NOT EXISTS writing_citations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    doc_id INTEGER NOT NULL,
    unit_id INTEGER,
    section_id INTEGER,
    kind TEXT NOT NULL,                        -- reading | record | zotero | doi | other
    ref TEXT NOT NULL DEFAULT '',
    label TEXT NOT NULL DEFAULT '',
    supports TEXT NOT NULL DEFAULT '',         -- which claim the source backs
    status TEXT NOT NULL DEFAULT 'cited' CHECK (status IN ('cited','needed'))
  );
  CREATE INDEX IF NOT EXISTS idx_wc_unit ON writing_citations (unit_id);
  CREATE TABLE IF NOT EXISTS writing_templates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT '',
    tree_json TEXT NOT NULL,
    meta_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  -- Figures, diagrams, tables the section should contain: planned by Claude or the researcher, marked made by the researcher.
  CREATE TABLE IF NOT EXISTS writing_figures (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    doc_id INTEGER NOT NULL,
    section_id INTEGER NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL DEFAULT 'figure' CHECK (kind IN ('figure','diagram','table','chart','equation','other')),
    title TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',      -- what it must show, how to build it, which data
    status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','made'))
  );
  CREATE INDEX IF NOT EXISTS idx_wf_section ON writing_figures (section_id, position);
  `);

  // Additive migrations: databases created by the first planner version already have these tables. The API and MCP
  // containers can start at the same moment, so a "duplicate column" error just means the other one got there first.
  const addColumn = (table, column, ddl) => {
    if (db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column)) return;
    try {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    } catch (err) {
      if (!/duplicate column name/i.test(String(err.message))) throw err;
    }
  };
  addColumn('writing_sections', 'plan', "TEXT NOT NULL DEFAULT ''");   // multi-line outline of what to write (Claude plans, the researcher edits)
  addColumn('writing_sections', 'draft', "TEXT NOT NULL DEFAULT ''");  // the researcher's own prose; only the browser writes it
  addColumn('writing_docs', 'template_ref', "TEXT NOT NULL DEFAULT ''"); // id of the Word template used for .docx export
  addColumn('writing_templates', 'file', 'BLOB');                       // the imported .docx/.dotx itself
  addColumn('writing_templates', 'styles_json', "TEXT NOT NULL DEFAULT '{}'"); // which of its paragraph styles to use for title, body, abstract...
}

/**
 * Literature-review screening (see docs/design/021226-143000_scoping_review_screening_design.md).
 * Kept out of the synced JSON state on purpose: thousands of records with abstracts, written by the
 * browser, the CLI and MCP at the same time. One human reviewer: the decision lives on the record, and
 * `decision_log` keeps the history. AI output only ever goes to `suggestions`, never to a decision.
 */
function initScreeningSchema(db) {
  db.exec(`
  CREATE TABLE IF NOT EXISTS reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT,
    title TEXT NOT NULL,
    protocol TEXT NOT NULL DEFAULT '',
    include_terms TEXT NOT NULL DEFAULT '[]',   -- JSON array, highlighted green while screening
    exclude_terms TEXT NOT NULL DEFAULT '[]',   -- JSON array, highlighted red
    criteria_version INTEGER NOT NULL DEFAULT 1,
    allow_ai INTEGER NOT NULL DEFAULT 1,        -- per-review kill switch for MCP suggestions
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Eligibility criteria. \`code\` (I1, E2, ...) is stable and never reused, so decisions and AI
  -- suggestions can cite it even after the text is edited. Editing bumps reviews.criteria_version.
  CREATE TABLE IF NOT EXISTS review_criteria (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    review_id INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('inclusion','exclusion')),
    code TEXT NOT NULL,
    text TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    retired INTEGER NOT NULL DEFAULT 0,        -- removed criteria are kept so their code is never reused
    UNIQUE (review_id, code)
  );

  CREATE TABLE IF NOT EXISTS review_tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    review_id INTEGER NOT NULL,
    name TEXT NOT NULL COLLATE NOCASE,
    color TEXT,
    UNIQUE (review_id, name)
  );

  -- One row per database search that was imported (the PRISMA "records identified" numbers).
  CREATE TABLE IF NOT EXISTS review_searches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    review_id INTEGER NOT NULL,
    database TEXT NOT NULL,
    query_text TEXT NOT NULL DEFAULT '',
    query_confirmed INTEGER NOT NULL DEFAULT 0,
    run_at TEXT,
    reported_count INTEGER,
    retrieved_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'ok',
    error TEXT,
    source_file TEXT,
    file_sha256 TEXT,
    meta_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (review_id, file_sha256)
  );

  CREATE TABLE IF NOT EXISTS review_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    review_id INTEGER NOT NULL,
    search_id INTEGER,
    source TEXT,                 -- database this row came from (per row, e.g. OpenAlex vs Europe PMC)
    source_id TEXT,
    doi TEXT,                    -- normalised: lower case, no URL prefix
    title TEXT NOT NULL,
    authors TEXT NOT NULL DEFAULT '',
    year INTEGER,
    venue TEXT NOT NULL DEFAULT '',
    abstract TEXT NOT NULL DEFAULT '',
    keywords TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL DEFAULT '',
    norm_title TEXT NOT NULL DEFAULT '',
    dup_of INTEGER,              -- canonical record id when merged; the row is kept for PRISMA counts
    dup_reason TEXT,             -- 'doi' | 'title'
    decision TEXT CHECK (decision IN ('keep','drop','maybe')),   -- NULL = undecided
    decision_reason TEXT NOT NULL DEFAULT '',
    decision_at TEXT,
    notes TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_rr_review ON review_records (review_id, dup_of, decision);
  CREATE INDEX IF NOT EXISTS idx_rr_doi ON review_records (review_id, doi);
  CREATE INDEX IF NOT EXISTS idx_rr_title ON review_records (review_id, norm_title);

  CREATE TABLE IF NOT EXISTS review_record_tags (
    record_id INTEGER NOT NULL,
    tag_id INTEGER NOT NULL,
    PRIMARY KEY (record_id, tag_id)
  );
  CREATE INDEX IF NOT EXISTS idx_rrt_tag ON review_record_tags (tag_id);

  CREATE TABLE IF NOT EXISTS decision_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    record_id INTEGER NOT NULL,
    decision TEXT,
    reason TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- AI output (Claude Desktop through MCP, or a ranker). Never counted as a decision.
  CREATE TABLE IF NOT EXISTS review_suggestions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    review_id INTEGER NOT NULL,
    record_id INTEGER NOT NULL,
    source TEXT NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('keep','drop','maybe')),
    criteria_json TEXT NOT NULL DEFAULT '[]',   -- [{code, met: yes|no|unclear}]
    rationale TEXT NOT NULL DEFAULT '',
    confidence REAL,
    criteria_version INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (record_id, source)
  );
  CREATE INDEX IF NOT EXISTS idx_rs_review ON review_suggestions (review_id, record_id);

  -- Claude's own list (screening/aiList.js): its tags and notes. Its decisions are in review_suggestions. Kept apart
  -- from the human tables so nothing Claude writes can change the researcher's list.
  CREATE TABLE IF NOT EXISTS review_ai_record_tags (
    record_id INTEGER NOT NULL,
    tag_id INTEGER NOT NULL,
    PRIMARY KEY (record_id, tag_id)
  );
  CREATE TABLE IF NOT EXISTS review_ai_notes (
    record_id INTEGER PRIMARY KEY,
    review_id INTEGER NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Which reading-list paper of the linked project became which record (see screening/readingSync.js). Rows stay
  -- when a paper leaves the list or the project is unlinked, so it is never imported into the review twice.
  CREATE TABLE IF NOT EXISTS review_reading_links (
    review_id INTEGER NOT NULL,
    item_id TEXT NOT NULL,
    record_id INTEGER NOT NULL,
    fingerprint TEXT NOT NULL,
    PRIMARY KEY (review_id, item_id)
  );

  -- Priority ranking (TF-IDF + logistic regression trained on the human's keep/drop decisions). Ordering aid only.
  CREATE TABLE IF NOT EXISTS review_rank (
    record_id INTEGER PRIMARY KEY,
    review_id INTEGER NOT NULL,
    score REAL NOT NULL,
    computed_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_rank_review ON review_rank (review_id, score);

  -- Data charting (the scoping-review extraction table): the fields are the columns, one row per included record.
  CREATE TABLE IF NOT EXISTS charting_fields (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    review_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'text' CHECK (kind IN ('text','select')),
    options_json TEXT NOT NULL DEFAULT '[]',
    position INTEGER NOT NULL DEFAULT 0,
    retired INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS charting_values (
    record_id INTEGER NOT NULL,
    field_id INTEGER NOT NULL,
    value TEXT NOT NULL DEFAULT '',
    evidence TEXT NOT NULL DEFAULT '',          -- quoted text the value is based on (AI drafts)
    source TEXT NOT NULL DEFAULT 'human',       -- 'human' | 'ai-draft' (a draft counts as unconfirmed)
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (record_id, field_id)
  );

  -- Pairs the researcher has said are NOT duplicates, so they are not proposed again.
  -- Criteria edits overwrite the text, so the history is kept here (from 11 Dec 2026 on).
  CREATE TABLE IF NOT EXISTS review_criteria_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    review_id INTEGER NOT NULL,
    version INTEGER NOT NULL,
    code TEXT NOT NULL,
    kind TEXT NOT NULL,
    op TEXT NOT NULL CHECK (op IN ('add','update','remove')),
    old_text TEXT NOT NULL DEFAULT '',
    new_text TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Pairs Claude thinks are the same work. Only the researcher merges (screening/dedupe.js).
  CREATE TABLE IF NOT EXISTS review_dup_proposals (
    review_id INTEGER NOT NULL,
    a INTEGER NOT NULL,
    b INTEGER NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (review_id, a, b)
  );

  -- Full-text stage (screening/fulltext/). Extracted text lives here so the standby's database replica has it.
  CREATE TABLE IF NOT EXISTS review_fulltext (
    record_id INTEGER PRIMARY KEY,
    review_id INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('retrieved','oa_not_found','paywalled','ill_requested','author_requested','unavailable')),
    route TEXT NOT NULL DEFAULT '',
    source_url TEXT NOT NULL DEFAULT '',
    license TEXT NOT NULL DEFAULT '',
    oa_status TEXT NOT NULL DEFAULT '',
    file_id TEXT,
    content_json TEXT,
    chars INTEGER NOT NULL DEFAULT 0,
    pages INTEGER NOT NULL DEFAULT 0,
    note TEXT NOT NULL DEFAULT '',
    updated_by TEXT NOT NULL DEFAULT 'system',
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_ft_review ON review_fulltext (review_id, status);

  -- Claude's full-text decisions, apart from its title/abstract ones and from the researcher's ft_decision.
  CREATE TABLE IF NOT EXISTS review_ft_suggestions (
    record_id INTEGER PRIMARY KEY,
    review_id INTEGER NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('keep','drop','maybe')),
    reason TEXT NOT NULL DEFAULT '',
    criteria_json TEXT NOT NULL DEFAULT '[]',
    rationale TEXT NOT NULL DEFAULT '',
    confidence REAL,
    criteria_version INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS review_dup_dismissed (
    review_id INTEGER NOT NULL,
    a INTEGER NOT NULL,
    b INTEGER NOT NULL,
    PRIMARY KEY (review_id, a, b)
  );
  `);

  // Columns added after the first version of the screening schema (guarded so existing databases upgrade).
  const addColumn = (table, col, ddl) => {
    const have = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    if (have.includes(col)) return;
    try {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
    } catch (err) {
      if (!/duplicate column name/i.test(String(err.message))) throw err;
    }
  };
  addColumn('review_records', 'ft_decision', "TEXT CHECK (ft_decision IN ('keep','drop','maybe'))"); // full-text stage
  addColumn('review_records', 'ft_reason', "TEXT NOT NULL DEFAULT ''");
  addColumn('review_records', 'ft_at', 'TEXT');
  addColumn('review_records', 'pdf_file_id', 'TEXT'); // id of a Chlio file (the app's own PDF library)
  addColumn('reviews', 'rank_info', "TEXT NOT NULL DEFAULT '{}'");
  addColumn('reviews', 'checklist_json', "TEXT NOT NULL DEFAULT '{}'");
  addColumn('review_suggestions', 'reason', "TEXT NOT NULL DEFAULT ''"); // primary exclusion reason of Claude's drop
}
