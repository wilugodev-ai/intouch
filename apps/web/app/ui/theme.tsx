'use client';
import {useI18n} from './language';
import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import {appearanceChoices,appearanceStorageKey as storageKey,legacyAppearanceStorageKey,normalizeAppearance as valid,type Appearance as Theme} from '../lib/appearance';

const changeEvent='touchlumo-appearance-change';
let temporaryPreference:Theme|null=null;

function preference():Theme {
  if(temporaryPreference!==null)return temporaryPreference;
  try {return valid(localStorage.getItem(storageKey)??localStorage.getItem(legacyAppearanceStorageKey));}
  catch {return valid(document.documentElement.dataset.themePreference);}
}
function subscribe(change:()=>void) {
  const storage=(event:StorageEvent)=>{if(event.key===storageKey||event.key===legacyAppearanceStorageKey||event.key===null)change();};
  window.addEventListener(changeEvent,change);
  window.addEventListener('storage',storage);
  return ()=>{window.removeEventListener(changeEvent,change);window.removeEventListener('storage',storage);};
}
function usePreference() {return useSyncExternalStore(subscribe,preference,()=>'navy' as Theme);}
function apply(value:Theme) {
  const root=document.documentElement;
  root.dataset.themePreference=value;
  root.dataset.theme=value==='system'?(matchMedia('(prefers-color-scheme: dark)').matches?'navy':'light'):value;
}
function choose(value:Theme) {
  let saved=true;
  try {localStorage.setItem(storageKey,value);temporaryPreference=null;} catch {temporaryPreference=value;saved=false;}
  apply(value);
  window.dispatchEvent(new Event(changeEvent));
  return saved;
}

export function ThemeController() {
  const value=usePreference();
  useEffect(()=>{
    // Read the browser preference rather than the server hydration snapshot.
    apply(preference());
    const media=matchMedia('(prefers-color-scheme: dark)');
    const update=()=>apply(preference());
    media.addEventListener('change',update);
    return ()=>media.removeEventListener('change',update);
  },[value]);
  return null;
}

export function ThemeSelect() {
  const {t}=useI18n();
  const id=useId();
  const value=usePreference();
  return <div className="theme-select"><label htmlFor={id}>{t("Appearance")}</label>
    <select id={id} value={value} onChange={event=>choose(valid(event.target.value))}>
      {appearanceChoices.map(choice=><option key={choice.id} value={choice.id}>{t(choice.name)}</option>)}
    </select>
  </div>;
}

export function AppearanceSettings() {
  const {t}=useI18n();
  const value=usePreference();
  const group=useId();
  const [message,setMessage]=useState('');
  return <section className="appearance-panel">
    <span className="eyebrow">{t("MAKE IT YOURS")}</span>
    <p>{t("Choose a background for your workspace and sign-in screen. This preference is saved in this browser and stays after you sign out.")}</p>
    <fieldset className="appearance-options"><legend className="appearance-legend">{t("Background theme")}</legend>
      {appearanceChoices.map(choice=><label className="appearance-option" key={choice.id}>
        <input type="radio" name={group} value={choice.id} aria-labelledby={`${group}-${choice.id}-name`} aria-describedby={`${group}-${choice.id}-description`} checked={value===choice.id} onChange={()=>setMessage(choose(choice.id)?'Appearance saved in this browser.':'Appearance applied for this visit. Your browser could not save the preference.')}/>
        <span className="appearance-preview" aria-hidden="true" style={{background:choice.background}}><span className="appearance-preview-sidebar" style={{background:choice.panel}}/><span className="appearance-preview-content"><span style={{background:choice.accent}}/><span style={{background:choice.panel}}/><span style={{background:choice.panel}}/></span></span>
        <span className="appearance-option-name" id={`${group}-${choice.id}-name`}>{t(choice.name)}</span><span className="appearance-option-description" id={`${group}-${choice.id}-description`}>{t(choice.description)}</span>
      </label>)}
    </fieldset>
    <p role="status" className="appearance-status">{t(message)||t("Changes apply immediately. Other visitors keep their own preference.")}</p>
  </section>;
}
