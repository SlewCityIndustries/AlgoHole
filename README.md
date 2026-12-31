<img src="src/admin/ui/icon.svg" alt="" width="96">

# AlgoHole

A network-wide ad and tracker blocker that also keeps the tracking data it intercepts and sells
access to it with [x402](https://github.com/x402-foundation/x402), for USDC on Algorand or Base. Advertisers can
optionally pay to have their own domain unblocked, and devices to have all ads let through. Blocking works the same whether or not anyone ever pays.

    device --lookup--> dns ---- ordinary names ----> 1.1.1.1 / 9.9.9.9
                        |
                        +-- ad and tracker names --> collector: records the request, answers with nothing
                                                         |
    buyer --USDC--> pay (x402) <---- local SQLite file --+---- admin (web page)
                     |
                facilitator: checks payments and puts them on chain

| Service | Port | Code | Does |
|---|---|---|---|
| `dns` | 53 | `src/dns` | Blocks. Needs none of the others. |
| `collector` | 80, 443 | `src/collector` | Records what blocked trackers were sent. Never contacts them. |
| `pay` | 8402 | `src/pay` | Sells data and ad passes. Holds no private key, only the receiving address. |
| `admin` | 8403 | `src/admin` | Web page and API for you. |

They share only a database file (`src/shared`), so any of them can stop without stopping the rest.

## Install

AlgoHole runs on its own and needs no other ad blocker. You need:

- An always-on 64-bit Linux machine, such as a Raspberry Pi 4 or 5, a mini PC or a server, with about 1 GB of free memory.
- A fixed address for it on your network. Most routers call this a DHCP reservation or static lease.

**1. Download and start it:**

    git clone https://github.com/SlewCityIndustries/AlgoHole.git
    cd AlgoHole
    ./deploy.sh

The script offers to install Docker if it is missing, asks for this machine's address, looks for port clashes, and starts
everything. At the end it shows the address of the admin page.

**2. Sign in** at `http://LAN_IP:8403` with the password `AlgoHole`. **Change it right away** under **Settings**: everybody
knows this one, and the page shows which sites your devices look up.

**3. Decide about selling**, also under **Settings**. It is on to begin with, and sales go to SlewCity until you enter your own
addresses under "Where you get paid". Read [what buyers see](#what-is-recorded-and-what-buyers-see) and
[Who gets paid](#who-gets-paid), or switch "Sell access to held data" off if you only want the ad blocker.

**4. Check it.** After a few minutes "Names on blocklists" should be around 6 million. From another device:

    nslookup doubleclick.net LAN_IP     # answers LAN_IP, or 0.0.0.0 without the collector: blocked
    nslookup wikipedia.org LAN_IP       # answers normally

**5. Point your network at it**, as described next. Until then nothing on your network changes.

### Install by hand

`deploy.sh` does no more than this, with checks:

    curl -fsSL https://get.docker.com | sh      # if Docker is missing
    cp .env.example .env                        # then set LAN_IP to this machine's address, and TZ
    docker compose up -d --build

### Point your devices at it

- **Whole network:** in your router's DHCP settings, set the DNS server to `LAN_IP`. Leave the second DNS field empty
  or repeat `LAN_IP`: with another server there, devices use it at random and ads get through. Then reconnect devices.
- **One device:** set the DNS server by hand in its Wi-Fi settings.
- Set the *DHCP* DNS server, not the router's own upstream one. Otherwise every request appears to come from the
  router, and per-device passes and records cannot work.
- **IPv6:** if the router also announces an IPv6 DNS server, turn that off. AlgoHole listens on IPv4.
- On devices, turn off "Private DNS" (Android) and "secure DNS" (browsers) if ads still show.

### Ports already in use

- **53:** `systemd-resolved` is no problem, since AlgoHole only uses `LAN_IP`. Another DNS server on the same
  machine has to be stopped first. To try AlgoHole next to it, set `DNS_HOST_PORT=5300` and test with `nslookup -port=5300`.
- **80 and 443** (another web server), two choices:
  - Go without the collector. `deploy.sh` does this by itself. By hand, set `BLOCK_MODE=null` and run
    `docker compose up -d --build dns pay admin`. Blocking is just as good, but only lookups are recorded.
  - Give the collector its own address on your network with `docker-compose.own-ip.yml`. In `.env`:

        COMPOSE_FILE=docker-compose.yml:docker-compose.own-ip.yml
        SINK_IP=192.168.1.11          # free, and outside the range your router gives out
        LAN_INTERFACE=eth0            # from "ip -br addr"
        LAN_SUBNET=192.168.1.0/24
        LAN_GATEWAY=192.168.1.1

    The machine itself cannot reach that address (a Docker limitation); all other devices can.

### Raspberry Pi

Use the 64-bit Raspberry Pi OS; 32-bit does not work. The four services use about 650 MB of memory in total with the standard
blocklists, or 500 MB with only the first two. The log is written in batches to spare SD cards; an SSD is still better. Lower
`MAX_EVENTS` if space is short.

### Update, stop, remove

    git pull && ./deploy.sh                      # update; settings and records are kept
    docker compose down                          # stop
    docker compose down -v                       # stop and delete all records, settings and lists

Before you stop AlgoHole, set your router's DNS server back to what it was, or devices cannot find websites.

### Forgot the password

    docker compose exec admin node src/admin/reset-password.ts && docker compose restart admin

It is then `ADMIN_TOKEN` from `.env` again, or `AlgoHole` if that is empty.

## Change prices and other settings

On the admin page under **Settings**, effective within seconds. `.env` holds the starting values; after a setting is
saved on the page, the page wins.

| Setting in `.env` | Default | Meaning |
|---|---|---|
| `DATA_PRICE`, `DATA_BATCH_SIZE` | 0.001, 100 | One payment buys one request of up to this many records |
| `ALLOW_ADS_ENABLED` | false | Whether devices can pay to see ads |
| `ALLOW_ADS_PRICE`, `ALLOW_ADS_HOURS` | 0.01, 24 | Price and length of a pass. `0` hours = no end, so a one-time fee |
| `ALLOW_ADS_TARGET` | self | `self`: a device buys for itself. `any`: anyone buys for any device, or `all` |
| `SITE_ADS_ENABLED` | false | Let advertisers pay to have their domain unblocked for all your devices |
| `SITE_ADS_PRICE`, `SITE_ADS_HOURS` | 0.01, 24 | Price per domain and how long it lasts. `0` hours = no end |
| `SELL_DATA`, `SELL_RAW` | true, false | Whether data is sold, and whether unmasked. See below |
| `ADMIN_TOKEN` | AlgoHole | The first admin password |
| `PAY_TO` | SlewCity | Your Algorand address or `.algo` name. It must have opted in to USDC |
| `EVM_PAY_TO` | SlewCity | Your address on Ethereum chains, or `off` to accept Algorand only |
| `NO_LOG_CLIENTS`, `RETENTION_DAYS` | none, 30 | Devices never recorded; how long records are kept |

Saving a payment address takes the admin password once more, and does not work while that is still the default one: whoever has
the password can redirect your sales.

These are only in `.env`:

| Setting | Default | Meaning |
|---|---|---|
| `PUBLIC_DOMAIN` | none | Internet name to [sell outside your network](#selling-outside-your-network) under |
| `PUBLIC_PROXY`, `PUBLIC_HTTPS_PORT` | builtin, 8443 | `own` if you have a reverse proxy already; port of the built-in one |
| `EVM_NETWORKS` | Base | Ethereum chains to accept USDC on, such as `eip155:8453,eip155:42161`. Your facilitator must support them |
| `DEVELOPER_FEE`, `DEVELOPER_FEE_TO` | 0.001, SlewCity | USDC added to each Algorand sale for AlgoHole's developer, and the address it goes to. `0` turns it off |
| `X402_NETWORK` | mainnet | `mainnet` is real money. Set `testnet` to try things out with play money |
| `FACILITATOR_URL` | GoPlausible | One or more x402 facilitators, separated by commas, including your own. One must support Algorand |
| `X402_ASSET_ID`, `_DECIMALS`, `_NAME` | USDC | Charge in another Algorand coin. This turns Ethereum chains off |

### Who gets paid

**Until you set your own addresses, your sales go to SlewCity**, which makes AlgoHole:
`SCPNGRT5VK7DQIIVCCCRXKUIVTPCRGWZAYORIED3YE2H33OWHQAEUX6GCM` on Algorand (slewcity.algo) and
`0x3dAB71c13dA6D527a310A48B016696CA799dbB6d` on Ethereum chains. Enter both of your own addresses under
**Settings** to get paid yourself. **Sales** shows where payments go.

Once the Algorand address is yours, each Algorand sale also sends 0.001 USDC to SlewCity. The buyer pays it on top of your price, so
you always receive the full price. Both transfers are one atomic group: either both happen or neither does. The offer
at `/` and every 402 answer state the fee. Sales on Ethereum chains carry none, because a standard x402 payment there can
only have one recipient.

A `.algo` name is looked up on first start and its address is then remembered. If the name later points elsewhere, the
admin page warns and payments keep going to the remembered address. To switch, enter the new address itself.

## Buy something

What is on offer, free:

    curl http://LAN_IP:8402/

Asking without paying returns 402. The terms are in the `payment-required` header, in base64:

    curl -s -D- -o /dev/null "http://LAN_IP:8402/v1/data?kind=http" \
      | tr -d '\r' | sed -n 's/^payment-required: //Ip' | base64 -d

Paying takes a wallet signature, which curl cannot make. `examples/buy.ts` does it (Node 24, `npm install` first):

    export ALGOHOLE_URL=http://LAN_IP:8402
    export BUYER_MNEMONIC="the 25 words of an Algorand account that holds USDC"    # or, to pay on Base:
    export BUYER_EVM_KEY=0x...
    node examples/buy.ts data "domain=doubleclick.net&kind=http"
    node examples/buy.ts allow-ads
    node examples/buy.ts unblock "domain=ads.example.com"

It refuses to pay more than 0.02 USDC per call (`MAX_UNITS`, in millionths) plus 0.001 as developer fee (`MAX_FEE_UNITS`). It
needs no ALGO or ETH, since the facilitator pays network fees.

**This spends real USDC.** To use play money, set `X402_NETWORK=testnet` for both AlgoHole and the buyer. Get [ALGO](https://lora.algokit.io/testnet/fund)
to opt in to USDC, then [USDC](https://faucet.circle.com) on Algorand Testnet or Base Sepolia.

**Other x402 wallets** work as they are on Base, and on Algorand as long as there is no developer fee. To pay one with a fee on
Algorand, a wallet has to add the transfer named in `extra.developerFee` to its transaction group, as `examples/split.ts`
does. Without it the payment is refused with `developer_fee_missing` and no money moves.

**`GET /v1/data`** returns `records`, `count` and `nextAfter`. Filters: `kind` (`dns`, `tls`, `http`), `domain` (with
subdomains), `since`, `until`, and `after` (pass `nextAfter` to get the next batch). Nothing is charged when no record matches.

**`POST /v1/unblock?domain=ads.example.com`** is for advertisers: it unblocks that domain and its subdomains for every device on the
network, or adds time. Everything else stays blocked. Nothing is charged for a domain that is not blocked, or not for sale:

- Names on lists against malware, fraud, adult sites and the like are never for sale. The "For sale" column under **Blocking** shows
  which lists that concerns, and you can change it. A name on several lists has to be for sale on all of them.
- Neither are domains you blocked yourself. To keep one advertiser out for good, block its domain. To end a pass, use **Passes**.

An ad often needs several domains (the ad server, the pictures, the click counter), and each is bought separately. While a domain is
unblocked it can also track your devices, and its requests are not recorded.

**`POST /v1/allow-ads`** starts a pass for the calling device, or adds time to its current one. With
`ALLOW_ADS_TARGET=any`, add `?client=192.168.1.20` or `?client=all`.

### Selling outside your network

This needs a name on the internet and an HTTPS reverse proxy. AlgoHole brings the proxy; `deploy.sh` asks for the name, or set
it later as `PUBLIC_DOMAIN` in `.env` and run `./deploy.sh` again. Then:

1. Point the name's DNS record at your public address. At Cloudflare choose "DNS only", or the certificate cannot be issued.
2. In your router, forward TCP port 443 to `LAN_IP` port 8443 (`PUBLIC_HTTPS_PORT`). Forward nothing else, above all not 53 or 8403.

The certificate arrives by itself within a minute or so; `docker compose logs proxy` shows how it goes. Check from outside,
for example with a phone on mobile data: `https://algohole.example.com/` shows what is on offer.

Without `deploy.sh`, also set `COMPOSE_PROFILES=public` in `.env` before `docker compose up -d`.

**You already have a reverse proxy?** Set `PUBLIC_PROXY=own` and add `proxy/nginx.conf` to it, with your name and `LAN_IP` filled in.

Only `/`, `/v1/data` and `/v1/unblock` can be reached this way. Passes for devices are bought from inside the network: with `ALLOW_ADS_TARGET=any`, a
stranger could otherwise pay to switch off blocking for everybody. Buyers need an x402 wallet or program; a browser does not
bring up a payment window.

## Blocklists

A new installation starts with the 25 lists in `src/shared/default-lists.ts`. They are strict: besides ads, trackers, malware and
scams they block adult, gambling and drug sites, and sometimes an ordinary site or link shortener, such as `t.co`. If something
stops working, find its name under **Activity** and click **Allow**. To block less, switch lists off under **Blocking**.

Two names that phones need for push notifications are allowed from the start: `fcm.googleapis.com` and
`firebaseinstallations.googleapis.com`.

## Names on your network

Under **Blocking**, "Names on your network" gives your own machines names, such as `nas.example.com` for `192.168.1.5`, and
answers the reverse question too. Names ending in `.lan`, `.local`, `.internal` or without any dot are never sent to the internet.

## What is recorded, and what buyers see

| Kind | When | Holds |
|---|---|---|
| `dns` | A device looks up a blocked name | Time, device, name |
| `tls` | It then connects by HTTPS, without interception | The same |
| `http` | It connects by plain HTTP, or HTTPS with interception | Also path, query, headers, cookies, first 4 KB of the body |

Names that are not blocked are counted but never recorded. The local database keeps everything as received. Buyers get a masked copy:

- **Always:** cookie values, logins and access tokens are replaced by a fingerprint, also with `SELL_RAW=true`. Ad domains
  often share cookies with real sites, so selling a raw one could sell somebody's login.
- **By default:** devices get stable pseudonyms, page addresses are cut to the site name, e-mail and IP addresses are
  masked, and bodies are left out. `SELL_RAW=true` turns this part off.

Masking goes by patterns, so it can miss things, and pseudonymous browsing data can often still be traced to a person.

**Before selling:** this is data about everyone on your network, including family and guests. Tell them and get their
agreement, or list their devices under "Never record these devices". Many places have laws on intercepting other people's
traffic and on selling personal data (wiretap laws, GDPR, CCPA). Check yours first, above all for HTTPS interception.

## HTTPS interception (off by default)

Almost all trackers use HTTPS, so without it you mostly get `dns` and `tls` records. Blocking is equally good either way.

1. Set `HTTPS_INTERCEPT=true` in `.env` and run `docker compose up -d`.
2. On each device, open `http://LAN_IP:8403/ca.crt` and install the certificate:
   - **Windows:** open it, Install Certificate, Local Machine, "Trusted Root Certification Authorities".
   - **macOS:** add it in Keychain Access, then set it to "Always Trust".
   - **iPhone, iPad:** install the profile in Settings, then turn it on under General, About, Certificate Trust Settings.
   - **Android:** Settings, Security, Encryption & credentials, Install a certificate, CA certificate.
   - **Debian, Ubuntu:** copy it to `/usr/local/share/ca-certificates/algohole.crt` and run `sudo update-ca-certificates`.
   - **Firefox:** has its own list: Settings, Certificates, Import.

**The risk:** whoever gets the key of this certificate can impersonate *any* website to those devices. AlgoHole only issues
certificates for names it has blocked, and only the collector can read the key (volume `ca`), but guard that machine.
When you stop using interception, remove the certificate from your devices.

## Limitations

- **Ads served from the same domain as the content** (YouTube, many social apps) cannot be blocked by DNS. No DNS blocker can.
- **Chrome 142 and later asks before a website may reach the local network.** The collector is on your local network, so
  expect such questions on sites with trackers, and no records from Chrome where the answer is no. If that annoys people,
  choose "Lead nowhere" under Settings: equally good blocking, only lookups recorded.
- **Interception is partial.** Most Android apps ignore certificates you install, many apps accept only their own, and
  TVs and other gadgets offer no way to install one. Those show up as `tls` records.
- **Devices can get around it** with their own encrypted DNS, a VPN or mobile data. AlgoHole signals Firefox and Apple's
  Private Relay to switch theirs off, but apps with built-in servers need a firewall rule on the router.
- **A pass lets through what DNS blocks.** An ad blocker in the browser still works.
- **Payment trouble:** if the facilitator fails right after a transfer went through, the buyer has paid without being served.
  Such a pass is listed as "Payment not confirmed", with a button to activate it. Data buyers have to ask you.
- **On Docker Desktop** (Windows, macOS), all devices appear under one address. Use Linux.
- `@x402/avm` depends on a pre-release of Algorand's toolkit, so versions are pinned. `hono` has to stay on version 4.

## Admin API

Everything on the page can be scripted with `Authorization: Bearer <admin password>`:

    curl -H "Authorization: Bearer $TOKEN" http://LAN_IP:8403/api/status
    curl -H "Authorization: Bearer $TOKEN" -X PUT -d '{"dataPrice":"0.002"}' http://LAN_IP:8403/api/settings
    curl -H "Authorization: Bearer $TOKEN" -X POST -d '{"domain":"ads.example.com","action":"block"}' http://LAN_IP:8403/api/rules

Also: `GET` and `POST /api/blocking` (`{"enabled":false,"minutes":5}` pauses blocking), `GET /api/events` (`domain`, `client`, `kind`, `before`), `/api/hosts`, `/api/lists`, `/api/grants`, `/api/sales`. See `src/admin/app.ts`.

## Home Assistant

`home-assistant/install.sh` adds AlgoHole to a Home Assistant that runs in Docker on the same machine. It saves a backup of
`configuration.yaml`, then adds sensors, a switch for blocking and a "pause" command to it, and the admin password to `secrets.yaml`:

    sh home-assistant/install.sh NAME_OF_THE_HOME_ASSISTANT_CONTAINER

Then check the configuration and restart Home Assistant. Anywhere else, copy the lines from `home-assistant/algohole.yaml` by hand.

## Development

    npm install
    npm test                  # no network needed
    npm run typecheck
    ALGORAND_BIN=/path/to/bin npm run test:chain   # real purchases on a private Algorand node

The last one needs the `node_stable` download from [go-algorand](https://github.com/algorand/go-algorand/releases). To run
without Docker, start `npm run dns`, `collector`, `pay` and `admin` with high ports in the environment (`DNS_PORT=5353`,
`HTTP_PORT=8080`, `HTTPS_PORT=8443`). Start reading the x402 part at the top of `src/pay/app.ts`.

## License

[MIT](LICENSE)
