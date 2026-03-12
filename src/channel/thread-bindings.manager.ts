/**
 * Copyright (c) 2026 ByteDance Ltd. and/or its affiliates
 * SPDX-License-Identifier: MIT
 *
 * Thread binding manager for Feishu channel.
 *
 * Manages thread bindings for ACP sessions, allowing agent sessions to be
 * bound to specific Feishu threads for persistent conversations.
 */

import type { ClawdbotConfig } from 'openclaw/plugin-sdk';
import {
  registerSessionBindingAdapter,
  unregisterSessionBindingAdapter,
  type BindingTargetKind,
  type SessionBindingRecord,
  normalizeAccountId,
  normalizeAgentId,
} from 'openclaw/plugin-sdk/feishu';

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
import { larkLogger } from '../core/lark-logger.js';
import { sendTextLark } from '../messaging/outbound/deliver.js';
import {
  DEFAULT_FEISHU_THREAD_BINDING_FAREWELL_TEXT,
  DEFAULT_FEISHU_THREAD_BINDING_IDLE_TIMEOUT_MS,
  DEFAULT_FEISHU_THREAD_BINDING_MAX_AGE_MS,
  FEISHU_THREAD_BINDINGS_SWEEP_INTERVAL_MS,
  type FeishuThreadBindingManager,
  type FeishuThreadBindingRecord,
  type FeishuThreadBindingTargetKind,
} from './thread-bindings.types.js';

// Re-export types for external consumers
export type { FeishuThreadBindingManager, FeishuThreadBindingRecord, FeishuThreadBindingTargetKind } from './thread-bindings.types.js';
import {
  BINDINGS_BY_THREAD_ID,
  ensureBindingsLoaded,
  MANAGERS_BY_ACCOUNT_ID,
  PERSIST_BY_ACCOUNT_ID,
  removeBindingRecord,
  resolveBindingIdsForSession,
  resolveFeishuBindingRecordKey,
  resolveFeishuThreadBindingIdleTimeoutMs,
  resolveFeishuThreadBindingInactivityExpiresAt,
  resolveFeishuThreadBindingMaxAgeExpiresAt,
  resolveFeishuThreadBindingMaxAgeMs,
  saveBindingsToDisk,
  setBindingRecord,
  FEISHU_THREAD_BINDING_TOUCH_PERSIST_MIN_INTERVAL_MS,
  normalizeFeishuTargetKind,
  normalizeThreadId,
  shouldDefaultPersist,
} from './thread-bindings.state.js';

const log = larkLogger('thread-bindings.manager');

function registerManager(manager: FeishuThreadBindingManager) {
  MANAGERS_BY_ACCOUNT_ID.set(manager.accountId, manager);
}

function unregisterManager(accountId: string, manager: FeishuThreadBindingManager) {
  const existing = MANAGERS_BY_ACCOUNT_ID.get(accountId);
  if (existing === manager) {
    MANAGERS_BY_ACCOUNT_ID.delete(accountId);
  }
}

function resolveEffectiveBindingExpiresAt(params: {
  record: FeishuThreadBindingRecord;
  defaultIdleTimeoutMs: number;
  defaultMaxAgeMs: number;
}): number | undefined {
  const inactivityExpiresAt = resolveFeishuThreadBindingInactivityExpiresAt({
    record: params.record,
    defaultIdleTimeoutMs: params.defaultIdleTimeoutMs,
  });
  const maxAgeExpiresAt = resolveFeishuThreadBindingMaxAgeExpiresAt({
    record: params.record,
    defaultMaxAgeMs: params.defaultMaxAgeMs,
  });
  if (inactivityExpiresAt != null && maxAgeExpiresAt != null) {
    return Math.min(inactivityExpiresAt, maxAgeExpiresAt);
  }
  return inactivityExpiresAt ?? maxAgeExpiresAt;
}

function createNoopManager(accountIdRaw?: string): FeishuThreadBindingManager {
  const accountId = normalizeAccountId(accountIdRaw);
  return {
    accountId,
    getIdleTimeoutMs: () => DEFAULT_FEISHU_THREAD_BINDING_IDLE_TIMEOUT_MS,
    getMaxAgeMs: () => DEFAULT_FEISHU_THREAD_BINDING_MAX_AGE_MS,
    getByThreadId: () => undefined,
    getBySessionKey: () => undefined,
    listBySessionKey: () => [],
    listBindings: () => [],
    touchThread: () => null,
    bindTarget: async () => null,
    unbindThread: () => null,
    unbindBySessionKey: () => [],
    stop: () => {},
  };
}

function toSessionBindingTargetKind(raw: string): BindingTargetKind {
  return raw === 'subagent' ? 'subagent' : 'session';
}

function toFeishuTargetKind(raw: BindingTargetKind): FeishuThreadBindingTargetKind {
  return raw === 'subagent' ? 'subagent' : 'acp';
}

function toSessionBindingRecord(
  record: FeishuThreadBindingRecord,
  defaults: { idleTimeoutMs: number; maxAgeMs: number },
): SessionBindingRecord {
  const bindingId =
    resolveFeishuBindingRecordKey({
      accountId: record.accountId,
      threadId: record.threadId,
    }) ?? `${record.accountId}:${record.threadId}`;
  return {
    bindingId,
    targetSessionKey: record.targetSessionKey,
    targetKind: toSessionBindingTargetKind(record.targetKind),
    conversation: {
      channel: 'feishu',
      accountId: record.accountId,
      conversationId: record.threadId,
      parentConversationId: record.chatId,
    },
    status: 'active',
    boundAt: record.boundAt,
    expiresAt: resolveEffectiveBindingExpiresAt({
      record,
      defaultIdleTimeoutMs: defaults.idleTimeoutMs,
      defaultMaxAgeMs: defaults.maxAgeMs,
    }),
    metadata: {
      agentId: record.agentId,
      label: record.label,
      boundBy: record.boundBy,
      lastActivityAt: record.lastActivityAt,
      idleTimeoutMs: resolveFeishuThreadBindingIdleTimeoutMs({
        record,
        defaultIdleTimeoutMs: defaults.idleTimeoutMs,
      }),
      maxAgeMs: resolveFeishuThreadBindingMaxAgeMs({
        record,
        defaultMaxAgeMs: defaults.maxAgeMs,
      }),
    },
  };
}

export function createFeishuThreadBindingManager(params: {
  cfg: ClawdbotConfig;
  accountId: string;
  idleTimeoutMs?: number;
  maxAgeMs?: number;
  persist?: boolean;
}): FeishuThreadBindingManager {
  const accountId = normalizeAccountId(params.accountId);
  const persist = params.persist ?? shouldDefaultPersist();
  const idleTimeoutMs = params.idleTimeoutMs ?? DEFAULT_FEISHU_THREAD_BINDING_IDLE_TIMEOUT_MS;
  const maxAgeMs = params.maxAgeMs ?? DEFAULT_FEISHU_THREAD_BINDING_MAX_AGE_MS;

  ensureBindingsLoaded();

  if (persist) {
    PERSIST_BY_ACCOUNT_ID.set(accountId, true);
  }

  let sweepIntervalId: ReturnType<typeof setInterval> | undefined;
  if (persist) {
    sweepIntervalId = setInterval(() => {
      const now = Date.now();
      const toRemove: string[] = [];

      for (const [key, record] of BINDINGS_BY_THREAD_ID) {
        if (record.accountId !== accountId) {
          continue;
        }

        const expiresAt = resolveEffectiveBindingExpiresAt({
          record,
          defaultIdleTimeoutMs: idleTimeoutMs,
          defaultMaxAgeMs: maxAgeMs,
        });

        if (expiresAt != null && now >= expiresAt) {
          toRemove.push(key);
        }
      }

      if (toRemove.length > 0) {
        for (const key of toRemove) {
          removeBindingRecord({ accountId, threadId: key.split(':')[1] || key });
        }
        saveBindingsToDisk();
      }
    }, FEISHU_THREAD_BINDINGS_SWEEP_INTERVAL_MS);
  }

  const manager: FeishuThreadBindingManager = {
    accountId,

    getIdleTimeoutMs: () => idleTimeoutMs,
    getMaxAgeMs: () => maxAgeMs,

    getByThreadId: (threadId) => {
      const key = resolveFeishuBindingRecordKey({
        accountId,
        threadId,
      });
      if (!key) {
        return undefined;
      }
      const entry = BINDINGS_BY_THREAD_ID.get(key);
      if (!entry || entry.accountId !== accountId) {
        return undefined;
      }
      return entry;
    },

    getBySessionKey: (targetSessionKey) => {
      const all = manager.listBySessionKey(targetSessionKey);
      return all[0];
    },

    listBySessionKey: (targetSessionKey) => {
      const ids = resolveBindingIdsForSession({
        targetSessionKey,
        accountId,
      });
      return ids
        .map((bindingKey) => BINDINGS_BY_THREAD_ID.get(bindingKey))
        .filter((entry): entry is FeishuThreadBindingRecord => Boolean(entry));
    },

    listBindings: () =>
      [...BINDINGS_BY_THREAD_ID.values()].filter((entry) => entry.accountId === accountId),

    touchThread: (touchParams) => {
      const key = resolveFeishuBindingRecordKey({
        accountId,
        threadId: touchParams.threadId,
      });
      if (!key) {
        return null;
      }
      const existing = BINDINGS_BY_THREAD_ID.get(key);
      if (!existing || existing.accountId !== accountId) {
        return null;
      }
      const now = Date.now();
      const at =
        typeof touchParams.at === 'number' && Number.isFinite(touchParams.at)
          ? Math.max(0, Math.floor(touchParams.at))
          : now;
      const nextRecord: FeishuThreadBindingRecord = {
        ...existing,
        lastActivityAt: Math.max(existing.lastActivityAt || 0, at),
      };
      setBindingRecord(nextRecord);
      if (touchParams.persist ?? persist) {
        saveBindingsToDisk({
          minIntervalMs: FEISHU_THREAD_BINDING_TOUCH_PERSIST_MIN_INTERVAL_MS,
        });
      }
      return nextRecord;
    },

    bindTarget: async (bindParams) => {
      const threadId = normalizeThreadId(bindParams.threadId);
      const chatId = bindParams.chatId?.trim() || '';

      if (!threadId) {
        log.warn('bindTarget: threadId is required');
        return null;
      }

      const targetSessionKey = bindParams.targetSessionKey.trim();
      if (!targetSessionKey) {
        log.warn('bindTarget: targetSessionKey is required');
        return null;
      }

      const targetKind = normalizeFeishuTargetKind(bindParams.targetKind, targetSessionKey);

      const now = Date.now();
      const record: FeishuThreadBindingRecord = {
        accountId,
        chatId,
        threadId,
        targetKind,
        targetSessionKey,
        agentId: bindParams.agentId?.trim() || resolveAgentIdFromSessionKey(targetSessionKey),
        label: bindParams.label?.trim() || undefined,
        boundBy: bindParams.boundBy?.trim() || 'system',
        boundAt: now,
        lastActivityAt: now,
        idleTimeoutMs,
        maxAgeMs,
      };

      setBindingRecord(record);
      if (persist) {
        saveBindingsToDisk();
      }

      // Send intro message to the thread
      const introText = bindParams.introText?.trim();
      if (introText) {
        try {
          await sendTextLark({
            cfg: params.cfg,
            to: chatId || threadId,
            text: introText,
            accountId,
            replyInThread: true,
            replyToMessageId: threadId,
          });
          log.info(`bindTarget: sent intro message to thread ${threadId}`);
        } catch (err) {
          log.warn(`bindTarget: failed to send intro message: ${err}`);
        }
      }

      log.info(`bindTarget: bound session ${targetSessionKey} to thread ${threadId}`);
      return record;
    },

    unbindThread: (unbindParams) => {
      const bindingKey = resolveFeishuBindingRecordKey({
        accountId,
        threadId: unbindParams.threadId,
      });
      if (!bindingKey) {
        return null;
      }

      const existing = BINDINGS_BY_THREAD_ID.get(bindingKey);
      if (!existing || existing.accountId !== accountId) {
        return null;
      }

      removeBindingRecord({ accountId, threadId: unbindParams.threadId });
      if (persist) {
        saveBindingsToDisk();
      }

      // Send farewell message if requested
      if (unbindParams.sendFarewell !== false) {
        const farewellText = unbindParams.farewellText?.trim() || DEFAULT_FEISHU_THREAD_BINDING_FAREWELL_TEXT;
        void (async () => {
          try {
            await sendTextLark({
              cfg: params.cfg,
              to: existing.chatId || existing.threadId,
              text: farewellText,
              accountId,
              replyInThread: true,
              replyToMessageId: existing.threadId,
            });
          } catch (err) {
            log.warn(`unbindThread: failed to send farewell message: ${err}`);
          }
        })();
      }

      log.info(`unbindThread: unbound session ${existing.targetSessionKey} from thread ${unbindParams.threadId}`);
      return existing;
    },

    unbindBySessionKey: (unbindParams) => {
      const bindingKeys = resolveBindingIdsForSession({
        targetSessionKey: unbindParams.targetSessionKey,
        accountId,
      });

      const removed: FeishuThreadBindingRecord[] = [];
      for (const key of bindingKeys) {
        const record = BINDINGS_BY_THREAD_ID.get(key);
        if (!record || record.accountId !== accountId) {
          continue;
        }

        const unbound = manager.unbindThread({
          threadId: record.threadId,
          reason: unbindParams.reason,
          sendFarewell: unbindParams.sendFarewell,
          farewellText: unbindParams.farewellText,
        });

        if (unbound) {
          removed.push(unbound);
        }
      }

      return removed;
    },

    stop: () => {
      if (sweepIntervalId) {
        clearInterval(sweepIntervalId);
      }
      unregisterManager(accountId, manager);
      unregisterSessionBindingAdapter({
        channel: 'feishu',
        accountId,
      });
    },
  };

  registerManager(manager);

  // Register as SessionBindingAdapter
  registerSessionBindingAdapter({
    channel: 'feishu',
    accountId,
    capabilities: {
      bindSupported: true,
      unbindSupported: true,
      placements: ['child'],
    },

    bind: async (input) => {
      const record = await manager.bindTarget({
        threadId: input.conversation.conversationId,
        chatId: input.conversation.parentConversationId,
        targetKind: toFeishuTargetKind(input.targetKind),
        targetSessionKey: input.targetSessionKey,
        agentId: input.metadata?.agentId as string | undefined,
        label: input.metadata?.label as string | undefined,
        boundBy: (input.metadata?.boundBy as string) || 'system',
        introText: input.metadata?.introText as string | undefined,
      });

      if (!record) {
        return null;
      }

      return toSessionBindingRecord(record, {
        idleTimeoutMs,
        maxAgeMs,
      });
    },

    unbind: async (input) => {
      const removed: SessionBindingRecord[] = [];

      if (input.targetSessionKey) {
        const records = manager.unbindBySessionKey({
          targetSessionKey: input.targetSessionKey,
          reason: input.reason,
          sendFarewell: true,
        });
        for (const record of records) {
          removed.push(
            toSessionBindingRecord(record, {
              idleTimeoutMs,
              maxAgeMs,
            }),
          );
      }
      }

      return removed;
    },

    listBySession: (targetSessionKey) => {
      const records = manager.listBySessionKey(targetSessionKey);
      return records.map((record) =>
        toSessionBindingRecord(record, {
          idleTimeoutMs,
          maxAgeMs,
        }),
      );
    },

    resolveByConversation: (ref) => {
      const key = resolveFeishuBindingRecordKey({
        accountId: ref.accountId,
        threadId: ref.conversationId,
      });
      if (!key) {
        return null;
      }
      const record = BINDINGS_BY_THREAD_ID.get(key);
      if (!record || record.accountId !== accountId) {
        return null;
      }
      return toSessionBindingRecord(record, {
        idleTimeoutMs,
        maxAgeMs,
      });
    },

    touch: (bindingId, at) => {
      const parts = bindingId.split(':');
      const threadId = parts.slice(1).join(':');
      if (!threadId) {
        return;
      }
      manager.touchThread({
        threadId,
        at,
        persist: true,
      });
    },
  });

  log.info(`Feishu thread binding manager created for account ${accountId}`);

  return manager;
}

export function getFeishuThreadBindingManager(accountId?: string): FeishuThreadBindingManager | undefined {
  return MANAGERS_BY_ACCOUNT_ID.get(normalizeAccountId(accountId));
}

export function createNoopFeishuThreadBindingManager(accountId?: string): FeishuThreadBindingManager {
  return createNoopManager(accountId);
}

export const __testing = {
  resetFeishuThreadBindingManagersForTests(): void {
    for (const manager of MANAGERS_BY_ACCOUNT_ID.values()) {
      manager.stop();
    }
    MANAGERS_BY_ACCOUNT_ID.clear();
  },
};
