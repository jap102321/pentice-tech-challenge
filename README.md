# Booking confirmation service

A small service that confirms bookings and delivers the confirmation code to the guest. The guest channel is simulated with a webhook to a fake guest device. The server keeps retrying until the device acks the message.

## HOW TO RUN

You need Node 22.

```
npm install
npm run guest   # fake guest device, port 4000
npm run dev     # booking API, port 3000
npm test        # all tests
npm run demo    # both servers with a flaky guest, with clear logs
```

Try it by hand, with `guest` and `dev` running in two terminals:

```
curl -X POST localhost:3000/bookings -H "content-type: application/json" -d '{"reservationId":"R123","guest":"ana@example.com"}'
curl localhost:4000/inbox                    # what the guest received, with the code
curl localhost:3000/<code>                   # booking details for that code
curl localhost:3000/deliveries/<messageId>   # where the delivery stands (the messageId is in the inbox)
```

The fake guest device can misbehave. Set the mode when it starts (`GUEST_MODE=offline npm run guest`) or while it runs:

```
curl -X POST localhost:4000/admin/mode -H "content-type: application/json" -d '{"mode":"offline"}'
```

| Mode | What the device does |
| --- | --- |
| `online` | Answers 200, shows the message, sends the ack |
| `offline` | Answers 503, shows nothing |
| `no_ack` | Shows the message but never sends an ack |
| `lose_first_ack` | Shows the message, but the first ack of each message is lost |
| `slow` | Waits `GUEST_SLOW_MS` before it answers, longer than the server waits |

Config is read from environment variables. For the booking API:

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `3000` | Port of the booking API |
| `STORE` | `file` | `file` keeps bookings across restarts, `memory` forgets them |
| `STORE_FILE` | `data/bookings.json` | Where the file store saves its data |
| `RATE_LIMIT_MAX` | `30` | GET /:code requests allowed per minute, per IP |
| `MASK_GUEST_CONTACT` | `false` | `true` returns the guest contact masked (`a***@example.com`) |
| `GUEST_WEBHOOK_URL` | `http://localhost:4000/webhook` | Where confirmations are sent |
| `WEBHOOK_SECRET` | `dev-only-secret` | Signs every webhook (HMAC-SHA256). The guest device needs the same value |
| `WORKER_INTERVAL_MS` | `500` | How often the delivery worker looks for work |
| `ACK_TIMEOUT_MS` | `5000` | How long a sent message waits for its ack before it is retried |
| `BACKOFF_BASE_MS` | `1000` | First retry delay (it doubles on each attempt) |
| `BACKOFF_CAP_MS` | `60000` | Longest retry delay |

For the fake guest device:

| Variable | Default | What it does |
| --- | --- | --- |
| `GUEST_PORT` | `4000` | Port of the guest device |
| `GUEST_MODE` | `online` | One of the modes above |
| `SERVER_URL` | `http://localhost:3000` | Where the device sends its acks |
| `WEBHOOK_SECRET` | `dev-only-secret` | Must match the booking API. A webhook with a bad signature gets 401 |
| `GUEST_SLOW_MS` | `6000` | How long the device waits in `slow` mode |

## ASSUMPTIONS

I asked the team about duplicate POSTs, delivery semantics, GET /:code exposure and retry limits. These are the defaults I used.

- **Codes.** 5 characters from `a-z0-9`, made with `crypto.randomInt` (about 60 million combinations). Lookups ignore case. If a code is already taken we generate a new one, up to 10 times, then return 500. Trade-off: short codes are easy to type but can be guessed, so GET /:code needs a rate limit.
- **Store.** One `BookingStore` interface with async methods and two implementations: memory and a JSON file. All writes go through one async mutex, so "check, then write" is atomic. The server uses the file store by default. Trade-off: the whole file is written again on every change, which is safe (temp file, then rename) but only good for small volumes.
- **Duplicate POSTs.** POST /bookings is idempotent by `reservationId`. Same payload returns 200 with the current status and no new code. A different payload returns 409. A new booking returns 202. The code is never in the response. Trade-off: clients can retry safely, but a booking can't be changed by posting it again.
- **Outbox.** The booking and its delivery record are saved in the same atomic write, and the POST handler never sends anything itself. Trade-off: the first send waits for the next worker tick (up to 500 ms), but a crash can't leave a booking without a delivery.
- **Delivery record.** Each message has its own record with status, attempts, next attempt time, lease, last error and timestamps. Trade-off: more state to keep correct, but every delivery can be inspected and survives a restart.
- **Delivery worker.** Runs every 500 ms. It marks a message "in flight" with a lease before sending, so the same message is never sent twice at the same time. A 2xx from the device only means the request arrived, it is not an ack. If the send fails, or no ack comes before the lease ends (5 s), the message goes back to pending and is retried forever with exponential backoff and full jitter (base 1 s, cap 60 s). Trade-off: a guest that never acks is retried forever, about once a minute.
- **Ack.** The device calls POST /deliveries/:messageId/ack. It is idempotent and a late ack still counts. Trade-off: there is no auth on the ack, the only protection is that the message id is a random UUID that can't be guessed.
- **Never deliver twice.** Exactly-once delivery is not possible over a network. The server delivers at least once and the guest device drops duplicates by message id. Trade-off: the guarantee depends on the device remembering the ids it has seen.
- **GET /:code.** Checks the format (400), then returns the booking with its delivery status (200) or 404. Only this route is rate limited (30 requests per minute per IP by default). `MASK_GUEST_CONTACT=true` hides most of the guest contact. Trade-off: anyone who has the code can read the booking, and the rate limit slows down guessing but does not stop an attacker with many IPs.
- **Single instance.** One server process, and the mutex lives inside it. The lease fields are kept so moving to a shared store and many instances is easy later. Trade-off: no horizontal scaling and no failover today.
- **Injected clock and config.** Intervals, timeouts, URLs, the rate limit and the clock are passed in. Trade-off: a little more wiring, but tests use fake timers and short timeouts, so they are fast and repeatable.

## NOT BUILT

- **Multi-instance coordination.** Needs a shared store with atomic leases. One process is enough for this scope.
- **Max age, alert or dead-letter for deliveries that never get acked.** The brief says to keep retrying until acked. In production I would alert after some hours.
- **Auth on the API.** Not in the brief, and it depends on who the callers are.
- **A real channel (email or push).** The brief says to simulate it and never call a real service.
- **Excluding confusing characters (0/o, 1/l) from codes.** It makes the code space smaller. It is a one-line change to the alphabet.
- **Metrics and tracing.** Structured logs are enough at this size.
- **UI.** The brief only asks for an API.
- **Changing or cancelling a booking.** Not in the brief. A different payload for the same reservation returns 409.
- **Cleaning up old bookings.** Data grows forever and codes are never reused. Fine for a demo, not for years of traffic.
- **Checking that the guest contact is a real address.** It is stored as given. A real channel would validate it.
- **A timestamp in the webhook signature.** A captured webhook could be sent again later. The device would ack it but not show it, because it drops repeated message ids.
- **Rate limiting behind a proxy.** The limit uses the caller's socket IP and is kept in memory. Behind a load balancer it needs `trustProxy` and a shared counter.

## AI LOG

## TIME SPENT
