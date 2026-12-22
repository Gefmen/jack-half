# JACK ½ on Cloudflare (free)

This folder is the whole game plus a tiny server that keeps everyone's table in sync
and saves player accounts. Anyone with your link can play. Signing in is optional.

```
jack-half/
  wrangler.toml      settings Cloudflare reads
  src/worker.js      the server (passes table updates between phones, saves accounts)
  public/            the game, its music and its tutorial videos
```

## Option A: from a browser (no installs)

1. Make free accounts at github.com and dash.cloudflare.com.
2. On GitHub, create a new repository (for example `jack-half`).
   Choose **uploading an existing file** and drag in everything inside this folder,
   keeping the `src` and `public` folders. Commit.
3. In Cloudflare, go to **Workers & Pages → Create application → Import a repository**.
   Connect your GitHub account, pick the repository and select **Save and Deploy**.
   Leave the deploy command as `npx wrangler deploy`.
4. When it finishes you get a link like `https://jack-half.YOUR-NAME.workers.dev`.
   Send that link to your friends.

## Option B: from a computer with Node.js

```
cd jack-half
npx wrangler login
npx wrangler deploy
```

## Playing

Open the link and tap **Go to Lobby**. Swipe all the way left to the **Private Table**
and tap **Create**. Friends open the same link, tap **Join** on the green banner (or
**Join a friend's table** in the lobby), and you tap **Start game**. Empty seats get bots.
The host's phone runs the game, so keep it open on screen while you play.

## Accounts

On the main menu, players tap **Sign in / Create account** and pick a name and a
4-digit PIN. Their chips, name, avatar and photo are saved, so they can sign in on
another phone or computer and carry on. Playing without an account still works; progress
then stays on that one device.

- After 5 wrong PINs in a row, that account pauses for 15 minutes.
- A forgotten PIN can't be recovered, so players are told to write it down.
- Accounts are kept in your Cloudflare account (the "Accounts" Durable Object).

## Cost

Runs on Cloudflare's free Workers plan, which includes Durable Objects.
A one-hour game uses only a few thousand of the 100,000 free requests per day.
A signed-in player adds a small save about every few seconds while their chips change,
which is still well inside the free plan for a group of friends.
