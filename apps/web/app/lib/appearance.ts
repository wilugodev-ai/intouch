export const appearanceChoices = [
  {id:'navy',name:'Ablest navy',description:'A navy background with lime accents.',background:'#0b1423',panel:'#121f33',accent:'#b9f36b'},
  {id:'light',name:'Light',description:'A bright background with purple accents.',background:'#f8f9fc',panel:'#ffffff',accent:'#6750df'},
  {id:'charcoal',name:'Charcoal',description:'A neutral dark background with lime accents.',background:'#151719',panel:'#202426',accent:'#b9f36b'},
  {id:'system',name:'Use device setting',description:'Light or navy, following your device.',background:'linear-gradient(110deg,#f8f9fc 50%,#0b1423 50%)',panel:'#78818c',accent:'#b9f36b'},
] as const;

export type Appearance = typeof appearanceChoices[number]['id'];
export const appearanceStorageKey = 'touchlumo.appearance';
export const legacyAppearanceStorageKey = 'intouch-theme';
export function normalizeAppearance(value:string|null|undefined):Appearance {
  if(value==='dark')return 'navy';
  return appearanceChoices.find(choice=>choice.id===value)?.id||'navy';
}

// Runs before first paint; only fixed preference names enter this script.
export const appearanceScript = `(()=>{let p='navy';try{const v=localStorage.getItem('${appearanceStorageKey}')??localStorage.getItem('${legacyAppearanceStorageKey}');p=v==='dark'?'navy':${JSON.stringify(appearanceChoices.map(choice=>choice.id))}.includes(v)?v:'navy';}catch{}const r=document.documentElement;r.dataset.themePreference=p;r.dataset.theme=p==='system'?(matchMedia('(prefers-color-scheme: dark)').matches?'navy':'light'):p;})();`;
