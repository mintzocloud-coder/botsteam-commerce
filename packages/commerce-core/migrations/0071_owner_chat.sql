-- 0071_owner_chat.sql — Wave 0071: Owner Single-Chat UI.
--
-- One chat window for the owner to run everything from: the owner
-- types, the assistant answers, suggestions are listed, and a
-- haan/nahi approves or rejects through the EXISTING ai-manager
-- approval flow (requestApproval / decideApproval) and executePlan.
-- There is no second approval path and no chat-side execution of
-- a money step — a money step still refuses without its own
-- per-execution approval (approval_required) and an observe_only
-- policy still refuses everything (ai_observe_only).
--
-- - owner_conversations: one chat thread per org. Machine
--   NULL -> active; active -> archived; archived -> active.
--   title is 'New chat' until the first message arrives, then it
--   is derived from that first message (truncated) — never
--   invented.
-- - owner_messages: the thread's messages (in = owner, out = ai,
--   system = system). intent is the deterministic parsed intent
--   (closed vocabulary, see owner-chat.mjs) or NULL when the row
--   is not an owner turn. action_plan_id / approval_id link a
--   reply to the plan / approval it acted on; execution_ref is a
--   reference only. No machine (log rows). Replies are plain
--   text — no HTML is ever stored.
--
-- - voice_turns.conversation_id (added here): Wave 0068
--   deliberately SKIPPED this FK — 0068 pushed before 0071, so
--   owner_conversations did not exist yet. A voice turn may link
--   to the owner conversation it belongs to; NULL when the turn
--   has no conversation. ON DELETE SET NULL keeps the transcript
--   if the conversation row ever goes away. No machine rows: a
--   voice turn has no state machine of its own.
-- Machine rows: 3 (owner_conversations active/archived).
-- State total 755 -> 758.
CREATE TABLE IF NOT EXISTS owner_conversations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS owner_conversations_org_idx ON owner_conversations (org_id, status, updated_at DESC);
ALTER TABLE owner_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE owner_conversations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON owner_conversations;
CREATE POLICY org_isolation ON owner_conversations FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON owner_conversations TO commerce_app;

CREATE TABLE IF NOT EXISTS owner_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  conversation_id UUID NOT NULL REFERENCES owner_conversations (id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'ai', 'system')),
  text TEXT NOT NULL,
  intent TEXT,
  action_plan_id UUID,
  approval_id UUID,
  execution_ref TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS owner_messages_conversation_idx ON owner_messages (conversation_id, created_at);
ALTER TABLE owner_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE owner_messages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON owner_messages;
CREATE POLICY org_isolation ON owner_messages FOR ALL TO PUBLIC
  USING (org_id::text = current_setting('app.org_id', true))
  WITH CHECK (org_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON owner_messages TO commerce_app;

-- State-machine edges for the owner_conversations machine (3 rows).
INSERT INTO state_transitions (entity, from_status, to_status) VALUES
  ('owner_conversations', NULL, 'active'),
  ('owner_conversations', 'active', 'archived'),
  ('owner_conversations', 'archived', 'active')
ON CONFLICT DO NOTHING;

-- Wave 0068 skipped this FK (0068 pushed before 0071, so
-- owner_conversations did not exist yet). A voice turn may link
-- to the owner conversation it belongs to; NULL when it has none.
ALTER TABLE voice_turns ADD COLUMN IF NOT EXISTS conversation_id UUID REFERENCES owner_conversations (id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS voice_turns_conversation_idx ON voice_turns (conversation_id);
