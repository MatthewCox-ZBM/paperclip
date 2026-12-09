ALTER TABLE plugin_arbitration_0d39e7d44d.decision_analyses ADD COLUMN origin text NOT NULL DEFAULT 'click' CHECK (origin IN ('click', 'automatic'));

ALTER TABLE plugin_arbitration_0d39e7d44d.decision_analyses ALTER COLUMN requested_by_user_id DROP NOT NULL;
