# Running the relay

The relay lets a computer running `cdash-agent` be reached from any browser at
`https://<label>.<relay-domain>/`. At `https://<relay-domain>/` it serves a
landing page, and "My computers" once you are signed in. It runs as a container
on the operator's own machine, beside its own `cloudflared`, with no published
port. Accounts live in a Supabase project; the relay holds nothing secret and
keeps nothing on disk.

Everything below is set up once. `<relay-domain>` is the domain you chose for it.

## Cloudflare

- Add `<relay-domain>` as a zone of its own, used for nothing else. Universal SSL
  then covers `<relay-domain>` and `*.<relay-domain>`; a name inside another zone
  would need a paid certificate for the addresses two levels down.
- Always Use HTTPS: on.
- WebSockets: on.
- Bot Fight Mode: **off**. It would challenge the agents' tunnel connection.
- Email Obfuscation: **off**. It rewrites the pages of every computer passing
  through and adds a script of its own.
- Web Analytics: **disabled** for the zone (Web Analytics, Manage RUM Settings,
  Disable). Cloudflare turns it on for free zones and adds its script to every
  page, the computers' dashboards included.
- Some DNS filters, home routers' among them, block whole free-domain suffixes.
  Check that the domain resolves on the networks you will use.
- No Access application on either name.

## The tunnel

- Make a new tunnel for the relay alone and note its token; it goes in `.env` as
  `TUNNEL_TOKEN` in a later step.
- Public hostnames `<relay-domain>` and `*.<relay-domain>`, both to
  `http://relay:8080`.
- If the dashboard refuses the wildcard name: add the DNS record by hand (`*`
  CNAME `<tunnel-id>.cfargotunnel.com`, proxied) and run a locally managed tunnel
  with the same two ingress rules.

## Supabase

- Providers Google and GitHub, each with its own OAuth client. Both return to
  `https://<project>.supabase.co/auth/v1/callback`.
- Google's consent screen starts in Testing: only the test users listed on it
  can sign in. To let anyone sign in, fill in its Branding page (home page
  `https://<relay-domain>/`, privacy policy `https://<relay-domain>/privacy`,
  authorized domain `<relay-domain>`), then publish it.
- Open sign-up.
- Site URL: exactly `https://<relay-domain>/`. Redirect allow list: that URL,
  no pattern, and `http://127.0.0.1:*/callback` for the apps, which sign in
  through the system browser and come back to a listener on a random port on
  the device.
- Apply every file in `supabase/migrations`, in name order.

## The stack

```sh
cd deploy/relay
cp .env.example .env     # fill in the values
docker compose up -d     # add --build from a checkout
docker compose logs -f relay
```

`.env` holds:

| Variable | What |
|---|---|
| `RELAY_DOMAIN` | the relay's zone, e.g. `relay.example` |
| `ACCOUNT_URL` | the Supabase project URL |
| `ACCOUNT_KEY` | the project's **publishable** key (`sb_publishable_...`) or the legacy **anon** key |
| `TUNNEL_TOKEN` | the relay tunnel's token |
| `CONTACT` | optional: the email address the privacy page gives for questions and account deletion |

**`ACCOUNT_KEY` must be the publishable or anon key, never the secret or
`service_role` key.** The relay hands it to every browser (`/config.json`), and
that is what it is for. The relay refuses to start, with a message on stderr and
exit code 2, when the key starts with `sb_secret_` or is a JWT whose role is
`service_role`.

When the relay cannot reach the account service, or the service answers with
something other than HTTP 200 (a wrong key shows up as 401 or 403), the relay
prints one line to stderr naming which it was, with the status if there is one.
Without it the only sign is agents being closed with code 4003. Read it with
`docker compose logs relay`.

After the first release, make the `rc-dashboard-relay` package public on GitHub,
or pulls need a login.

## Agents

**Update the relay before the agents.** An older relay does not know the sites'
addresses, `<label>-<port>.<relay-domain>`, and answers them with its "This
computer isn't connected" page, so the dashboard says "The site could not be
opened." In `deploy/relay`, run `docker compose pull` and `docker compose up -d`.
If you build the image yourself, update the checkout and run
`docker compose up -d --build`.

An agent is built with `CDASH_RELAY_DOMAIN`, `CDASH_ACCOUNT_URL` and
`CDASH_ACCOUNT_KEY` compiled in, or is given them at run time. Until all three are
set it offers no remote access. This repository's release builds, the apps and the
image, compile in the repository variables of the same three names (Settings → Secrets
and variables → Actions → Variables); a fork without them releases with remote access
off. So do the apps from a "native desktop bundles" run started by hand, for trying a
branch on devices.

- A Docker agent keeps `claude_dir` on a volume: the state file holds the host
  secret and the tunnel key, and without the volume every new container is a new
  computer.
- An agent on the same machine as the relay may join the `cdash-relay_relay`
  network (declared `external` in its own Compose file) and set
  `CDASH_RELAY_URL=ws://relay:8080/tunnel/1`, skipping the trip out to Cloudflare
  and back. Its visitors still come through Cloudflare.

## Bandwidth

Every visit crosses the operator's connection in and out, the remote browser's
video included. Visitors share its upload speed. A computer's sites count too;
together they get at most 128 of its 256 connections, so a page with many files
cannot stop the dashboard.

The landing page's pictures keep fixed names and are kept for a day, by browsers
and by Cloudflare: after changing one, purge it in Cloudflare or wait a day.

## Checks at deployment

- `https://<relay-domain>/healthz` says `ok`.
- A random name under the domain, such as `https://abcdefghij.<relay-domain>/`,
  shows the relay's "This computer isn't connected" page, not Cloudflare's.
- That page's source has no `cloudflareinsights` script.
- `https://<relay-domain>/privacy` names your `CONTACT` address.
- In a private window, `https://<relay-domain>/` shows the landing page with a
  working demo.
- Signing in with Google and with GitHub ends on My computers.
- `node scripts/check-landing.mjs https://<relay-domain>` passes. It needs
  Playwright, set up as for `scripts/screenshots.mjs`. It loads the page about 33
  times, so a slow uplink can fail it.
- A linked computer left alone stays Online for an hour.
- On a linked computer with a website running in a session's folder, **Sites** in
  that session's chat opens it.
