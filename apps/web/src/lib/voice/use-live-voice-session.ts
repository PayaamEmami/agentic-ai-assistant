'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, api, requestErrorMessage } from '../api-client';
import type { ToolEventListener, ToolEventPayload } from '../tool-events';
import { reportClientError } from '../client-logging';
import {
  chooseAssistantCaptionSource,
  type AssistantCaptionSource,
} from './assistant-caption';
import type { SessionInit, VoicePendingToolCall, VoicePhase } from './types';
import { getBrowserVoiceSupport } from './browser-support';
import { createRealtimeEventHandler } from './realtime-event-handler';
import { useVoiceMeter } from './use-voice-meter';
import { connectWebRtcVoiceSession } from './webrtc-connection';
import { VoiceToolRegistry } from './tool-registry';

const CONNECT_TIMEOUT_MS = 15_000;

// The user's words are shown before the turn is saved, so the bubble uses a
// local id per transcription item. The next conversation sync replaces it.
function liveUserMessageId(itemId: string): string {
  return `local-voice-user-${itemId}`;
}

interface UseLiveVoiceSessionOptions {
  startSession: () => Promise<SessionInit>;
  upsertVoiceMessage: (
    conversationId: string,
    messageId: string,
    role: 'user' | 'assistant',
    text: string,
  ) => void;
  syncConversation: (conversationId: string) => Promise<void>;
  subscribeToolEvents?: (listener: ToolEventListener) => () => void;
}

export function useLiveVoiceSession({
  startSession,
  upsertVoiceMessage,
  syncConversation,
  subscribeToolEvents,
}: UseLiveVoiceSessionOptions) {
  const [phase, setPhase] = useState<VoicePhase>('idle');
  const [connectionLabel, setConnectionLabel] = useState('Voice mode is off.');
  const [userCaption, setUserCaption] = useState('');
  const [assistantCaption, setAssistantCaption] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pendingToolCalls, setPendingToolCalls] = useState<VoicePendingToolCall[]>([]);
  const { voiceLevels, voiceVolume, startVoiceMeter, stopVoiceMeter } = useVoiceMeter();

  const peerConnectionRef = useRef<RTCPeerConnection | null>(null);
  const dataChannelRef = useRef<RTCDataChannel | null>(null);
  const microphoneStreamRef = useRef<MediaStream | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  const conversationIdRef = useRef<string | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const activeAssistantMessageIdRef = useRef<string | null>(null);
  const pendingUserTranscriptRef = useRef('');
  const pendingAssistantTranscriptRef = useRef('');
  const responseDoneRef = useRef(false);
  const isPersistingTurnRef = useRef(false);
  const phaseRef = useRef<VoicePhase>('idle');
  const assistantMessageAddedRef = useRef(false);
  const assistantCaptionSourceRef = useRef<AssistantCaptionSource | null>(null);
  const activeVoiceTurnIdRef = useRef<string | null>(null);
  const pendingTurnStartPromiseRef = useRef<Promise<string | null> | null>(null);
  const toolRegistryRef = useRef(new VoiceToolRegistry());
  const liveUserTextRef = useRef(new Map<string, string>());
  const connectTimeoutRef = useRef<number | null>(null);

  const setVoicePhase = (nextPhase: VoicePhase) => {
    phaseRef.current = nextPhase;
    setPhase(nextPhase);
  };

  const resetPendingTurn = () => {
    pendingUserTranscriptRef.current = '';
    pendingAssistantTranscriptRef.current = '';
    responseDoneRef.current = false;
    assistantMessageAddedRef.current = false;
    assistantCaptionSourceRef.current = null;
    activeVoiceTurnIdRef.current = null;
    activeAssistantMessageIdRef.current = null;
    pendingTurnStartPromiseRef.current = null;
  };

  const resetToolCalls = () => {
    toolRegistryRef.current.clear();
    setPendingToolCalls([]);
  };

  const syncPendingToolCallsState = () => {
    setPendingToolCalls(toolRegistryRef.current.values());
  };

  const registerToolCall = (call: VoicePendingToolCall) => {
    toolRegistryRef.current.register(call);
    syncPendingToolCallsState();
  };

  const updateToolCallStatus = (
    toolExecutionId: string,
    status: VoicePendingToolCall['status'],
  ) => {
    if (toolRegistryRef.current.updateStatus(toolExecutionId, status)) {
      syncPendingToolCallsState();
    }
  };

  const removeToolCallByExecutionId = (toolExecutionId: string): VoicePendingToolCall | null => {
    const removed = toolRegistryRef.current.removeByExecutionId(toolExecutionId);
    if (removed) {
      syncPendingToolCallsState();
    }
    return removed;
  };

  const withRetry = async <T>(label: string, fn: () => Promise<T>, maxAttempts = 3): Promise<T> => {
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        return await fn();
      } catch (retryError) {
        lastError = retryError;
        if (attempt === maxAttempts) {
          break;
        }
        const delay = 200 * 2 ** (attempt - 1);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }

    void reportClientError({
      event: 'client.voice.persist_retry_exhausted',
      component: 'use-live-voice-session',
      message: `Voice turn ${label} failed after ${maxAttempts} attempts`,
      error: lastError,
      conversationId: conversationIdRef.current ?? undefined,
      voiceSessionId: sessionIdRef.current ?? undefined,
    });
    throw lastError instanceof Error
      ? lastError
      : new Error(typeof lastError === 'string' ? lastError : 'Voice request failed');
  };

  const addAssistantMessageToChat = (text: string) => {
    const conversationId = conversationIdRef.current;
    const messageId = activeAssistantMessageIdRef.current;
    if (!conversationId || !messageId) {
      return;
    }

    upsertVoiceMessage(conversationId, messageId, 'assistant', text);
  };

  const showUserTranscript = (itemId: string, text: string) => {
    const conversationId = conversationIdRef.current;
    if (!conversationId) {
      return;
    }

    upsertVoiceMessage(conversationId, liveUserMessageId(itemId), 'user', text);
  };

  const appendUserTranscript = (itemId: string, delta: string) => {
    const text = (liveUserTextRef.current.get(itemId) ?? '') + delta;
    liveUserTextRef.current.set(itemId, text);
    setUserCaption(text);
    showUserTranscript(itemId, text);
  };

  const ensureTurnStarted = async (userTranscript: string): Promise<string | null> => {
    if (activeVoiceTurnIdRef.current) {
      return activeVoiceTurnIdRef.current;
    }

    if (pendingTurnStartPromiseRef.current) {
      return pendingTurnStartPromiseRef.current;
    }

    const conversationId = conversationIdRef.current ?? undefined;
    const startPromise = (async () => {
      try {
        const result = await withRetry('start', () =>
          api.voice.startTurn(conversationId, userTranscript),
        );
        activeVoiceTurnIdRef.current = result.voiceTurnId;
        activeAssistantMessageIdRef.current = result.assistantMessageId;
        conversationIdRef.current = result.conversationId;
        // The response starts before the turn is saved, so speech may already be in.
        if (pendingAssistantTranscriptRef.current) {
          addAssistantMessageToChat(pendingAssistantTranscriptRef.current);
        }
        return result.voiceTurnId;
      } catch (startError) {
        const message = requestErrorMessage(startError, 'Failed to start the live voice turn.');
        if (message) {
          setError(message);
        }
        return null;
      } finally {
        pendingTurnStartPromiseRef.current = null;
      }
    })();

    pendingTurnStartPromiseRef.current = startPromise;
    return startPromise;
  };

  const finalizeUserTranscript = async (itemId: string, transcript: string) => {
    const trimmed = transcript.trim();
    liveUserTextRef.current.delete(itemId);
    if (!trimmed) {
      return;
    }

    pendingUserTranscriptRef.current = trimmed;
    setUserCaption(trimmed);
    showUserTranscript(itemId, trimmed);

    // Answer first. The session already holds the conversation, so saving the
    // turn does not need to finish before the response starts.
    sendRealtimeEvent({ type: 'response.create' });
    await ensureTurnStarted(trimmed);
  };

  const selectAssistantCaptionSource = (source: AssistantCaptionSource) => {
    const decision = chooseAssistantCaptionSource(assistantCaptionSourceRef.current, source);
    assistantCaptionSourceRef.current = decision.source;

    if (decision.resetTranscript) {
      pendingAssistantTranscriptRef.current = '';
      setAssistantCaption('');
    }

    return decision.accepted;
  };

  const updateAssistantCaption = (
    source: AssistantCaptionSource,
    value: string,
    mode: 'append' | 'replace',
  ) => {
    const normalized = value.trim();
    if (!normalized && mode === 'replace') {
      return;
    }

    if (!selectAssistantCaptionSource(source)) {
      return;
    }

    setVoicePhase('speaking');
    setConnectionLabel('Assistant is speaking...');
    if (mode === 'append') {
      pendingAssistantTranscriptRef.current += value;
      setAssistantCaption((previous) => previous + value);
      addAssistantMessageToChat(pendingAssistantTranscriptRef.current);
      return;
    }

    pendingAssistantTranscriptRef.current = normalized;
    setAssistantCaption(normalized);
    addAssistantMessageToChat(normalized);
  };

  const maybePersistTurn = async () => {
    if (isPersistingTurnRef.current) {
      return;
    }

    if (toolRegistryRef.current.hasPendingCalls()) {
      return;
    }

    const conversationId = conversationIdRef.current;
    const userTranscript = pendingUserTranscriptRef.current.trim();
    const assistantTranscript = pendingAssistantTranscriptRef.current.trim();

    if (!conversationId || !userTranscript || !assistantTranscript || !responseDoneRef.current) {
      return;
    }

    isPersistingTurnRef.current = true;
    try {
      const voiceTurnId = await ensureTurnStarted(userTranscript);
      if (!voiceTurnId) {
        return;
      }

      await withRetry('assistant-text', () =>
        api.voice.updateAssistantText(voiceTurnId, assistantTranscript),
      );
      await withRetry('complete', () => api.voice.completeTurn(voiceTurnId, assistantTranscript));
      await syncConversation(conversationId);
      setUserCaption('');
      setAssistantCaption('');
      resetPendingTurn();
    } catch (persistError) {
      void reportClientError({
        event: 'client.voice.persist_failed',
        component: 'use-live-voice-session',
        message: 'Failed to save the live voice turn',
        error: persistError,
        conversationId,
        voiceSessionId: sessionIdRef.current ?? undefined,
      });
      const message = requestErrorMessage(persistError, 'Failed to save the live voice turn.');
      if (message) {
        setError(message);
      }
    } finally {
      isPersistingTurnRef.current = false;
    }
  };

  const sendRealtimeEvent = useCallback((event: Record<string, unknown>) => {
    const channel = dataChannelRef.current;
    if (!channel || channel.readyState !== 'open') {
      return;
    }

    channel.send(JSON.stringify(event));
  }, []);

  const forwardToolResultToRealtime = (callId: string, output: unknown) => {
    sendRealtimeEvent({
      type: 'conversation.item.create',
      item: {
        type: 'function_call_output',
        call_id: callId,
        output: typeof output === 'string' ? output : JSON.stringify(output ?? null),
      },
    });
    sendRealtimeEvent({ type: 'response.create' });
  };

  const handleFunctionCallArgumentsDone = async (event: {
    call_id?: unknown;
    name?: unknown;
    arguments?: unknown;
  }) => {
    const conversationId = conversationIdRef.current;
    if (!conversationId) {
      return;
    }

    const callId = typeof event.call_id === 'string' ? event.call_id : '';
    const toolName = typeof event.name === 'string' ? event.name : '';
    const argumentsJson = typeof event.arguments === 'string' ? event.arguments : '';

    if (!callId || !toolName) {
      return;
    }

    const voiceTurnId = await ensureTurnStarted(
      pendingUserTranscriptRef.current.trim() || '(voice tool call)',
    );
    if (!voiceTurnId) {
      forwardToolResultToRealtime(callId, {
        error: 'Voice turn has not been initialized; cannot execute tool.',
      });
      return;
    }

    try {
      const result = await api.voice.tools.submitCall({
        conversationId,
        voiceTurnId,
        callId,
        toolName,
        argumentsJson,
      });

      if (result.status === 'completed') {
        forwardToolResultToRealtime(callId, result.output ?? '');
        return;
      }

      const status: VoicePendingToolCall['status'] =
        result.status === 'requires_approval' ? 'requires_approval' : 'running';
      registerToolCall({
        callId,
        toolExecutionId: result.toolExecutionId,
        toolName,
        status,
      });

      if (status === 'requires_approval') {
        setConnectionLabel('Waiting for approval...');
        setVoicePhase('thinking');
      } else {
        setConnectionLabel('Running tool...');
        setVoicePhase('thinking');
      }
    } catch (submitError) {
      void reportClientError({
        event: 'client.voice.tool_submit_failed',
        component: 'use-live-voice-session',
        message: 'Failed to submit voice tool call',
        error: submitError,
        conversationId,
        voiceSessionId: sessionIdRef.current ?? undefined,
        context: { toolName, callId },
      });
      const message = requestErrorMessage(submitError, 'Voice tool submission failed.');
      if (message) {
        forwardToolResultToRealtime(callId, {
          error: message,
        });
      }
    }
  };

  const handleToolEventFromServer = useCallback((payload: ToolEventPayload) => {
    if (!payload.toolExecutionId) {
      return;
    }

    if (payload.type === 'tool.done') {
      const removed = removeToolCallByExecutionId(payload.toolExecutionId);
      if (!removed) {
        return;
      }
      const output =
        payload.status === 'failed'
          ? { error: payload.output ?? 'Tool execution failed.' }
          : (payload.output ?? null);
      forwardToolResultToRealtime(removed.callId, output);
      return;
    }

    if (payload.type === 'approval.resolved') {
      if (payload.status === 'approved') {
        updateToolCallStatus(payload.toolExecutionId, 'running');
        return;
      }
      if (payload.status === 'rejected') {
        const removed = removeToolCallByExecutionId(payload.toolExecutionId);
        if (!removed) {
          return;
        }
        forwardToolResultToRealtime(removed.callId, {
          error: 'User rejected this tool call.',
        });
      }
    }
  }, []);

  const canInterruptAssistant = useCallback(
    () => phaseRef.current === 'thinking' || phaseRef.current === 'speaking',
    [],
  );

  const broadcastInterruptToServer = useCallback(() => {
    const sessionId = sessionIdRef.current;
    const conversationId = conversationIdRef.current;
    if (!sessionId || !conversationId) {
      return;
    }

    const voiceTurnId = activeVoiceTurnIdRef.current ?? undefined;
    api.voice.interrupt(sessionId, { conversationId, voiceTurnId }).catch((interruptError) => {
      void reportClientError({
        event: 'client.voice.interrupt_broadcast_failed',
        component: 'use-live-voice-session',
        message: 'Failed to broadcast voice session interrupt',
        error: interruptError,
        conversationId,
        voiceSessionId: sessionId,
      });
    });
  }, []);

  const clearInterruptedResponse = useCallback(() => {
    pendingAssistantTranscriptRef.current = '';
    responseDoneRef.current = false;
    setAssistantCaption('');
    broadcastInterruptToServer();
  }, [broadcastInterruptToServer]);

  const interruptAssistant = useCallback(() => {
    if (!canInterruptAssistant()) {
      return;
    }

    sendRealtimeEvent({ type: 'response.cancel' });
    sendRealtimeEvent({ type: 'output_audio_buffer.clear' });
    clearInterruptedResponse();
  }, [canInterruptAssistant, clearInterruptedResponse, sendRealtimeEvent]);

  const clearConnectTimeout = useCallback(() => {
    if (connectTimeoutRef.current !== null) {
      window.clearTimeout(connectTimeoutRef.current);
      connectTimeoutRef.current = null;
    }
  }, []);

  const releaseConnection = useCallback(() => {
    dataChannelRef.current?.close();
    dataChannelRef.current = null;

    peerConnectionRef.current?.getSenders().forEach((sender) => {
      sender.track?.stop();
    });
    peerConnectionRef.current?.close();
    peerConnectionRef.current = null;

    microphoneStreamRef.current?.getTracks().forEach((track) => track.stop());
    microphoneStreamRef.current = null;
    stopVoiceMeter();

    if (remoteAudioRef.current) {
      remoteAudioRef.current.pause();
      remoteAudioRef.current.srcObject = null;
      remoteAudioRef.current = null;
    }
  }, [stopVoiceMeter]);

  const teardown = useCallback(() => {
    clearConnectTimeout();
    try {
      if (canInterruptAssistant()) {
        interruptAssistant();
      }
    } catch {
      // Ignore teardown-time realtime errors.
    }

    releaseConnection();
    resetPendingTurn();
    resetToolCalls();
    liveUserTextRef.current.clear();
    sessionIdRef.current = null;
    setUserCaption('');
    setAssistantCaption('');
    setConnectionLabel('Voice mode is off.');
    setVoicePhase('idle');
  }, [canInterruptAssistant, clearConnectTimeout, interruptAssistant, releaseConnection]);

  useEffect(() => teardown, [teardown]);

  useEffect(() => {
    if (!subscribeToolEvents) {
      return;
    }
    return subscribeToolEvents(handleToolEventFromServer);
  }, [handleToolEventFromServer, subscribeToolEvents]);

  const handleResponseDone = async () => {
    responseDoneRef.current = true;
    if (pendingAssistantTranscriptRef.current && !assistantMessageAddedRef.current) {
      addAssistantMessageToChat(pendingAssistantTranscriptRef.current);
      assistantMessageAddedRef.current = true;
    }
    setVoicePhase('listening');
    setConnectionLabel('Listening...');
    await maybePersistTurn();
  };

  const reportRealtimeError = (message: string, event: Record<string, unknown>) => {
    void reportClientError({
      event: 'client.voice.realtime_error',
      component: 'use-live-voice-session',
      message,
      conversationId: conversationIdRef.current ?? undefined,
      voiceSessionId: sessionIdRef.current ?? undefined,
      context: { event },
    });
    setError(message);
    setVoicePhase('error');
    setConnectionLabel(message);
  };

  const markSessionReady = () => {
    if (phaseRef.current !== 'connecting') {
      return;
    }

    clearConnectTimeout();
    // The meter starts here so moving bars mean the session can hear you.
    if (microphoneStreamRef.current) {
      startVoiceMeter(microphoneStreamRef.current);
    }
    setVoicePhase('listening');
    setConnectionLabel('Connected. Start speaking when you are ready.');
  };

  const handleRealtimeEvent = createRealtimeEventHandler({
    setConnectionLabel,
    setPhase: setVoicePhase,
    setUserCaption,
    markSessionReady,
    canInterruptAssistant,
    clearInterruptedResponse,
    appendUserTranscript,
    finalizeUserTranscript,
    updateAssistantCaption,
    maybePersistTurn,
    handleFunctionCallArgumentsDone,
    handleResponseDone,
    reportRealtimeError,
  });

  const start = async () => {
    if (
      phase === 'connecting' ||
      phase === 'listening' ||
      phase === 'thinking' ||
      phase === 'speaking'
    ) {
      return;
    }

    const browserSupport = getBrowserVoiceSupport();
    if (!browserSupport.supported) {
      const message = browserSupport.reason ?? 'Voice mode is not supported in this browser.';
      void reportClientError({
        event: 'client.voice.unsupported',
        component: 'use-live-voice-session',
        message,
      });
      setError(message);
      setVoicePhase('error');
      setConnectionLabel(message);
      return;
    }

    setError(null);
    setUserCaption('');
    setAssistantCaption('');
    setVoicePhase('connecting');
    setConnectionLabel('Connecting live voice...');

    try {
      const session = await startSession();
      conversationIdRef.current = session.conversationId;
      sessionIdRef.current = session.sessionId;

      const connection = await connectWebRtcVoiceSession({
        sessionId: session.sessionId,
        conversationId: session.conversationId,
        exchangeSdpAnswer: api.voice.exchangeSdpAnswer,
        onRealtimeEvent: (event) => {
          void handleRealtimeEvent(event);
        },
      });
      peerConnectionRef.current = connection.peerConnection;
      dataChannelRef.current = connection.dataChannel;
      microphoneStreamRef.current = connection.microphoneStream;
      remoteAudioRef.current = connection.remoteAudio;

      // Stopped while connecting.
      if (phaseRef.current !== 'connecting') {
        releaseConnection();
        return;
      }

      // Stay in `connecting` until `session.created` arrives. The timer starts
      // after the mic permission prompt so a slow first-time answer is not cut off.
      connectTimeoutRef.current = window.setTimeout(() => {
        if (phaseRef.current !== 'connecting') {
          return;
        }
        const voiceSessionId = sessionIdRef.current ?? undefined;
        teardown();
        const message = 'Live voice took too long to connect. Try again.';
        void reportClientError({
          event: 'client.voice.connect_timeout',
          component: 'use-live-voice-session',
          message,
          conversationId: conversationIdRef.current ?? undefined,
          voiceSessionId,
        });
        setError(message);
        setVoicePhase('error');
        setConnectionLabel(message);
      }, CONNECT_TIMEOUT_MS);
    } catch (startError) {
      const voiceSessionId = sessionIdRef.current ?? undefined;
      teardown();
      const apiError = startError instanceof ApiError ? startError : null;
      void reportClientError({
        event: 'client.voice.start_failed',
        component: 'use-live-voice-session',
        message: 'Failed to start live voice mode',
        error: startError,
        requestId: apiError?.requestId,
        conversationId: conversationIdRef.current ?? undefined,
        voiceSessionId,
      });
      const message = requestErrorMessage(startError, 'Failed to start live voice mode.');
      if (message) {
        setError(message);
        setVoicePhase('error');
        setConnectionLabel(message);
      }
    }
  };

  const stop = async () => {
    teardown();
    if (conversationIdRef.current) {
      await syncConversation(conversationIdRef.current);
    }
  };

  const toggle = async () => {
    if (
      phase === 'listening' ||
      phase === 'thinking' ||
      phase === 'speaking' ||
      phase === 'connecting'
    ) {
      await stop();
      return;
    }

    await start();
  };

  return {
    isActive:
      phase === 'connecting' ||
      phase === 'listening' ||
      phase === 'thinking' ||
      phase === 'speaking',
    phase,
    connectionLabel,
    userCaption,
    assistantCaption,
    voiceLevels,
    voiceVolume,
    error,
    pendingToolCalls,
    start,
    stop,
    toggle,
  };
}
