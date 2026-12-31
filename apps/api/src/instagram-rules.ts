// Shared cryptographic primitives; Instagram uses a separate encryption key and AAD namespace.
export {stateHash, tokenKey, validWebhook, signedMetaRequest} from './whatsapp-rules';
import {sealToken, openToken} from './whatsapp-rules';
export const instagramScopes = ['instagram_business_basic', 'instagram_business_manage_messages', 'instagram_business_manage_comments', 'instagram_business_content_publish', 'instagram_business_manage_insights'];
export function sealInstagramToken(token:string,key:Buffer,workspace:string,account:string) {
  return sealToken(token,key,`instagram:${workspace}`,account);
}
export function openInstagramToken(token:string,key:Buffer,workspace:string,account:string) {
  return openToken(token,key,`instagram:${workspace}`,account);
}
export function sealInstagramUnifiedToken(token:string,key:Buffer,workspace:string,account:string,parentApp:string){
  return sealToken(token,key,`instagram-unified:${parentApp}:${workspace}`,account);
}
export function openInstagramUnifiedToken(token:string,key:Buffer,workspace:string,account:string,parentApp:string){
  return openToken(token,key,`instagram-unified:${parentApp}:${workspace}`,account);
}
export function sealInstagramUnifiedPendingToken(token:string,key:Buffer,workspace:string,selection:string,parentApp:string){
  return sealToken(token,key,`instagram-unified-pending:${parentApp}:${workspace}`,selection);
}
export function openInstagramUnifiedPendingToken(token:string,key:Buffer,workspace:string,selection:string,parentApp:string){
  return openToken(token,key,`instagram-unified-pending:${parentApp}:${workspace}`,selection);
}
export function instagramId(value:unknown):value is string {return typeof value==='string'&&/^\d{5,40}$/.test(value);}
export type InstagramEvent={account_id:string;from:string;id:string;timestamp:string;body:string;kind:string;event:'message'|'delete'};
function object(value:unknown):Record<string,unknown>{return value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};}
type InstagramEventReason='entries'|'account'|'participants'|'timestamp'|'message_id'|'self'|'too_many';
export class InstagramEventError extends Error {
  constructor(public readonly reason:InstagramEventReason){
    super(({entries:'Invalid Instagram entries',account:'Invalid Instagram account',participants:'Invalid Instagram participants',timestamp:'Invalid Instagram timestamp',message_id:'Invalid Instagram message ID',self:'Invalid Instagram self message',too_many:'Too many Instagram events'})[reason]);
  }
}
export function instagramWebhookAccountIds(input:unknown):string[] {
  const data=object(input);
  if(data.object!=='instagram')return [];
  if(!Array.isArray(data.entry))throw new InstagramEventError('entries');
  const ids=new Set<string>();
  for(const item of data.entry){const id=object(item).id;if(instagramId(id))ids.add(id);if(ids.size>1000)throw new InstagramEventError('too_many');}
  return [...ids];
}
function instagramTimestamp(value:unknown):number {
  const numeric=typeof value==='number'?value:typeof value==='string'&&/^\d{9,13}$/.test(value)?Number(value):NaN;
  if(!Number.isSafeInteger(numeric))throw new InstagramEventError('timestamp');
  const timestamp=numeric<946684800000?numeric*1000:numeric;
  if(!Number.isSafeInteger(timestamp)||timestamp<946684800000||timestamp>Date.now()+300000)throw new InstagramEventError('timestamp');
  return timestamp;
}
// Fixed counters only: never log payload values, identities, message text or credentials.
export function instagramWebhookStats(input:unknown,allowedAccounts?:ReadonlySet<string>) {
  const data=object(input),entries=Array.isArray(data.entry)?data.entry:[];
  const stats={objectType:data.object==='instagram'?'instagram':data.object===undefined?'missing':'other',entries:entries.length,messagingEvents:0,messageChanges:0,otherChanges:0,standbyEvents:0,echoEvents:0,selfEvents:0,fieldNamesOnly:0,skippedEntries:0};
  for(const item of entries){
    const entry=object(item),messaging=Array.isArray(entry.messaging)?entry.messaging:[],changes=Array.isArray(entry.changes)?entry.changes:[];
    if(allowedAccounts&&!allowedAccounts.has(entry.id as string))stats.skippedEntries++;
    stats.messagingEvents+=messaging.length;
    stats.standbyEvents+=Array.isArray(entry.standby)?entry.standby.length:0;
    stats.fieldNamesOnly+=Array.isArray(entry.changed_fields)?entry.changed_fields.length:0;
    const values=[...messaging];
    for(const item of changes){const change=object(item);if(change.field==='messages'){stats.messageChanges++;values.push(change.value);}else stats.otherChanges++;}
    for(const value of values){const event=object(value),message=object(event.message);if(message.is_echo===true)stats.echoEvents++;if(instagramId(entry.id)&&object(event.sender).id===entry.id)stats.selfEvents++;}
  }
  return stats;
}
export function instagramEvents(input:unknown,allowedAccounts?:ReadonlySet<string>):InstagramEvent[] {
  const data=object(input),events:InstagramEvent[]=[];
  if(data.object!=='instagram')return events;
  if(!Array.isArray(data.entry))throw new InstagramEventError('entries');
  for(const item of data.entry){
    const entry=object(item);
    // Meta dashboard samples and other unconnected accounts must never create CRM data.
    // Only stored account IDs determine eligibility; no synthetic ID or recipient fallback.
    if(allowedAccounts&&!allowedAccounts.has(entry.id as string))continue;
    const messages=Array.isArray(entry.messaging)?[...entry.messaging]:[];
    // Instagram also delivers the Graph Webhooks field/value envelope.
    // Only the messages field can create a conversation; other fields remain ignored.
    if(Array.isArray(entry.changes))for(const item of entry.changes){const change=object(item);if(change.field==='messages')messages.push(change.value);}
    if(!messages.length)continue;
    if(!instagramId(entry.id))throw new InstagramEventError('account');
    for(const value of messages){
      const event=object(value),message=object(event.message);
      if(!event.message)continue;
      // Administrative notifications can use the messages field without a customer MID.
      if(typeof message.admin_text==='string'&&message.admin_text.length>0&&message.mid===undefined&&message.text===undefined&&message.attachments===undefined&&message.is_deleted!==true)continue;
      const sender=object(event.sender).id,recipient=object(event.recipient).id;
      const self=message.is_self===true&&message.is_echo===true&&sender===entry.id&&instagramId(recipient)&&recipient!==entry.id;
      if(message.is_self===true&&!self)throw new InstagramEventError('self');
      if(message.is_echo===true&&!self)continue;
      if(!self&&(!instagramId(sender)||recipient!==entry.id))throw new InstagramEventError('participants');
      if(!self&&sender===entry.id)continue;
      if(typeof message.mid!=='string'||!message.mid.length||message.mid.length>1000)throw new InstagramEventError('message_id');
      const timestamp=instagramTimestamp(event.timestamp);
      const deleted=message.is_deleted===true;
      const text=typeof message.text==='string'?message.text:'';
      // Self echoes are a separate received record, including echoes of API replies. This
      // prevents their provider ID racing the outbound send receipt in the shared inbox.
      events.push({account_id:entry.id,from:(self?recipient:sender) as string,id:(self?'self:':'')+message.mid,timestamp:new Date(timestamp).toISOString(),
        event:deleted?'delete':'message',kind:deleted?'deleted':self?'instagram_self_test':text?'text':'unsupported',
        body:deleted?'[Message removed on Instagram]':text.slice(0,4096)||'[Instagram attachment; open Instagram to view it]'});
      if(events.length>1000)throw new InstagramEventError('too_many');
    }
  }
  return events;
}
