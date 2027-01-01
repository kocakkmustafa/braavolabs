-- Which agent roles may read a memory item (SOH-08). Additive: two new columns. Every existing row, and every row an older
-- server writes, has no limit: every role of the company reads it, as before. A constant default rewrites no table.
-- role_limited = false: every role. role_limited = true: only the roles in agent_roles, and with none named, no agent.
-- The check keeps the two together, so that a list of roles can never stand there without being in force.
-- Way back, as the owner: DROP the constraint, then the two columns. An older server ignores them, so take back the limits, or
-- retire the limited items, before one runs again.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
-- NOT VALID: no scan under the lock; every present row has the defaults, and every new or changed row is checked.
ALTER TABLE memory_items
  ADD COLUMN role_limited BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN agent_roles TEXT[] NOT NULL DEFAULT '{}',
  ADD CONSTRAINT memory_items_agent_roles_check
    CHECK ((role_limited OR cardinality(agent_roles) = 0) AND array_position(agent_roles, NULL) IS NULL) NOT VALID;
COMMIT;
