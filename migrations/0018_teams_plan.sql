-- A Teams plan between Pro and White-label, and the moments an account's team features and its White-label stopped
-- (team members keep their sign-in for 14 days after: team_ended_at for the account's own team, white_label_ended_at
-- for its clients' teams). SQLite can't change a CHECK, so the table is rebuilt.
CREATE TABLE billing_new (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  stripe_customer_id TEXT UNIQUE,
  stripe_subscription_id TEXT UNIQUE,
  -- The plan of the subscription's price. Stays 'white_label' after it ends, so the grace month knows.
  plan TEXT NOT NULL DEFAULT 'free' CHECK (plan IN ('free','pro','teams','white_label')),
  interval TEXT CHECK (interval IN ('month','year')),
  -- Stripe's subscription status, or 'none'.
  status TEXT NOT NULL DEFAULT 'none',
  current_period_end INTEGER,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
  trial_used INTEGER NOT NULL DEFAULT 0,
  trial_end INTEGER,
  grace_until INTEGER,
  grace_subscription_id TEXT,
  grace_checkin_sent INTEGER NOT NULL DEFAULT 0,
  grace_reminder_sent INTEGER NOT NULL DEFAULT 0,
  checkout_attempts TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL,
  client_limit INTEGER,
  team_ended_at INTEGER,
  white_label_ended_at INTEGER
);
INSERT INTO billing_new (user_id, stripe_customer_id, stripe_subscription_id, plan, interval, status, current_period_end, cancel_at_period_end,
                         trial_used, trial_end, grace_until, grace_subscription_id, grace_checkin_sent, grace_reminder_sent, checkout_attempts,
                         updated_at, client_limit, team_ended_at, white_label_ended_at)
SELECT user_id, stripe_customer_id, stripe_subscription_id, plan, interval, status, current_period_end, cancel_at_period_end,
       trial_used, trial_end, grace_until, grace_subscription_id, grace_checkin_sent, grace_reminder_sent, checkout_attempts,
       updated_at, client_limit,
       -- Accounts not on White-label today: any team they still have stops now, so its members get a real 14 days.
       CASE WHEN (plan = 'white_label' AND status IN ('trialing', 'active', 'past_due')) OR COALESCE(grace_until, 0) > unixepoch() * 1000
            THEN NULL ELSE unixepoch() * 1000 END,
       CASE WHEN (plan = 'white_label' AND status IN ('trialing', 'active', 'past_due')) OR COALESCE(grace_until, 0) > unixepoch() * 1000
            THEN NULL ELSE unixepoch() * 1000 END
FROM billing;
DROP TABLE billing;
ALTER TABLE billing_new RENAME TO billing;
