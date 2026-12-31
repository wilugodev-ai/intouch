'use client';
import Link from 'next/link';
import {useI18n,LanguageSelect} from '../ui/language';
import styles from '../privacy-policy/page.module.css';
export default function DataDeletion(){const {t}=useI18n();return <main className={styles.page}>
  <header className={styles.header}><Link href="/" className={styles.brand}>Touchlumo<span>.</span></Link><LanguageSelect/><Link href="/privacy-policy">{t("Privacy policy")}</Link></header>
  <article className={styles.article}>
    <div className={styles.eyebrow}>ABLEST SOLUTIONS LLC · TOUCHLUMO</div><h1>{t("Data deletion")}</h1><p className={styles.updated}>{t("Last updated: December 18, 2026")}</p>
    <p>{t("You can request deletion of personal information held in Touchlumo by contacting")} <a href="mailto:ablestdigitalsolutions@gmail.com?subject=Touchlumo%20data%20deletion%20request">ablestdigitalsolutions@gmail.com</a>.</p>
    <section><h2>{t("What to include")}</h2><ol>
      <li>{t("Use the subject")} <strong>{t("Touchlumo data deletion request")}</strong>.</li>
      <li>{t("Identify your account email, or the phone number associated with the WhatsApp conversation if that is the information you want removed.")}</li>
      <li>{t("For Messenger, include the Facebook Page name or link, the approximate date of the conversation and which messages or customer records you want removed.")}</li>
      <li>{t("Include the business or workspace name, if known, and explain which information you want deleted.")}</li>
      <li>{t("If Meta has provided a deletion confirmation code, include it so we can locate that request.")}</li>
    </ol><p>{t("Do not send passwords, access tokens or other secret credentials. We may ask for additional information to verify your identity and authority over the relevant records.")}</p></section>
    <section><h2>{t("What happens next")}</h2><p>{t("We review the request, locate the relevant records and coordinate with the workspace business where necessary. We remove information within the request’s verified scope, subject to applicable legal or other valid retention obligations. We will communicate the outcome or explain any information that must be retained. Copies in provider backups and logs follow their applicable retention arrangements.")}</p><p>{t("An acknowledgement or confirmation code means that the request was received; it does not mean deletion is complete. Contact the same email address for an update.")}</p></section>
    <section><h2>{t("Disconnecting a WhatsApp account")}</h2><p>{t("Workspace owners can open")} <strong>{t("Channels")}</strong> {t("and select")} <strong>{t("Disconnect")}</strong> {t("for their WhatsApp connection. This removes the stored connection credentials. Historical customer and message records are handled separately; use the request process above if you want them reviewed for deletion.")}</p></section>
    <section><h2>{t("Instagram data and disconnection")}</h2><p>{t("For an Instagram deletion request, include your Instagram username and the business or workspace you messaged, if known. Do not include an access token. Workspace owners can disconnect Instagram in Channels to remove its stored credentials. This does not automatically delete saved conversations or customer records; request their removal using the process above.")}</p><p>{t("A valid signed deletion request from Meta creates a request for review. We disconnect access when the request can be matched to a stored authorization. For business-owned Instagram connections, a personal Meta identifier may not identify the business or Instagram account. Include your Instagram username, workspace and confirmation code in an email to our contact address so we can verify the request and locate the correct records. A confirmation code acknowledges receipt; it does not mean deletion is complete.")}</p></section>
    <p>{t("Instagram content action records, including saved photo URLs, captions and public reply text, can also be included in a deletion request. Removing Touchlumo records does not remove posts or comments already published on Instagram; manage those in Instagram.")}</p>
    <section>
      <h2>{t("Disconnecting a Facebook Page")}</h2>
      <p>{t("Disable posts and comments in Channels to remove the Facebook content token while keeping Messenger connected. Disconnecting the entire Page removes both tokens. Published posts and replies remain on Facebook until removed there. Include the Page name in a deletion request for associated activity records.")}</p>
      <p>{t("Workspace owners can open")} <strong>{t("Channels")}</strong> {t("and select")} <strong>{t("Disconnect")}</strong> {t("beside the Facebook Page. This removes its stored access token and stops Touchlumo from saving new messages for that Page.")}</p>
      <p>{t("When Meta sends a valid signed request to revoke access or delete data, we use the authorizing Meta user ID to remove matching pending authorizations and Page tokens. To request deletion of saved conversations or customer records, follow the email instructions above.")}</p>
    </section>
    <section><h2>{t("Requests initiated through Meta")}</h2><p>{t("When Meta sends a valid signed data deletion request, Touchlumo disconnects the associated WhatsApp access and records a request for review. Meta receives a confirmation code and status URL. The status remains pending until the data removal request has been reviewed and processed.")}</p></section>
    <section><h2>{t("Contact")}</h2><p>{t("ABLEST SOLUTIONS LLC, Florida, United States.")}<br/><a href="mailto:ablestdigitalsolutions@gmail.com">ablestdigitalsolutions@gmail.com</a></p><p>{t("See the")} <Link href="/privacy-policy">{t("privacy policy")}</Link> {t("for the information we handle and why.")}</p></section>
  </article>
  <footer className={styles.footer}><span>Touchlumo · ABLEST SOLUTIONS LLC</span><Link href="/privacy-policy">{t("Privacy policy")}</Link></footer>
</main>;}
