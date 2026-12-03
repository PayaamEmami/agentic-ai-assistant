-- Tool calls from one assistant message finish in any order, and each one
-- enqueues a continuation. The first continuation to see the whole group
-- finished claims the message here, so exactly one follow-up turn starts.
-- A retry of that same continuation job can claim it again.

ALTER TABLE messages
  ADD COLUMN continued_by_tool_execution_id UUID;
