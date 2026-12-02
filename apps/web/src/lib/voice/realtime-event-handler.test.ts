import { describe, expect, it, vi } from 'vitest';
import { createRealtimeEventHandler, type RealtimeEventController } from './realtime-event-handler';

function controller(overrides: Partial<RealtimeEventController> = {}): RealtimeEventController {
  return {
    setConnectionLabel: vi.fn(),
    setPhase: vi.fn(),
    setUserCaption: vi.fn(),
    markSessionReady: vi.fn(),
    canInterruptAssistant: vi.fn(() => false),
    clearInterruptedResponse: vi.fn(),
    appendUserTranscript: vi.fn(),
    finalizeUserTranscript: vi.fn(async () => undefined),
    updateAssistantCaption: vi.fn(),
    maybePersistTurn: vi.fn(async () => undefined),
    handleFunctionCallArgumentsDone: vi.fn(async () => undefined),
    handleResponseDone: vi.fn(async () => undefined),
    reportRealtimeError: vi.fn(),
    ...overrides,
  };
}

describe('createRealtimeEventHandler', () => {
  it('waits for session.created before marking the session ready', async () => {
    const target = controller();
    const handle = createRealtimeEventHandler(target);

    await handle({ type: 'session.updated' });
    expect(target.markSessionReady).not.toHaveBeenCalled();
    expect(target.setPhase).not.toHaveBeenCalled();

    await handle({ type: 'session.created' });
    expect(target.markSessionReady).toHaveBeenCalledTimes(1);
  });

  it('clears local response state on barge-in without sending its own cancel', async () => {
    const target = controller({ canInterruptAssistant: vi.fn(() => true) });
    const handle = createRealtimeEventHandler(target);

    await handle({ type: 'input_audio_buffer.speech_started' });

    expect(target.clearInterruptedResponse).toHaveBeenCalledTimes(1);
    expect(target.setPhase).toHaveBeenCalledWith('listening');
  });

  it('streams user transcript deltas and finalizes them by item id', async () => {
    const target = controller();
    const handle = createRealtimeEventHandler(target);

    await handle({
      type: 'conversation.item.input_audio_transcription.delta',
      item_id: 'item-1',
      delta: 'Hello',
    });
    await handle({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'item-1',
      transcript: ' Hello there ',
    });

    expect(target.appendUserTranscript).toHaveBeenCalledWith('item-1', 'Hello');
    expect(target.finalizeUserTranscript).toHaveBeenCalledWith('item-1', 'Hello there');
  });
});
