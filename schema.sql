-- Comment-triggered automations.
-- account_id, contact_id and post_id are IDs owned by the existing platform layer.
-- An account is one connection to one platform, so account_id also tells us the platform.

CREATE TABLE automations (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id         text NOT NULL,
  name               text NOT NULL,
  status             text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
  current_version_id bigint,
  created_at         timestamptz NOT NULL DEFAULT now()
);

-- Versions are never edited. Saving an automation adds a row here.
CREATE TABLE automation_versions (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  automation_id bigint NOT NULL REFERENCES automations (id),
  version       int NOT NULL,
  trigger       jsonb NOT NULL,  -- {"keyword": "pricing", "postId": null}
  steps         jsonb NOT NULL,  -- [{"type": "reply_comment", "text": "..."}, ...]
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (automation_id, version),
  UNIQUE (automation_id, id)
);

ALTER TABLE automations
  ADD FOREIGN KEY (id, current_version_id) REFERENCES automation_versions (automation_id, id);

-- Every comment or message event is saved before anything else happens.
-- One webhook request can carry several events, and each one gets its own row.
CREATE TABLE inbound_events (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id        text NOT NULL,
  platform_event_id text NOT NULL,
  kind              text NOT NULL CHECK (kind IN ('comment', 'message')),
  contact_id        text NOT NULL,
  payload           jsonb NOT NULL,
  received_at       timestamptz NOT NULL DEFAULT now(),
  processed_at      timestamptz,
  UNIQUE (account_id, platform_event_id)  -- a repeated event is a no-op
);

CREATE INDEX inbound_events_unprocessed ON inbound_events (id) WHERE processed_at IS NULL;

CREATE TABLE runs (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  automation_id    bigint NOT NULL,
  version_id       bigint NOT NULL,  -- fixed for the whole life of the run
  trigger_event_id bigint NOT NULL REFERENCES inbound_events (id),
  account_id       text NOT NULL,
  contact_id       text NOT NULL,
  post_id          text NOT NULL,
  status           text NOT NULL DEFAULT 'running'
                   CHECK (status IN ('running', 'waiting', 'completed', 'expired', 'failed')),
  current_step     int NOT NULL DEFAULT 0,
  context          jsonb NOT NULL DEFAULT '{}',  -- e.g. {"email": "ana@test.com"}
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (automation_id, version_id) REFERENCES automation_versions (automation_id, id),
  UNIQUE (trigger_event_id)  -- one comment is one request, so it starts one run
);

-- One run per person, per post, per automation.
-- Expired and failed runs do not count, so a new comment can try again.
CREATE UNIQUE INDEX runs_one_per_contact_per_post
  ON runs (automation_id, post_id, contact_id)
  WHERE status IN ('running', 'waiting', 'completed');

CREATE TABLE waits (
  id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id              bigint NOT NULL REFERENCES runs (id),
  step_index          int NOT NULL,
  account_id          text NOT NULL,
  contact_id          text NOT NULL,
  expects             text NOT NULL CHECK (expects IN ('email')),
  status              text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'claimed', 'expired')),
  expires_at          timestamptz,  -- NULL until the question DM is sent
  claimed_by_event_id bigint UNIQUE REFERENCES inbound_events (id),  -- one message resumes one run
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, step_index),
  CHECK ((status = 'claimed') = (claimed_by_event_id IS NOT NULL))
);

CREATE INDEX waits_open_by_contact ON waits (account_id, contact_id, id) WHERE status = 'open';
CREATE INDEX waits_open_by_expiry  ON waits (expires_at) WHERE status = 'open';

-- Outbox. A row is written in the same transaction as the step that needs it,
-- and sent afterwards by the action sender.
CREATE TABLE actions (
  id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id              bigint NOT NULL REFERENCES runs (id),
  step_index          int NOT NULL,
  account_id          text NOT NULL,  -- sends are rate limited per account
  kind                text NOT NULL CHECK (kind IN ('reply_comment', 'send_dm')),
  payload             jsonb NOT NULL,
  status              text NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending', 'sending', 'sent', 'unknown', 'failed')),
  attempts            int NOT NULL DEFAULT 0,
  next_attempt_at     timestamptz NOT NULL DEFAULT now(),
  lease_expires_at    timestamptz,  -- lets another worker take over after a crash
  claim_id            uuid,         -- identifies the worker holding the lease
  claimed_at          timestamptz,
  maybe_sent_at       timestamptz,  -- the earliest moment the person may have received it
  platform_message_id text,
  last_error          text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, step_index)  -- a step can queue its send only once
);

CREATE INDEX actions_due ON actions (account_id, next_attempt_at)
  WHERE status IN ('pending', 'sending', 'unknown');

-- Prevents new actions from being claimed for an account until the cooldown expires.
-- Used for rate limiting: when the platform says "try again in N seconds", we block the account.
CREATE TABLE account_limits (
  account_id  text PRIMARY KEY,
  blocked_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL
);

CREATE INDEX account_limits_expired ON account_limits (expires_at);