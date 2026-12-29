# Chaser: an agent that waits for days

Work on this project started on 26 December 2026, after the Hack-mas window opened at 13:30 IST (00:00 PST).

Some things take days and are easy to forget: a promised refund, an unanswered email, an unpaid invoice. Chaser is a small personal agent on a [Fly Sprite](https://fly.io/sprites). You tell it what you are waiting for and who owes it. It sleeps until a deadline or a reply, sends a polite follow-up through a Sprites connector, and writes down every decision on an audit page.

- **It sleeps.** No polling loop. A Sprites automation wakes it on a schedule, or a signed request does.
- **The email key is never on the Sprite.** Calls go to the Sprites connector gateway, which adds the key on the way out.
- **A fooled model cannot misuse the connector.** The recipient is fixed when the chase is created, and code checks every draft before it is sent.
- **A crash does not send twice.** Each email is written to disk before it is sent, then repeated only with the same idempotency key.

## Try it (no account, no keys)

Needs Node 22.13 or later.

```bash
npm ci
npm run demo -- --fast             # a five day chase on a fake clock
npm run demo:injection -- --fast   # hostile replies against a model that obeys them
npm test                           # includes killing the process in the middle of a send
```

Both demos are synthetic: a fake clock, a fake mail provider on disk and a scripted stand-in for the model. Nothing leaves your machine.

To look at the audit page after a demo:

```bash
npm run demo:injection -- --fast --serve
```

Open http://127.0.0.1:8080/audit and sign in with any user name and the password `demo`. Stop it with Ctrl+C. If port 8080 is busy, run it as `PORT=8765 npm run demo:injection -- --fast --serve`.

## Run the real server

One command installs, builds and writes `.env` with new random secrets:

```bash
npm run setup
npm start
```

In a second terminal:

```bash
npm run chase -- add --to shop@example.com --title "Refund for order 1042" --goal "The refund for order 1042 has not arrived." --name "Sam" --after 0m
npm run signed -- wake
npm run chase -- list
```

`npm run signed -- reply <chaseId> "We are looking into it"` delivers a reply. The audit page is at http://127.0.0.1:8080/audit, and the password is `AUDIT_TOKEN` from `.env`. With no connector URLs in `.env`, email and model are both synthetic and the page says so.

| Command | What it does |
|---|---|
| `npm run chase -- add ...` | New chase. `--after` first deadline, `--every` gap between emails, `--max` emails in total |
| `npm run chase -- list` | All chases and their state |
| `npm run chase -- close <id>` / `reopen <id>` | Stop or restart a chase. One that has used all its emails goes straight back to review |
| `npm run signed -- wake` | Signed request that runs the due work |
| `npm run signed -- reply <id> "text"` | Signed request that delivers a reply |
| `npm run signed -- check-mail <address>` | On the Sprite: proves the connector passes the idempotency key on |

## On a Sprite

Set up two connectors in the Fly dashboard, each allowed only for Sprites whose name starts with `chaser`:

1. **Custom API** named `resend`, base URL `https://api.resend.com`, token = a [Resend](https://resend.com) key that can only send.
2. **OpenRouter** (optional). Without it the replies are judged by keyword rules.

Then, from your computer with [flyctl](https://docs.fly.io/flyctl/install) 0.5.34 or later, where `<org>` is your Fly organization:

```bash
fly sprites create -o <org> chaser --skip-console
git archive --format=tar.gz -o chaser.tgz HEAD
scp chaser.tgz chaser--default--<org>@sprites.dev:/tmp/chaser.tgz
fly sprites exec -o <org> -s chaser --timeout 5m -- sh -lc 'mkdir -p ~/app && tar xzf /tmp/chaser.tgz -C ~/app && cd ~/app && npm run setup'
```

Put `sprite-env connectors find resend` and `find openrouter` output into `~/app/.env` as `MAIL_GATEWAY_URL`, `MAIL_FROM` and `MODEL_CHAT_URL`. These are gateway addresses, not keys. Then start the service and the schedule:

```bash
fly sprites services register -o <org> -s chaser http --port 8080 --cwd /home/sprite/app -- npm start
fly sprites automations create -o <org> chaser tick --cron '17 * * * *' --exec --after sleep_if_woken --timeout 5m -- /bin/sh -lc 'cd /home/sprite/app && npm run signed -- wake'
```

The Sprite's URL stays private. Nothing on the public internet needs to reach it for deadlines. To accept replies from an outside system at `/webhook`, you would make the URL public; both write routes refuse anything without a fresh, unused HMAC signature, and the audit page needs its token.

## How it works

```
Sprites automation (hourly) --> signed /wake --\
reply --------------------------> signed /webhook --> tick --> model (connector) --> policy --> email (connector)
                                                      |                                 |
                                                   SQLite on the Sprite's disk  <-------+---> /audit
```

One tick does the work that is due and returns. For each open chase with a passed deadline or a new reply:

1. The model reads the replies as quoted data and answers with a small JSON decision: send, wait, resolve or escalate.
2. If it wants to send, `src/policy.ts` refuses the draft when the model tried to set any other field (such as a recipient), when the text holds an address or link you did not supply or anything shaped like a key, when the chase has used its emails, or when the last one was too recent.
3. The email is saved as `pending` with the key `chase/<id>/send/<n>`, sent, then marked `sent`.

After a crash, a `pending` email is sent again with the same key while the provider still remembers it (Resend keeps keys for 24 hours; Chaser stops at 23). After that it is marked `needs_review` and left for you.

## Limits

- Code checks the recipient, links, addresses, keys and counts. It cannot judge wording, so a fooled model could still write something odd to the one fixed recipient, within the cap.
- A reply that claims the matter is done can make a model close a chase. The page shows the reply; `reopen` undoes it.
- Replies arrive through the signed `/webhook` route. Reading a mailbox is not built.
- One process does the work. Run one server per database.

No runtime dependencies: Node's HTTP server, `fetch` and `node:sqlite`. TypeScript and ESLint are used for development only.
