-- Toby's Agent: the financial source of truth.
-- Rule: a chat message is never financial truth. Every payment traces to
-- Job -> Obligation -> Payment, and amounts are whole atomic units (TEXT) with a currency.

PRAGMA foreign_keys = ON;

-- A manager using the agent (Toby).
CREATE TABLE IF NOT EXISTS users (
  id              INTEGER PRIMARY KEY,
  telegram_id     TEXT NOT NULL UNIQUE,
  name            TEXT,
  wallet_address  TEXT,                       -- Toby's Altana wallet
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

-- People a manager pays. Shared across jobs.
CREATE TABLE IF NOT EXISTS collaborators (
  id                  INTEGER PRIMARY KEY,
  user_id             INTEGER NOT NULL REFERENCES users(id),
  name                TEXT NOT NULL,
  telegram_id         TEXT,                   -- set if they joined via invite link
  wallet_address      TEXT,
  currency            TEXT CHECK (currency IN ('CNGN','USDT')),  -- CONFIRMED preference only
  currency_source     TEXT CHECK (currency_source IN ('payee','manager')),
  wallet_verified     INTEGER NOT NULL DEFAULT 0,
  approved_by_manager INTEGER NOT NULL DEFAULT 0,  -- Toby keeps final say
  invite_token        TEXT UNIQUE,
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (user_id, name)
);

CREATE TABLE IF NOT EXISTS jobs (
  id               INTEGER PRIMARY KEY,
  user_id          INTEGER NOT NULL REFERENCES users(id),
  client_name      TEXT NOT NULL,
  title            TEXT,
  budget_amount    TEXT NOT NULL,             -- what the client will pay, atomic units
  budget_currency  TEXT NOT NULL DEFAULT 'USDT',
  status           TEXT NOT NULL DEFAULT 'draft'
                   CHECK (status IN ('draft','rules_approved','active','completed','cancelled')),
  due_date         TEXT,
  rules_approved_at TEXT,
  created_at       TEXT NOT NULL DEFAULT (datetime('now'))
);

-- What a collaborator is owed on a job.
CREATE TABLE IF NOT EXISTS obligations (
  id               INTEGER PRIMARY KEY,
  job_id           INTEGER NOT NULL REFERENCES jobs(id),
  collaborator_id  INTEGER NOT NULL REFERENCES collaborators(id),
  role             TEXT,
  amount           TEXT NOT NULL,             -- atomic units of `currency`
  currency         TEXT NOT NULL CHECK (currency IN ('CNGN','USDT')),
  due_date         TEXT,
  onchain_id       TEXT,                      -- bytes32 in the payroll contract, when registered
  status           TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','paid','cancelled')),
  approved_at      TEXT,                      -- when Toby approved THIS amount; NULL = not payable yet
  created_at       TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Money a client sent for a job.
CREATE TABLE IF NOT EXISTS client_payments (
  id            INTEGER PRIMARY KEY,
  user_id       INTEGER NOT NULL REFERENCES users(id),
  job_id        INTEGER REFERENCES jobs(id),  -- NULL until matched
  amount        TEXT NOT NULL,
  currency      TEXT NOT NULL DEFAULT 'USDT',
  tx_hash       TEXT UNIQUE,
  match_status  TEXT NOT NULL DEFAULT 'unmatched'
                CHECK (match_status IN ('unmatched','matched','held')),
  verification  TEXT NOT NULL DEFAULT 'reported'
                CHECK (verification IN ('reported','verified')),  -- reported = Toby said so; verified = seen on Celo
  received_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

-- One attempt to settle one obligation. idempotency_key makes double payment impossible.
CREATE TABLE IF NOT EXISTS payments (
  id               INTEGER PRIMARY KEY,
  obligation_id    INTEGER NOT NULL REFERENCES obligations(id),
  idempotency_key  TEXT NOT NULL UNIQUE,      -- 'obligation:<id>' : one live payment per obligation
  amount           TEXT NOT NULL,
  currency         TEXT NOT NULL,
  usdt_cost        TEXT,                      -- for naira payouts: what the swap cost
  status           TEXT NOT NULL DEFAULT 'proposed'
                   CHECK (status IN ('proposed','approved','held','pending','completed','failed')),
  hold_reason      TEXT,
  rfq_id           TEXT,
  tx_hash          TEXT,
  tagged           INTEGER,                   -- hackathon attribution verified
  error            TEXT,
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Toby's profit split after payroll.
CREATE TABLE IF NOT EXISTS allocations (
  id          INTEGER PRIMARY KEY,
  job_id      INTEGER NOT NULL REFERENCES jobs(id),
  bucket      TEXT NOT NULL CHECK (bucket IN ('essentials','savings','living')),
  amount      TEXT NOT NULL,
  currency    TEXT NOT NULL,
  tx_hash     TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- The Altana session the agent acts under.
CREATE TABLE IF NOT EXISTS agent_permissions (
  id                  INTEGER PRIMARY KEY,
  user_id             INTEGER NOT NULL REFERENCES users(id),
  serialized_session  TEXT NOT NULL,          -- no secret inside; key lives in the secret store
  usdt_per_week       TEXT NOT NULL,
  cngn_per_week       TEXT NOT NULL,
  expires_at          TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked','expired')),
  grant_tx            TEXT,
  revoke_tx           TEXT,
  created_at          TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Everything the agent understood, proposed and did, in order. Powers the dashboard feed.
CREATE TABLE IF NOT EXISTS audit_events (
  id          INTEGER PRIMARY KEY,
  user_id     INTEGER REFERENCES users(id),
  job_id      INTEGER REFERENCES jobs(id),
  kind        TEXT NOT NULL,                  -- understood | proposed | approved | held | executed | failed | asked
  summary     TEXT NOT NULL,                  -- plain words, shown to Toby and judges
  reason      TEXT,                           -- why the agent decided this
  needed_approval INTEGER NOT NULL DEFAULT 0,
  data        TEXT,                           -- JSON details
  tx_hash     TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- The agent's conversation with each manager. Context only: never financial truth.
CREATE TABLE IF NOT EXISTS chat_messages (
  id          INTEGER PRIMARY KEY,
  chat_id     TEXT NOT NULL,
  role        TEXT NOT NULL CHECK (role IN ('user','assistant')),
  content     TEXT NOT NULL,                  -- JSON: string or content blocks
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS chat_messages_chat ON chat_messages (chat_id, id);

-- A Pay button: exactly the payments it showed. Tapping an out-of-date button pays nothing.
CREATE TABLE IF NOT EXISTS payout_batches (
  id           INTEGER PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id),
  job_id       INTEGER NOT NULL REFERENCES jobs(id),
  payment_ids  TEXT NOT NULL,                 -- JSON array, sorted
  snapshot     TEXT,                          -- JSON: each payee, wallet, token, amount, plus totals
  status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','used','stale')),
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

-- One Approve button for several payees at once, frozen to the wallet and currency it showed.
CREATE TABLE IF NOT EXISTS approval_batches (
  id          INTEGER PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id),
  items       TEXT NOT NULL,                  -- JSON: [{ id, name, wallet, currency }]
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','used')),
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
