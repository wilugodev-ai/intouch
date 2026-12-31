import { openToken, sealToken } from './whatsapp-rules';

export { stateHash, tokenKey, signedMetaRequest, validWebhook } from './whatsapp-rules';

export function facebookId(value: unknown): value is string {
  return typeof value === 'string' && /^\d{5,40}$/.test(value);
}

function tokenContext(type: 'pending' | 'page' | 'content', workspace: string) {
  const appId = process.env.META_APP_ID;
  if (!facebookId(appId)) throw new Error('Facebook app is not configured.');
  return `facebook:${type}:${appId}:${workspace}`;
}

// The temporary user grant and the selected Page credential have different lifetimes and identities.
export function sealFacebookPendingToken(token: string, key: Buffer, workspace: string, selection: string) {
  return sealToken(token, key, tokenContext('pending', workspace), selection);
}

export function openFacebookPendingToken(value: string, key: Buffer, workspace: string, selection: string) {
  return openToken(value, key, tokenContext('pending', workspace), selection);
}

export function sealFacebookToken(token: string, key: Buffer, workspace: string, page: string) {
  return sealToken(token, key, tokenContext('page', workspace), page);
}

export function openFacebookToken(value: string, key: Buffer, workspace: string, page: string) {
  return openToken(value, key, tokenContext('page', workspace), page);
}

export function sealFacebookContent(token: string, key: Buffer, workspace: string, page: string) {
  return sealToken(token, key, tokenContext('content', workspace.toLowerCase()), page);
}

export function openFacebookContent(value: string, key: Buffer, workspace: string, page: string) {
  return openToken(value, key, tokenContext('content', workspace.toLowerCase()), page);
}

export type FacebookEvent = {
  event: 'message';
  page_id: string;
  from: string;
  id: string;
  timestamp: string;
  body: string;
  kind: 'text' | 'unsupported';
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function messageTime(value: unknown): string {
  const numeric = typeof value === 'string' && /^\d{10,13}$/.test(value) ? Number(value) : value;
  if (typeof numeric !== 'number' || !Number.isSafeInteger(numeric)) throw new Error('Invalid Messenger timestamp.');
  const milliseconds = numeric < 1e11 ? numeric * 1000 : numeric;
  const now = Date.now();
  if (milliseconds < Date.UTC(2000, 0, 1) || milliseconds > now + 300_000) throw new Error('Invalid Messenger timestamp.');
  return new Date(Math.min(milliseconds, now)).toISOString();
}

export function facebookMessageId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 1000 && !/\s/.test(value) && !value.includes('\0');
}

// Call only after validating the raw body signature. The Page comes from the signed
// envelope and must also be the recipient. A Page-scoped sender is local to that Page.
export function facebookEvents(input: unknown): FacebookEvent[] {
  const data = record(input);
  if (data.object !== 'page') return [];
  if (!Array.isArray(data.entry)) throw new Error('Invalid Messenger entries.');

  const events: FacebookEvent[] = [];
  for (const item of data.entry) {
    const entry = record(item);
    if (!facebookId(entry.id)) continue; // Meta's webhook tester also sends placeholder Page IDs.
    const messages: unknown[] = Array.isArray(entry.messaging) ? [...entry.messaging] : [];
    if (Array.isArray(entry.changes)) {
      for (const change of entry.changes) {
        const field = record(change);
        if (field.field === 'messages') messages.push(field.value);
      }
    }
    for (const value of messages) {
      const event = record(value);
      const message = record(event.message);
      const sender = record(event.sender).id;
      if (!event.message || message.is_echo === true || sender === entry.id || message.is_deleted === true) continue;
      if (!facebookId(sender) || record(event.recipient).id !== entry.id || !facebookMessageId(message.mid)) {
        throw new Error('Invalid Messenger message.');
      }
      // Bound the CRM text and normalize characters PostgreSQL cannot store.
      const text = typeof message.text === 'string'
        ? Buffer.from(message.text.slice(0, 4096)).toString('utf8').replaceAll('\0', '\uFFFD')
        : '';
      events.push({
        event: 'message',
        page_id: entry.id,
        from: sender,
        id: message.mid,
        timestamp: messageTime(event.timestamp),
        kind: text ? 'text' : 'unsupported',
        body: text || '[Open Messenger to view this message]',
      });
      if (events.length > 1000) throw new Error('Too many Messenger messages.');
    }
  }
  return events;
}
