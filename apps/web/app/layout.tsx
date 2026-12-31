import type { Metadata } from 'next';
import './globals.css';
import './theme.css';
import { ThemeController } from './ui/theme';
import {appearanceScript} from './lib/appearance';
import {languageScript} from './lib/language';
import {LanguageController} from './ui/language';
export const metadata: Metadata = {
  title:'Touchlumo | Smarter Connections. Stronger Relationships.',
  applicationName:'Touchlumo',
  description:'Smarter Connections. Stronger Relationships. A private CRM for your contacts, opportunities, and follow-ups.',
  openGraph:{title:'Touchlumo',siteName:'Touchlumo',description:'Smarter Connections. Stronger Relationships.',type:'website',locale:'en_US'},
  twitter:{card:'summary',title:'Touchlumo',description:'Smarter Connections. Stronger Relationships.'},
};
export default function Layout({ children }: Readonly<{children: React.ReactNode}>) { return <html lang="en" suppressHydrationWarning><head><script dangerouslySetInnerHTML={{__html:appearanceScript+languageScript}}/></head><body><ThemeController/><LanguageController/>{children}</body></html>; }
