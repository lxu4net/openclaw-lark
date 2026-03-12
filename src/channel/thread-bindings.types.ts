/**
 * Copyright (c) 2026 ByteDance Ltd. and/or its affiliates
 * SPDX-License-Identifier: MIT
 *
 * Type definitions for Feishu thread bindings.
 */

export type FeishuThreadBindingTargetKind = 'subagent' | 'acp';

export interface FeishuThreadBindingRecord {
  accountId: string;
  chatId: string;
  threadId: string;
  targetKind: FeishuThreadBindingTargetKind;
  targetSessionKey: string;
  agentId: string;
  label?: string;
  boundBy: string;
  boundAt: number;
  lastActivityAt: number;
  /** Inactivity timeout window in milliseconds (0 disables inactivity auto-unfocus). */
  idleTimeoutMs?: number;
  /** Hard max-age window in milliseconds from bind time (0 disables hard cap). */
  maxAgeMs?: number;
}

export interface PersistedFeishuThreadBindingRecord extends FeishuThreadBindingRecord {
  sessionKey?: string;
  /** @deprecated Legacy absolute expiry timestamp; migrated on load. */
  expiresAt?: number;
}

export interface PersistedFeishuThreadBindingsPayload {
  version: 1;
  bindings: Record<string, PersistedFeishuThreadBindingRecord>;
}

export interface FeishuThreadBindingManager {
  accountId: string;
  getIdleTimeoutMs: () => number;
  getMaxAgeMs: () => number;
  getByThreadId: (threadId: string) => FeishuThreadBindingRecord | undefined;
  getBySessionKey: (targetSessionKey: string) => FeishuThreadBindingRecord | undefined;
  listBySessionKey: (targetSessionKey: string) => FeishuThreadBindingRecord[];
  listBindings: () => FeishuThreadBindingRecord[];
  touchThread: (params: {
    threadId: string;
    at?: number;
    persist?: boolean;
  }) => FeishuThreadBindingRecord | null;
  bindTarget: (params: {
    threadId?: string;
    chatId?: string;
    targetKind: FeishuThreadBindingTargetKind;
    targetSessionKey: string;
    agentId?: string;
    label?: string;
    boundBy?: string;
    introText?: string;
  }) => Promise<FeishuThreadBindingRecord | null>;
  unbindThread: (params: {
    threadId: string;
    reason?: string;
    sendFarewell?: boolean;
    farewellText?: string;
  }) => FeishuThreadBindingRecord | null;
  unbindBySessionKey: (params: {
    targetSessionKey: string;
    targetKind?: FeishuThreadBindingTargetKind;
    reason?: string;
    sendFarewell?: boolean;
    farewellText?: string;
  }) => FeishuThreadBindingRecord[];
  stop: () => void;
}

export const FEISHU_THREAD_BINDINGS_VERSION = 1 as const;
export const FEISHU_THREAD_BINDINGS_SWEEP_INTERVAL_MS = 120_000;
export const DEFAULT_FEISHU_THREAD_BINDING_IDLE_TIMEOUT_MS = 24 * 60 * 60 * 1000; // 24h
export const DEFAULT_FEISHU_THREAD_BINDING_MAX_AGE_MS = 0; // disabled
export const DEFAULT_FEISHU_THREAD_BINDING_FAREWELL_TEXT = 'Thread unfocused. Messages here will no longer be routed.';
