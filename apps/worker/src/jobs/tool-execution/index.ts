import type { Job } from 'bullmq';
import { automationRunRepository, conversationRepository, toolExecutionRepository } from '@aaa/db';
import type { ToolDoneEvent, ToolExecutionJobData, ToolStartEvent } from '@aaa/shared';
import { logger } from '../../lib/logger.js';
import { enqueueChatContinuationJob } from '../../lib/chat-continuation-queue.js';
import { publishToolEvent, updateInlineToolResult } from './events.js';
import { executeTool } from './handlers.js';
import { isDeferredToolResult, type ToolExecutionResult } from './types.js';

type SettledToolExecutionResult = Exclude<ToolExecutionResult, { deferred: true }>;

type ToolExecutionRecord = NonNullable<Awaited<ReturnType<typeof toolExecutionRepository.findById>>>;

interface FinalizeToolExecutionInput {
  toolExecutionId: string;
  toolName: string;
  conversationId: string;
  correlationId: string;
  messageId: string | null;
  originMode: ToolExecutionRecord['originMode'];
  result: SettledToolExecutionResult;
}

const INTERRUPTED_OUTPUT = {
  error: 'The tool stopped before it reported a result. It may or may not have taken effect.',
};

export async function finalizeToolExecution({
  toolExecutionId,
  toolName,
  conversationId,
  correlationId,
  messageId,
  originMode,
  result,
}: FinalizeToolExecutionInput): Promise<void> {
  const status = result.success ? 'completed' : 'failed';
  const output = result.success ? result.result : { error: result.error ?? 'Tool execution failed' };

  await toolExecutionRepository.updateStatus(toolExecutionId, status, output);
  await announceToolResult({
    toolExecutionId,
    toolName,
    conversationId,
    correlationId,
    messageId,
    originMode,
    status,
    output,
  });

  if (result.success) {
    logger.info(
      {
        event: 'tool.execution.completed',
        outcome: 'success',
        toolExecutionId,
        toolName,
        conversationId,
        correlationId,
      },
      'Tool execution completed',
    );
    return;
  }

  logger.warn(
    {
      event: 'tool.execution.completed',
      outcome: 'failure',
      toolExecutionId,
      toolName,
      conversationId,
      correlationId,
      error: result.error,
    },
    'Tool execution failed',
  );
}

/**
 * Everything after the status write. Safe to repeat: the inline block is
 * overwritten, and the continuation job id is fixed per tool execution.
 */
async function announceToolResult({
  toolExecutionId,
  toolName,
  conversationId,
  correlationId,
  messageId,
  originMode,
  status,
  output,
}: Omit<FinalizeToolExecutionInput, 'result'> & {
  status: 'completed' | 'failed';
  output: unknown;
}): Promise<void> {
  await updateInlineToolResult(messageId, toolExecutionId, {
    status,
    output,
    detail: undefined,
  });

  const doneEvent: ToolDoneEvent = {
    type: 'tool.done',
    conversationId,
    toolExecutionId,
    toolName,
    output,
    status,
  };
  await publishToolEvent(doneEvent);

  if (originMode !== 'voice') {
    await enqueueChatContinuationJob({
      toolExecutionId,
      conversationId,
      correlationId,
    });
  } else {
    logger.info(
      {
        event: 'tool.execution.continuation_skipped',
        outcome: 'success',
        toolExecutionId,
        toolName,
        conversationId,
        correlationId,
        reason: 'voice_origin',
      },
      'Skipping HTTP continuation for voice-origin tool execution',
    );
  }
}

/**
 * An earlier attempt of this job claimed the row and then threw or stalled, so
 * the claim cannot succeed again. Finish what that attempt left undone instead
 * of skipping, or the chat never continues.
 */
async function resumeInterruptedExecution(
  job: Job<ToolExecutionJobData>,
  execution: ToolExecutionRecord,
): Promise<boolean> {
  const { toolExecutionId, toolName, conversationId, correlationId } = job.data;
  let settled: ToolExecutionRecord | null = execution;

  if (execution.status === 'running') {
    // The tool may have run, so do not run it again. Report it as interrupted.
    settled = await toolExecutionRepository.finishIfRunning(
      toolExecutionId,
      'failed',
      INTERRUPTED_OUTPUT,
    );
    settled ??= await toolExecutionRepository.findById(toolExecutionId);
  }

  if (!settled || (settled.status !== 'completed' && settled.status !== 'failed')) {
    return false;
  }

  logger.warn(
    {
      event: 'tool.execution.resumed',
      outcome: 'failure',
      toolExecutionId,
      toolName,
      conversationId,
      correlationId,
      previousStatus: execution.status,
      status: settled.status,
      attemptsStarted: job.attemptsStarted,
    },
    'Finishing a tool execution left over from an interrupted attempt',
  );

  await announceToolResult({
    toolExecutionId,
    toolName,
    conversationId,
    correlationId,
    messageId: settled.messageId,
    originMode: settled.originMode,
    status: settled.status,
    output: settled.output,
  });
  return true;
}

export async function handleToolExecution(job: Job<ToolExecutionJobData>): Promise<void> {
  const { toolExecutionId, toolName, conversationId, correlationId } = job.data;
  logger.info(
    {
      event: 'tool.execution.started',
      outcome: 'start',
      toolExecutionId,
      toolName,
      conversationId,
      jobId: job.id,
      correlationId,
    },
    'Processing tool execution job',
  );

  const execution = await toolExecutionRepository.findById(toolExecutionId);
  if (!execution) {
    logger.warn(
      {
        event: 'tool.execution.skipped',
        outcome: 'failure',
        toolExecutionId,
        conversationId,
        correlationId,
      },
      'Tool execution row not found',
    );
    return;
  }

  const conversation = await conversationRepository.findById(conversationId);
  if (!conversation) {
    throw new Error(`Conversation not found for tool execution: ${conversationId}`);
  }

  if (conversation.isAutomation) {
    const activeRun = await automationRunRepository.findActiveByConversation(conversation.id);
    if (activeRun) {
      await automationRunRepository.touch(activeRun.id);
    }
  }

  const claimed = await toolExecutionRepository.claimForExecution(toolExecutionId);
  if (!claimed) {
    // attemptsStarted counts this pickup too, so above 1 means a retry or a
    // restart after a stall.
    if (job.attemptsStarted > 1 && (await resumeInterruptedExecution(job, execution))) {
      return;
    }
    logger.info(
      {
        event: 'tool.execution.skipped',
        outcome: 'success',
        toolExecutionId,
        toolName,
        conversationId,
        correlationId,
        status: execution.status,
      },
      'Skipping tool execution that is already claimed or terminal',
    );
    return;
  }

  await updateInlineToolResult(execution.messageId, toolExecutionId, {
    status: 'running',
    detail: undefined,
    output: undefined,
  });

  const startEvent: ToolStartEvent = {
    type: 'tool.start',
    conversationId,
    toolExecutionId,
    toolName,
    input: execution.input,
  };
  await publishToolEvent(startEvent);

  const result = await executeTool(
    conversation.userId,
    conversationId,
    toolExecutionId,
    toolName,
    job.data.input,
    execution.messageId,
    correlationId,
  );

  if (isDeferredToolResult(result)) {
    logger.info(
      {
        event: 'tool.execution.deferred',
        outcome: 'success',
        toolExecutionId,
        toolName,
        conversationId,
        correlationId,
      },
      'Tool execution stays running until the coding agent finishes',
    );
    return;
  }

  await finalizeToolExecution({
    toolExecutionId,
    toolName,
    conversationId,
    correlationId,
    messageId: execution.messageId,
    originMode: execution.originMode,
    result,
  });
}
