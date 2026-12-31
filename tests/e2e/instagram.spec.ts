import {test,expect,type Page} from '@playwright/test';
const workspace='11111111-1111-4111-8111-111111111111',thread='22222222-2222-4222-8222-222222222222';
const user={id:'33333333-3333-4333-8333-333333333333',email:'instagram-fixture@example.com',aud:'authenticated',role:'authenticated',app_metadata:{provider:'email',providers:['email']},user_metadata:{},created_at:'2026-01-01T00:00:00Z'};

async function fixture(page:Page,{role='owner',enabled=true,canReply=true,content=false,empty=false,syncIncomplete=false,syncReceived=0,syncProblem=null as string|null,messagingStatus='connected',selectProblem=null as string|null,twoWorkspaces=false}={}){
  const writes:{path:string;body:Record<string,unknown>}[]=[];
  const contentConnection='44444444-4444-4444-8444-444444444444';
  const accounts=[{id:'17841400000000001',username:'customer_one'},{id:'17841400000000002',username:'customer_two'}];
  const connections=content?[{id:contentConnection,display_name:'chosen_by_customer',status:'connected',messagingStatus,contentConnected:true}]:[];
  const connectionsByWorkspace=new Map([[workspace,connections]]);
  const operations:{id:string;kind:string;status:string;created_at:string;details:Record<string,unknown>}[]=[];
  await page.route('https://fonts.googleapis.com/**',route=>route.fulfill({body:'',contentType:'text/css'}));
  await page.route('https://connect.facebook.net/**',route=>route.fulfill({body:'window.FB={init(){},login(){}};',contentType:'application/javascript'}));
  await page.route('**/auth/v1/**',route=>{
    const path=new URL(route.request().url()).pathname,expires=Math.floor(Date.now()/1000)+3600;
    const token=[Buffer.from(JSON.stringify({alg:'HS256',typ:'JWT'})).toString('base64url'),Buffer.from(JSON.stringify({sub:user.id,email:user.email,aud:'authenticated',role:'authenticated',exp:expires,iat:expires-3600})).toString('base64url'),'fixture'].join('.');
    return route.fulfill({json:path.endsWith('/token')?{access_token:token,refresh_token:'fixture-refresh',expires_in:3600,expires_at:expires,token_type:'bearer',user}:path.endsWith('/user')?user:{}});
  });
  await page.route('**/v1/**',async route=>{
    const request=route.request(),path=new URL(request.url()).pathname;
    if(path.startsWith('/auth/v1/'))return route.fallback();
    if(request.method()!=='GET')writes.push({path,body:request.headers()['content-type']?.includes('multipart/form-data')?{multipart:true}:request.postDataJSON()});
    let value:unknown;
    if(path==='/v1/workspaces')value=[{id:workspace,name:'Instagram test'},...(twoWorkspaces?[{id:'77777777-7777-4777-8777-777777777777',name:'Another business'}]:[])];
    else if(path.endsWith('/snapshot'))value={members:[{user_id:user.id,email:user.email,role}],pipeline_stages:[{name:'New',kind:'open',position:0}],contacts:[],deals:[],tasks:[],conversations:[],messages:[],channel_connections:[]};
    else if(path.endsWith('/configuration'))value={enabled:path.includes('/instagram/')&&enabled,messagingEnabled:path.includes('/instagram/')&&enabled,contentEnabled:content&&path.includes('/instagram/'),schemaReady:true,role,connections:path.includes('/instagram/')?connectionsByWorkspace.get(path.split('/')[3])||[]:[]};
    else if(path.endsWith('/content-access'))value={role,scopes:['basic','manage_messages','manage_comments','content_publish','manage_insights'].map(name=>'instagram_business_'+name)};
    else if(path.endsWith('/media'))value={rows:[{id:'18000000000000001',caption:'Our first Instagram post',media_type:'IMAGE',timestamp:new Date().toISOString(),permalink:'https://www.instagram.com/p/fixture/',reference:'media-fixture-reference'}],next:null};
    else if(path.endsWith('/comments'))value={rows:[{id:'18000000000000002',text:'Can you tell me more?',hidden:false,timestamp:new Date().toISOString(),reference:'comment-fixture-reference'}],next:null};
    else if(path.endsWith('/actions')){const body=request.postDataJSON();value={id:body.requestId,kind:body.kind,status:'completed',created_at:new Date().toISOString(),details:{text:body.text,hidden:body.hidden}};operations.push(value as typeof operations[number]);}
    else if(path.endsWith('/insights'))value={since:'2026-11-01T00:00:00Z',until:'2026-11-08T00:00:00Z',rows:[{name:'views',value:123},{name:'reach',value:0},{name:'total_interactions',value:null}]};
    else if(path.endsWith('/photos')){const body=request.postDataJSON();value={id:body.requestId,kind:'photo',status:'processing',created_at:new Date().toISOString(),details:{image_url:body.imageUrl,caption:body.caption,alt_text:body.altText}};operations.push(value as typeof operations[number]);}
    else if(path.endsWith('/check')||path.endsWith('/publish')){const id=path.split('/').at(-2),operation=operations.find(item=>item.id===id)!;operation.status=path.endsWith('/check')?'ready':'completed';value=operation;}
    else if(path.endsWith('/operations'))value={rows:operations};
    else if(path.endsWith('/unified/signup'))value={state:'a'.repeat(64),url:'https://www.facebook.com/v27.0/dialog/oauth?state='+'a'.repeat(64),expiresIn:600};
    else if(path.endsWith('/unified/connect'))value={selectionId:'55555555-5555-4555-8555-555555555555',accounts,expiresIn:600};
    else if(path.endsWith('/unified/select')){
      if(selectProblem)return route.fulfill({status:400,json:{message:selectProblem}});
      const account=accounts.find(account=>account.id===request.postDataJSON().accountId)!;
      const connection={id:'66666666-6666-4666-8666-666666666666',display_name:account.username,status:'connected',messagingStatus:'connected',contentConnected:false};
      const target=path.split('/')[3],current=connectionsByWorkspace.get(target)||[];current.push(connection);connectionsByWorkspace.set(target,current);value={...connection,route:'unified'};
    }
    else if(path.endsWith('/signup'))value={state:'a'.repeat(64),url:'https://www.instagram.com/oauth/authorize?state='+'a'.repeat(64)};
    else if(path.endsWith('/connect'))value={id:'connected',status:'connected'};
    else if(path.endsWith('/sync'))value={accounts:[{username:'chosen_by_customer',conversations:syncReceived?1:0,received:syncReceived,hasMore:syncIncomplete,problem:syncProblem}]};
    else if(path.endsWith('/photo-upload'))value={uploadRef:'private-upload-reference',expiresAt:new Date(Date.now()+3600000).toISOString(),width:1080,height:1080,size:1024};
    else if(path.endsWith('/conversations'))value={rows:path.includes('/instagram/')&&!empty?[{id:thread,contact_id:'contact',connection_id:'connection',external_participant:'654321',contact:{name:'Instagram customer'},status:'Open',canReply}]:[],total:path.includes('/instagram/')&&!empty?1:0};
    else if(path.endsWith('/messages'))value=request.method()==='POST'?{id:'out',delivery_status:'accepted'}:{rows:[{id:'in',direction:'inbound',body:'Hello from Instagram',created_at:new Date().toISOString(),delivery_status:'received'}],total:1,canReply};
    else throw Error('Unexpected fixture request: '+path);
    await route.fulfill({json:value});
  });
  await page.goto('/');await page.getByLabel('Email',{exact:true}).fill(user.email);await page.getByLabel('Password',{exact:true}).fill('fixture-password');
  await page.getByRole('button',{name:'Sign in',exact:true}).click();await expect(page.getByRole('heading',{name:'A little closer. Every day.'})).toBeVisible();
  return writes;
}
test('owner chooses their Instagram account in this workspace, reads the inbox, and sends a reply',async({page,context})=>{
  const writes=await fixture(page);
  // Every provider navigation is intercepted; the callback itself is the real local route.
  await context.route('https://www.facebook.com/**',route=>route.fulfill({contentType:'text/html',body:`<script>location.href='http://127.0.0.1:3212/instagram/messaging/callback?state=${'a'.repeat(64)}&code=fixture-code'</script>`}));
  await page.getByRole('button',{name:'Channels',exact:true}).click();
  await page.getByRole('button',{name:'Connect Instagram',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Choose your Instagram account'})).toBeVisible();
  await expect(page.getByRole('button',{name:'Connect selected account'})).toBeDisabled();
  expect(writes.find(value=>value.path.endsWith('/unified/connect'))?.body).toEqual({state:'a'.repeat(64),code:'fixture-code'});
  expect(writes.filter(value=>value.path.endsWith('/unified/select'))).toHaveLength(0);
  await page.getByLabel('Account for this workspace',{exact:true}).selectOption('17841400000000002');
  await page.getByRole('button',{name:'Connect selected account'}).click();
  await expect(page.getByText('Instagram messaging connected.',{exact:true})).toBeVisible();
  await expect(page.getByText('@customer_two',{exact:true})).toBeVisible();
  await expect(page.getByText('Messages connected',{exact:true})).toBeVisible();
  expect(writes.find(value=>value.path.endsWith('/unified/select'))).toEqual({path:`/v1/instagram/${workspace}/unified/select`,body:{selectionId:'55555555-5555-4555-8555-555555555555',accountId:'17841400000000002'}});
  await page.getByRole('button',{name:/^Inbox/}).click();await page.getByRole('button',{name:'Instagram',exact:true}).click();
  await page.getByRole('button',{name:/Instagram customer/}).click();await expect(page.getByText('Hello from Instagram')).toBeVisible();
  await page.getByLabel('Instagram reply',{exact:true}).fill('Thanks for reaching out');await page.getByRole('button',{name:'Send reply',exact:true}).click();
  await expect(page.getByText('Instagram accepted the reply.',{exact:true})).toBeVisible();
  expect(writes.filter(value=>value.path.endsWith('/messages'))).toHaveLength(1);
  await page.screenshot({path:'.data/instagram/inbox-desktop.png',fullPage:true});
  await page.setViewportSize({width:390,height:844});await page.screenshot({path:'.data/instagram/inbox-mobile.png',fullPage:true});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});
test('missing setup is honest and does not launch signup',async({page})=>{
  const writes=await fixture(page,{enabled:false});await page.getByRole('button',{name:'Channels',exact:true}).click();
  await expect(page.getByText('Instagram messaging connections are being prepared. Please try again later.')).toBeVisible();
  await expect(page.getByRole('button',{name:'Connect Instagram',exact:true})).toHaveCount(0);expect(writes).toHaveLength(0);
});
test('viewer can read Instagram messages but cannot connect or compose',async({page})=>{
  const writes=await fixture(page,{role:'viewer'});await page.getByRole('button',{name:'Channels',exact:true}).click();
  await expect(page.getByText('Ask your workspace owner to connect Instagram. Members can reply; viewers can read conversations.')).toBeVisible();
  await page.getByRole('button',{name:/^Inbox/}).click();await page.getByRole('button',{name:'Instagram',exact:true}).click();
  await page.getByRole('button',{name:/Instagram customer/}).click();await expect(page.getByText('Hello from Instagram')).toBeVisible();
  await expect(page.getByLabel('Instagram reply',{exact:true})).toHaveCount(0);expect(writes).toHaveLength(0);
});
test('expired reply window disables sending',async({page})=>{
  await fixture(page,{canReply:false});await page.getByRole('button',{name:/^Inbox/}).click();await page.getByRole('button',{name:'Instagram',exact:true}).click();
  await page.getByRole('button',{name:/Instagram customer/}).click();await expect(page.getByLabel('Instagram reply',{exact:true})).toBeDisabled();
});
test('callback removes the code from the URL and sends no external requests',async({page})=>{
  const response=await page.goto('/instagram/callback?state=fixture&code=private-test-code');
  await expect(page).toHaveURL(/\/instagram\/callback$/);
  await expect(page.getByText('Open Channels in Touchlumo and start the Instagram connection again.')).toBeVisible();
  expect(response?.headers()['cache-control']).toBe('no-store');expect(response?.headers()['referrer-policy']).toBe('no-referrer');
  expect(response?.headers()['content-security-policy']).toContain("default-src 'none'");
});

test('messaging callback removes credentials from the URL and loads no external resources',async({page})=>{
  const external:string[]=[];page.on('request',request=>{if(!request.url().startsWith('http://127.0.0.1:3212/'))external.push(request.url());});
  const response=await page.goto('/instagram/messaging/callback?state=fixture&code=private-messaging-code');
  await expect(page).toHaveURL(/\/instagram\/messaging\/callback$/);
  await expect(page.getByText('Open Channels in Touchlumo and start the Instagram connection again.')).toBeVisible();
  expect(response?.headers()['cache-control']).toBe('no-store');expect(response?.headers()['referrer-policy']).toBe('no-referrer');
  expect(response?.headers()['content-security-policy']).toContain("default-src 'none'");expect(external).toHaveLength(0);
});

test('account selection cancellation and server expiry never claim a connected account',async({page,context})=>{
  const writes=await fixture(page,{selectProblem:'This account selection expired. Start again.'});
  await context.route('https://www.facebook.com/**',route=>route.fulfill({contentType:'text/html',body:`<script>location.href='http://127.0.0.1:3212/instagram/messaging/callback?state=${'a'.repeat(64)}&code=fixture-code'</script>`}));
  await page.getByRole('button',{name:'Channels',exact:true}).click();await page.getByRole('button',{name:'Connect Instagram',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Choose your Instagram account'})).toBeVisible();
  await page.getByRole('button',{name:'Cancel',exact:true}).click();
  expect(writes.filter(value=>value.path.endsWith('/unified/select'))).toHaveLength(0);
  await page.getByRole('button',{name:'Connect Instagram',exact:true}).click();
  await page.getByLabel('Account for this workspace').selectOption('17841400000000001');await page.getByRole('button',{name:'Connect selected account'}).click();
  await expect(page.getByText('This account selection expired. Start again.')).toBeVisible();
  await expect(page.getByText('Instagram messaging connected.',{exact:true})).toHaveCount(0);
  await expect(page.getByText('Messages connected',{exact:true})).toHaveCount(0);
});

test('messaging popup accepts only its matching origin, source and state',async({page,context})=>{
  const writes=await fixture(page);
  await context.route('https://www.facebook.com/**',route=>route.fulfill({contentType:'text/html',body:'<p>Provider sign-in fixture</p>'}));
  await page.getByRole('button',{name:'Channels',exact:true}).click();
  const opened=page.waitForEvent('popup');await page.getByRole('button',{name:'Connect Instagram',exact:true}).click();const popup=await opened;
  await popup.waitForURL('https://www.facebook.com/**');
  await popup.evaluate(()=>window.opener.postMessage({type:'TOUCHLUMO_INSTAGRAM_MESSAGING_AUTH',state:'a'.repeat(64),code:'wrong-origin'},'http://127.0.0.1:3212'));
  await popup.evaluate(url=>{location.href=url;},'http://127.0.0.1:3212/instagram/messaging/callback?state='+ 'b'.repeat(64)+'&code=wrong-state');
  await expect(popup.getByText('Returning to Touchlumo...')).toBeVisible();
  await page.evaluate(()=>window.postMessage({type:'TOUCHLUMO_INSTAGRAM_MESSAGING_AUTH',state:'a'.repeat(64),code:'wrong-source'},location.origin));
  expect(writes.filter(value=>value.path.endsWith('/unified/connect'))).toHaveLength(0);
  await popup.evaluate(url=>{location.href=url;},'http://127.0.0.1:3212/instagram/messaging/callback?state='+ 'a'.repeat(64)+'&code=correct-code');
  await expect(page.getByRole('heading',{name:'Choose your Instagram account'})).toBeVisible();
  expect(writes.filter(value=>value.path.endsWith('/unified/connect'))).toHaveLength(1);
  expect(writes.find(value=>value.path.endsWith('/unified/connect'))?.body.code).toBe('correct-code');
});

test('messaging survives real COOP opener severance and acknowledges one callback without persisting the code',async({page,context})=>{
  const writes=await fixture(page);
  await context.route('https://www.facebook.com/**',route=>route.fulfill({headers:{'Cross-Origin-Opener-Policy':'same-origin'},contentType:'text/html',body:'<p>Isolated provider sign-in</p>'}));
  await page.getByRole('button',{name:'Channels',exact:true}).click();
  const opened=page.waitForEvent('popup');await page.getByRole('button',{name:'Connect Instagram',exact:true}).click();const popup=await opened;
  await popup.waitForURL('https://www.facebook.com/**');expect(await popup.evaluate(()=>window.opener===null)).toBe(true);
  // Longer than the old closed-poll interval; a severed WindowProxy must not cancel.
  await page.waitForTimeout(750);await expect(page.getByRole('button',{name:'Cancel connection',exact:true})).toBeVisible();
  await expect(page.getByText('Instagram connection was cancelled.',{exact:true})).toHaveCount(0);
  const closed=popup.waitForEvent('close');
  await popup.goto('http://127.0.0.1:3212/instagram/messaging/callback?state='+'a'.repeat(64)+'&code=coop-private-code');
  expect(await popup.evaluate(()=>window.opener===null)).toBe(true);
  await expect(page.getByRole('heading',{name:'Choose your Instagram account'})).toBeVisible();await closed;
  const connects=writes.filter(value=>value.path.endsWith('/unified/connect'));expect(connects).toHaveLength(1);expect(connects[0].body.code).toBe('coop-private-code');
  expect(await page.evaluate(()=>JSON.stringify([Object.entries(localStorage),Object.entries(sessionStorage)]).includes('coop-private-code'))).toBe(false);
});

test('messaging channel rejects a hostile origin and mismatched state before accepting the real callback',async({page,context})=>{
  const writes=await fixture(page);
  await context.route('https://www.facebook.com/**',route=>route.fulfill({headers:{'Cross-Origin-Opener-Policy':'same-origin'},contentType:'text/html',body:'<p>Isolated provider sign-in</p>'}));
  await page.getByRole('button',{name:'Channels',exact:true}).click();
  const opened=page.waitForEvent('popup');await page.getByRole('button',{name:'Connect Instagram',exact:true}).click();const popup=await opened;await popup.waitForURL('https://www.facebook.com/**');
  await popup.evaluate(()=>{const channel=new BroadcastChannel('touchlumo-instagram-messaging:'+'a'.repeat(64));channel.postMessage({type:'TOUCHLUMO_INSTAGRAM_MESSAGING_AUTH',state:'a'.repeat(64),code:'hostile-origin'});channel.close();});
  await page.evaluate(()=>{const channel=new BroadcastChannel('touchlumo-instagram-messaging:'+'a'.repeat(64));channel.postMessage({type:'TOUCHLUMO_INSTAGRAM_MESSAGING_AUTH',state:'b'.repeat(64),code:'wrong-state'});channel.postMessage({type:'WRONG_CALLBACK',state:'a'.repeat(64),code:'wrong-type'});channel.close();});
  await popup.goto('http://127.0.0.1:3212/instagram/messaging/callback?state='+'b'.repeat(64)+'&code=wrong-channel');
  await expect(popup.getByText('Returning to Touchlumo...')).toBeVisible();await expect(page.getByRole('button',{name:'Cancel connection',exact:true})).toBeVisible();expect(writes.filter(value=>value.path.endsWith('/unified/connect'))).toHaveLength(0);
  await popup.goto('http://127.0.0.1:3212/instagram/messaging/callback?state='+'a'.repeat(64)+'&code=correct-channel');
  await expect(page.getByRole('heading',{name:'Choose your Instagram account'})).toBeVisible();const connects=writes.filter(value=>value.path.endsWith('/unified/connect'));expect(connects).toHaveLength(1);expect(connects[0].body.code).toBe('correct-channel');
});

test('explicit messaging cancellation removes the receiver and late isolated callbacks never claim return',async({page,context})=>{
  const writes=await fixture(page);
  await context.route('https://www.facebook.com/**',route=>route.fulfill({headers:{'Cross-Origin-Opener-Policy':'same-origin'},contentType:'text/html',body:'<p>Isolated provider sign-in</p>'}));
  await page.getByRole('button',{name:'Channels',exact:true}).click();const opened=page.waitForEvent('popup');await page.getByRole('button',{name:'Connect Instagram',exact:true}).click();const popup=await opened;await popup.waitForURL('https://www.facebook.com/**');
  await page.getByRole('button',{name:'Cancel connection',exact:true}).click();await expect(page.getByText('Instagram connection was cancelled.',{exact:true})).toBeVisible();
  const late=await context.newPage();await late.goto('http://127.0.0.1:3212/instagram/messaging/callback?state='+'a'.repeat(64)+'&code=late-private-code');
  await expect(late.getByText('Returning to Touchlumo...')).toBeVisible();await expect(page.getByRole('heading',{name:'Choose your Instagram account'})).toHaveCount(0);
  await expect(late.getByText('Touchlumo did not receive this connection attempt. Return to Channels and try again.')).toBeVisible({timeout:12000});
  expect(writes.filter(value=>value.path.endsWith('/unified/connect'))).toHaveLength(0);await late.close();
});

test('messaging popup workspace change and timeout clean up without accepting a late callback',async({page,context})=>{
  const writes=await fixture(page,{twoWorkspaces:true});await context.route('https://www.facebook.com/**',route=>route.fulfill({headers:{'Cross-Origin-Opener-Policy':'same-origin'},contentType:'text/html',body:'<p>Isolated provider sign-in</p>'}));
  await page.getByRole('button',{name:'Channels',exact:true}).click();const opened=page.waitForEvent('popup');await page.getByRole('button',{name:'Connect Instagram',exact:true}).click();const popup=await opened;await popup.waitForURL('https://www.facebook.com/**');
  await page.getByLabel('Current workspace').selectOption('77777777-7777-4777-8777-777777777777');
  await page.evaluate(()=>{const channel=new BroadcastChannel('touchlumo-instagram-messaging:'+'a'.repeat(64));channel.postMessage({type:'TOUCHLUMO_INSTAGRAM_MESSAGING_AUTH',state:'a'.repeat(64),code:'old-workspace-code'});channel.close();});
  await expect(page.getByRole('button',{name:'Connect Instagram',exact:true})).toBeVisible();expect(writes.filter(value=>value.path.endsWith('/unified/connect'))).toHaveLength(0);
  await page.clock.install();await page.getByRole('button',{name:'Connect Instagram',exact:true}).click();await expect(page.getByRole('button',{name:'Cancel connection',exact:true})).toBeVisible();await page.clock.fastForward(600001);
  await expect(page.getByText('The connection attempt timed out. Please try again.')).toBeVisible();
  await page.evaluate(()=>{const channel=new BroadcastChannel('touchlumo-instagram-messaging:'+'a'.repeat(64));channel.postMessage({type:'TOUCHLUMO_INSTAGRAM_MESSAGING_AUTH',state:'a'.repeat(64),code:'expired-code'});channel.close();});
  await expect(page.getByRole('heading',{name:'Choose your Instagram account'})).toHaveCount(0);expect(writes.filter(value=>value.path.endsWith('/unified/connect'))).toHaveLength(0);
});

test('unavailable BroadcastChannel retains opener transport and detached callback fails honestly',async({page,context})=>{
  await context.addInitScript(()=>{Object.defineProperty(window,'BroadcastChannel',{value:class{constructor(){throw new Error('Unavailable');}},configurable:true});});
  const writes=await fixture(page);await context.route('https://www.facebook.com/**',route=>route.fulfill({contentType:'text/html',body:`<script>location.href='http://127.0.0.1:3212/instagram/messaging/callback?state=${'a'.repeat(64)}&code=opener-fallback-code'</script>`}));
  await page.getByRole('button',{name:'Channels',exact:true}).click();await page.getByRole('button',{name:'Connect Instagram',exact:true}).click();await expect(page.getByRole('heading',{name:'Choose your Instagram account'})).toBeVisible();expect(writes.filter(value=>value.path.endsWith('/unified/connect'))).toHaveLength(1);
  const detached=await context.newPage();await detached.goto('http://127.0.0.1:3212/instagram/messaging/callback?state='+'b'.repeat(64)+'&code=detached-code');expect(await detached.evaluate(()=>window.opener)).toBe(null);
  await expect(detached.getByText('Touchlumo did not receive this connection attempt. Return to Channels and try again.')).toBeVisible({timeout:12000});await expect(detached.getByText('Sign-in returned to Touchlumo. Continue there to choose your account.')).toHaveCount(0);await detached.close();
});

test('content authorization remains separate and never claims messaging is connected',async({page,context})=>{
  const writes=await fixture(page,{content:true,messagingStatus:'disconnected'});
  await context.route('https://www.instagram.com/**',route=>route.fulfill({contentType:'text/html',body:`<script>location.href='http://127.0.0.1:3212/instagram/callback?state=${'a'.repeat(64)}&code=content-code'</script>`}));
  await page.getByRole('button',{name:'Channels',exact:true}).click();
  await expect(page.getByText('Messages not connected',{exact:true})).toBeVisible();
  await expect(page.getByText('Posts and insights enabled',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Enable posts and insights',exact:true}).click();
  await expect(page.getByText('Instagram posts and insights connected.',{exact:true})).toBeVisible();
  expect(writes.find(value=>value.path.endsWith('/connect'))).toEqual({path:`/v1/instagram/${workspace}/connect`,body:{state:'a'.repeat(64),code:'content-code'}});
  expect(writes.some(value=>value.path.includes('/unified/'))).toBe(false);
  await expect(page.getByText('Messages not connected',{exact:true})).toBeVisible();
});

test('switching workspaces discards pending account choices and connects only the selected workspace',async({page,context})=>{
  const writes=await fixture(page,{twoWorkspaces:true}),other='77777777-7777-4777-8777-777777777777';
  await context.route('https://www.facebook.com/**',route=>route.fulfill({contentType:'text/html',body:`<script>location.href='http://127.0.0.1:3212/instagram/messaging/callback?state=${'a'.repeat(64)}&code=fixture-code'</script>`}));
  await page.getByRole('button',{name:'Channels',exact:true}).click();await page.getByRole('button',{name:'Connect Instagram',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Choose your Instagram account'})).toBeVisible();
  await page.screenshot({path:'.data/instagram/messaging-choice-desktop.png',fullPage:true});
  await page.setViewportSize({width:390,height:844});await page.screenshot({path:'.data/instagram/messaging-choice-mobile.png',fullPage:true});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.setViewportSize({width:1280,height:900});
  await page.getByLabel('Current workspace').selectOption(other);
  await expect(page.getByRole('heading',{name:'Choose your Instagram account'})).toHaveCount(0);
  await page.getByRole('button',{name:'Connect Instagram',exact:true}).click();
  await page.getByLabel('Account for this workspace').selectOption('17841400000000002');await page.getByRole('button',{name:'Connect selected account'}).click();
  await expect(page.getByText('Instagram messaging connected.',{exact:true})).toBeVisible();
  const selections=writes.filter(value=>value.path.endsWith('/unified/select'));
  expect(selections).toHaveLength(1);expect(selections[0].path).toBe(`/v1/instagram/${other}/unified/select`);
  await page.getByLabel('Current workspace').selectOption(workspace);
  await expect(page.getByText('@customer_two',{exact:true})).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Connect Instagram',exact:true})).toBeVisible();
});

test('content tools show real account choice, confirm public actions, distinguish missing insights and stage photos',async({page})=>{
  const writes=await fixture(page,{content:true});
  await page.route('https://photos.example.net/photo.jpg',route=>route.fulfill({contentType:'image/png',body:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6u0AAAAASUVORK5CYII=','base64')}));
  await page.getByRole('button',{name:'Channels',exact:true}).click();await expect(page.getByLabel('Instagram account',{exact:true})).toHaveValue('44444444-4444-4444-8444-444444444444');
  await page.getByRole('button',{name:'Load posts',exact:true}).click();await page.getByRole('button',{name:'View comments',exact:true}).click();await expect(page.getByText('Can you tell me more?')).toBeVisible();
  await page.getByLabel('Reply to comment 18000000000000002').fill('Happy to help');
  page.once('dialog',dialog=>dialog.dismiss());await page.getByRole('button',{name:'Publish reply',exact:true}).click();expect(writes.filter(item=>item.path.endsWith('/actions'))).toHaveLength(0);
  page.once('dialog',dialog=>dialog.accept());await page.getByRole('button',{name:'Publish reply',exact:true}).click();await expect(page.getByText('Reply published on Instagram.',{exact:true})).toBeVisible();
  page.once('dialog',dialog=>dialog.accept());await page.getByRole('button',{name:'Hide comment',exact:true}).click();await expect(page.getByText('Hidden',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Insights',exact:true}).click();await page.getByRole('button',{name:'Load insights',exact:true}).click();await expect(page.getByText('Unavailable',{exact:true})).toBeVisible();await expect(page.getByText('123',{exact:true})).toBeVisible();await expect(page.getByText('0',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Publish a photo',exact:true}).click();await page.getByText('Use an image URL instead',{exact:true}).click();await page.getByLabel('Public photo URL').fill('https://photos.example.net/photo.jpg');await page.getByLabel('Caption',{exact:true}).fill('Photo for review');await page.getByLabel('Alternative text').fill('A square test image');
  await page.getByRole('button',{name:'Preview photo',exact:true}).click();await expect(page.getByRole('button',{name:'Prepare photo',exact:true})).toBeEnabled();
  await page.getByRole('button',{name:'Prepare photo',exact:true}).click();await expect(page.getByRole('button',{name:'Publish now',exact:true})).toHaveCount(0);
  await page.getByRole('button',{name:'Check photo readiness',exact:true}).click();await expect(page.getByRole('button',{name:'Publish now',exact:true})).toBeVisible();
  page.once('dialog',dialog=>dialog.dismiss());await page.getByRole('button',{name:'Publish now',exact:true}).click();expect(writes.filter(item=>item.path.endsWith('/publish'))).toHaveLength(0);
  page.once('dialog',dialog=>dialog.accept());await page.getByRole('button',{name:'Publish now',exact:true}).click();await expect(page.getByText('Photo published on Instagram.',{exact:true})).toBeVisible();expect(writes.filter(item=>item.path.endsWith('/publish'))).toHaveLength(1);
  await page.screenshot({path:'.data/instagram/content-desktop.png',fullPage:true});await page.setViewportSize({width:390,height:844});await page.screenshot({path:'.data/instagram/content-mobile.png',fullPage:true});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});
test('viewers can read comments and insights but cannot publish or moderate',async({page})=>{
  const writes=await fixture(page,{role:'viewer',content:true});await page.getByRole('button',{name:'Channels',exact:true}).click();await page.getByRole('button',{name:'Load posts',exact:true}).click();await page.getByRole('button',{name:'View comments',exact:true}).click();await expect(page.getByText('Can you tell me more?')).toBeVisible();await expect(page.getByRole('button',{name:'Publish reply',exact:true})).toHaveCount(0);await expect(page.getByRole('button',{name:'Hide comment',exact:true})).toHaveCount(0);
  await page.getByRole('button',{name:'Publish a photo',exact:true}).click();await expect(page.getByText('Only the workspace owner can publish photos.')).toBeVisible();expect(writes).toHaveLength(0);
});

test('computer photo stays local until preparation and publishing still needs confirmation',async({page})=>{
  const writes=await fixture(page,{content:true});
  await page.getByRole('button',{name:'Channels',exact:true}).click();
  await page.getByRole('button',{name:'Publish a photo',exact:true}).click();
  const picker=page.getByLabel('Choose photo from computer');
  await picker.setInputFiles({name:'invalid.jpg',mimeType:'image/jpeg',buffer:Buffer.from('not an image')});
  await expect(page.getByText('Choose a JPEG photo. Other image formats are not supported.')).toBeVisible();
  await expect(page.getByRole('button',{name:'Prepare photo',exact:true})).toBeDisabled();
  expect(writes).toHaveLength(0);
  const data=await page.evaluate(()=>{const c=document.createElement('canvas');c.width=1080;c.height=1080;const ctx=c.getContext('2d')!;ctx.fillStyle='#243b32';ctx.fillRect(0,0,1080,1080);ctx.fillStyle='#b9f36b';ctx.beginPath();ctx.arc(800,250,320,0,2*Math.PI);ctx.fill();ctx.fillStyle='#fff';ctx.font='bold 78px sans-serif';ctx.fillText('A little closer.',80,760);ctx.font='32px sans-serif';ctx.fillText('A preview of your next post',80,830);return c.toDataURL('image/jpeg').split(',')[1];});
  await picker.setInputFiles({name:'customer-photo.jpg',mimeType:'image/jpeg',buffer:Buffer.from(data,'base64')});
  await expect(page.getByRole('img',{name:'Photo preview',exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Prepare photo',exact:true})).toBeEnabled();
  await page.getByLabel('Caption',{exact:true}).fill('A preview from my computer.');
  expect(writes).toHaveLength(0);
  await page.screenshot({path:'.data/instagram/photo-picker-desktop.png',fullPage:true});
  await page.setViewportSize({width:390,height:844});
  await page.screenshot({path:'.data/instagram/photo-picker-mobile.png',fullPage:true});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.getByRole('button',{name:'Prepare photo',exact:true}).click();
  await expect(page.getByRole('button',{name:'Check photo readiness',exact:true})).toBeVisible();
  expect(writes.filter(item=>item.path.endsWith('/photo-upload'))).toHaveLength(1);
  const preparation=writes.find(item=>item.path.endsWith('/photos'))!;
  expect(preparation.body).toMatchObject({uploadRef:'private-upload-reference',caption:'A preview from my computer.'});
  expect(preparation.body).not.toHaveProperty('imageUrl');
  expect(writes.filter(item=>item.path.endsWith('/publish'))).toHaveLength(0);
  await page.getByRole('button',{name:'Check photo readiness',exact:true}).click();
  page.once('dialog',dialog=>dialog.dismiss());await page.getByRole('button',{name:'Publish now',exact:true}).click();
  expect(writes.filter(item=>item.path.endsWith('/publish'))).toHaveLength(0);
});

test('content-only inbox does not claim messaging is connected or report an empty Meta conversation check',async({page})=>{
  const writes=await fixture(page,{content:true,empty:true,messagingStatus:'disconnected'});
  await page.getByRole('button',{name:/^Inbox/}).click();await page.getByRole('button',{name:'Instagram',exact:true}).click();
  const inbox=page.getByRole('region',{name:'Instagram inbox'});
  await expect(inbox.getByText('Connected',{exact:true})).toHaveCount(0);await expect(inbox.getByRole('heading',{name:'Bring Instagram into your inbox'})).toBeVisible();
  await inbox.getByRole('button',{name:'Refresh messages',exact:true}).click();
  await expect(inbox.getByText('Connect Instagram messaging in Channels to receive and reply to messages.')).toBeVisible();
  expect(writes.filter(value=>value.path.endsWith('/sync'))).toHaveLength(0);await expect(inbox.getByText(/No conversations were returned by Instagram/)).toHaveCount(0);
  await inbox.getByRole('button',{name:'Connect Instagram',exact:true}).click();await expect(page.getByText('Messages not connected',{exact:true})).toBeVisible();await expect(page.getByText('Posts and insights enabled',{exact:true})).toBeVisible();
});

test('legacy inbox configuration without messaging metadata preserves the existing connected status',async({page})=>{
  const writes=await fixture(page,{content:true,empty:true});
  await page.route(`**/v1/instagram/${workspace}/configuration`,route=>route.fulfill({json:{enabled:true,schemaReady:true,connections:[{id:'44444444-4444-4444-8444-444444444444',display_name:'legacy_account',status:'connected'}]}}));
  await page.getByRole('button',{name:/^Inbox/}).click();await page.getByRole('button',{name:'Instagram',exact:true}).click();
  const inbox=page.getByRole('region',{name:'Instagram inbox'});await expect(inbox.getByText('Connected',{exact:true})).toBeVisible();
  await inbox.getByRole('button',{name:'Refresh messages',exact:true}).click();await expect(inbox.getByText('No conversations were returned by Instagram. Your account is connected; available messages will appear here when received.')).toBeVisible();expect(writes.filter(value=>value.path.endsWith('/sync'))).toHaveLength(1);
});

test('connected empty inbox offers clear status and connection management in both themes',async({page})=>{
  await fixture(page,{content:true,empty:true});
  await page.getByRole('button',{name:/^Inbox/}).click();await page.getByRole('button',{name:'Instagram',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Ready for your first conversation'})).toBeVisible();
  await page.getByRole('button',{name:'Refresh messages',exact:true}).click();
  await expect(page.getByText('No conversations were returned by Instagram. Your account is connected; available messages will appear here when received.')).toBeVisible();
  await expect(page.getByText(/Last checked/)).toBeVisible();
  await page.screenshot({path:'.data/instagram/empty-inbox-desktop.png',fullPage:true});
  await page.evaluate(()=>{document.documentElement.dataset.theme='light';});
  await page.screenshot({path:'.data/instagram/empty-inbox-light.png',fullPage:true});
  await page.setViewportSize({width:390,height:844});await page.screenshot({path:'.data/instagram/empty-inbox-mobile.png',fullPage:true});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.getByRole('button',{name:'Manage connection',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Connected channels'})).toBeVisible();
});

for(const received of [0,2])test(`incomplete Instagram scan with ${received} messages is never presented as a complete empty or successful sync`,async({page})=>{
  await fixture(page,{content:true,empty:received===0,syncIncomplete:true,syncReceived:received});
  await page.getByRole('button',{name:/^Inbox/}).click();await page.getByRole('button',{name:'Instagram',exact:true}).click();await page.getByRole('button',{name:'Refresh messages',exact:true}).click();
  await expect(page.getByText(received?'Some available messages were synced, but the Instagram check is incomplete. More conversations may be available.':'The Instagram check is incomplete. We cannot confirm whether more conversations are available.')).toBeVisible();
  await expect(page.getByText('No conversations were returned by Instagram. Your account is connected; available messages will appear here when received.')).toHaveCount(0);
  await expect(page.getByText('Available incoming Instagram messages are now synced.')).toHaveCount(0);
});

test('provider errors take precedence over incomplete Instagram scan status',async({page})=>{
  await fixture(page,{content:true,empty:true,syncIncomplete:true,syncProblem:'Instagram could not provide messages (code 1).'});
  await page.getByRole('button',{name:/^Inbox/}).click();await page.getByRole('button',{name:'Instagram',exact:true}).click();await page.getByRole('button',{name:'Refresh messages',exact:true}).click();
  await expect(page.getByText('@chosen_by_customer: Instagram could not provide messages (code 1).')).toBeVisible();
  await expect(page.getByText('The Instagram check is incomplete. We cannot confirm whether more conversations are available.')).toHaveCount(0);
});
