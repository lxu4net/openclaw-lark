/**
 * Copyright (c) 2026 ByteDance Ltd. and/or its affiliates
 * SPDX-License-Identifier: MIT
 *
 * State management for Feishu thread bindings.
 */

import fs from 'node:fs';
import path from 'node:path';
import { normalizeAccountId, normalizeAgentId } from 'openclaw/plugin-sdk/feishu';

// Helper to extract agent ID from session key (format: agent:xxx:...)
function resolveAgentIdFromSessionKey(sessionKey: string | undefined | null): string {
  if (!sessionKey) {
    return normalizeAgentId(undefined);
  }
  const parts = sessionKey.split(':');
  if (parts.length >= 2 && parts[0] === 'agent') {
    return normalizeAgentId(parts[1]);
  }
  return normalizeAgentId(undefined);
}
import {
  FEISHU_THREAD_BINDINGS_VERSION,
  type FeishuThreadBindingManager,
  type FeishuThreadBindingRecord,
  type FeishuThreadBindingTargetKind,
  type PersistedFeishuThreadBindingRecord,
  type PersistedFeishuThreadBindingsPayload,
} from './thread-bindings.types.js';

interface FeishuThreadBindingsGlobalState {
  managersByAccountId: Map<string, FeishuThreadBindingManager>;
  bindingsByThreadId: Map<string, FeishuThreadBindingRecord>;
  bindingsBySessionKey: Map<string, Set<string>>;
  persistByAccountId: Map<string, boolean>;
  loadedBindings: boolean;
  lastPersistedAtMs: number;
}

// Store mutable state on globalThis so both Jiti and ESM loaders share one registry.
const FEISHU_THREAD_BINDINGS_STATE_KEY = '__openclawFeishuThreadBindingsState';

function createFeishuThreadBindingsGlobalState(): FeishuThreadBindingsGlobalState {
  return {
    managersByAccountId: new Map<string, FeishuThreadBindingManager>(),
    bindingsByThreadId: new Map<string, FeishuThreadBindingRecord>(),
    bindingsBySessionKey: new Map<string, Set<string>>(),
    persistByAccountId: new Map<string, boolean>(),
    loadedBindings: false,
    lastPersistedAtMs: 0,
  };
}

function resolveFeishuThreadBindingsGlobalState(): FeishuThreadBindingsGlobalState {
  const runtimeGlobal = globalThis as typeof globalThis & {
    [FEISHU_THREAD_BINDINGS_STATE_KEY]?: FeishuThreadBindingsGlobalState;
  };
  if (!runtimeGlobal[FEISHU_THREAD_BINDINGS_STATE_KEY]) {
    runtimeGlobal[FEISHU_THREAD_BINDINGS_STATE_KEY] = createFeishuThreadBindingsGlobalState();
  }
  return runtimeGlobal[FEISHU_THREAD_BINDINGS_STATE_KEY];
}

const FEISHU_THREAD_BINDINGS_STATE = resolveFeishuThreadBindingsGlobalState();

export const MANAGERS_BY_ACCOUNT_ID = FEISHU_THREAD_BINDINGS_STATE.managersByAccountId;
export const BINDINGS_BY_THREAD_ID = FEISHU_THREAD_BINDINGS_STATE.bindingsByThreadId;
export const BINDINGS_BY_SESSION_KEY = FEISHU_THREAD_BINDINGS_STATE.bindingsBySessionKey;
export const PERSIST_BY_ACCOUNT_ID = FEISHU_THREAD_BINDINGS_STATE.persistByAccountId;
export const FEISHU_THREAD_BINDING_TOUCH_PERSIST_MIN_INTERVAL_MS = 15_000;

export function shouldDefaultPersist(): boolean {
  return !(process.env.VITEST || process.env.NODE_ENV === 'test');
}

export function resolveFeishuThreadBindingsPath(): string {
  // Use OpenClaw's state directory
  const stateDir = process.env.OPENCLAW_STATE_DIR || path.join(process.env.HOME || '', '.openclaw', 'state');
  return path.join(stateDir, 'feishu', 'thread-bindings.json');
}

export function normalizeFeishuTargetKind(
  raw: unknown,
  targetSessionKey: string,
): FeishuThreadBindingTargetKind {
  if (raw === 'subagent' || raw === 'acp') {
    return raw;
  }
  return targetSessionKey.includes(':subagent:') ? 'subagent' : 'acp';
}

export function normalizeThreadId(raw: unknown): string | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return String(Math.floor(raw));
  }
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed ? trimmed : undefined;
}

export function toFeishuBindingRecordKey(params: { accountId: string; threadId: string }): string {
  return `${normalizeAccountId(params.accountId)}:${params.threadId.trim()}`;
}

export function resolveFeishuBindingRecordKey(params: {
  accountId?: string;
  threadId: string;
}): string | undefined {
  const threadId = normalizeThreadId(params.threadId);
  if (!threadId) {
    return undefined;
  }
  return toFeishuBindingRecordKey({
    accountId: normalizeAccountId(params.accountId),
    threadId,
  });
}

function normalizePersistedBinding(threadIdKey: string, raw: unknown): FeishuThreadBindingRecord | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const value = raw as Partial<PersistedFeishuThreadBindingRecord>;
  const threadId = normalizeThreadId(value.threadId ?? threadIdKey);
  const chatId = typeof value.chatId === 'string' ? value.chatId.trim() : '';
  const targetSessionKey =
    typeof value.targetSessionKey === 'string'
      ? value.targetSessionKey.trim()
      : '';

  if (!threadId || !targetSessionKey) {
    return null;
  }

  const targetKind = normalizeFeishuTargetKind(value.targetKind, targetSessionKey);
  const accountId = normalizeAccountId(value.accountId);

  return {
    accountId,
    chatId,
    threadId,
    targetKind,
    targetSessionKey,
    agentId:
      typeof value.agentId === 'string' && value.agentId.trim()
        ? value.agentId.trim()
        : resolveAgentIdFromSessionKey(targetSessionKey),
    label: typeof value.label === 'string' ? value.label.trim() || undefined : undefined,
    boundBy:
      typeof value.boundBy === 'string' && value.boundBy.trim()
        ? value.boundBy.trim()
        : 'system',
    boundAt: typeof value.boundAt === 'number' ? Math.floor(value.boundAt) : Date.now(),
    lastActivityAt:
      typeof value.lastActivityAt === 'number'
        ? Math.floor(value.lastActivityAt)
        : Date.now(),
    idleTimeoutMs:
      typeof value.idleTimeoutMs === 'number' && Number.isFinite(value.idleTimeoutMs)
        ? Math.max(0, Math.floor(value.idleTimeoutMs))
        : undefined,
    maxAgeMs:
      typeof value.maxAgeMs === 'number' && Number.isFinite(value.maxAgeMs)
        ? Math.max(0, Math.floor(value.maxAgeMs))
        : undefined,
  };
}

function loadBindingsFromDisk(): void {
  if (FEISHU_THREAD_BINDINGS_STATE.loadedBindings) {
    return;
  }
  FEISHU_THREAD_BINDINGS_STATE.loadedBindings = true;

  const filePath = resolveFeishuThreadBindingsPath();
  if (!fs.existsSync(filePath)) {
    return;
  }

  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw) as unknown;

    if (!parsed || typeof parsed !== 'object') {
      return;
    }

    const payload = parsed as Partial<PersistedFeishuThreadBindingsPayload>;
    if (payload.version !== FEISHU_THREAD_BINDINGS_VERSION) {
      return;
    }

    const bindings = payload.bindings;
    if (!bindings || typeof bindings !== 'object') {
      return;
    }

    for (const [threadIdKey, rawBinding] of Object.entries(bindings)) {
      const record = normalizePersistedBinding(threadIdKey, rawBinding);
      if (!record) {
        continue;
      }
      const key = toFeishuBindingRecordKey({
        accountId: record.accountId,
        threadId: record.threadId,
      });
      if (!key) {
        continue;
      }
      BINDINGS_BY_THREAD_ID.set(key, record);

      const sessionSet = BINDINGS_BY_SESSION_KEY.get(record.targetSessionKey);
      if (sessionSet) {
        sessionSet.add(key);
      } else {
        BINDINGS_BY_SESSION_KEY.set(record.targetSessionKey, new Set([key]));
      }
    }
  } catch {
    // Ignore load errors
  }
}

export function ensureBindingsLoaded(): void {
  loadBindingsFromDisk();
}

export function setBindingRecord(record: FeishuThreadBindingRecord): void {
  const key = toFeishuBindingRecordKey({
    accountId: record.accountId,
    threadId: record.threadId,
  });
  if (!key) {
    return;
  }
  BINDINGS_BY_THREAD_ID.set(key, record);

  const sessionSet = BINDINGS_BY_SESSION_KEY.get(record.targetSessionKey);
  if (sessionSet) {
    sessionSet.add(key);
  } else {
    BINDINGS_BY_SESSION_KEY.set(record.targetSessionKey, new Set([key]));
  }
}

export function removeBindingRecord(params: { accountId: string; threadId: string }): void {
  const key = resolveFeishuBindingRecordKey(params);
  if (!key) {
    return;
  }
  const existing = BINDINGS_BY_THREAD_ID.get(key);
  BINDINGS_BY_THREAD_ID.delete(key);

  if (existing) {
    const sessionSet = BINDINGS_BY_SESSION_KEY.get(existing.targetSessionKey);
    if (sessionSet) {
      sessionSet.delete(key);
      if (sessionSet.size === 0) {
        BINDINGS_BY_SESSION_KEY.delete(existing.targetSessionKey);
      }
    }
  }
}

export function resolveBindingIdsForSession(params: {
  targetSessionKey: string;
  accountId?: string;
}): string[] {
  const sessionSet = BINDINGS_BY_SESSION_KEY.get(params.targetSessionKey);
  if (!sessionSet) {
    return [];
  }
  const accountId = normalizeAccountId(params.accountId);
  return [...sessionSet].filter((key) => {
    if (!accountId) {
      return true;
    }
    const record = BINDINGS_BY_THREAD_ID.get(key);
    return record?.accountId === accountId;
  });
}

export function saveBindingsToDisk(params?: { minIntervalMs?: number }): void {
  const minIntervalMs = params?.minIntervalMs ?? 0;
  const now = Date.now();
  if (minIntervalMs > 0 && now - FEISHU_THREAD_BINDINGS_STATE.lastPersistedAtMs < minIntervalMs) {
    return;
  }
  FEISHU_THREAD_BINDINGS_STATE.lastPersistedAtMs = now;

  const filePath = resolveFeishuThreadBindingsPath();
  const dir = path.dirname(filePath);

  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  } catch {
    return;
  }

  const bindings: Record<string, PersistedFeishuThreadBindingRecord> = {};
  for (const [key, record] of BINDINGS_BY_THREAD_ID) {
    bindings[key] = record;
  }

  const payload: PersistedFeishuThreadBindingsPayload = {
    version: FEISHU_THREAD_BINDINGS_VERSION,
    bindings,
  };

  try {
    fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf-8');
  } catch {
    // Ignore save errors
  }
}

export function resolveFeishuThreadBindingIdleTimeoutMs(params: {
  record?: FeishuThreadBindingRecord;
  defaultIdleTimeoutMs: number;
}): number {
  const raw = params.record?.idleTimeoutMs;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Math.floor(raw);
  }
  return params.defaultIdleTimeoutMs;
}

export function resolveFeishuThreadBindingMaxAgeMs(params: {
  record?: FeishuThreadBindingRecord;
  defaultMaxAgeMs: number;
}): number {
  const raw = params.record?.maxAgeMs;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Math.floor(raw);
  }
  return params.defaultMaxAgeMs;
}

export function resolveFeishuThreadBindingInactivityExpiresAt(params: {
  record?: FeishuThreadBindingRecord;
  defaultIdleTimeoutMs: number;
}): number | undefined {
  const idleTimeoutMs = resolveFeishuThreadBindingIdleTimeoutMs(params);
  if (idleTimeoutMs <= 0) {
    return undefined;
  }
  const lastActivityAt = params.record?.lastActivityAt ?? 0;
  return lastActivityAt + idleTimeoutMs;
}

export function resolveFeishuThreadBindingMaxAgeExpiresAt(params: {
  record?: FeishuThreadBindingRecord;
  defaultMaxAgeMs: number;
}): number | undefined {
  const maxAgeMs = resolveFeishuThreadBindingMaxAgeMs(params);
  if (maxAgeMs <= 0) {
    return undefined;
  }
  const boundAt = params.record?.boundAt ?? 0;
  return boundAt + maxAgeMs;
}

export const __testing = {
  resetFeishuThreadBindingsForTests(): void {
    MANAGERS_BY_ACCOUNT_ID.clear();
    BINDINGS_BY_THREAD_ID.clear();
    BINDINGS_BY_SESSION_KEY.clear();
    PERSIST_BY_ACCOUNT_ID.clear();
    FEISHU_THREAD_BINDINGS_STATE.loadedBindings = false;
    FEISHU_THREAD_BINDINGS_STATE.lastPersistedAtMs = 0;
  },
  getBindingsByThreadIdForTests(): Map<string, FeishuThreadBindingRecord> {
    return BINDINGS_BY_THREAD_ID;
  },
  getBindingsBySessionKeyForTests(): Map<string, Set<string>> {
    return BINDINGS_BY_SESSION_KEY;
  },
};
