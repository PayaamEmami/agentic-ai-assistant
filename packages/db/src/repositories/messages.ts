import crypto from 'node:crypto';
import { getPool } from '../client.js';

export interface Message {
  id: string;
  conversationId: string;
  role: string;
  content: unknown[];
  createdAt: Date;
}

export interface MessageRepository {
  findById(id: string): Promise<Message | null>;
  /**
   * Lists conversation messages in chronological order.
   * With `limit`, returns the most recent `limit` messages (not the oldest).
   * Without `limit`, returns the full conversation history.
   */
  listByConversation(conversationId: string, limit?: number, offset?: number): Promise<Message[]>;
  /**
   * Deletes messages strictly after `(createdAt, messageId)` in conversation order.
   * Returns the number of rows removed.
   */
  deleteAfter(conversationId: string, createdAt: Date, messageId: string): Promise<number>;
  create(conversationId: string, role: string, content: unknown[]): Promise<Message>;
  updateToolResultBlock(
    id: string,
    toolExecutionId: string,
    patch: {
      status?: string;
      output?: unknown;
      detail?: string;
    },
  ): Promise<void>;
  replaceAssistantText(id: string, text: string): Promise<void>;
  appendContentBlocks(id: string, blocks: unknown[]): Promise<void>;
  setContent(id: string, content: unknown[]): Promise<void>;
  /**
   * Claims the follow-up turn for an assistant message's tool group. Returns
   * false when a different tool execution already claimed it. The same tool
   * execution can claim again, so a retried continuation job still runs.
   */
  claimContinuation(id: string, toolExecutionId: string): Promise<boolean>;
}

function hasOwn(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

export const messageRepository: MessageRepository = {
  async findById(id: string): Promise<Message | null> {
    const pool = getPool();
    const result = await pool.query<Message>(
      `SELECT id, conversation_id AS "conversationId", role, content, created_at AS "createdAt"
       FROM messages WHERE id = $1`,
      [id],
    );
    return result.rows[0] ?? null;
  },

  async listByConversation(conversationId: string, limit?: number, offset = 0): Promise<Message[]> {
    const pool = getPool();

    // Unbounded: full chronological history (e.g. conversation reload).
    if (limit === undefined) {
      const result = await pool.query<Message>(
        `SELECT id, conversation_id AS "conversationId", role, content, created_at AS "createdAt"
         FROM messages WHERE conversation_id = $1
         ORDER BY created_at ASC, id ASC`,
        [conversationId],
      );
      return result.rows;
    }

    // Bounded: most recent window, returned oldest→newest for prompt/UI use.
    // OFFSET skips from the newest end (after DESC), matching "page back" semantics.
    const result = await pool.query<Message>(
      `SELECT id, "conversationId", role, content, "createdAt"
       FROM (
         SELECT id, conversation_id AS "conversationId", role, content, created_at AS "createdAt"
         FROM messages WHERE conversation_id = $1
         ORDER BY created_at DESC, id DESC
         LIMIT $2 OFFSET $3
       ) recent
       ORDER BY "createdAt" ASC, id ASC`,
      [conversationId, limit, offset],
    );
    return result.rows;
  },

  async deleteAfter(conversationId: string, createdAt: Date, messageId: string): Promise<number> {
    const pool = getPool();
    const result = await pool.query(
      `DELETE FROM messages
       WHERE conversation_id = $1
         AND (created_at, id) > ($2::timestamptz, $3::uuid)`,
      [conversationId, createdAt, messageId],
    );
    return result.rowCount ?? 0;
  },

  async create(conversationId: string, role: string, content: unknown[]): Promise<Message> {
    const pool = getPool();
    const id = crypto.randomUUID();
    const result = await pool.query<Message>(
      `WITH inserted AS (
         INSERT INTO messages (id, conversation_id, role, content)
         VALUES ($1, $2, $3, $4)
         RETURNING id, conversation_id AS "conversationId", role, content, created_at AS "createdAt"
       ),
       touched AS (
         UPDATE conversations
         SET updated_at = NOW()
         WHERE id = $2
         RETURNING id
       )
       SELECT id, "conversationId", role, content, "createdAt"
       FROM inserted`,
      [id, conversationId, role, JSON.stringify(content)],
    );
    return result.rows[0]!;
  },

  async updateToolResultBlock(
    id: string,
    toolExecutionId: string,
    patch: {
      status?: string;
      output?: unknown;
      detail?: string;
    },
  ): Promise<void> {
    const pool = getPool();
    const client = await pool.connect();

    try {
      await client.query('BEGIN');
      const result = await client.query<Message>(
        `SELECT id, conversation_id AS "conversationId", role, content, created_at AS "createdAt"
         FROM messages
         WHERE id = $1
         FOR UPDATE`,
        [id],
      );
      const existing = result.rows[0];
      if (!existing) {
        await client.query('ROLLBACK');
        return;
      }

      const nextContent = existing.content.map((block) => {
        if (
          block &&
          typeof block === 'object' &&
          !Array.isArray(block) &&
          (block as Record<string, unknown>).type === 'tool_result' &&
          (block as Record<string, unknown>).toolExecutionId === toolExecutionId
        ) {
          const nextBlock: Record<string, unknown> = {
            ...(block as Record<string, unknown>),
          };

          if (hasOwn(patch, 'status')) {
            if (typeof patch.status === 'undefined') {
              delete nextBlock['status'];
            } else {
              nextBlock['status'] = patch.status;
            }
          }

          if (hasOwn(patch, 'output')) {
            if (typeof patch.output === 'undefined') {
              delete nextBlock['output'];
            } else {
              nextBlock['output'] = patch.output;
            }
          }

          if (hasOwn(patch, 'detail')) {
            if (typeof patch.detail === 'undefined') {
              delete nextBlock['detail'];
            } else {
              nextBlock['detail'] = patch.detail;
            }
          }

          return nextBlock;
        }

        return block;
      });

      await client.query(
        `UPDATE messages
         SET content = $1
         WHERE id = $2`,
        [JSON.stringify(nextContent), id],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  },

  async replaceAssistantText(id: string, text: string): Promise<void> {
    const pool = getPool();
    const client = await pool.connect();

    try {
      await client.query('BEGIN');
      const result = await client.query<Message>(
        `SELECT id, conversation_id AS "conversationId", role, content, created_at AS "createdAt"
         FROM messages
         WHERE id = $1
         FOR UPDATE`,
        [id],
      );
      const existing = result.rows[0];
      if (!existing) {
        await client.query('ROLLBACK');
        return;
      }

      let replaced = false;
      const nextContent = existing.content.map((block) => {
        if (
          !replaced &&
          block &&
          typeof block === 'object' &&
          !Array.isArray(block) &&
          (block as Record<string, unknown>).type === 'text'
        ) {
          replaced = true;
          return { ...(block as Record<string, unknown>), text };
        }
        return block;
      });

      const finalContent = replaced ? nextContent : [{ type: 'text', text }, ...existing.content];

      await client.query(
        `UPDATE messages
         SET content = $1
         WHERE id = $2`,
        [JSON.stringify(finalContent), id],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  },

  async setContent(id: string, content: unknown[]): Promise<void> {
    const pool = getPool();
    await pool.query(
      `UPDATE messages
       SET content = $1
       WHERE id = $2`,
      [JSON.stringify(content), id],
    );
  },

  async claimContinuation(id: string, toolExecutionId: string): Promise<boolean> {
    const pool = getPool();
    const result = await pool.query(
      `UPDATE messages
       SET continued_by_tool_execution_id = $2
       WHERE id = $1
         AND (continued_by_tool_execution_id IS NULL OR continued_by_tool_execution_id = $2)
       RETURNING id`,
      [id, toolExecutionId],
    );
    return (result.rowCount ?? 0) > 0;
  },

  async appendContentBlocks(id: string, blocks: unknown[]): Promise<void> {
    if (blocks.length === 0) {
      return;
    }

    const pool = getPool();
    const client = await pool.connect();

    try {
      await client.query('BEGIN');
      const result = await client.query<Message>(
        `SELECT id, conversation_id AS "conversationId", role, content, created_at AS "createdAt"
         FROM messages
         WHERE id = $1
         FOR UPDATE`,
        [id],
      );
      const existing = result.rows[0];
      if (!existing) {
        await client.query('ROLLBACK');
        return;
      }

      const nextContent = [...existing.content, ...blocks];

      await client.query(
        `UPDATE messages
         SET content = $1
         WHERE id = $2`,
        [JSON.stringify(nextContent), id],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  },
};
