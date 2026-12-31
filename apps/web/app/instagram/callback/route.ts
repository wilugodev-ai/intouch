import {randomBytes} from 'node:crypto';

// A minimal callback avoids loading analytics, fonts, auth SDKs, or other resources with an OAuth code in the URL.
export async function GET(){
  const nonce=randomBytes(24).toString('base64');
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Connect Instagram | Touchlumo</title><meta name="referrer" content="no-referrer"></head><body><p id="status">Returning to Touchlumo...</p><script nonce="${nonce}">
    const params=new URLSearchParams(location.search);
    const result={type:'TOUCHLUMO_INSTAGRAM_AUTH',state:params.get('state'),code:params.get('code'),error:params.get('error')};
    history.replaceState(null,'',location.pathname);
    if(window.opener){window.opener.postMessage(result,location.origin);document.getElementById('status').textContent='You can return to Touchlumo.';}
    else document.getElementById('status').textContent='Open Channels in Touchlumo and start the Instagram connection again.';
  </script></body></html>`,{headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Referrer-Policy':'no-referrer','Content-Security-Policy':`default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'`,'X-Content-Type-Options':'nosniff'}});
}
