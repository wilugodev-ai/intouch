type Flow = 'facebook' | 'instagram' | 'instagram-content';

export const messagingReturns = {
  facebook: {
    auth: 'TOUCHLUMO_FACEBOOK_AUTH',
    ack: 'TOUCHLUMO_FACEBOOK_ACK',
    channel: 'touchlumo-facebook:',
    name: 'Facebook',
  },
  instagram: {
    auth: 'TOUCHLUMO_INSTAGRAM_MESSAGING_AUTH',
    ack: 'TOUCHLUMO_INSTAGRAM_MESSAGING_ACK',
    channel: 'touchlumo-instagram-messaging:',
    name: 'Instagram',
  },
};

type Signup = {state: string; url: string; expiresIn?: number};

export function closePopup(popup: Window) {
  try { popup.close(); } catch { /* The provider can sever the window reference. */ }
}

// Messaging login can lose window.opener under Cross-Origin-Opener-Policy.
// Listen on a single-use same-origin channel as well as the exact popup.
export function authorizeMeta(
  popup: Window,
  flow: Flow,
  {state, url, expiresIn = 600}: Signup,
  signal: AbortSignal,
) {
  const messaging = flow === 'instagram-content' ? null : messagingReturns[flow];
  const provider = messaging?.name ?? 'Instagram';
  const target = new URL(url);
  const validPath = messaging
    ? target.origin === 'https://www.facebook.com' && /^\/v\d{2,3}\.\d+\/dialog\/oauth$/.test(target.pathname)
    : target.origin === 'https://www.instagram.com' && target.pathname === '/oauth/authorize';
  if (!validPath || target.username || target.password || !/^[0-9a-f]{64}$/.test(state)
    || target.searchParams.get('state') !== state || target.searchParams.getAll('state').length !== 1) {
    throw new Error(`${provider} sign-in is unavailable.`);
  }
  if (!Number.isFinite(expiresIn) || expiresIn <= 0) throw new Error('The connection attempt expired. Please start again.');

  return new Promise<string>((resolve, reject) => {
    let channel: BroadcastChannel | null = null;
    let settled = false;
    const timeout = setTimeout(() => finish(new Error('The connection attempt timed out. Please try again.')), Math.min(expiresIn, 600) * 1000);
    const closed = messaging ? null : setInterval(() => { if (popup.closed) cancel(); }, 500);

    function finish(error?: Error, code?: string) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (closed !== null) clearInterval(closed);
      window.removeEventListener('message', receive);
      signal.removeEventListener('abort', cancel);
      channel?.close();
      if (error || !messaging) closePopup(popup);
      if (error) reject(error);
      else resolve(code!);
    }

    function cancel() {
      finish(new Error(`${provider} connection was cancelled.`));
    }

    function accept(event: MessageEvent, acknowledge: () => void) {
      const {data} = event;
      if (settled || event.origin !== window.location.origin || data?.state !== state
        || data.type !== (messaging?.auth ?? 'TOUCHLUMO_INSTAGRAM_AUTH')) return;
      try { acknowledge(); } catch { /* The other return transport may still be active. */ }
      if (data.error || typeof data.code !== 'string' || !data.code || data.code.length > 10000) {
        finish(new Error(`${provider} sign-in was cancelled or did not grant access.`));
      } else {
        finish(undefined, data.code);
      }
    }

    function receive(event: MessageEvent) {
      if (event.source !== popup) return;
      accept(event, () => {
        if (messaging) popup.postMessage({type: messaging.ack, state}, window.location.origin);
      });
    }

    if (signal.aborted) return cancel();
    signal.addEventListener('abort', cancel);
    window.addEventListener('message', receive);
    if (messaging) {
      try {
        channel = new BroadcastChannel(messaging.channel + state);
        channel.onmessage = event => accept(event, () => channel?.postMessage({type: messaging.ack, state}));
      } catch { /* Older browsers can still use the opener. */ }
    }
    try { popup.location.href = target.toString(); }
    catch { finish(new Error(`${provider} sign-in is unavailable. Please try again.`)); }
  });
}
