import type { Job } from 'bullmq';
import type { ToolExecutionJobData } from '@aaa/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeToolExecution, handleToolExecution } from './index.js';

const { mocks } = vi.hoisted(() => ({
  mocks: {
    updateStatus: vi.fn(),
    findToolExecutionById: vi.fn(),
    findConversationById: vi.fn(),
    claimForExecution: vi.fn(),
    finishIfRunning: vi.fn(),
    executeTool: vi.fn(),
    publishToolEvent: vi.fn(),
    updateInlineToolResult: vi.fn(),
    enqueueChatContinuationJob: vi.fn(),
    loggerInfo: vi.fn(),
    loggerWarn: vi.fn(),
  },
}));

vi.mock('@aaa/db', () => ({
  automationRunRepository: {
    findActiveByConversation: vi.fn(),
    touch: vi.fn(),
  },
  conversationRepository: {
    findById: mocks.findConversationById,
  },
  toolExecutionRepository: {
    findById: mocks.findToolExecutionById,
    updateStatus: mocks.updateStatus,
    claimForExecution: mocks.claimForExecution,
    finishIfRunning: mocks.finishIfRunning,
  },
}));

vi.mock('./handlers.js', () => ({
  executeTool: mocks.executeTool,
}));

vi.mock('./events.js', () => ({
  publishToolEvent: mocks.publishToolEvent,
  updateInlineToolResult: mocks.updateInlineToolResult,
}));

vi.mock('../../lib/chat-continuation-queue.js', () => ({
  enqueueChatContinuationJob: mocks.enqueueChatContinuationJob,
}));

vi.mock('../../lib/logger.js', () => ({
  logger: {
    info: mocks.loggerInfo,
    warn: mocks.loggerWarn,
  },
}));

describe('finalizeToolExecution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('marks successful executions complete and enqueues chat continuation', async () => {
    await finalizeToolExecution({
      toolExecutionId: 'tool-1',
      toolName: 'echo',
      conversationId: 'conversation-1',
      correlationId: 'correlation-1',
      messageId: 'message-1',
      originMode: 'chat',
      result: { success: true, result: { echo: 'hello' } },
    });

    expect(mocks.updateStatus).toHaveBeenCalledWith('tool-1', 'completed', { echo: 'hello' });
    expect(mocks.updateInlineToolResult).toHaveBeenCalledWith('message-1', 'tool-1', {
      status: 'completed',
      output: { echo: 'hello' },
      detail: undefined,
    });
    expect(mocks.publishToolEvent).toHaveBeenCalledWith({
      type: 'tool.done',
      conversationId: 'conversation-1',
      toolExecutionId: 'tool-1',
      toolName: 'echo',
      output: { echo: 'hello' },
      status: 'completed',
    });
    expect(mocks.enqueueChatContinuationJob).toHaveBeenCalledWith({
      toolExecutionId: 'tool-1',
      conversationId: 'conversation-1',
      correlationId: 'correlation-1',
    });
  });

  it('marks failed voice executions failed and skips chat continuation', async () => {
    await finalizeToolExecution({
      toolExecutionId: 'tool-1',
      toolName: 'echo',
      conversationId: 'conversation-1',
      correlationId: 'correlation-1',
      messageId: 'message-1',
      originMode: 'voice',
      result: { success: false, result: null, error: 'boom' },
    });

    expect(mocks.updateStatus).toHaveBeenCalledWith('tool-1', 'failed', { error: 'boom' });
    expect(mocks.updateInlineToolResult).toHaveBeenCalledWith('message-1', 'tool-1', {
      status: 'failed',
      output: { error: 'boom' },
      detail: undefined,
    });
    expect(mocks.publishToolEvent).toHaveBeenCalledWith({
      type: 'tool.done',
      conversationId: 'conversation-1',
      toolExecutionId: 'tool-1',
      toolName: 'echo',
      output: { error: 'boom' },
      status: 'failed',
    });
    expect(mocks.enqueueChatContinuationJob).not.toHaveBeenCalled();
    expect(mocks.loggerInfo).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'tool.execution.continuation_skipped',
        reason: 'voice_origin',
      }),
      'Skipping HTTP continuation for voice-origin tool execution',
    );
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'tool.execution.completed',
        outcome: 'failure',
        error: 'boom',
      }),
      'Tool execution failed',
    );
  });
});

describe('handleToolExecution', () => {
  const interruptedOutput = {
    error: 'The tool stopped before it reported a result. It may or may not have taken effect.',
  };

  function execution(overrides: Record<string, unknown> = {}) {
    return {
      id: 'tool-1',
      conversationId: 'conversation-1',
      messageId: 'message-1',
      toolName: 'echo',
      input: { text: 'hello' },
      output: null,
      status: 'pending',
      originMode: 'text',
      approvalId: null,
      startedAt: new Date('2026-01-01T00:00:00.000Z'),
      completedAt: null,
      ...overrides,
    };
  }

  function job(attemptsStarted: number) {
    return {
      id: 'job-1',
      attemptsStarted,
      data: {
        toolExecutionId: 'tool-1',
        toolName: 'echo',
        input: { text: 'hello' },
        conversationId: 'conversation-1',
        correlationId: 'correlation-1',
      },
    } as unknown as Job<ToolExecutionJobData>;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findConversationById.mockResolvedValue({
      id: 'conversation-1',
      userId: 'user-1',
      isAutomation: false,
    });
  });

  it('finishes the announcement on retry when the status was already written', async () => {
    let status = 'pending';
    mocks.findToolExecutionById.mockImplementation(async () => execution({ status }));
    mocks.claimForExecution.mockImplementation(async () => {
      if (status !== 'pending') {
        return null;
      }
      status = 'running';
      return execution({ status });
    });
    mocks.updateStatus.mockImplementation(async (_id: string, next: string) => {
      status = next;
    });
    mocks.executeTool.mockResolvedValue({ success: true, result: { echo: 'hello' } });
    // The first tool.done NOTIFY fails after the completed status is saved.
    mocks.publishToolEvent.mockImplementation(async (event: { type: string }) => {
      if (event.type === 'tool.done') {
        mocks.publishToolEvent.mockResolvedValue(undefined);
        throw new Error('Connection terminated unexpectedly');
      }
    });

    await expect(handleToolExecution(job(1))).rejects.toThrow('Connection terminated');
    expect(mocks.enqueueChatContinuationJob).not.toHaveBeenCalled();

    mocks.findToolExecutionById.mockResolvedValue(
      execution({ status: 'completed', output: { echo: 'hello' } }),
    );
    await handleToolExecution(job(2));

    expect(mocks.executeTool).toHaveBeenCalledTimes(1);
    expect(mocks.publishToolEvent).toHaveBeenLastCalledWith({
      type: 'tool.done',
      conversationId: 'conversation-1',
      toolExecutionId: 'tool-1',
      toolName: 'echo',
      output: { echo: 'hello' },
      status: 'completed',
    });
    expect(mocks.enqueueChatContinuationJob).toHaveBeenCalledWith({
      toolExecutionId: 'tool-1',
      conversationId: 'conversation-1',
      correlationId: 'correlation-1',
    });
  });

  it('fails a row left running by an earlier attempt without running the tool again', async () => {
    mocks.findToolExecutionById.mockResolvedValue(execution({ status: 'running' }));
    mocks.claimForExecution.mockResolvedValue(null);
    mocks.finishIfRunning.mockResolvedValue(
      execution({ status: 'failed', output: interruptedOutput }),
    );

    await handleToolExecution(job(2));

    expect(mocks.executeTool).not.toHaveBeenCalled();
    expect(mocks.finishIfRunning).toHaveBeenCalledWith('tool-1', 'failed', interruptedOutput);
    expect(mocks.updateInlineToolResult).toHaveBeenCalledWith('message-1', 'tool-1', {
      status: 'failed',
      output: interruptedOutput,
      detail: undefined,
    });
    expect(mocks.enqueueChatContinuationJob).toHaveBeenCalledTimes(1);
  });

  it('still skips a claimed row on the first attempt', async () => {
    mocks.findToolExecutionById.mockResolvedValue(execution({ status: 'running' }));
    mocks.claimForExecution.mockResolvedValue(null);

    await handleToolExecution(job(1));

    expect(mocks.finishIfRunning).not.toHaveBeenCalled();
    expect(mocks.publishToolEvent).not.toHaveBeenCalled();
    expect(mocks.enqueueChatContinuationJob).not.toHaveBeenCalled();
    expect(mocks.loggerInfo).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'tool.execution.skipped' }),
      'Skipping tool execution that is already claimed or terminal',
    );
  });
});
