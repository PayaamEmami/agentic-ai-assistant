import { QUEUE_JOB_OPTIONS, QUEUE_NAMES } from '@aaa/config';
import type { AppSyncJobData } from '@aaa/shared';
import type { ConnectionOptions } from 'bullmq';
import { createQueueProducer, type QueueProducer } from './producer.js';

export function createAppSyncProducer(
  connection: ConnectionOptions,
): QueueProducer<AppSyncJobData> {
  return createQueueProducer<AppSyncJobData>({
    queueName: QUEUE_NAMES.appSync,
    jobName: 'sync-app',
    component: 'app-sync-queue',
    spanName: 'queue.app_sync.enqueue',
    connection,
    jobOptions: QUEUE_JOB_OPTIONS[QUEUE_NAMES.appSync],
    fallbackCorrelationId: (job) => `app-${job.appCapabilityConfigId}`,
    // One sync per app config at a time. A jobId would also block every later
    // sync for as long as BullMQ keeps the finished job.
    deduplicationId: (job) => `app-sync-${job.appCapabilityConfigId}`,
    spanAttributes: (job) => ({
      'aaa.app_capability_config.id': job.appCapabilityConfigId,
    }),
    log: {
      event: 'app.sync.enqueued',
      message: 'App sync job enqueued',
      context: (job) => ({
        appCapabilityConfigId: job.appCapabilityConfigId,
      }),
      fields: (job) => ({
        appKind: job.appKind,
        appCapability: job.capability,
      }),
    },
  });
}
