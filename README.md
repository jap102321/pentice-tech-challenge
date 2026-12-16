# Booking confirmation service

A small service that confirms bookings and delivers the confirmation code to the guest, by SMS or by email. Both channels are simulated with webhooks to a fake guest device. The server keeps retrying until the device acks the message.

## HOW TO RUN

You need Node 22.12 or newer. It was built and tested on Node 22.20.

```
npm install
npm run guest   # fake guest device, port 4000
npm run dev     # booking API, port 3000
npm test        # all tests
npm run demo    # both servers with a flaky guest and a contact change, with clear logs
```

On Windows, run the tests from a path that starts with `C:\`, not `c:\`. With the lowercase letter Vitest fails to load every test file.

Try it by hand, with `guest` and `dev` running in two terminals:

```
curl -X POST localhost:3000/bookings -H "content-type: application/json" -d '{"reservationId":"R123","guest":{"channel":"email","address":"ana@example.com"}}'
curl localhost:4000/inbox                    # what the guest received, with the code
curl localhost:3000/<code>                   # booking details for that code
curl localhost:3000/deliveries/<messageId>   # where the delivery stands (the messageId is in the inbox)
```

To see a contact change, set the fake device to `offline` (see below) before the POST, change the contact, and set it back to `online`:

```
curl -X PUT localhost:3000/bookings/R123/contact -H "content-type: application/json" -d '{"channel":"sms","address":"+573001234567"}'
```

Bookings are saved in `data/bookings.json` and survive a restart. Until you delete the `data` folder, the same POST returns 200 instead of 202, because the booking already exists.

The routes:

| Server | Route | What it does |
| --- | --- | --- |
| Booking API | `POST /bookings` | Takes a booking. 202 when it is new, 200 when it is repeated, 409 when the reservation exists with another contact, 400 for a missing, wrong or unknown field. `guest` is `{ channel, address }`, or a plain string (the old form). The status is coarse: `pending_delivery` or `delivered` |
| Booking API | `PUT /bookings/:reservationId/contact` | Changes the guest contact. The body is `{ channel, address }`. Returns `{ reservationId, status, contactVersion }` with the detailed status. 404 for an unknown reservation, 400 for a bad contact |
| Booking API | `GET /:code` | Booking details and delivery status for a code. The status is the detailed one: `pending`, `in_flight` or `delivered`. Rate limited |
| Booking API | `POST /deliveries/:messageId/ack` | The guest device says it has the message. The body is `{ contactVersion }`, as it came in the message. An ack for an older contact gets 200 with `ignored: true` and changes nothing |
| Booking API | `GET /deliveries/:messageId` | Where a delivery stands: the detailed status, attempts, last error |
| Guest device | `POST /sms` | Receives a signed confirmation by SMS |
| Guest device | `POST /email` | Receives a signed confirmation by email |
| Guest device | `GET /inbox` | What the guest saw, with the channel and the address of each message |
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
| `lose_first_ack` | Shows the message, but its first ack from each address is lost |
| `slow` | Waits `GUEST_SLOW_MS` before it answers, longer than the server waits |

Config is read from environment variables. For the booking API:

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `3000` | Port of the booking API |
| `STORE` | `file` | `file` keeps bookings across restarts, `memory` forgets them |
| `STORE_FILE` | `data/bookings.json` | Where the file store saves its data |
| `RATE_LIMIT_MAX` | `30` | GET /:code requests allowed per minute, per IP |
| `MASK_GUEST_CONTACT` | `false` | `true` returns the guest contact masked (`a***@example.com`, `+57***67`) |
| `GUEST_SMS_URL` | `http://localhost:4000/sms` | Where confirmations by SMS are sent |
| `GUEST_EMAIL_URL` | `http://localhost:4000/email` | Where confirmations by email are sent |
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
- **Guest contact.** A contact is `{ channel, address }`. An email is text, one `@`, text, with no white space, and it is saved in lowercase. An SMS number is in E.164 form, like `+573001234567`. Anything else gets 400. The old form, a plain string, still works: with an `@` it is an email, without it an SMS number. Trade-off: only the shape is checked, so a typo in a valid address is found only when the guest asks.
- **One guest device.** The fake device stands in for every guest. The channel chooses the URL (`GUEST_SMS_URL` or `GUEST_EMAIL_URL`), and the address travels in the message as `to`. A real channel would use it to route the message. Trade-off: simple to run, but routing to the right phone or mailbox is not shown.
- **Store.** One `BookingStore` interface with async methods and two implementations: memory and a JSON file. All writes go through one async mutex, so "check, then write" is atomic. The server uses the file store by default. The 202 is safe against a process crash, but a power cut can lose the last write, because the folder entry is not flushed. Files from before contacts had a channel still load: the string guest becomes a contact by the rule above. An old address that today's checks refuse is kept as it is, so one bad contact can't stop the server. Trade-off: the whole file is written again on every change, which is safe (temp file, then rename) but only good for small volumes.
- **Duplicate POSTs.** POST /bookings is idempotent by `reservationId`. Same payload returns 200 with the current status and no new code. A different contact returns 409. A new booking returns 202. A booking is only `reservationId` and `guest`, and any other field gets 400, so nothing is lost in silence. The code is never in the response. `reservationId` is compared exactly, so `R123` and `r123` are two reservations, and a blank or space-padded one gets 400. Trade-off: clients can retry safely, but a booking can't be changed by posting it again. After a contact change, a client that repeats its first POST gets 409, because the contact in it is now the different one.
- **Outbox.** The booking and its delivery record are saved in the same atomic write, and the POST handler never sends anything itself. Trade-off: the first send waits for the next worker tick (up to 500 ms), but a crash can't leave a booking without a delivery.
- **Delivery record.** Each message has its own record with status, attempts, next attempt time, lease, last error, timestamps, and the contact it goes to with its version. Trade-off: more state to keep correct, but every delivery can be inspected and survives a restart.
- **Delivery worker.** Runs every 500 ms. It marks a message "in flight" with a lease before sending, so the same message is never sent twice at the same time. Each tick takes up to 50 messages, the ones that waited longest first, so a big backlog can't block the store. A 2xx from the device only means the request arrived, it is not an ack. If the send fails, or no ack comes before the lease ends (5 s), the message goes back to pending and is retried forever with exponential backoff and full jitter (base 1 s, cap 60 s). The request to the guest is cut off when its lease ends, or when the contact changes. Times come from the system clock, so if the clock is set back, retries wait that much longer. Trade-off: a guest that never acks is retried forever, every 35 s on average (the delay is random up to 60 s, plus the 5 s lease), and one process sends at most about 100 messages per second.
- **Ack.** The device calls POST /deliveries/:messageId/ack. It is idempotent, and a late ack still counts if it is for the current contact. Trade-off: there is no auth on the ack, the only protection is that the message id is a random UUID that can't be guessed.
- **Never deliver twice.** Exactly-once delivery is not possible over a network. The server delivers at least once and the guest device drops duplicates by message id and address, so one address never shows the same message twice. Trade-off: the guarantee depends on the device remembering what it has seen. The fake device keeps it in memory, so if it restarts before its ack arrives it shows the message again. A real one would save it.
- **Contact change.** PUT /bookings/:reservationId/contact is the only way to change a contact. It changes the booking and its delivery in one write, and the worker sends to the new contact on its next tick, with short retry delays again. There is still one delivery with one message id for its whole life, because each address drops repeats by that id, also when a contact changes away and back. Each change adds 1 to the contact version, and an ack counts only with the current one. The same contact again changes nothing. After the delivery is acked, only the booking changes and nothing is sent. No send to the old contact can start after the change is saved. Trade-offs:
  - A message the old contact already received can't be taken back. If the old contact got it but had not acked when the contact changed, the new contact gets it and shows it too. Dropping it there would leave the real guest with no code when the old contact was wrong. The cost: a guest who owns both contacts sees the code twice, once on each.
  - An ack from the old contact after a change is ignored. The old contact may be wrong or belong to someone else, and its ack would stop the delivery to the real guest. The cost is the same as above.
  - A request still open to the old contact is cut as soon as the change is saved, before the PUT answers. If the old contact already has the whole message by then, the cut comes too late, as in the first point.
- **GET /:code.** Checks the format (400), then returns the booking with its delivery status (200) or 404. Only this route is rate limited (30 requests per minute per IP by default). `MASK_GUEST_CONTACT=true` hides most of the guest contact. The limit uses a fixed one-minute window, so up to twice the limit can land in a few seconds across a window edge, but the average stays at the limit. Trade-off: anyone who has the code can read the booking, and the rate limit slows down guessing but does not stop an attacker with many IPs.
- **Single instance.** One server process, and the mutex lives inside it. The lease fields are kept so moving to a shared store and many instances is easy later. Nothing stops a second process on the same file, and it would lose the other one's writes. Trade-off: no horizontal scaling and no failover today.
- **Injected clock and config.** Intervals, timeouts, URLs, the rate limit and the clock are passed in. Trade-off: a little more wiring, but tests use fake timers and short timeouts, so they are fast and repeatable.

## NOT BUILT

- **Multi-instance coordination.** Needs a shared store with atomic leases. One process is enough for this scope.
- **A lock file against a second process.** Only one server should use a store file, but nothing checks it.
- **A version number in the store file.** The files from before contacts had a channel are told apart by their missing fields. The next change of format should add a version.
- **Max age, alert or dead-letter for deliveries that never get acked.** The brief says to keep retrying until acked. In production I would alert after some hours.
- **Auth on the API.** Not in the brief, and it depends on who the callers are. It matters more with the contact change: anyone who can call the PUT and knows a `reservationId` can have the code sent to their own contact, until it is acked. Add it before real use.
- **A real channel (SMS or email).** The brief says to simulate it and never call a real service.
- **Excluding confusing characters (0/o, 1/l) from codes.** It makes the code space smaller. It is a one-line change to the alphabet.
- **Metrics and tracing.** Structured logs are enough at this size.
- **UI.** The brief only asks for an API.
- **Cancelling a booking, or changing more than its contact.** Not in the brief.
- **Telling the old contact about a change.** It gets no more messages, but nothing says why. A real service would warn it, in case the guest did not ask for the change.
- **Sending the code again after it was acked.** A contact change after the ack sends nothing, because the guest already has the code.
- **Cleaning up old bookings.** Data grows forever and codes are never reused. Fine for a demo, not for years of traffic.
- **Checking that the guest contact is a real address.** Only its shape is checked. A real channel would report a dead number or mailbox.
- **A timestamp in the webhook signature.** A captured webhook could be sent again later. The device would ack it but not show it, because it drops repeats.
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
