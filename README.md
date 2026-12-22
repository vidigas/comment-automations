# Comment-triggered automations

**Fernando Vidigal**

A design for automations that start from a comment, with a small working engine that tests the hard parts.

**Run it** (needs Docker and Node 20 or newer):

```sh
docker compose up -d --wait
npm install
npm run demo   # the "pricing" example, step by step
npm test       # 28 tests, including the race conditions
```

## 1. Summary

A customer creates an automation that starts when someone comments on one of their posts. It replies, sends a DM, waits for an answer (possibly for days) and continues when the answer arrives.

Each execution is called a **run**. A run is a state machine stored in Postgres, moved forward by events: a comment, a message, a timeout or the result of a send. While it waits, it is only a database row, and nothing is running.

The steps are simple. The hard part is staying correct when events repeat, a reply races with a timeout, or a worker dies halfway through sending a message.

## 2. Scope and assumptions

**Built:** keyword triggers for one post or any post, the steps `reply_comment`, `send_dm` and `wait_for_input`, waiting, expiring, sending and retrying.

**Not built:** branching, the screen where customers create automations, the webhook endpoint, the process that runs the workers in a loop, and the platform integrations, which the brief says already exist.

**Assumptions about the platform layer:**

- It delivers every comment and message at least once, with a stable ID.
- It tells us when the customer's own account wrote the comment or message.
- A send can fail to answer after the platform has already accepted it.
- Automations are checked when they are saved. For example, a wait always comes right after a DM.

**Platforms.** The engine and the sender know nothing about any specific platform. They ask the platform layer to send a message and handle five outcomes: sent, rate limited, temporary error, permanent error or no answer ([`src/platform.ts`](src/platform.ts)). A platform without DMs could offer only the public reply.

Instagram is the example in the brief, and its limits shaped the design:

| Limit | What it means here |
|---|---|
| One private reply per comment, within 7 days ([docs](https://developers.facebook.com/documentation/instagram-platform/private-replies)) | Asking for the email uses it up |
| Further DMs need the person to answer, which opens a 24-hour window ([docs](https://developers.facebook.com/documentation/business-messaging/instagram-messaging/features/private-replies)) | We cannot remind someone who never answers |
| 750 private replies per hour per account, for posts and reels ([docs](https://developers.facebook.com/documentation/business-messaging/messenger-platform/overview/rate-limiting)) | A viral post has to queue, without blocking other accounts |

## 3. Architecture

```mermaid
flowchart TD
    P[Platform layer] -->|comment or message| E[Events<br/>start or resume a run]
    E --> S[Steps<br/>do what the step says]
    R[Results<br/>sent or failed] --> S
    S --> DB[(Postgres<br/>runs, waits, actions)]
    T[Timeouts<br/>expire old waits] --> DB
    DB -->|next queued message| W[Sender<br/>claim, send, retry]
    W -->|send| P
    W --> R
```

| Part | Job |
|---|---|
| [`engine/events.ts`](src/engine/events.ts) | Saves each event once, then starts or resumes a run |
| [`engine/steps.ts`](src/engine/steps.ts) | Does what the step says: queue a message, open a wait or finish |
| [`engine/timeouts.ts`](src/engine/timeouts.ts) | Ends runs that waited too long |
| [`engine/results.ts`](src/engine/results.ts) | Moves a run on after a message was sent, or fails it |
| [`sender.ts`](src/sender.ts) | Claims queued messages, sends them and retries |
| [`queries/`](src/queries) | The SQL, one file per table |

The engine never calls a platform. It writes the message it wants to send to `actions`, in the same transaction as the run's new state, and the sender delivers it afterwards. There is no separate queue: Postgres is the queue, so state and messages cannot disagree.

## 4. Example: the "pricing" automation

```mermaid
sequenceDiagram
    actor U as Commenter
    participant P as Platform
    participant E as Automation engine
    participant DB as Postgres

    U->>P: Comments "pricing"
    P->>E: Comment webhook
    E->>DB: Save event, create run, queue public reply
    E->>P: Reply "Sent you a DM!"
    E->>DB: Create wait and queue DM in one transaction
    E->>P: DM asking for email
    Note over E,DB: Run is waiting. Nothing is running.
    U->>P: Sends "ana@test.com"
    P->>E: Message webhook
    E->>DB: Claim wait, store email, queue link DM
    E->>P: DM with link
    E->>DB: Mark run completed
```

## 5. Data model

Full definitions are in [`schema.sql`](schema.sql).

```mermaid
erDiagram
    automations ||--o{ automation_versions : "has versions"
    automation_versions ||--o{ runs : "is executed by"
    inbound_events ||--o| runs : "comment starts"
    runs ||--o{ waits : "pauses on"
    runs ||--o{ actions : "queues sends"
    inbound_events |o--o| waits : "message claims"

    automations {
        bigint id PK
        text account_id
        text status "active, paused"
        bigint current_version_id FK
    }
    automation_versions {
        bigint id PK
        bigint automation_id FK
        int version
        jsonb trigger
        jsonb steps
    }
    inbound_events {
        bigint id PK
        text platform_event_id UK "unique per account"
        text kind "comment, message"
        timestamptz processed_at
    }
    runs {
        bigint id PK
        bigint version_id FK "never changes"
        bigint trigger_event_id FK, UK
        text contact_id
        text post_id
        text status
        int current_step
    }
    waits {
        bigint id PK
        bigint run_id FK
        text status "open, claimed, expired"
        timestamptz expires_at
        bigint claimed_by_event_id FK, UK
    }
    actions {
        bigint id PK
        bigint run_id FK
        int step_index
        text status
        int attempts
        uuid claim_id "changes on every claim"
        timestamptz maybe_sent_at
    }
    account_limits {
        text account_id PK
        timestamptz expires_at
    }
```

| Table | Holds | Constraint that matters |
|---|---|---|
| `automations` | The customer's automation and whether it is active | |
| `automation_versions` | Trigger and steps, never edited | A run points to one version |
| `inbound_events` | Every comment and message received | Unique platform event ID per account |
| `runs` | One execution for one person | One live or completed run per automation, post and person, and one run per comment |
| `waits` | What a run is waiting for, and until when | One message can claim only one wait |
| `actions` | Every outbound send and its result | One send per run and step |
| `account_limits` | Accounts a platform told us to slow down | One limit per account |

The rules live in the database, not only in application code, so two workers cannot break them by acting at the same time.

## 6. Execution and reliability

**Run states**

```mermaid
stateDiagram-v2
    [*] --> running: comment matches
    running --> waiting: next step is a wait
    waiting --> running: valid answer
    waiting --> expired: deadline passed
    running --> completed: no steps left
    running --> failed: message could not be sent
    waiting --> failed: question could not be sent
```

**Three rules keep runs correct:**

1. **One transaction per transition.** The run's state, its wait and its queued message are saved together or not at all.
2. **Lock the run first.** Every change to an existing run starts by locking its row, so changes to a run happen one at a time. Using the same order everywhere helps avoid deadlocks.
3. **Conditions live in the SQL.** A wait is closed with `UPDATE ... WHERE status = 'open'`. If a reply and a timeout compete, one updates the row and the other finds nothing to update.

**What can go wrong**

| Problem | What handles it | Tested |
|---|---|---|
| The same event arrives twice | Unique event ID | Yes |
| The server dies after saving an event | A scheduled job picks up unprocessed events | Yes |
| A worker dies while processing an event | The transaction is undone, and a retry starts clean | Yes |
| The answer arrives before the DM is confirmed | The wait is saved before the DM is sent | Yes |
| An email arrives before the person could have seen the question | It does not count as the answer | Yes |
| The question waits a long time in the queue | The time to answer starts when it is sent | Yes |
| A reply and a timeout collide | Rules 2 and 3 | Yes, both outcomes |
| Two workers pick the same message | `FOR UPDATE SKIP LOCKED` | Yes |
| A worker dies while sending | Its lease runs out after 60 seconds and another worker takes over | Yes |
| A slow worker reports a failure after another took over | Each claim has its own ID, so the old failure is ignored | Yes |
| We cannot tell whether a message was sent | Send it again, unless the person has already answered it | Yes |
| The platform fails | 5 attempts, waiting longer each time | Yes |
| The platform limits an account | Nothing is sent for that account until the limit ends, including new messages | Yes |

Queueing a message happens exactly once, because `(run_id, step_index)` is unique. Sending can repeat, because saving to our database and calling a platform cannot be one transaction. We retry a limited number of times, so a message can arrive twice, and one that keeps failing may never arrive.

## 7. Key decisions

Each of 7.2 to 7.7 has a test.

### 7.1 Postgres, or a workflow engine such as Temporal?

**Decision:** Postgres.

**Why:** Temporal is good at long waits, timers and retries. This flow has one wait and four steps, which take a table, a deadline and a scheduled job. Temporal would not decide which run an answer belongs to, or whether a DM that timed out was actually sent. Those are the hard parts here, and they would still be ours.

**Cost:** we maintain our own retries and timeouts.

**What would change my mind:** branching, several waits per run, or other features that need long-running workflows.

### 7.2 Two automations are waiting on the same person. Which one gets the message?

**Decision:** the newest one.

**Why:** people answer the last question they saw. If someone ignored Monday's DM and answers Friday's, oldest-first would send them Monday's link.

**Rejected:** oldest first, for that reason. Resuming both, because one email would trigger two unrelated DMs.

### 7.3 A message may or may not have been sent. Retry?

**Decision:** yes, up to 5 attempts.

**Why:** a repeated DM is a small annoyance. A missing one loses the lead, which is the purpose of the automation.

**Cost:** someone may occasionally get the same message twice. If they have already answered, we do not ask again.

### 7.4 Someone comments "pricing" twice. One run or two?

**Decision:** one run per person, per post, per automation.

**Why:** repeated comments on the same post express the same request. A comment on another post is a new one.

**Exception:** if the earlier run expired or failed, a new comment starts again.

### 7.5 The person answers with something that is not an email. What next?

**Decision:** ignore it and keep waiting until the deadline.

**Why:** the message may be a real question for the customer, who can answer it in their inbox. The automation should not talk over them.

**Cost:** someone who mistypes their email gets no feedback.

### 7.6 A customer edits an automation while runs are waiting. Which version do they use?

**Decision:** the version they started with.

**Why:** an edit can remove or reorder steps, so a waiting run's position may not exist in the new version.

**Cost:** a wrong link keeps going to people who are already waiting. Pausing the automation stops this: it starts no new runs, resumes none and sends nothing that is queued.

### 7.7 One comment matches two automations. Do both run?

**Decision:** only one. A rule for that specific post beats a rule for any post, then the oldest wins.

**Why:** one comment is one request, and two public replies and two DMs would look like spam. Instagram would also reject the second DM.

**Cost:** the customer cannot choose the order. A priority setting would fix that.

## 8. What I would do next

- **Count sends against each platform's limit.** Today we slow down only after the platform tells us to, and messages already being sent at that moment still go out.
- **Monitoring:** alerts for messages piling up, events that keep failing and accounts with many failed runs.
- **History of every send attempt.** Today we keep only the latest result.
- **More kinds of answers**, such as a phone number or a choice, through `expects`.
- **Branching.** Steps are a list today. I would give each step an ID and a next step before adding conditions.

## 9. What I did and where I used AI

Software development for me used to be a solo experience. Now it's more like an ongoing pair programming session. I bring my engineering experience, reasoning and judgment, while AI helps me explore alternatives and accelerate implementation. We discuss ideas, I push back when something feels wrong, and we refine the solution together. I used Claude throughout this project and ChatGPT as a second opinion.

**What I contributed**

- Execution model. My initial approach was an event-driven state machine, with persistent state and transitions driven by incoming events.
- Architecture. I explored Temporal as an alternative but decided to keep the orchestration within PostgreSQL given the scope of the problem.
- Product decisions. I chose to retry when message delivery is uncertain, allow one run per person per post, and ignore responses that don't contain an email.
- Code organization. I separated platform-specific rules from the engine, moved SQL into dedicated files and broke down the engine into smaller modules.
- Scope. I removed functionality that was outside the assessment requirements.

**Where AI helped**

Claude helped refine the architecture, wrote most of the code and tests, raised edge cases and drafted the initial documentation.

One example where AI changed my mind was when two automations were waiting for a response from the same person. I initially chose the oldest one. After discussing the scenario in section 7.2, I switched to the newest.

ChatGPT reviewed the implementation independently and identified timing and concurrency bugs, which were then fixed and covered by regression tests.

**What I verified**

I reviewed the entire implementation, file by file and line by line, and ran the demo and all 28 tests locally against a real PostgreSQL instance.