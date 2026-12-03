import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createAutomationProducer } from './automation.js';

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

describe('createAutomationProducer', () => {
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

  it('enqueues one job per pre-created run on the shared queue', async () => {
    const producer = createAutomationProducer({ host: '127.0.0.1', port: 6379 });

    await producer.enqueue({
      runId: 'run-1',
      scheduleId: 'schedule-1',
      userId: 'user-1',
      correlationId: 'corr-1',
    });

    expect(mocks.queue).toHaveBeenCalledWith('automation', {
      connection: { host: '127.0.0.1', port: 6379 },
    });
    expect(mocks.add).toHaveBeenCalledWith(
      'automation-prompt',
      expect.objectContaining({ runId: 'run-1', correlationId: 'corr-1' }),
      expect.objectContaining({
        attempts: 1,
        jobId: 'automation-run-run-1',
      }),
    );
  });
});
