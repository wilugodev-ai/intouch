'use client';
import {useI18n} from './language';
import {useEffect,useState} from 'react';
import {api} from '../lib/client';
type Choice={id:string;name:string};
export default function ContactPicker({workspace,defaultValue='',label='Contact'}:{workspace:string;defaultValue?:string;label?:string}) {
  const {t}=useI18n();
  const [selected,setSelected]=useState(defaultValue),[search,setSearch]=useState(''),[page,setPage]=useState(0);
  const [options,setOptions]=useState<Choice[]>([]),[current,setCurrent]=useState<Choice|null>(null),[total,setTotal]=useState(0),[loading,setLoading]=useState(true),[error,setError]=useState('');
  useEffect(()=>{
    if(!defaultValue)return;
    let disposed=false;
    void api(`/workspaces/${workspace}/records/contacts?id=${encodeURIComponent(defaultValue)}`).then(result=>{if(!disposed)setCurrent(result.rows[0]||null);}).catch(()=>{});
    return()=>{disposed=true;};
  },[workspace,defaultValue]);
  useEffect(()=>{
    let disposed=false;
    const timer=setTimeout(async()=>{
      setLoading(true);setError('');
      try{const params=new URLSearchParams({search,page:String(page),pageSize:'25'});const result=await api(`/workspaces/${workspace}/records/contacts?${params}`);if(disposed)return;setOptions(previous=>page===0?result.rows:[...new Map([...previous,...result.rows].map((item:Choice)=>[item.id,item])).values()]);setTotal(result.total);}
      catch(error){if(!disposed)setError((error as Error).message);}finally{if(!disposed)setLoading(false);}
    },search?200:0);
    return()=>{disposed=true;clearTimeout(timer);};
  },[workspace,search,page]);
  const choices=current&&!options.some(option=>option.id===current.id)?[current,...options]:options;
  return <div className="contact-picker"><label>{t("Find a")} {t(label).toLowerCase()}<input aria-label={`${t("Find a")} ${t(label).toLowerCase()}`} type="search" maxLength={150} placeholder={t("Search all customers…")} value={search} onChange={event=>{setSearch(event.target.value);setPage(0);setOptions([]);setLoading(true);}}/></label><label>{t(label)}<select aria-label={t(label)} name="contact_id" value={selected} onChange={event=>{setSelected(event.target.value);setCurrent(choices.find(option=>option.id===event.target.value)||null);}}><option value="">{t("No linked contact")}</option>{selected&&!choices.some(option=>option.id===selected)&&<option value={selected}>{t("Selected contact")}</option>}{choices.map(option=><option key={option.id} value={option.id}>{option.name}</option>)}</select></label>{loading?<small role="status">{t("Loading contacts…")}</small>:error?<small role="alert">{t(error)}</small>:<small>{options.length} {t("of")} {total} {t("matching contacts")}</small>}{!loading&&options.length<total&&<button className="text-button" type="button" onClick={()=>{setLoading(true);setPage(value=>value+1);}}>{t("More contacts")}</button>}</div>;
}
