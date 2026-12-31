import {test,expect,type Page} from '@playwright/test';
import {readFileSync} from 'node:fs';

const workspace='11111111-1111-4111-8111-111111111111';
const contact='22222222-2222-4222-8222-222222222222';
const user={id:'33333333-3333-4333-8333-333333333333',email:'language-fixture@example.com',aud:'authenticated',role:'authenticated',app_metadata:{provider:'email',providers:['email']},user_metadata:{},created_at:'2026-01-01T00:00:00Z'};
const person={id:contact,name:'Welcome back',email:'customer@example.com',phone:'+15551234567',company:'Inbox',tags:['New'],website:'',assigned_to:null,status:'Lead',birth_month:11,birth_day:8,birth_year:null,preferred_channel:'none',marketing_email:false,marketing_whatsapp:false};
const stages=[{name:'New',kind:'open',position:0}];
const snapshot={members:[{user_id:user.id,email:user.email,role:'owner'}],pipeline_stages:stages,contacts:[person],deals:[],tasks:[],conversations:[],messages:[],channel_connections:[]};
const mutations:{path:string;body:Record<string,unknown>}[]=[];
test.beforeEach(()=>{mutations.length=0;});

async function fixture(page:Page) {
  await page.route('https://fonts.googleapis.com/**',route=>route.fulfill({body:'',contentType:'text/css'}));
  await page.route('https://connect.facebook.net/**',route=>route.fulfill({body:'window.FB={init(){},login(){}};',contentType:'application/javascript'}));
  await page.route('**/auth/v1/**',async route=>{
    const path=new URL(route.request().url()).pathname;
    const expires=Math.floor(Date.now()/1000)+3600;
    const jwt=[Buffer.from(JSON.stringify({alg:'HS256',typ:'JWT'})).toString('base64url'),Buffer.from(JSON.stringify({sub:user.id,email:user.email,aud:'authenticated',role:'authenticated',exp:expires,iat:expires-3600})).toString('base64url'),'fixture'].join('.');
    if(path.endsWith('/token'))await route.fulfill({json:{access_token:jwt,refresh_token:'fixture-refresh',expires_in:3600,expires_at:expires,token_type:'bearer',user}});
    else if(path.endsWith('/user'))await route.fulfill({json:user});
    else if(path.endsWith('/logout'))await route.fulfill({status:204});
    else if(path.endsWith('/settings'))await route.fulfill({json:{external:{email:true,google:false,apple:false}}});
    else await route.fulfill({json:{}});
  });
  await page.route('**/v1/**',async route=>{
    const request=route.request(),url=new URL(request.url()),path=url.pathname.replace(/^\/v1/,'');
    if(url.pathname.startsWith('/auth/v1/')){await route.fallback();return;}
    if(request.method()!=='GET')mutations.push({path,body:request.postDataJSON()});
    let data:unknown;
    if(path==='/workspaces')data=[{id:workspace,name:'Inbox'}];
    else if(path.endsWith('/snapshot'))data=snapshot;
    else if(path.includes('/records/contacts'))data={rows:[person],total:1,page:0,pageSize:25};
    else if(path.includes('/records/'))data={rows:[],total:0,page:0,pageSize:25};
    else if(path.endsWith('/profile'))data={contact:person,counts:{openTasks:0,deals:0,quotes:0,appointments:0,tickets:0}};
    else if(path.endsWith('/detail'))data={notes:[],activities:[{id:'history',summary:'Follow-up created: Welcome back',created_at:'2026-11-08T15:00:00Z'}]};
    else if(path.includes('/consent/'))data={current:{marketing_email:false,marketing_whatsapp:false},events:[]};
    else if(path.endsWith('/invitations')||path.endsWith('/runs'))data=[];
    else if(path.endsWith('/configuration'))data={enabled:true,schemaReady:true,role:'owner',appId:'fixture',configId:'fixture',connections:[{id:'fixture-connection',display_name:'Test sender',phone_number:'+15550000000',status:'connected'}]};
    else if(path.endsWith('/signup'))data={state:'a'.repeat(64)};
    else if(path.endsWith('/conversations'))data={rows:[{id:'fixture-thread',contact_id:contact,connection_id:'fixture-connection',external_participant:'15551234567',contact:{name:person.name},status:'Open',canReply:true}],total:1};
    else if(path.endsWith('/messages'))data={rows:[{id:'fixture-message',direction:'inbound',body:'Thank you!',created_at:'2026-11-08T15:00:00Z',delivery_status:'received'},{id:'fixture-reply',direction:'outbound',body:'Happy to help',created_at:'2026-11-08T15:01:00Z',delivery_status:'delivered'}],total:2,canReply:true};
    else if(path.endsWith('/reports'))data={contacts:1,won_value:1234500,won_count:1,lost_count:0,overdue_tasks:0,resolved_tickets:0,pipeline:[],team:[{email:user.email,role:'owner',open_tasks:0,overdue_tasks:0}]};
    else if(path.includes('/public/registration/'))data=request.method()==='POST'?{received:true}:{business:'Inbox',title:'My customer form',description:'Welcome back',revision:1,notice:{data:'Your information will be shared with Inbox to manage your customer record. Birthday and marketing choices are optional. Contact this business to request corrections or withdraw consent.',email:'I agree to receive promotional emails from Inbox.',whatsapp:'I agree to receive promotional WhatsApp messages from Inbox.',privacy_url:''}};
    else if(path.endsWith('/form'))data={title:'My customer form',description:'Welcome back',revision:1,enabled:true,link:'http://127.0.0.1:3100/register/fixture',privacy_url:''};
    else if(path.endsWith('/submissions'))data={rows:[],total:0};
    else if(path.startsWith('/business/')||path.endsWith('/files'))data={rows:[],total:0,page:0,pageSize:25};
    else if(path.endsWith('/contacts')&&request.method()==='POST')data={id:'new-fixture-contact'};
    else throw Error('Unexpected fixture API request: '+request.method()+' '+path);
    await route.fulfill({json:data});
  });
}

async function login(page:Page) {
  await fixture(page);await page.goto('/');
  await page.getByLabel('Email',{exact:true}).fill(user.email);
  await page.getByLabel('Password',{exact:true}).fill('test-only-password');
  await page.getByRole('button',{name:'Sign in',exact:true}).click();
  await expect(page.getByRole('heading',{name:'A little closer. Every day.'})).toBeVisible();
}

test('language switches immediately, preserves login fields, and persists across routes, reloads and tabs',async({page,context})=>{
  await fixture(page);await page.goto('/');
  const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));
  await page.getByLabel('Email',{exact:true}).fill('draft@example.com');
  await page.getByLabel('Password',{exact:true}).fill('unsaved-password');
  await page.getByLabel('Language',{exact:true}).selectOption('es');
  await expect(page.locator('html')).toHaveAttribute('lang','es');
  await expect(page.getByRole('heading',{name:'Te damos la bienvenida de nuevo'})).toBeVisible();
  await expect(page.getByLabel('Correo electrónico',{exact:true})).toHaveValue('draft@example.com');
  await expect(page.getByLabel('Contraseña',{exact:true})).toHaveValue('unsaved-password');
  const other=await context.newPage();await fixture(other);await other.goto('/privacy-policy');
  await expect(other.getByRole('heading',{name:'Política de privacidad',exact:true})).toBeVisible();
  await other.getByLabel('Idioma',{exact:true}).selectOption('en');
  await expect(page.getByRole('heading',{name:'Welcome back'})).toBeVisible();
  await page.getByLabel('Language',{exact:true}).selectOption('es');
  await page.reload();await expect(page.getByRole('button',{name:'Iniciar sesión',exact:true})).toBeVisible();
  await page.getByRole('link',{name:'Eliminación de datos',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Eliminación de datos',exact:true})).toBeVisible();
  await expect(page.getByRole('article')).toContainText('El estado permanece pendiente hasta que');
  expect(errors).toEqual([]);await other.close();
});

test('all workspace modules translate and customer content, draft replies and stored form values stay intact',async({page})=>{
  await login(page);await page.getByLabel('Language',{exact:true}).selectOption('es');
  await expect(page.getByLabel('Espacio de trabajo actual')).toHaveValue(workspace);
  await expect(page.getByLabel('Espacio de trabajo actual').locator('option:checked')).toHaveText('Inbox');
  const screens=[['Contactos','Todos los contactos'],['Tareas','Seguimientos'],['Oportunidades','Convierte conversaciones en clientes.'],['Informes','Informes'],['Automatizaciones','Automatizaciones'],['Cotizaciones','Cotizaciones'],['Citas','Citas'],['Solicitudes de soporte','Solicitudes de soporte'],['Registro','Tu formulario de registro de clientes'],['Equipo','Tu equipo'],['Canales','Conecta tu negocio con WhatsApp']];
  for(const [name,heading]of screens){await page.getByRole('button',{name,exact:true}).first().click();await expect(page.getByRole('heading',{name:heading}).first()).toBeVisible();}
  await page.getByRole('button',{name:'Bandeja de entrada',exact:true}).click();
  await page.getByRole('button').filter({hasText:'Welcome back'}).click();
  await expect(page.getByText('Thank you!',{exact:true})).toBeVisible();
  await expect(page.getByText('Entregado',{exact:false})).toBeVisible();
  await page.getByLabel('Respuesta de WhatsApp',{exact:true}).fill('My unsent reply');
  await page.getByLabel('Idioma',{exact:true}).selectOption('en');
  await expect(page.getByLabel('WhatsApp reply',{exact:true})).toHaveValue('My unsent reply');
  await page.getByRole('button',{name:'Contacts',exact:true}).click();
  await expect(page.getByText('Welcome back',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Add contact',exact:true}).click();
  const dialog=page.getByRole('dialog');
  await dialog.getByLabel('Full name',{exact:true}).fill('My draft customer');
  await dialog.getByLabel('Language',{exact:true}).selectOption('es');
  await expect(dialog.getByLabel('Nombre completo',{exact:true})).toHaveValue('My draft customer');
  await expect(dialog.getByLabel('Estado',{exact:true})).toHaveValue('Lead');
  await expect(dialog.getByLabel('Canal de contacto preferido',{exact:true})).toHaveValue('none');
  await dialog.getByRole('button',{name:'Guardar cambios',exact:true}).click();
  expect(mutations.findLast(value=>value.path.endsWith('/contacts'))?.body).toMatchObject({name:'My draft customer',status:'Lead',preferred_channel:'none'});
  await page.getByRole('button',{name:'Oportunidades',exact:true}).click();
  await expect(page.getByRole('heading',{name:'New',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Solicitudes de soporte',exact:true}).click();
  await page.getByRole('button',{name:'Nueva solicitud de soporte',exact:true}).click();
  await expect(page.getByRole('dialog').getByLabel('Prioridad',{exact:true})).toHaveValue('normal');
});

test('public registration translates live consent and submits original field values without changing customer text',async({page})=>{
  await fixture(page);await page.goto('/register/fixture');
  await page.getByLabel('Full name',{exact:true}).fill('My customer');
  await page.getByLabel('Email',{exact:true}).fill('customer@example.com');
  await page.getByLabel('Language',{exact:true}).selectOption('es');
  await expect(page.getByRole('heading',{name:'My customer form'})).toBeVisible();
  await expect(page.getByText('Welcome back',{exact:true})).toBeVisible();
  await expect(page.getByLabel('Nombre completo',{exact:true})).toHaveValue('My customer');
  await page.getByLabel('Canal de contacto preferido',{exact:true}).selectOption('email');
  await page.getByLabel('Acepto recibir correos electrónicos promocionales de Inbox.',{exact:true}).check();
  await page.getByLabel('Entiendo que mis datos se compartirán con Inbox para sus registros de clientes.',{exact:true}).check();
  await page.getByRole('button',{name:'Enviar mis datos',exact:true}).click();
  await expect(page.getByRole('heading',{name:'¡Gracias!'})).toBeVisible();
  expect(mutations.findLast(value=>value.path.includes('/public/registration/'))?.body.fields).toMatchObject({name:'My customer',email:'customer@example.com',preferred_channel:'email',marketing_email:true,marketing_whatsapp:false});
});

test('blocked storage keeps a usable language switch for the visit',async({page})=>{
  await page.addInitScript(()=>{Storage.prototype.getItem=()=>{throw new DOMException('blocked','SecurityError');};Storage.prototype.setItem=()=>{throw new DOMException('blocked','SecurityError');};});
  await fixture(page);await page.goto('/privacy-policy');
  await page.getByLabel('Language',{exact:true}).selectOption('es');
  await expect(page.getByRole('heading',{name:'Política de privacidad',exact:true})).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('lang','es');
  await page.getByLabel('Idioma',{exact:true}).selectOption('en');
  await expect(page.getByRole('heading',{name:'Privacy policy',exact:true})).toBeVisible();
});

test('customer pages, history and API errors change language, and sign-out retains the preference',async({page})=>{
  await login(page);await page.getByRole('button',{name:'Contacts',exact:true}).click();
  await page.getByRole('link',{name:'Open page for Welcome back',exact:true}).click();
  await page.getByLabel('Language',{exact:true}).selectOption('es');
  await expect(page.getByRole('heading',{name:'Welcome back',exact:true})).toBeVisible();
  await expect(page.getByText('Cumpleaños: 8 de noviembre',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Actividad',exact:true}).click();
  await expect(page.getByText('Seguimiento creado: Welcome back',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Archivos y documentos',exact:true}).click();
  await expect(page.getByText('Aún no hay archivos adjuntos.',{exact:true})).toBeVisible();
  await page.getByRole('link',{name:'Volver a contactos',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Contactos',exact:true})).toBeVisible();
  await page.route('**/v1/workspaces/*/records/contacts?**',route=>route.fulfill({status:403,json:{message:'Workspace access denied'}}));
  await page.getByRole('button',{name:'Tareas',exact:true}).click();
  await page.getByRole('button',{name:'Contactos',exact:true}).click();
  await expect(page.getByRole('main').getByRole('alert')).toContainText('Acceso al espacio de trabajo denegado');
  await page.getByLabel('Idioma',{exact:true}).selectOption('en');
  await expect(page.getByRole('main').getByRole('alert')).toContainText('Workspace access denied');
  await page.getByLabel('Language',{exact:true}).selectOption('es');
  await page.getByRole('button',{name:'Cerrar sesión',exact:true}).click();
  await expect(page.getByRole('button',{name:'Iniciar sesión',exact:true})).toBeVisible();
  await expect(page.getByLabel('Idioma',{exact:true})).toHaveValue('es');
});

test('report downloads and printable quotes use the selected language',async({page})=>{
  await login(page);await page.getByLabel('Language',{exact:true}).selectOption('es');
  await page.getByRole('button',{name:'Informes',exact:true}).click();
  const downloadPromise=page.waitForEvent('download');
  await page.getByRole('button',{name:'Exportar CSV',exact:true}).click();
  const download=await downloadPromise;
  const csv=readFileSync((await download.path())!,'utf8');
  expect(csv).toContain('Informe de ventas de Touchlumo (USD)');
  expect(csv).toContain('Propietario');
  await page.route('**/v1/business/*/quotes?**',route=>route.fulfill({json:{rows:[{id:'quote-fixture',title:'My quote',status:'draft',contact:person,items:[{description:'My service',quantity:1,unit_cents:2500}],tax_bps:0,total_cents:2500,valid_until:'2026-12-01',notes:'Thank you!'}],total:1}}));
  await page.getByRole('button',{name:'Cotizaciones',exact:true}).click();
  const popupPromise=page.waitForEvent('popup');
  await page.getByRole('button',{name:'Imprimir / PDF',exact:true}).click();
  const popup=await popupPromise;
  await expect(popup.locator('html')).toHaveAttribute('lang','es');
  await expect(popup.getByRole('columnheader',{name:'Descripción',exact:true})).toBeVisible();
  await expect(popup.getByText('My service',{exact:true})).toBeVisible();
  await expect(popup.getByText('Thank you!',{exact:true})).toBeVisible();
  await popup.close();
});

test('Spanish screens fit mobile widths and all appearance palettes',async({page})=>{
  await fixture(page);await page.setViewportSize({width:390,height:844});await page.goto('/');
  await page.getByLabel('Language',{exact:true}).selectOption('es');
  for(const palette of ['navy','light','charcoal','system']){
    await page.getByLabel('Apariencia',{exact:true}).selectOption(palette);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  }
  await page.screenshot({path:'.data/i18n/login-spanish-mobile.png',fullPage:true});
  await page.getByRole('link',{name:'Política de privacidad',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Política de privacidad',exact:true})).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.screenshot({path:'.data/i18n/privacy-spanish-mobile.png',fullPage:true});
});

test('Spanish workspace headers and long module actions fit a mobile screen',async({page})=>{
  await login(page);await page.getByLabel('Language',{exact:true}).selectOption('es');
  await page.setViewportSize({width:390,height:844});
  for(const [view,heading]of [['Inbox','Bandeja de entrada'],['Quotes','Cotizaciones'],['Tickets','Solicitudes de soporte']]){
    await page.goto(`/?view=${view}&workspace=${workspace}`);
    await expect(page.getByRole('heading',{name:heading,exact:true}).first()).toBeVisible();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),view+' overflow').toBe(true);
  }
  await page.screenshot({path:'.data/i18n/workspace-spanish-mobile.png',fullPage:true});
});
