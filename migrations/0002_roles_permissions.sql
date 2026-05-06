ALTER TABLE workspaces ADD COLUMN invite_policy TEXT NOT NULL DEFAULT 'anyone';
ALTER TABLE bets ADD COLUMN edit_policy TEXT NOT NULL DEFAULT 'workspace';
