import { parseRedisUrl } from '@aaa/config';
import { createAutomationProducer, type QueueProducer } from '@aaa/queues';
import type { AutomationJobData } from '@aaa/shared';
import type { AppConfig } from '../../config.js';

let producer: QueueProducer<AutomationJobData> | null = null;

export type EnqueueAutomationJob = (job: AutomationJobData) => Promise<void>;

export function configureAutomationQueue(
  config: Pick<AppConfig, 'redisUrl'>,
): EnqueueAutomationJob {
  producer = createAutomationProducer(parseRedisUrl(config.redisUrl));
  return enqueueAutomationJob;
}

export async function enqueueAutomationJob(job: AutomationJobData): Promise<void> {
  if (!producer) {
    throw new Error('Automation queue has not been configured');
  }

  await producer.enqueue(job);
}

export async function closeAutomationQueue(): Promise<void> {
  if (!producer) {
    return;
  }

  const current = producer;
  producer = null;
  await current.close();
}
