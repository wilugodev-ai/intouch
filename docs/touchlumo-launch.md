# Touchlumo domain launch

Smarter Connections. Stronger Relationships.

## Customer onboarding checks on January 1, 2027

The production check confirmed a temporary account with a generated link, signed
in, created an empty workspace and verified the Messenger authorization URL.
The test account and workspace were removed. A separate, previously authorized
Page returned an inbox conversation, posts and a public comment. The browser
test for a new Page and a private reply uses simulated services.

Before onboarding another business, complete these checks with its owner.

1. Configure a verified sender in [Supabase SMTP settings](https://supabase.com/docs/guides/auth/auth-smtp).
   The built-in sender only delivers to project team members. Keep confirmation
   enabled. Check delivery to an authorized external test inbox, including
   password recovery, and verify both flows return to https://touchlumo.com.
2. Have an owner outside the Meta app roles create a workspace and follow the
   [Facebook setup](facebook.md#connect-a-page) with a Page they manage. Use the
   same Page at both consent prompts. Reload and confirm the connection persists.
3. In **Channels**, load a known post and compare its comments with **View on
   Facebook**. Public replies and posting stay on Facebook. Have a test participant
   start a Messenger conversation. In **Inbox → Messenger**, verify the Page and
   inbound message. With the participant's agreement, have the owner reply and
   confirm receipt on the participant's device.

[Production monitoring](../README.md#production-monitoring) checks availability
every six hours. A successful run does not verify email delivery or Facebook
consent. Repeat the steps above when changing those integrations.

## Original domain deployment on October 21, 2026

- Website: https://touchlumo.com, with verified HTTPS and the Touchlumo browser logo.
- Domain registration and DNS remain at Hostinger. Google Cloud Run direct domain
  mapping serves touchlumo-web in us-central1, project touchlumo-20261021.
- API: https://touchlumo-api-swsowi5cua-uc.a.run.app, with existing /v1 routes.
  WEB_ORIGIN is https://touchlumo.com for CORS and generated links.
- Supabase is the existing project qsecrqhxqfesdvintdmy. The user confirmed Site
  URL https://touchlumo.com and both exact root redirect URLs; old entries remain.
- HTTPS, the login page, favicon links, API health, domain preflight, and anonymous
  CRM access rejection passed. The pagination release also passed sign-in and
  paged-list checks using a temporary confirmed account and private test workspace.
  Those fixtures were removed; no emails were sent.
- www.touchlumo.com is not yet mapped separately. Share the apex address above.

Local development retains web http://127.0.0.1:3100 and API
http://127.0.0.1:4100. Domain setup did not change local environment files, database
migrations, Supabase keys, or data. Containers bind publicly within Cloud Run.

## Remaining launch checks

1. Test real sign-in, signup/confirmation, recovery, logout, workspace isolation,
   CRM workflows, exports, registration forms, and QR codes on the HTTPS domain.
   Generate new invitation/registration links and QR codes for distribution.
2. Verify SMTP, sender authentication, and hosted confirmation/recovery templates.
   Use Touchlumo branding and test delivery separately from automated URL checks.
3. Verify Facebook onboarding as described above. SMS, subscription billing,
   and background delivery jobs are not implemented in this repository.
4. Add canonical/social URL metadata and approved social images if required.
   Browser icons are already provided through icon.svg, favicon.ico and
   apple-icon.png. No PWA manifest or social preview image is supplied.
5. Retain a rollback plan and required previous authentication redirect entries.
   See [domain configuration](domain-google-cloud.md) for exact DNS records,
   provider status, limitations, and origin rollback.

The selected direct Cloud Run domain mapping is a Preview feature; Google's
production-readiness limitation was explained before setup. Cloud usage is not
guaranteed to remain free. The existing development database is still in use.

See [deployment details](deployment-google-cloud.md) and
[the rebrand audit](rebrand-touchlumo.md).
