/** Renders texts that originate on the server (errors, end reasons, directory details) in the viewer's language. */
import type { CallInfo, EndReason, I18nParams } from '../../../shared/protocol.ts';
import { homeName, isMessageKey, type MessageKey, t } from './index.ts';

const END_KEYS: Record<EndReason, MessageKey> = {
  'hangup-caller': 'end.hangupCaller',
  'hangup-callee': 'end.hangupCallee',
  declined: 'end.declined',
  cancelled: 'end.cancelled',
  'no-answer': 'end.noAnswer',
  busy: 'end.busy',
  'media-timeout': 'end.mediaTimeout',
  'connection-lost': 'end.connectionLost',
  'receiver-unavailable': 'end.receiverUnavailable',
  unavailable: 'end.unavailable',
  'do-not-disturb': 'end.doNotDisturb',
  'server-restart': 'end.serverRestart',
  error: 'end.error',
};

/** Display name for a call participant / directory entry: the host Mac's current name, or "Home" in the short form. */
export function partyName(id: string, name: string, short = false): string {
  return id === 'home' ? (short ? t('home.short') : homeName()) : name;
}

/**
 * A server text: `key` + `params` when the server sent them (and this build knows the key), else
 * the English `fallback`. `params.target === 'home'` swaps `{name}` for the localized "Home".
 */
export function serverText(key: string | undefined, params: I18nParams | undefined, fallback: string): string {
  if (!isMessageKey(key)) return fallback;
  const p: Record<string, string> = { ...(params ?? {}) };
  if (p.target === 'home') {
    if (key === 'end.noAnswer') return t('end.noAnswerHome');
    p.name = t('home.short');
  }
  return t(key, p);
}

/** Why `call` ended, in the viewer's language. Client-made endings store an i18n key in endMessage. */
export function endText(call: Pick<CallInfo, 'endReason' | 'endMessage' | 'calleeId' | 'calleeName'>): string {
  if (isMessageKey(call.endMessage)) return t(call.endMessage);
  if (!call.endReason) return call.endMessage ?? '';
  return serverText(END_KEYS[call.endReason], { name: call.calleeName, target: call.calleeId }, call.endMessage ?? '');
}
