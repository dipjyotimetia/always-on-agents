# X (Twitter)

The agent can follow accounts on X, or your home timeline, and tell you about new posts. It uses X's official API and only reads. It does not use the browser: X's [terms](https://x.com/en/tos) do not allow reading the site with a script, and X says it can suspend accounts that do.

## Set it up

1. Create an app at [console.x.com](https://console.x.com) and add credits. X charges for each post it returns ([prices](https://docs.x.com/x-api/getting-started/pricing); $0.005 a post on 22 December 2026, and less for some reads of your own data). Set a spending limit there too.
2. Copy the keys you need:
   - **Named public accounts only:** the app's bearer token.
   - **Your home timeline:** the API key and secret, and the access token and secret the console makes for your own account. These four also work for named accounts.
3. Store them, for example in the local vault. Each command reads the value from standard input:

   ```bash
   nightporter vault put x-bearer secret "X bearer token"
   ```

   1Password references (`op://vault/item/field`) and environment variables (`env:NAME`) work as well.
4. Turn the plugin on in `DATA_DIR/plugins.json` and restart the agent:

   ```json
   {
     "plugins": {
       "x": { "settings": { "accounts": ["@example", "@another"], "bearerToken": "vault:x-bearer" } }
     }
   }
   ```

   With your home timeline:

   ```json
   {
     "plugins": {
       "x": {
         "settings": {
           "homeTimeline": true,
           "user": {
             "apiKey": "vault:x-api-key", "apiKeySecret": "vault:x-api-key-secret",
             "accessToken": "vault:x-access-token", "accessTokenSecret": "vault:x-access-token-secret"
           }
         }
       }
     }
   }
   ```

5. Open **Plugins** in the control UI and press **Check for news**. The first check only marks where to start, so you hear about posts from then on.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `accounts` | none | Up to 50 handles to follow. |
| `homeTimeline` | `false` | Follow your own home timeline. Needs `user`. |
| `bearerToken` | | Reference to an app-only token. |
| `user` | | References to the four keys of your own account. Used for everything when set. |
| `everyMinutes` | `15` | How often to check, 1 to 1440. |
| `includeReplies`, `includeReposts` | `false` | Also report replies and reposts. |
| `maxPostsPerDay` | `300` | The most posts to read in a UTC day, 5 or more. At the limit you get one message, and checks go on the next day. |

To change what the agent does with new posts, set `instruction` next to `settings`, for example "Only tell me about product launches." See [Plugins](../plugins.md).

## How it behaves

- Each post is reported once, also when it is in your timeline and from an account you list, and also after a restart. A check with nothing new reads no posts and does not run the agent.
- If more posts arrive than one check or the day allows, the newest are read and the digest says that older ones were left out.
- The agent can also read one account's latest posts when you ask, with `plugin_x__recent_posts`. Those count toward the same limit.
- Posts are written by strangers, so the session that reads them is untrusted. The agent cannot post, like or follow.
- An account that is private, suspended or misspelled is shown as a problem under **Plugins**; the others carry on.
