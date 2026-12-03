import { QUEUE_JOB_OPTIONS, QUEUE_NAMES } from '@aaa/config';
import type { AutomationJobData } from '@aaa/shared';
import type { ConnectionOptions } from 'bullmq';
import { createQueueProducer, type QueueProducer } from './producer.js';

export function createAutomationProducer(
  connection: ConnectionOptions,
): QueueProducer<AutomationJobData> {
  return createQueueProducer<AutomationJobData>({
    queueName: QUEUE_NAMES.automation,
    jobName: 'automation-prompt',
    component: 'automation-queue',
    spanName: 'queue.automation.enqueue',
    connection,
    jobOptions: QUEUE_JOB_OPTIONS[QUEUE_NAMES.automation],
    fallbackCorrelationId: (job) => `automation-${job.runId}`,
    // The run row is created before enqueueing, so its id also deduplicates
    // the job if a scheduler tick is retried.
    jobId: (job) => `automation-run-${job.runId}`,
    spanAttributes: (job) => ({
      'aaa.automation.run_id': job.runId,
      'aaa.automation.schedule_id': job.scheduleId,
    }),
    log: {
      event: 'automation.run.enqueued',
      message: 'Automation run enqueued',
      context: (job) => ({
        automationRunId: job.runId,
      }),
      fields: (job) => ({
        scheduleId: job.scheduleId,
      }),
    },
  });
}
