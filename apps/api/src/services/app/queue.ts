import { parseRedisUrl } from '@aaa/config';
import { createAppSyncProducer, type QueueProducer } from '@aaa/queues';
import type { AppSyncJobData } from '@aaa/shared';
import type { AppConfig } from '../../config.js';

let producer: QueueProducer<AppSyncJobData> | null = null;

export type EnqueueAppSyncJob = (job: AppSyncJobData) => Promise<void>;

export function configureAppSyncQueue(config: Pick<AppConfig, 'redisUrl'>): EnqueueAppSyncJob {
  producer = createAppSyncProducer(parseRedisUrl(config.redisUrl));
  return enqueueAppSyncJob;
}

export async function enqueueAppSyncJob(job: AppSyncJobData): Promise<void> {
  if (!producer) {
    throw new Error('App sync queue has not been configured');
  }

  await producer.enqueue(job);
}

export async function closeAppSyncQueue(): Promise<void> {
  if (!producer) {
    return;
  }
  const current = producer;
  producer = null;
  await current.close();
}
