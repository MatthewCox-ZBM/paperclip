CREATE TABLE plugin_arbitration_0d39e7d44d.decision_reviews (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL,
  issue_id uuid NOT NULL REFERENCES public.issues(id) ON DELETE CASCADE,
  comment_prefix text NOT NULL DEFAULT '',
  record_kind text NOT NULL,
  record_state text,
  record_proposal integer,
  record_option text,
  verdict text NOT NULL CHECK (verdict IN ('approved', 'flagged')),
  note text,
  reviewer_user_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX decision_reviews_record_idx ON plugin_arbitration_0d39e7d44d.decision_reviews (company_id, issue_id, comment_prefix, created_at);
