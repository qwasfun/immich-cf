-- Server discovery describes a completed setup, not the current number of active users.
INSERT INTO project_metadata(key, value)
SELECT 'setup_complete', '1' WHERE EXISTS (SELECT 1 FROM users)
ON CONFLICT(key) DO NOTHING;

CREATE TRIGGER record_initial_setup AFTER INSERT ON users
WHEN NOT EXISTS (SELECT 1 FROM project_metadata WHERE key='setup_complete')
BEGIN
  INSERT INTO project_metadata(key, value) VALUES ('setup_complete', '1');
END;
