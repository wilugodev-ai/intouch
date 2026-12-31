# Facebook Pages and Messenger

## Connect a Page

1. A workspace owner opens **Channels → Facebook Messenger** and chooses **Connect Facebook Page** or **Add Facebook Page**.
2. Sign in with Facebook and share a Page where you can manage messages and moderate comments. Choose the Page in Touchlumo and click **Connect selected Page**.
3. For public content, click **Enable posts and comments** beside that Page. Share the same Page in the second Facebook prompt.
4. Choose **Load Facebook posts** and then **View comments**. To reply publicly, use **View on Facebook**. Publish new posts directly on Facebook.

Owners and members can reply privately to eligible customer messages in **Inbox → Messenger**. Viewers can read conversations. Disabling posts and comments leaves Messenger connected. Disconnecting the Page removes both authorizations.

## Configure the server

Apply the repository migrations in order and configure the API using `apps/api/.env.example`. Keep credentials in the server environment. Register the HTTPS callback at `/facebook/callback` on the web origin. Use separate Facebook Login for Business user-token configurations.

| API setting | Facebook permissions |
| --- | --- |
| `META_FACEBOOK_CONFIG_ID` | `pages_show_list`, `pages_manage_metadata`, `pages_messaging` |
| `META_FACEBOOK_CONTENT_CONFIG_ID` | `pages_show_list`, `pages_read_engagement`, `pages_read_user_content` |

The Page content configuration controls the permissions requested at sign-in. The API checks both read permissions on the user and Page tokens, validates the selected Page and requires the [Page moderation task for comment IDs](https://developers.facebook.com/docs/graph-api/reference/object/comments/). It blocks public writes even when a previously stored token has broader access. Missing write capabilities in the configuration response default to read-only in the web app.

Run `pnpm test` to check API and database behavior. Build the web app with `pnpm --filter @intouch/web build` and run `pnpm exec playwright test -c tests/social.config.ts` for browser tests with simulated network responses. The tests simulate write access separately to cover publication and reply safeguards without enabling these operations in production.
