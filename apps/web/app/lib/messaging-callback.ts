import {randomBytes} from 'node:crypto';
import {messagingReturns} from './meta-authorization';

// No application shell or external resources while a one-time authorization code is present.
export function messagingCallback(flow: keyof typeof messagingReturns) {
  const nonce = randomBytes(24).toString('base64');
  const {name, auth, ack, channel} = messagingReturns[flow];
  const selection = flow === 'facebook' ? 'Page' : 'account';
  const selectionEs = flow === 'facebook' ? 'página' : 'cuenta';
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8">
    <title>Connect ${name} | Touchlumo</title><meta name="referrer" content="no-referrer"></head>
    <body><p id="status">Returning to Touchlumo...</p><script nonce="${nonce}">
    const params = new URLSearchParams(location.search);
    const result = {type:'${auth}', state:params.get('state'), code:params.get('code'), error:params.get('error')};
    history.replaceState(null, '', location.pathname);
    const status = document.getElementById('status');
    let spanish = false;
    try { spanish = localStorage.getItem('touchlumo.language') === 'es'; } catch {}
    if (spanish) {
      document.documentElement.lang = 'es';
      document.title = 'Conectar ${name} | Touchlumo';
      status.textContent = 'Volviendo a Touchlumo...';
    }
    let channel = null, settled = false, timer;
    function cleanup() {
      clearTimeout(timer);
      window.removeEventListener('message', receive);
      channel?.close();
      window.removeEventListener('pagehide', cleanup);
    }
    function accepted(data) {
      if (settled || data?.type !== '${ack}' || data.state !== result.state) return;
      settled = true;
      cleanup();
      if (result.error || !result.code) {
        status.textContent = spanish ? 'No se completó el inicio de sesión. Vuelve a Touchlumo.' : 'Sign-in was not completed. Return to Touchlumo.';
      } else {
        status.textContent = spanish ? 'Vuelve a Touchlumo para elegir tu ${selectionEs}.' : 'Sign-in returned to Touchlumo. Continue there to choose your ${selection}.';
      }
      setTimeout(() => { try { window.close(); } catch {} }, 250);
    }
    function receive(event) {
      if (window.opener && event.source === window.opener && event.origin === location.origin) accepted(event.data);
    }
    if (!/^[0-9a-f]{64}$/.test(result.state || '')) {
      status.textContent = spanish ? 'Abre Canales en Touchlumo y vuelve a conectar ${name}.' : 'Open Channels in Touchlumo and start the ${name} connection again.';
    } else {
      window.addEventListener('message', receive);
      window.addEventListener('pagehide', cleanup);
      timer = setTimeout(() => {
        settled = true;
        cleanup();
        status.textContent = spanish ? 'Touchlumo no recibió la conexión. Vuelve a Canales e inténtalo de nuevo.' : 'Touchlumo did not receive this connection attempt. Return to Channels and try again.';
      }, 10000);
      try {
        channel = new BroadcastChannel('${channel}' + result.state);
        channel.onmessage = event => { if (event.origin === location.origin) accepted(event.data); };
        channel.postMessage(result);
      } catch {}
      try { if (window.opener) window.opener.postMessage(result, location.origin); } catch {}
    }
  </script></body></html>`, {headers: {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'`,
    'X-Content-Type-Options': 'nosniff',
  }});
}
