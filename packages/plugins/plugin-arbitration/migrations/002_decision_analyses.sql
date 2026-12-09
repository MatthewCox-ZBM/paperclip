CREATE TABLE plugin_arbitration_0d39e7d44d.decision_analyses (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL,
  issue_id uuid NOT NULL REFERENCES public.issues(id) ON DELETE CASCADE,
  record_state text,
  record_proposal integer,
  record_option text,
  status text NOT NULL CHECK (status IN ('running', 'done', 'failed', 'interrupted')),
  agent_id uuid NOT NULL,
  session_id uuid,
  run_id uuid,
  comment_id uuid,
  error text,
  requested_by_user_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

CREATE INDEX decision_analyses_record_idx ON plugin_arbitration_0d39e7d44d.decision_analyses (company_id, issue_id, created_at);

CREATE UNIQUE INDEX decision_analyses_one_running_idx ON plugin_arbitration_0d39e7d44d.decision_analyses (issue_id) WHERE status = 'running';
