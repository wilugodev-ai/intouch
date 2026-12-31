import {test,expect,type Page} from '@playwright/test';
import {readFileSync,existsSync} from 'node:fs';
import {parseEnv} from 'node:util';
import {randomBytes} from 'node:crypto';
const env=existsSync('.env.test.local')?parseEnv(readFileSync('.env.test.local','utf8')):{},url=env.SUPABASE_URL,key=env.SUPABASE_SERVICE_ROLE_KEY;
async function remote(path:string,method='GET',body?:unknown){const response=await fetch(url+path,{method,headers:{apikey:key,Authorization:`Bearer ${key}`,'Content-Type':'application/json',Prefer:'return=representation'},...(body===undefined?{}:{body:JSON.stringify(body)})});if(!response.ok)throw Error(`Fixture failed ${response.status}`);const text=await response.text();return text?JSON.parse(text):null;}
async function account(){const email=`touchlumo-whatsapp-test-${randomBytes(8).toString('hex')}@example.com`,password=randomBytes(24).toString('base64url'),user=await remote('/auth/v1/admin/users','POST',{email,password,email_confirm:true});return {...user,email,password};}
async function login(page:Page,user:{email:string;password:string}){await page.goto('/');await page.getByLabel('Email',{exact:true}).fill(user.email);await page.getByLabel('Password',{exact:true}).fill(user.password);await page.getByRole('button',{name:'Sign in',exact:true}).click();}
async function cleanup(user:string){const memberships=await remote(`/rest/v1/workspace_members?user_id=eq.${user}&role=eq.owner&select=workspace_id`);for(const member of memberships)await remote(`/rest/v1/workspaces?id=eq.${member.workspace_id}`,'DELETE');await remote(`/auth/v1/admin/users/${user}`,'DELETE');}

test('WhatsApp embedded signup survives returning to the app and preserves safe retry requests',async({page,request,browser})=>{
  test.skip(!url||!key,'Configure Supabase test credentials.');test.setTimeout(120000);const owner=await account(),viewer=await account();
  let workspace='';const connectRequests:Record<string,unknown>[]=[],sendRequests:Record<string,unknown>[]=[],connection='33333333-3333-4333-8333-333333333333',thread='44444444-4444-4444-8444-444444444444';let connected=false,failedOnce=false;
  const messages=[{id:'inbound',body:'Customer says hello',direction:'inbound',created_at:new Date().toISOString(),delivery_status:'received',kind:'text'}];
  async function mock(p:Page,role='owner'){
    await p.route('https://connect.facebook.net/en_US/sdk.js',route=>route.fulfill({contentType:'application/javascript',body:`window.FB={init:function(){},login:function(callback){window.finishWhatsAppSignup=function(){window.dispatchEvent(new MessageEvent('message',{origin:'https://evil.example',data:JSON.stringify({type:'WA_EMBEDDED_SIGNUP',event:'FINISH',data:{waba_id:'111111',phone_number_id:'999999'}})}));callback({authResponse:{code:'test-code'}});setTimeout(function(){window.dispatchEvent(new MessageEvent('message',{origin:'https://www.facebook.com',data:JSON.stringify({type:'WA_EMBEDDED_SIGNUP',event:'FINISH',data:{waba_id:'654321',phone_number_id:'123456'}})}));},0);};}};`}));
    await p.route('**/v1/whatsapp/**',async route=>{const req=route.request(),path=new URL(req.url()).pathname;let body:unknown;
      if(path.endsWith('/configuration'))body={enabled:true,schemaReady:true,role,appId:'123456',configId:'987654',version:'v25.0',connections:connected?[{id:connection,display_name:'Own business number',phone_number:'+15551112222',status:'connected'}]:[]};
      else if(path.endsWith('/signup'))body={state:'a'.repeat(64)};
      else if(path.endsWith('/connect')){connectRequests.push(req.postDataJSON());connected=true;body={id:connection,status:'connected'};}
      else if(path.endsWith('/conversations'))body={rows:[{id:thread,contact_id:'customer',connection_id:connection,external_participant:'15551234567',contact:{name:'WhatsApp customer'},status:'Open',canReply:true}],total:1,page:0,pageSize:25};
      else if(path.endsWith('/messages')&&req.method()==='POST'){const value=req.postDataJSON();sendRequests.push(value);if(value.body==='Uncertain reply'&&!failedOnce){failedOnce=true;await route.abort('failed');return;}const message={id:String(value.requestId),body:value.body,direction:'outbound',created_at:new Date().toISOString(),delivery_status:value.body==='Uncertain reply'?'unknown':'accepted',kind:'text'};if(!messages.some(item=>item.id===message.id))messages.push(message);body=message;}
      else if(path.endsWith('/messages'))body={rows:messages,total:messages.length,page:0,pageSize:50,canReply:true};
      else{await route.fulfill({status:404,json:{message:'Not found'}});return;}
      await route.fulfill({status:req.method()==='POST'?201:200,json:body});
    });
  }
  try{
    const token=(await remote('/auth/v1/token?grant_type=password','POST',{email:owner.email,password:owner.password})).access_token;
    const created=await request.post('http://127.0.0.1:4100/v1/workspaces',{headers:{Authorization:`Bearer ${token}`},data:{name:'WhatsApp UI verification'}});workspace=(await created.json()).id;
    await remote('/rest/v1/workspace_members','POST',{workspace_id:workspace,user_id:viewer.id,role:'viewer'});await mock(page);await login(page,owner);
    await page.getByRole('button',{name:'Channels',exact:true}).click();const section=page.getByRole('region',{name:'WhatsApp connections'});await section.getByLabel('WhatsApp registration PIN',{exact:true}).fill('123456');await section.getByRole('button',{name:'Connect WhatsApp',exact:true}).click();
    await expect(section.getByRole('button',{name:'Connecting with Meta...',exact:true})).toBeDisabled();
    // Returning from the Meta popup recovers the same Supabase session and emits SIGNED_IN.
    // Observe the actual SDK notification rather than invoking the CRM handler directly.
    await page.evaluate(async()=>{
      const storageKey=Object.keys(localStorage).find(key=>key.startsWith('sb-')&&key.endsWith('-auth-token'));
      if(!storageKey||document.visibilityState!=='visible')throw Error('Expected a visible authenticated page');
      await new Promise<void>((resolve,reject)=>{
        const channel=new BroadcastChannel(storageKey),timer=setTimeout(()=>{channel.close();reject(Error('Session recovery did not emit SIGNED_IN'));},10000);
        channel.onmessage=event=>{if(event.data?.event==='SIGNED_IN'){clearTimeout(timer);channel.close();resolve();}};
        window.dispatchEvent(new Event('visibilitychange'));
      });
      await new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())));
    });
    await expect(section.getByRole('button',{name:'Connecting with Meta...',exact:true})).toBeDisabled();
    await expect(section.getByLabel('WhatsApp registration PIN',{exact:true})).toHaveValue('123456');
    await page.evaluate(()=>(window as unknown as {finishWhatsAppSignup:()=>void}).finishWhatsAppSignup());
    await expect(section.getByText('WhatsApp connected.',{exact:true})).toBeVisible();expect(connectRequests).toHaveLength(1);expect(connectRequests[0]).toMatchObject({wabaId:'654321',phoneId:'123456',code:'test-code',pin:'123456',state:'a'.repeat(64)});expect(await section.getByLabel('WhatsApp registration PIN',{exact:true}).inputValue()).toBe('');expect(await page.evaluate(()=>Object.values(localStorage).some(value=>value.includes('test-code')))).toBe(false);
    await page.getByRole('button',{name:'Inbox',exact:true}).click();await page.getByRole('button').filter({hasText:'WhatsApp customer'}).click();await expect(page.getByText('Customer says hello',{exact:true})).toBeVisible();await page.getByLabel('WhatsApp reply',{exact:true}).fill('A helpful reply');await page.getByRole('button',{name:'Send reply',exact:true}).click();await expect(page.getByText('A helpful reply',{exact:true})).toBeVisible();await expect(page.getByRole('status')).toContainText('accepted the reply');
    await page.getByLabel('WhatsApp reply',{exact:true}).fill('Uncertain reply');await page.getByRole('button',{name:'Send reply',exact:true}).click();await expect(page.getByRole('button',{name:'Send reply',exact:true})).toBeEnabled();await page.getByRole('button',{name:'Send reply',exact:true}).click();await expect(page.getByRole('status')).toContainText('Delivery is not confirmed');const retries=sendRequests.filter(value=>value.body==='Uncertain reply');expect(retries).toHaveLength(2);expect(retries[0].requestId).toBe(retries[1].requestId);
    await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTruthy();await page.screenshot({path:'.data/whatsapp-inbox-mobile.png',fullPage:true});
    const context=await browser.newContext();try{const p=await context.newPage();await mock(p,'viewer');await login(p,viewer);await p.getByRole('button',{name:'Channels',exact:true}).click();await expect(p.getByRole('button',{name:'Connect WhatsApp',exact:true})).toHaveCount(0);await expect(p.getByRole('button',{name:'Disconnect',exact:true})).toHaveCount(0);await p.getByRole('button',{name:'Inbox',exact:true}).click();await p.getByRole('button').filter({hasText:'WhatsApp customer'}).click();await expect(p.getByText('Customer says hello',{exact:true})).toBeVisible();await expect(p.getByLabel('WhatsApp reply',{exact:true})).toHaveCount(0);}finally{await context.close();}
  }finally{await cleanup(owner.id);await cleanup(viewer.id);}
});

test('WhatsApp setup stays unavailable without platform configuration and never fabricates a connection',async({page,request})=>{
  test.skip(!url||!key,'Configure Supabase test credentials.');const user=await account();
  try{const token=(await remote('/auth/v1/token?grant_type=password','POST',{email:user.email,password:user.password})).access_token;await request.post('http://127.0.0.1:4100/v1/workspaces',{headers:{Authorization:`Bearer ${token}`},data:{name:'WhatsApp unavailable verification'}});await login(page,user);await page.getByRole('button',{name:'Channels',exact:true}).click();await expect(page.getByText('WhatsApp connections are being prepared. Please try again later.',{exact:true})).toBeVisible();await expect(page.getByRole('button',{name:'Connect WhatsApp',exact:true})).toHaveCount(0);await page.getByRole('button',{name:'Inbox',exact:true}).click();await expect(page.getByText('No WhatsApp conversations yet.',{exact:true})).toBeVisible();}finally{await cleanup(user.id);}
});
