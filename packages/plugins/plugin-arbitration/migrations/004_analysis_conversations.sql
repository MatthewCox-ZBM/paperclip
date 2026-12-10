ALTER TABLE plugin_arbitration_0d39e7d44d.decision_analyses ADD COLUMN conversation_closed_at timestamptz, ADD COLUMN adapter_session_id text, ADD COLUMN workspace_cwd text;

UPDATE plugin_arbitration_0d39e7d44d.decision_analyses SET conversation_closed_at = COALESCE(finished_at, created_at) WHERE status = 'done';

CREATE TABLE plugin_arbitration_0d39e7d44d.analysis_questions (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL,
  issue_id uuid NOT NULL REFERENCES public.issues(id) ON DELETE CASCADE,
  analysis_id uuid NOT NULL REFERENCES plugin_arbitration_0d39e7d44d.decision_analyses(id) ON DELETE CASCADE,
  question text NOT NULL,
  asked_by_user_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('running', 'done', 'failed', 'interrupted')),
  answer text,
  run_id uuid,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

CREATE INDEX analysis_questions_record_idx ON plugin_arbitration_0d39e7d44d.analysis_questions (company_id, issue_id, created_at);

CREATE UNIQUE INDEX analysis_questions_one_running_idx ON plugin_arbitration_0d39e7d44d.analysis_questions (issue_id) WHERE status = 'running';
