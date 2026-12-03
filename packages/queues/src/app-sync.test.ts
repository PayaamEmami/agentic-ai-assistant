import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createAppSyncProducer } from './app-sync.js';

const mocks = vi.hoisted(() => ({
  add: vi.fn(),
  close: vi.fn(),
  queue: vi.fn(),
  getLogContext: vi.fn(),
  getLogger: vi.fn(),
  loggerInfo: vi.fn(),
  withSpan: vi.fn(),
}));

vi.mock('bullmq', () => ({
  Queue: mocks.queue,
}));

vi.mock('@aaa/observability', () => ({
  getLogContext: mocks.getLogContext,
  getLogger: mocks.getLogger,
  withSpan: mocks.withSpan,
}));

describe('createAppSyncProducer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.queue.mockImplementation(function Queue() {
      return {
        add: mocks.add,
        close: mocks.close,
      };
    });
    mocks.getLogContext.mockReturnValue({});
    mocks.getLogger.mockReturnValue({ info: mocks.loggerInfo });
    mocks.withSpan.mockImplementation((_name, _attributes, handler) => handler());
  });

  it('deduplicates sync jobs per app capability config on the shared queue', async () => {
    const producer = createAppSyncProducer({ host: '127.0.0.1', port: 6379 });

    await producer.enqueue({
      appCapabilityConfigId: 'app-1',
      userId: 'user-1',
      appKind: 'github',
      capability: 'knowledge',
      correlationId: 'corr-1',
    });

    expect(mocks.queue).toHaveBeenCalledWith('app-sync', {
      connection: { host: '127.0.0.1', port: 6379 },
    });
    expect(mocks.add).toHaveBeenCalledWith(
      'sync-app',
      expect.objectContaining({ appCapabilityConfigId: 'app-1', correlationId: 'corr-1' }),
      expect.objectContaining({
        attempts: 5,
        deduplication: { id: 'app-sync-app-1' },
      }),
    );
    expect(mocks.add.mock.calls[0]?.[2]).not.toHaveProperty('jobId');
  });
});
