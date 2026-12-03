import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatProvider } from '@aaa/ai';
import type { AppConfig } from '../../config.js';
import type { ChatEventPublisher } from './event-publisher.js';
import type { RetrievalBridge } from '../retrieval/bridge.js';
import type { PersonalizationService } from '../personalization/service.js';
import { ChatRunRegistry } from './run-registry.js';

const mocks = vi.hoisted(() => ({
  findConversationById: vi.fn(),
  listByConversation: vi.fn(),
  claimContinuation: vi.fn(),
  findToolExecutionById: vi.fn(),
  listByMessage: vi.fn(),
  generateAssistantTurn: vi.fn(),
}));

vi.mock('@aaa/db', () => ({
  getPool: vi.fn(),
  conversationRepository: {
    findById: mocks.findConversationById,
  },
  messageRepository: {
    listByConversation: mocks.listByConversation,
    claimContinuation: mocks.claimContinuation,
  },
  toolExecutionRepository: {
    findById: mocks.findToolExecutionById,
    listByMessage: mocks.listByMessage,
  },
  approvalRepository: {},
}));

vi.mock('./turn-runner.js', () => ({
  CHAT_HISTORY_LIMIT: 20,
  createAssistantPlaceholder: vi.fn(),
  generateAssistantTurn: mocks.generateAssistantTurn,
}));

import { ChatService } from './service.js';

const conversationId = 'conversation-1';
const assistantMessageId = 'assistant-1';
// The first id sorts first, which made it the fixed leader before.
const firstId = '11111111-1111-4111-8111-111111111111';
const secondId = '99999999-9999-4999-8999-999999999999';

function createService() {
  return new ChatService({
    config: {} as AppConfig,
    retrievalBridge: {} as RetrievalBridge,
    modelProvider: {} as ChatProvider,
    personalizationService: {} as PersonalizationService,
    runRegistry: new ChatRunRegistry(),
    eventPublisher: { error: vi.fn() } as unknown as ChatEventPublisher,
    enqueueToolExecutionJob: vi.fn(),
  });
}

describe('ChatService.continueAfterToolExecution', () => {
  let statuses: Record<string, string>;
  let claimedBy: string | null;

  beforeEach(() => {
    vi.clearAllMocks();
    statuses = { [firstId]: 'running', [secondId]: 'running' };
    claimedBy = null;

    const execution = (id: string) => ({
      id,
      conversationId,
      messageId: assistantMessageId,
      status: statuses[id],
    });
    mocks.findToolExecutionById.mockImplementation(async (id: string) => execution(id));
    mocks.listByMessage.mockImplementation(async () => [execution(firstId), execution(secondId)]);
    mocks.findConversationById.mockResolvedValue({ id: conversationId, userId: 'user-1' });
    mocks.listByConversation.mockResolvedValue([
      { id: 'user-1-message', role: 'user', content: [{ type: 'text', text: 'Check both' }] },
      { id: assistantMessageId, role: 'assistant', content: [] },
    ]);
    // Mirrors the conditional UPDATE in messageRepository.claimContinuation.
    mocks.claimContinuation.mockImplementation(async (_id: string, toolExecutionId: string) => {
      if (claimedBy !== null && claimedBy !== toolExecutionId) {
        return false;
      }
      claimedBy = toolExecutionId;
      return true;
    });
    mocks.generateAssistantTurn.mockResolvedValue({
      conversationId,
      messageId: 'assistant-2',
    });
  });

  it('continues once when the first-sorted tool finishes before its sibling', async () => {
    const service = createService();

    statuses[firstId] = 'completed';
    await expect(service.continueAfterToolExecution(firstId)).resolves.toEqual({
      continued: false,
      reason: 'tool_group_still_in_progress',
    });

    statuses[secondId] = 'completed';
    await expect(service.continueAfterToolExecution(secondId)).resolves.toMatchObject({
      continued: true,
    });

    expect(mocks.claimContinuation).toHaveBeenCalledTimes(1);
    expect(mocks.claimContinuation).toHaveBeenCalledWith(assistantMessageId, secondId);
    expect(mocks.generateAssistantTurn).toHaveBeenCalledTimes(1);
  });

  it('starts one turn when both continuations see the finished group', async () => {
    const service = createService();
    statuses[firstId] = 'completed';
    statuses[secondId] = 'failed';

    const results = await Promise.all([
      service.continueAfterToolExecution(secondId),
      service.continueAfterToolExecution(firstId),
    ]);

    expect(results.filter((result) => result.continued)).toHaveLength(1);
    expect(results).toContainEqual({ continued: false, reason: 'continuation_already_claimed' });
    expect(mocks.generateAssistantTurn).toHaveBeenCalledTimes(1);
  });

  it('lets a retried continuation job reclaim its own message', async () => {
    const service = createService();
    statuses[firstId] = 'completed';
    statuses[secondId] = 'completed';
    mocks.generateAssistantTurn.mockRejectedValueOnce(new Error('model unavailable'));

    await expect(service.continueAfterToolExecution(secondId)).rejects.toThrow(
      'model unavailable',
    );
    await expect(service.continueAfterToolExecution(secondId)).resolves.toMatchObject({
      continued: true,
    });
    await expect(service.continueAfterToolExecution(firstId)).resolves.toEqual({
      continued: false,
      reason: 'continuation_already_claimed',
    });
    expect(mocks.generateAssistantTurn).toHaveBeenCalledTimes(2);
  });
});
