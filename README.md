# Booking confirmation service

A small service that confirms bookings and delivers the confirmation code to the guest. The guest channel is simulated with a webhook to a fake guest device. The server keeps retrying until the device acks the message.

## HOW TO RUN

You need Node 22.12 or newer. It was built and tested on Node 22.20.

```
npm install
npm run guest   # fake guest device, port 4000
npm run dev     # booking API, port 3000
npm test        # all tests
npm run demo    # both servers with a flaky guest, with clear logs
```

On Windows, run the tests from a path that starts with `C:\`, not `c:\`. With the lowercase letter Vitest fails to load every test file.

Try it by hand, with `guest` and `dev` running in two terminals:

```
curl -X POST localhost:3000/bookings -H "content-type: application/json" -d '{"reservationId":"R123","guest":"ana@example.com"}'
curl localhost:4000/inbox                    # what the guest received, with the code
curl localhost:3000/<code>                   # booking details for that code
curl localhost:3000/deliveries/<messageId>   # where the delivery stands (the messageId is in the inbox)
```

Bookings are saved in `data/bookings.json` and survive a restart. Until you delete the `data` folder, the same POST returns 200 instead of 202, because the booking already exists.

The routes:

| Server | Route | What it does |
| --- | --- | --- |
| Booking API | `POST /bookings` | Takes a booking. 202 when it is new, 200 when it is repeated, 409 when the reservation exists with another guest, 400 for a missing, wrong or unknown field. The status is coarse: `pending_delivery` or `delivered` |
| Booking API | `GET /:code` | Booking details and delivery status for a code. The status is the detailed one: `pending`, `in_flight` or `delivered`. Rate limited |
| Booking API | `POST /deliveries/:messageId/ack` | The guest device says it has the message |
| Booking API | `GET /deliveries/:messageId` | Where a delivery stands: the detailed status, attempts, last error |
| Guest device | `POST /webhook` | Receives a signed confirmation |
| Guest device | `GET /inbox` | What the guest saw |
| Guest device | `POST /admin/mode` | Changes how the device behaves |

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
| `BACKOFF_BASE_MS` | `1000` | Longest first retry delay (it doubles on each attempt). The real delay is random, from 0 to this |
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

- **Codes.** 5 characters from `a-z0-9`, made with `crypto.randomInt` (about 60 million combinations). Lookups ignore case. If a code is already taken we generate a new one, up to 10 times, then return 500. I read "letters and numbers" as the allowed characters, so a code can be only letters (about 20% are). Trade-off: short codes are easy to type but can be guessed, so GET /:code needs a rate limit.
- **One guest device.** The fake device stands in for every guest: all confirmations go to `GUEST_WEBHOOK_URL`. The guest contact is saved and returned, but it does not choose where the message goes. A real channel would use it as the address. Trade-off: simple to run, but routing to the right guest is not shown.
- **Store.** One `BookingStore` interface with async methods and two implementations: memory and a JSON file. All writes go through one async mutex, so "check, then write" is atomic. The server uses the file store by default. The 202 is safe against a process crash, but a power cut can lose the last write, because the folder entry is not flushed. Trade-off: the whole file is written again on every change, which is safe (temp file, then rename) but only good for small volumes.
- **Duplicate POSTs.** POST /bookings is idempotent by `reservationId`. Same payload returns 200 with the current status and no new code. A different guest returns 409. A new booking returns 202. A booking is only `reservationId` and `guest`, and any other field gets 400, so nothing is lost in silence. The code is never in the response. `reservationId` is compared exactly, so `R123` and `r123` are two reservations, and a blank or space-padded one gets 400. Trade-off: clients can retry safely, but a booking can't be changed by posting it again.
- **Outbox.** The booking and its delivery record are saved in the same atomic write, and the POST handler never sends anything itself. Trade-off: the first send waits for the next worker tick (up to 500 ms), but a crash can't leave a booking without a delivery.
- **Delivery record.** Each message has its own record with status, attempts, next attempt time, lease, last error and timestamps. Trade-off: more state to keep correct, but every delivery can be inspected and survives a restart.
- **Delivery worker.** Runs every 500 ms. It marks a message "in flight" with a lease before sending, so the same message is never sent twice at the same time. Each tick takes up to 50 messages, the ones that waited longest first, so a big backlog can't block the store. A 2xx from the device only means the request arrived, it is not an ack. If the send fails, or no ack comes before the lease ends (5 s), the message goes back to pending and is retried forever with exponential backoff and full jitter (base 1 s, cap 60 s). The request to the guest is cut off when its lease ends. Times come from the system clock, so if the clock is set back, retries wait that much longer. Trade-off: a guest that never acks is retried forever, every 35 s on average (the delay is random up to 60 s, plus the 5 s lease), and one process sends at most about 100 messages per second.
- **Ack.** The device calls POST /deliveries/:messageId/ack. It is idempotent and a late ack still counts. Trade-off: there is no auth on the ack, the only protection is that the message id is a random UUID that can't be guessed.
- **Never deliver twice.** Exactly-once delivery is not possible over a network. The server delivers at least once and the guest device drops duplicates by message id. Trade-off: the guarantee depends on the device remembering the ids it has seen. The fake device keeps them in memory, so if it restarts before its ack arrives it shows the message again. A real one would save them.
- **GET /:code.** Checks the format (400), then returns the booking with its delivery status (200) or 404. Only this route is rate limited (30 requests per minute per IP by default). `MASK_GUEST_CONTACT=true` hides most of the guest contact. The limit uses a fixed one-minute window, so up to twice the limit can land in a few seconds across a window edge, but the average stays at the limit. Trade-off: anyone who has the code can read the booking, and the rate limit slows down guessing but does not stop an attacker with many IPs.
- **Single instance.** One server process, and the mutex lives inside it. The lease fields are kept so moving to a shared store and many instances is easy later. Nothing stops a second process on the same file, and it would lose the other one's writes. Trade-off: no horizontal scaling and no failover today.
- **Injected clock and config.** Intervals, timeouts, URLs, the rate limit and the clock are passed in. Trade-off: a little more wiring, but tests use fake timers and short timeouts, so they are fast and repeatable.

## NOT BUILT

- **Multi-instance coordination.** Needs a shared store with atomic leases. One process is enough for this scope.
- **A lock file against a second process.** Only one server should use a store file, but nothing checks it.
- **A version number in the store file.** There is only one format so far. A new format would need it to read old files.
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

I used Claude Code (model Claude Fable 5.2) inside VS Code, in four sessions. Session 1 built the service, one phase at a time. Session 2 was a new session, without the first session's conversation, and it reviewed the finished code. Session 3 was also new, and it fixed what the review found. Session 4 was new too: a last check of the whole repo against the brief, and its fixes.

- **What I gave it.** Session 1: one prompt with the brief, the stack, 11 of the design decisions listed in ASSUMPTIONS, the file layout, the phases and the rules. Session 2: one prompt with six guarantees to try to break, and the rule to change no code. Session 3: one prompt with the findings and the fix I wanted for each one. Session 4: the brief, the email and the question "what might be an issue?".
- **What it wrote.** All the code and the tests, and the text of this README. The numbers in TIME SPENT come from TIME_LOG.md. It also drafted this section from the session history.
- **How we worked.** One phase at a time. After each phase it stopped with a summary of what changed, its decisions and the test results, and it committed only after I approved.
- **The unattended agent.** Phase 3 (the file store and the failure tests) was run by an AI agent with nobody watching, while I was away. It took about 3 minutes. I reviewed and approved its work when I came back, like every other phase. TIME_LOG.md marks where it started and ended.
- **The review session.** Session 2 read this README, the code and the tests, ran `npm test` and `npm run demo`, and wrote throwaway scripts outside the repo to try to break each guarantee. It changed no code and no tests. Its only edits are this section, TIME SPENT and TIME_LOG.md.
- **What the review found, and the fixes.** Session 3 worked in four phases (6 to 9), with the same stop and approval after each one.
  - The broken guarantee: with a guest that never answers, the same message could have two requests open at once (24 of 8221 sends). Now a message is not sent again while a request for it is open, and the request ends with its lease. The same kind of load, in a shorter run, gave 0 of 3893.
  - A failed save left the change in memory but not in the file. Now it is undone.
  - `npm run guest` did nothing before Node 22.18, bad config and broken store files were accepted, and so was a blank `reservationId`. All fixed.
  - New tests for parallel writes, repeated codes, and a real crash: start the server, kill it, start it again. Each fix was broken on purpose once to see its test fail.
  - It also found and fixed an older test that sometimes hung. It skipped one cleanup (one function for the app and worker wiring), because it would not have been shorter.
  - The last phase was for readability: every comment cut to one line, and the worker's tick split into two named steps. No behaviour changed.
- **The last check, and the fixes.** Session 4 ran a fresh clone and load tests with scripts outside the repo.
  - With 3000 bookings and the guest offline, 18350 of 24727 sends were cut off before the device could answer, and a POST took up to 10 s. Every failed send waits its turn to save the file, and that queue got longer than the lease. Now each tick takes at most 50 messages, and the same load cut off none.
  - Unknown booking fields were dropped in silence. Now they get 400.
  - This README was wrong about the retry times, and did not say that one device stands in for every guest.
- **Where it chose differently from my prompt, and I accepted.**
  - It added `@types/node`, which was not in my dependency list.
  - When a lease ends it puts the message back to pending with a backoff delay, instead of sending again at once. Otherwise a guest that never acks would be hit every 5 seconds.
  - The file store is the memory store plus a save step, not a second copy of the logic.
  - The delivery tests use real HTTP on localhost. Only the clock is fake.
- **Bugs it found in its own code.**
  - `HEAD /:code` had its own rate-limit counter, which doubled the guessing budget. It found this after Phase 1 was approved, when I asked it to look for a correction.
  - With no guest listening, the last error of a delivery had no reason in it.
  - The POST body accepted numbers and booleans as if they were strings.
  - Two guest modes (`no_ack` and `slow`) had never been run. Writing tests for them showed a mistake in its own test helper, which polled the rate limited route. The service was correct.
- **How it checked its work.** Type check and tests after every phase. It broke the guest dedup, the lease expiry and the file writes on purpose to see the tests fail. It killed the server process and started a new one on the same file.

## TIME SPENT

3 h 53 min of work in total. Breaks are not counted.

| Part | Time |
| --- | --- |
| Planning | 38 min |
| Development, phases 0 to 5 | 1 h 37 min |
| Code review in a second session | 21 min |
| Code review solutions, phases 6 to 9 | 48 min |
| Last check and its fixes, phase 10 | 29 min |

In development the AI was building for 26 min, 3 of them the unattended agent in Phase 3. In the code review solutions it was building for 32 min. The rest was my review and approval of each phase, and preparing the prompt for the fixes. The review and the solutions ran on a slow connection, so their time includes waiting on the network. TIME_LOG.md has every entry.
