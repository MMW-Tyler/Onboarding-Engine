# OnboardEngine — project notes for Claude

## Branch / deploy workflow (IMPORTANT)

- **Commit and push directly to `main`.** Render deploys from `main`, and that is
  the only branch the user can see/select in Render. Do NOT develop on a separate
  `claude/*` feature branch and wait to merge — work goes straight to `main` so it
  shows up on Render. This is the user's standing instruction and overrides the
  default "develop on a feature branch" convention.
- Every push to `main` auto-deploys to Render, so keep `main` working: run
  `npm run typecheck`, `npm run build`, and `npm test` before pushing.

## Runtime defaults (IMPORTANT)

- **Default RUN_MODE is `live`.** The engine runs for real unless RUN_MODE=dry is
  set or the dashboard toggle is flipped to dry ("maintenance mode").
- **Domain purchases auto-authorize.** The only gate on the costly
  namecheap.purchase_domain step is NAMECHEAP_LIVE=true. There is no per-run
  confirmation token (onboarding forms arrive unpredictably; a manual click per
  purchase was an unwanted bottleneck). Spend is bounded by the $20 price guard
  (NAMECHEAP_MAX_PRICE) + the availability check + the fixed domain pattern
  (<base>px.com then <base>patients.com). To stop all purchases, set
  NAMECHEAP_LIVE=false or RUN_MODE=dry.

## ClickUp objects per client (2026-08-13)

Three separate ClickUp things get created per Wave 1 run - don't confuse them:

1. **`clickup.clone_template`** — the client's ongoing work FOLDER, cloned from
   the folder template into the template space (since 2026-11-23 one "Client
   Work" list + the Master Record doc; see "Client folder: one list and the
   Client Panel"). Stored on
   `onboarding_runs.clickup_folder_id`.
2. **`clickup.onboarding_list`** — **programs that have a sample list.**
   Duplicates "<Program> - Onboarding Sample" into the folder
   "New Client Onboarding" (`90176700365`, space "Onboarding | Offboarding") and
   names it for the client — the same place `Kale MD`, `Sereno Sante`, etc. live.
   ClickUp's public API has **no duplicate-list endpoint** and the sample is not
   saved as a list template, so the step creates an empty list in the folder and
   re-creates every source task in it (name, description, status, priority,
   tags, dates, `Assigned Role`, subtask parents, checklists, and the
   dependencies between tasks). Each source task is read on its own
   (`GET /task/{id}?include_markdown_description=true`) because the list
   endpoint returns neither descriptions nor dependencies: before 2026-11-05
   every copy lost its SOP links, the 0.10 checklist and all 18 dependencies.
   Descriptions are written as plain text with every link target spelled out
   ("Billing Sheet (https://...)"), so links survive without relying on a
   markdown write field. Checklist and dependency writes are fail-soft. It paces writes at
   ~700 ms to stay under ClickUp's 100 req/min limit, so a full copy of the ~73
   sample tasks takes about a minute. It is resume-safe: a same-named list in
   the folder is reused and tasks already there (matched by name) are skipped,
   so a retry after a partial copy finishes the job instead of duplicating.
   Which list a run copies is decided by `sampleListIdFor` in
   `steps/integrations/clickup.ts`: Practice Pro ->
   `CLICKUP_PRACTICE_PRO_LIST_ID` (defaulted to `901711324840`), Whiz Launch ->
   `CLICKUP_WHIZ_LAUNCH_LIST_ID` (no default; set in Render to
   `1600320000016689`, "Whiz Launch - Onboarding Sample (DRAFT, verify against
   agreement)", which is still on 2026 terms), Smart Start -> `CLICKUP_SMART_START_LIST_ID`
   (defaulted to `1600320000016613`), Whiz Works -> `CLICKUP_WHIZ_WORKS_LIST_ID`
   (defaulted to `1600320000016666`). The three samples were built 2026-11-05 from
   WhizHQ's Onboarding Manager playbooks (core/onboarding-manager/ in
   mmw-platform), which mirror them task for task. The
   folder is overridable via `CLICKUP_ONBOARDING_FOLDER_ID`.
3. **`clickup.master_tracker`** — the row in the Master Account Tracker list
   (`CLICKUP_MASTER_TRACKER_LIST_ID`). The task name is **just the client name**
   (not "Onboarding - <client>"), and its custom fields are filled from the
   agreement type + deliverables.

### Where the tracker's deliverable fields come from

`src/lib/packages.ts` holds the package matrix: for each program (Smart Start /
Practice Pro / Whiz Works / Whiz Launch) the "Contract Type" option, how it is
billed, its term, and the tracker's deliverable dropdowns (SEO Services, Blogs, GBP
Optimization/Posting, Citations, Press Releases, E-Mail Marketing (+ Platform),
Dr. Social Whiz Access, Events & Webinars, Lead Magnet, Lead Gen Ads Management,
Reputation Management, MMW Hosting, GHL Subaccount, Top Doctor Magazine
Feature, DFY Social Media, Video Services). **Source of truth is the 2027
program agreements** (PandaDoc, Exhibit A; they replaced the 2026 ones in
December 2026, see "2027 program terms"). Update the table when a program's
scope changes. Cadences the dropdowns can't express (2 blogs/mo, 6 press
releases a year, graphic-design projects) go into the tracker's Notes field,
along with the intake's "special additions".

**Billing shape matters.** A `billing: 'monthly'` program writes its price (or
the intake's invoice amount, which wins) into `Monthly Committment`. A
`billing: 'fixed'` program — today only Whiz Launch, $5,000 for a fixed 3-month
term — writes **nothing** there on purpose: a program total sitting in a monthly
field overstates MRR by the length of the term. The total goes into Notes
instead. `termMonths` is the renewal-date fallback for a monthly program and is
*authoritative* for a fixed one, so a rep typing "12 months" on a Whiz Launch
intake gets a 3-month renewal date plus a Notes line flagging the mismatch.

The step never writes a hardcoded field/option UUID: it reads the tracker
list's live field definitions and matches by **name**, so a renamed field or
option shows up as a warn (`fields_unresolved` in the step output) instead of
silently writing garbage. Run-derived fields: Lifecycle=Onboarding, City/State
from NAP, Monthly Committment (intake invoice amount, else the program's list
price), Contract Signed (intake timestamp), Renewal Date (start date + contract
length), Website CMS (from `crawl.detect_platform`), MMW Built Website (from the
intake's website build type). Account Executive, Happiness Level, Maintenance
Level and the meeting dates are deliberately left blank — a human sets those.
The `Address` (location) field is also left alone: ClickUp needs lat/lng for it
and `lib/places.ts` doesn't return coordinates.

## Whiz Launch (2026-09-17)

The fourth program, and the first one that is **not** an ongoing retainer: a
fixed 3-month, $5,000 new-practice launch sprint (in full at signing, or 3
payments of $1,666.67 at signing, Day 30 and Day 60), sold to practices that
already have a website. Website work is only included with the $3,997 add-on.

**It runs `full_onboarding` unchanged.** Every step applies, so there is no
`whiz_launch` recipe. What differs is data, not flow: the `packages.ts` entry,
which sample list `clickup.onboarding_list` copies, and the tracker fields.

Things that look like they should differ but don't:

- **The domain + email stack stays.** It is tempting to read "3-month program,
  no website" as "no domain needed" — that is wrong, and it was nearly shipped
  that way. `namecheap.purchase_domain` -> `mailgun.*` -> `dns.mailgun_records`
  is what makes the managed event's invites, RSVP confirmations, reminders and
  post-event follow-up sequence deliverable, and `dns.ghl_records` gives the
  invite funnel and RSVP pages the branded `go.<domain>` host instead of a raw
  LeadConnector URL. `warmup.enroll` matters *more* here than on a retainer: a
  brand-new domain's first real send being an event invite blast is how you land
  in spam on the deliverable the client remembers.
- **The website answer is still theirs, not ours.** Same rule as everywhere:
  `profile.website_url` is the client's existing site, `run.domain` is the
  sending domain the engine bought. `MMW Hosting` and `MMW Built Website` are
  both `No` for this program, unless the client bought the website add-on.

The real risk is the clock, not the scope. Warmup needs weeks, A2P 10DLC
approval needs days, and the client owes 6-8 weeks' notice for the event, which
has to land inside a 90-day term. All three start in week one or the event
slips. `slack.wave1_rollup` now carries an A2P action line under the GHL
sub-account for exactly this reason (all programs, not just Whiz Launch — 10DLC
is a manual submission, deliberately not automated, see the A2P note below).

Both ClickUp pieces now exist: the tracker's Contract Type dropdown has a
"Whiz Launch" option (checked 2026-12-15), and `CLICKUP_WHIZ_LAUNCH_LIST_ID`
points at the Whiz Launch sample list. That sample is still a draft on 2026
terms (see "2027 program terms").

## State as of 2026-11-11 (read this first; it corrects older notes below)

- **The engine is moving into WhizHQ** as a super-admin-only module, ported to
  plain JavaScript. Scope and decisions: `Whiz HQ/_context/onboarding-engine-migration.md`.
  Until cutover this service stays live; fixes still go to `main` here.
- **The client onboarding form now reaches the team without touching the zap.**
  The zap still sends Google's question ids. `src/lib/formLabels.ts` turns them
  back into question text: a question id is the form's public entry id in hex,
  and the public form page lists every entry id with its question. A snapshot is
  baked in and a live read (cached 1 hour, `CLIENTFORM_PUBLIC_URL`) is laid over
  it, so a new or reworded question needs no deploy. A new question the
  normalizer has no rule for is still posted verbatim. The "switch the zap to a
  Sheets trigger" advice below is no longer needed.
- **Form matching:** live `full_onboarding` runs only, by website, then by exact
  normalized practice name when exactly one client has it. No match: the
  fallback channel, and if Slack refuses that, a DM to the alert user.
  `SLACK_FALLBACK_CHANNEL_ID` in Render is wrong or the bot is not in it (it
  returned channel_not_found on every unmatched form); the DM covers it.
- **Alerts go to Tyler by Slack DM** (`SLACK_ALERT_USER_ID`, default his user
  id). Every flagged step calls `alertFlagged`, which used to only log.
- **A restart mid-step no longer repeats a risky write.** A step found `running`
  at claim time was interrupted. `NOT_SAFE_TO_REPEAT` in `engine/runner.ts`
  (domain purchase, GHL sub-account, ClickUp folder clone, tracker row, Drive
  folders, WhizHQ client) flags with what to check; everything else re-runs.
  When you add a write step, decide which side of that list it belongs on.
  SIGTERM drains the step in flight for up to 25 seconds.
- **`namecheap.purchase_domain` adopts a domain this run already ordered** (it
  reads its own `namecheap.purchase.target` events) instead of buying the
  fallback on a second execution, and the price guard fails closed.
- **Secrets in URLs are redacted** (`ApiKey=`, the relay's `s=`). Rows logged
  before this date still hold both in clear: see the scope doc, Namecheap.
- **Supabase: RLS is on** for all four tables, no policies. The service role key
  bypasses it. `db/schema.sql` has the statements.
- **Render env, corrected:** `WHIZHQ_BASE_URL` and `WHIZHQ_AUTOMATION_KEY` ARE
  set (the hand-off has succeeded on every run since August).
  `CLICKUP_WHIZ_LAUNCH_LIST_ID` = `1600320000016689` and `SLACK_ALERT_USER_ID`
  were set 2026-11-11. The Whiz Launch sample list is still named "DRAFT,
  verify against agreement", and the tracker still has no "Whiz Launch"
  Contract Type option (it has one as of 2026-12-15).
- **Sales Intake form** has the three returning-client questions as of
  2026-11-11, right after "Name Of Office". **The intake zap does not forward
  them yet**, and it still creates a Slack channel for every submission. Both
  need an edit in Zapier (Tyler's login).
- **The plan is free, not starter**, whatever `render.yaml` says. It sleeps.

## 2027 program terms and the Webflow false match (2026-12-15)

- **What went wrong:** The Women's Pain Institute signed the 2027 Smart Start
  agreement ($2,597, 2 press releases a year), but its tracker row and Client
  Work list came out with the 2026 terms ($2,497, 1 press release). All four
  programs changed, so `packages.ts` and `deliverables.ts` now hold the 2027
  terms and `AGREEMENT_YEAR` says so.
- **Clients who signed a 2026 agreement keep 2026 terms.** The engine cannot
  tell which version was signed, so the tracker's Notes always say which year
  was filled in. The intake's invoice amount still wins for Monthly Committment
  and a difference from the list price is flagged there.
- **Dropdowns and Whizbot:** WhizHQ's Whizbot compares the tracker's dropdowns
  with the signed agreement, so a count there must be exactly right. The
  tracker has no "2 a year" or "6 a year" press release option, so Smart Start
  and Practice Pro use `Custom (See Notes)`, which Whizbot skips. Whizbot also
  reads finished Client Work task names as proof of delivery: keep "event" in
  the signature experience names.
- **Do not re-run `clickup.client_work` on a client onboarded before this.** It
  skips tasks by name, and the names changed ("Press release 2 of 4" is now
  "2 of 6"), so a re-run adds the new set next to the old one.
- **Still on 2026 terms, outside this repo (as of 2026-12-15):** the ClickUp
  onboarding sample lists (no ChatGPT business profile task; the Whiz Launch
  sample still has "Day 45: Confirm Second $2,500 Payment Received"), and in
  WhizHQ the Onboarding Manager playbooks that mirror them
  (`core/onboarding-manager/playbooks-programs.js`), the Academy pages, the
  Marketing Analysis deck prices (`modules/marketing-analysis/public/deck-model.js`)
  and Whizbot's agreement reader, which does not know the 2027 wording.
- **Whiz Launch invoices:** $1,666.67, $2,999 and $8,997 are amounts the
  agreement sets (`otherInvoices`), so they are not flagged as a mismatch. The
  last two mean the client bought the website add-on, and Notes says so.
- **Award condition:** the agreements list the Healthcare Impact Award without a
  condition in Exhibit A and under the 50+ reviews at 4.8+ rule in Exhibit C. The
  task follows Exhibit C, like WhizHQ's checklist step 3.18.
- **Webflow:** `crawl.detect_platform` matched `/\.w-/` as a Webflow class. That
  is also every Tailwind width class, so a Duda site and wishealth.net (its
  October site; it runs WordPress now) were recorded as Webflow on that alone.
  Webflow now needs its own markers
  (`data-wf-*`, `website-files.com`, the generator tag, a `webflow.io` host),
  Duda also matches `multiscreensite.com`, and an embedded HubSpot form no longer
  counts as HubSpot CMS. Scoring is `scorePlatforms`, tested in
  `crawl.test.ts`. A tie goes to the first entry in `SIGNATURES`, so never add a
  pattern an ordinary page can match.

## Client folder: one list and the Client Panel (2026-11-23)

- **Why:** a usage pull found 478 of 804 client-folder lists empty. Of the
  template's six service lists only Account Management was used, mostly for the
  template's own setup checklist. Real work lives in shared trackers (Website
  Requests, the Lifecycle Tracker, the Master Account Tracker) and in one list
  per client of contract deliverables (Vanessa's pattern).
- **New folder template** `t-1600320000035427` ("Client Folder - Client Work
  (Nov 2026)", saved from "Client Template Folder" `90174808188`): ONE list,
  "Client Work", with a `Service` dropdown (Account, SEO, GBP & Reviews,
  Content & Blog, Newsletter & Email, Social & Creative, PR & Events, Ads,
  Website, Reporting), the `{{Client Name}} Master Record` doc, and an Overview
  of Tasks Due Soon, Overdue Tasks and a Task List. `CLICKUP_FOLDER_TEMPLATE_ID`
  in Render points at it. The six old lists are archived in the template folder.
- **`clickup.client_work`** finds or creates "Client Work" and its Service field
  (POST `/list/{id}/field`, live though undocumented), then adds the program's
  dated deliverables from `src/lib/deliverables.ts`: the year's press releases
  after the first, signature experiences, AI visibility checks, design projects,
  the referral program, award nominations, lead magnet. Not
  the first 90 days (the onboarding checklist has those) and not monthly
  production (WhizHQ tracks blogs, GBP posts, newsletters, reports). A cloned
  folder reads as deleted with no lists for a few seconds, so the step retries
  twice before creating anything (`maxAttempts` 4).
- **`whizhq.clickup_folder`** calls WhizHQ `POST /api/automation/clients/clickup-folder`,
  which links the folder, the Drive folder, the ClinicWhiz sub-account
  (`ghlLocationId`, added only when the client has none yet) and the HubSpot
  company (`hubspotCompanyId`) to the client, so the panel's Quick links are
  right from day one (added 2026-12-17). The ClinicWhiz row is the same
  connection Reporting, AI Snapshot and Whizbot read, so ClinicWhiz counts as
  connected there from day one too (Reporting's monthly draft then includes
  its CRM data, for the team to review). If `ghl.provision_subaccount`
  flagged, this step runs without the location id: once a retry of
  `ghl.provision_subaccount` has written it to the run, retry this step to
  send it (it is idempotent). A client already linked to a different
  sub-account keeps it, and the step logs a warn naming both. It also adds the folder's
  "Client Panel" Embed view (WhizHQ `/cu/<token>`: health, open work, this
  month's deliverables, website status, program, links), and renames the
  template doc to "<client> Master Record" (`PUT /view/{docId}` renames a doc,
  which the v3 Docs API cannot). Idempotent. A ClickUp failure there comes back
  as `clickup_error`, is logged as a warn and shown on the roll-up, and
  WhizHQ's Onboarding Manager re-tries the view on its next live run.
- ClickUp caps default views at 5 on this plan, so the panel is a named tab,
  not the folder's default view.
- **Overview bookmarks are not automatable (2026-12-17).** ClickUp has no API
  for a folder Overview's Bookmarks card. The template used before 2026-11-23
  carried placeholder bookmarks (a template Drive folder, the bare ClinicWhiz
  login page, another client's HubSpot record), and every folder cloned or
  duplicated from it kept them. Those were corrected by hand in ClickUp on
  2026-12-17 (log: `clickup-bookmarks-2026-12-17/` in the MMW project folder),
  and the AE template folders' placeholders were relabeled "REPLACE: ...".
  The current template's Bookmarks card is empty; the Client Panel's Quick links are
  the automated, always-right place for Drive, ClinicWhiz and HubSpot. Never
  put client-specific bookmarks back on a template.

## Zap channel id is not an "existing channel" (2026-11-23)

- **What went wrong:** Judi Woolger (Nov 18) and Promessa Health (Nov 23) were
  brand-new clients, but their roll-ups said "Possible returning client:
  Reused the existing Slack channel (this one)". The zap's own
  `slack_channel_id` field matched no intake rule, so it went to the AI field
  mapper, which filed it as `existing_slack_channel_link`.
- **Now:** `mapDeterministic` skips that field outright (the webhook reads it
  from the raw payload with `zapChannelFrom`), the AI mapper may never fill
  `existing_client` / `existing_slack_channel_link` /
  `existing_drive_folder_link` (`NOT_FOR_AI`), and `readReturningAnswers`
  ignores an "existing" channel equal to the zap's channel, which also fixes
  re-renders of runs already stored that way.

## Custom-coded and AI-generated client sites (2026-11-23)

- Prospects now arrive with sites they made with Claude, ChatGPT, Lovable,
  Bolt or v0. No CMS signature matched, so `crawl.detect_platform` said
  "unknown". `src/lib/sitebuild.ts` now reads, for every site: hosting (from
  headers and the address), the app framework, every form on the home page
  (purpose, where it submits, whether it is in a pop-up, iframe embeds from
  GHL / Jotform / ...), and widgets with input fields outside any form.
- No signature and no generator tag now records platform
  **`Custom code (no CMS)`** with `ai_built` = `likely` (3+ signs, or the code
  says so) or `possible` (1-2 signs), and the signs as plain sentences. AI site
  builders (Lovable, Bolt, v0, Replit, Base44, Durable) are platform
  signatures of their own. "Likely AI-generated" is a judgment: the roll-up
  always lists the signs.
- The roll-up's Website block shows hosting, the signs, the forms, dead
  widgets, and an action to find out who receives submissions when forms post
  to Netlify Forms, a form service, mailto or a page script.
- ClickUp's Website CMS field maps custom code to `Other`. WhizHQ's Onboarding
  Manager treats any platform except "unknown" as proof for 1.4, so a custom
  site closes it.

## HubSpot lifecycle stage = Customer (2026-11-19)

- `hubspot.upsert` now sets `lifecyclestage=customer` on the company and on
  each contact it finds or creates. The intake form means a signed contract,
  and onboarding step 0.5 is "Change Contact Lifecycle stage to Customer";
  WhizHQ's Onboarding Manager proves 0.5 from HubSpot (rule
  `hs.lifecycle_customer`) and checks it off by itself once it sees it.
- **Forward only** (`customerStageFor`): blank, subscriber, lead, MQL, SQL and
  opportunity become customer. Customer, evangelist, other and any custom stage
  are left alone (HubSpot will not move a stage backward through the API).
- The roll-up's HubSpot line says what happened ("company and 1 contact set to
  Customer", "already Customer", "company left at evangelist").

## HIPAA on GHL sub-accounts (2026-11-18)

- **What went wrong:** every sub-account `ghl.provision_subaccount` created
  had GHL's HIPAA switch off (16 clients, found 2026-11-18, all turned on by
  hand that day except one churned client, deliberately left off).
- **The engine cannot turn it on.** `POST /locations/` has no HIPAA field, GHL
  documents no API for it, there is no agency-wide default, and the snapshot
  does not carry it. The switch lives on the agency side: Sub-Accounts > client
  > Manage Client (`/accounts/detail/<locationId>`) > Advanced Settings >
  Advanced Email Settings > HIPAA. It asks for a browser `confirm()` and can
  never be turned off again.
- **So it is a loud manual step:** `slack.wave1_rollup` puts a HIPAA action
  line (with the Manage Client link) under the GHL sub-account line, above the
  A2P line. The "2.1 ClinicWhiz Account Set Up" task in all three ClickUp
  onboarding sample lists (Practice Pro, Smart Start, Whiz Works) carries the
  same step in its description, which `clickup.onboarding_list` copies.
  If GHL ever adds an API for it, do it in `provisionSubaccountReal` and drop
  the action line.

## Connecting mg.<domain> in ClinicWhiz (2026-12-16)

- **What went wrong:** the website team built The Young Lab's ClinicWhiz
  forms assuming the client's sending domain was already connected. It was
  not: the engine makes `mg.<domain>` in **MMW's own Mailgun account** and
  writes its DNS, but nothing connects it to the client's GHL sub-account, so
  the sub-account kept sending from LeadConnector's shared sender
  (`mg.msgsndr.net`). The team's Claude then tried **Dedicated Domains** three
  times. That registers the domain in LeadConnector's own Mailgun and fails
  ("Domain Validation Failed") for a domain that already lives in MMW's.
- **The working setup** (Dermagnify): in the AGENCY view, *Settings > Email
  Services* (`https://app.medicalmarketingwhiz.com/settings/email_services`) >
  *Sub-account Settings* tab, which lists every client's provider and domain.
  Search the client, click its pencil icon, choose *Mailgun*, enter MMW's
  Mailgun API key, pick `mg.<domain>`, Save. The sub-account's own *SMTP
  Service* then shows it as the default. The sub-account's own "+ Add Service"
  cannot do it (Gmail, Yahoo Mail, Sendgrid and Other only, no Mailgun; first
  shipped wrong in f3f7ed3). It needs MMW's Mailgun API key, so Tyler does it.
- **So it is a manual step on the roll-up:** once `mailgun.verify` succeeds,
  `slack.wave1_rollup` puts an action line for it right under the Mailgun
  verification line (text and blocks). The domain comes from the verify
  output, else `mg.<purchased domain>`. While the domain is still propagating
  the line says to wait until Mailgun shows it verified. Nothing is said when
  the verify step flagged, failed, was skipped or was simulated.
- The engine could add the service itself only if GHL had an API for Email
  Services; none is documented, so do not guess one.
- **Not yet a checklist step.** The ClickUp onboarding sample lists mention
  HIPAA in task 2.1's description but say nothing about this step, and WhizHQ's
  Onboarding Manager has no checkable step for any of the three (this, HIPAA,
  the `go.` branded domain). A proposal waiting on Tyler:
  `Whiz HQ/_context/onboarding-checklist-clinicwhiz-items.md`.

## Production URL + Zapier wiring (IMPORTANT - stop asking the user for this)

- **Live service URL: `https://onboarding-engine-h299.onrender.com`**
  (dashboard at `/`, webhooks at `/webhook/intake` and `/webhook/clientform`).
- **Phase one (Sales Intake form, Wave 1):** Zapier zap is LIVE. Google Form ->
  Webhooks by Zapier POST to `/webhook/intake`, JSON, fields mapped BY HAND in
  the zap. Leave that zap's style alone.
- **Phase two (Client MMW Onboarding form, Wave 2):** zap posts to
  `/webhook/clientform`. Header `X-MMW-Secret` = value of `MMW_WEBHOOK_SECRET`
  from the Render dashboard.
- **CORRECTION (2026-07-17): "leave the Data section empty" does NOT forward
  question-text-keyed fields — it was never actually verified against a real
  payload, and it's wrong.** Confirmed from a real webhook log: with Data left
  empty, Zapier forwards the RAW Google Forms API response - answers keyed by
  internal 8-char `questionId` hashes (`"18459843"`, `"28998979"`, ...) plus
  API metadata (`id`, `createTime`, `responseId`, `lastSubmittedTime`), not
  question text. The label normalizer can't map any of that (confirmed: 0/40
  fields mapped on a real attempt, AI fallback caught 0/40 too). **Do not
  trust this zap is wired correctly until you've seen the normalizer actually
  map a real submission's fields — check the dashboard run's
  `profile.normalize_clientform` step output for `mapped_keys` after a live
  test; if it's empty, the zap still needs fixing.**
  Likely fix (UNVERIFIED, try before assuming): switch the trigger from
  "Google Forms - New Form Response" to "Google Sheets - New Spreadsheet Row"
  pointed at the same linked responses sheet (the CSV export IS that sheet),
  since Sheets' API returns column-header-keyed rows rather than Forms'
  internal ID-keyed answers - that should give question text as keys without
  hand-mapping 40 fields. Then insert the trigger step's whole row as the
  webhook's JSON body rather than individual fields. Test and inspect one real
  payload before calling it done.

## WhizHQ hand-off (2026-08-20)

Wave 1 now hands the client to **WhizHQ** (the `mmw-platform` app: separate repo,
separate Render service, separate Supabase). The two systems share nothing but
HTTP. Three steps, all in `full_onboarding`:

1. **`whizhq.create_client`** -> `POST /api/automation/clients/onboard`. Creates
   the client, mints the durable **client dashboard** link, starts the onboarding
   launchpad, maps the Slack channel and assigns the AE - one call for what an AE
   would otherwise click through. Stores `whizhq_client_id` +
   `whizhq_portal_url` on `client_profile_json`.
2. **`whizhq.site_bootstrap`** -> `POST /api/automation/site-intelligence/bootstrap`.
   Crawls the client's site and autofills their client info + brand voice, so the
   profile is populated before the AE's kickoff call (WhizHQ's generators
   deliberately go generic on an empty context). Fire and forget.
3. **`whizhq.crawl_report`** -> polls `GET .../bootstrap?clientId=` and replies
   **in the Wave 1 roll-up's thread** with what got filled in. The roll-up itself
   never waits on a crawl.

`slack.wave1_rollup` posts the dashboard link as its own line near the top. It is
client-facing: the Slack channels are internal so posting it is fine, but anyone
with the URL sees that client's portal.

4. **Onboarding Manager hand-off.** `whizhq.create_client` also sends
   `clickup_onboarding_list_id`, `engine_run_id`, `hubspot_company_id`,
   `sales_program` and `start_date`, so WhizHQ's Onboarding Manager manages
   the new checklist from day one. It waits (softDependsOn, ordering only) for
   `clickup.onboarding_list` and `hubspot.upsert` so those are final. An older
   WhizHQ ignores the extra fields.

5. **`whizhq.ghl_customer`** (2026-12-15) -> `POST /api/automation/clients/ghl-customer`.
   Onboarding step 0.8, which sales did by hand: in MMW's OWN ClinicWhiz (GHL)
   sub-account the doctor becomes type Customer, is tagged `customer`, and joins
   the **New Client OnBoarding** workflow (client emails, plus an internal "Order
   welcome gifts" notice). HubSpot's half is `hubspot.upsert`. It goes through
   WhizHQ because `GHL_API_KEY` is agency-level and cannot touch contacts.
   - Added as a new contact when missing. The office manager is only marked
     Customer if already there, and never enrolled (each person in the workflow
     orders another gift), unless the intake has no doctor email.
   - A returning client (`existing_client` is yes) is marked and tagged but sent
     with `enroll: false`: no welcome emails or gift. The roll-up says so.
   - Depends only on the intake, not on `whizhq.create_client`.
   - A part that does not work for the main contact is retried (the office
     manager's is only reported), then the step SUCCEEDS with `problems`
     and the roll-up asks for it by hand. WhizHQ's Onboarding Manager reads the
     output fields (`type_customer`, `tagged`, `enrolled`, `series_active`) to
     close 0.8's subtasks, so do not rename them.
   - Repeats are harmless only while "Allow re-entry" stays off on the workflow.
     It works per contact, and people are matched by email only. So when a
     contact was `created`, the roll-up asks sales to merge an older one.
   - Its timeout is 120s, not 30s. WhizHQ lets a retry join the pass still running.
   - Dry mode calls the same route with `dryRun: true`, which only reads.

### Things that will bite you if you change this

- **`WHIZHQ_BASE_URL` must be the host that answers directly, no redirect.**
  `fetch` follows redirects silently and a 301/302 on a POST is downgraded to a
  GET with no body, so a www-vs-apex mismatch turns `clients/onboard` into a GET
  that matches no route and comes back 404 - which reads like "not deployed".
  `lib/http.ts` warns on any redirected write, and a 404 from `clients/onboard`
  (a route that IS live) says to check the base URL rather than blaming the
  deploy. It should equal WhizHQ's own `APP_BASE_URL`, because WhizHQ builds the
  `portalUrl` it hands back from that - if the two disagree, our requests and the
  dashboard links in Slack point at different hosts. A trailing slash is fine
  (`config.whizhq.baseUrl()` strips it).
- **Config is `optional()`, and unset means `skipped`.** `WHIZHQ_BASE_URL` +
  `WHIZHQ_AUTOMATION_KEY` are NOT in Render yet. `config.whizhq.configured()`
  gates all three steps' `isApplicable`, so today they report `skipped` and the
  roll-up looks exactly as it did before. Do not turn either into `required()` -
  that crashes the service on boot.
- **Only `clients/onboard` is live in WhizHQ.** The bootstrap + portal routes are
  merged but await `AUTOMATION_KEY` on Render *and* migration
  `045_si_bootstrap_runs.sql`. Until then they answer 404/503, which the steps
  log and skip. Ask Tyler before assuming they work.
- **`clients/onboard` is NOT idempotent** and WhizHQ client names are not unique,
  so a second call makes a second client and splits one practice's work across
  two records. Two guards: the client id is stored on `client_profile_json`
  (which `rerunRun()` does NOT clear, unlike `output_json`) and checked before
  every call, and `maxAttempts` is **1** - every failure mode is either pointless
  to retry (401/400/404) or ambiguous about whether the write landed (5xx,
  timeout). An ambiguous failure flags with "check WhizHQ for <client> first".
- **Fail soft in one direction.** None of the three steps is in `phase0.gate`'s
  dependency list, and the roll-up depends on `whizhq.create_client` only
  *softly*, so WhizHQ being down can never hold up the rest of Wave 1. Keep it
  that way.
- **The crawl target is the client's OWN site.** Same rule as
  `crawl.detect_platform` - it uses the exported `clientSiteHost()`, never
  `run.domain` (which is the domain the engine just bought them, with nothing
  served on it). `site_bootstrap` goes one better and sends the `final_url`
  `detect_platform` already proved answers, so a www-only or http-only host is
  crawled correctly instead of WhizHQ guessing `https://<domain>`.
- **`whizhq.crawl_report` polls via the retry mechanism.** It throws "not
  finished yet" and the new `poll` retry profile (`src/engine/retry.ts`, flat 60s
  gap - base == cap) re-claims it, 32 times, ~30 min. `maxAttempts` there is the
  *wait window*, not a failure budget: dropping it to the default 3 would flag
  two minutes into a ten-minute crawl. It is 60s rather than the integration
  spec's suggested 30s because each pending poll writes a row to the visible
  error log. There is no other way to wait in this engine - sleeping inside a
  step stalls the single-threaded checklist loop for the whole wait.
- **A crawl saying `running` with `live: false` is dead**, not slow: WhizHQ runs
  crawls in its web process with in-memory job state, so a Render deploy
  mid-crawl orphans the row. `crawl_report` restarts it exactly once (tracked as
  `whizhq_crawl_restarted_at_poll`, a poll number so the replacement crawl gets
  the same "not live yet" grace the first one did), then gives up loudly.
- **Crawl-derived values are unverified by design** (source `crawl` / `analyzer`)
  and the client's own onboarding-form answers overwrite them. The thread reply
  says so. Never present them to a client as confirmed practice details.
- **The `whizhq_only` recipe creates `temporary` clients**, every other recipe
  creates `standard` ones (`clientTypeFor`). It is the rehearsal bundle and
  `clients/onboard` is not idempotent, so without that every test run would leave
  a permanent client behind.
- `WHIZHQ_AE_EMAIL` is a single agency default, because the Sales Intake form has
  no "who sold this" question. It must be an ACTIVE WhizHQ user or the create
  call 400s; unset, the client is created unassigned (and the roadmap's AE
  kickoff button stays pending).
- The `X-Automation-Key` header matched none of `redact.ts`'s secret patterns -
  `automation[_-]?key` was added to `SECRET_KEY_PATTERN`. Do not remove it.
- Never touch WhizHQ's Supabase directly and never log in as a user, even though
  both would work. Every invariant it has lives in its application code.

## Phase two scope: the form goes to Slack, and that's it (2026-08-19, Tyler)

- The Client MMW onboarding form was originally the trigger for a Wave 2 research
  chain. **That's retired.** Tyler: the engine shouldn't intermingle with the
  tools the team already uses - no Advice Local listing submissions, no keyword
  research. **The process stops once the onboarding form has been delivered to
  the client's Slack channel.**
- `/webhook/clientform` now attaches exactly two steps to the matching Wave 1
  run: `profile.normalize_clientform` -> `slack.post_clientform_profile`
  (recipe `clientform_delivery`). The old bundle (gbp.optimize_plan,
  crawl.site_report, dataforseo.pull, seo.roadmap, research.press_topics,
  research.content_calendar, advicelocal.listings, wave2.rollup) is still
  registered and still selectable by hand in the dashboard as the
  `wave2_research` recipe - nothing fires it on its own. (ghl.a2p_registration
  was in that bundle too and is now deleted outright - see below.)
- `slack.post_clientform_profile` is built so the form CANNOT get stuck:
  - normalize is a **soft** dependency, so the broken-zap case (0/40 fields
    mapped - see the Zapier note above) still posts every answer verbatim with a
    banner saying the labels didn't come through as question text.
  - a run with no `slack_channel_id` (submission didn't match a Wave 1 run)
    posts to `SLACK_FALLBACK_CHANNEL_ID` with a "couldn't match this to a client
    channel" banner instead of parking the data in the DB unseen.
  - it only pins the message in the client's own channel, never in the fallback.
- **RESOLVED (2026-08-20, Tyler): the A2P step is scrapped, not relocated.**
  `ghl.a2p_registration` is deleted, not just unhooked - registry, recipes,
  `wave2.rollup`'s status list and the `GHL_A2P_CUSTOM_FIELD_MAP` config getter
  are all gone. Reason: **`ghl.provision_subaccount` imports the GHL snapshot
  (`GHL_SNAPSHOT_ID`), which already does most of the 10DLC legwork**, so
  auto-filling the registration was more machinery than the remaining manual
  step is worth. It was also never verifiable - the step shipped with a
  placeholder endpoint (`/locations/{id}/compliance/a2p-registration`) that was
  never confirmed against GHL's API, so leaving dead code around only invited
  someone to wire it up against a wrong URL. If 10DLC ever does need automating,
  start from the GHL docs, not from `git show` of that step.

## Phase two decisions (2026-07-16, from Tyler)

- **No backfill** of historical client-form responses; new submissions only.
- The client form has changed over the years. The **most recent ~20 responses
  (Dec 2025 onward) are the source of truth** for the current field set. No
  longer collected (legacy columns only): email address column, Facebook /
  Instagram / LinkedIn URLs, 12-month goals, referral questions, lunch spots,
  chamber of commerce, years of experience, and two of the three office-hours
  variants. The live hours question is "What are your office hours that you
  want listed online?".
- **Validate the NAP office address against Google Places** during value
  normalization (`GOOGLE_PLACES_API_KEY` is set) - clients make typos (real
  example: Sereno's ZIP "950032" should be 95032).
- **First live test client: Sereno** (Sereno Pain Management Medical Group,
  provider Maia Chakerian MD). They submitted the form on 7/16/2026 BEFORE the
  zap existed, so the zap will never fire for their row. The controlled live
  test = manually replay their form row as a POST to `/webhook/clientform`
  once phase-two hardening is done.
- **Found via the Wave 1 run log (2026-07-17): Sereno's `onboarding_runs.domain`
  is `serenosantepx.com`, not `serenosante.com`.** `serenosante.com` wasn't
  available at purchase time, so namecheap.purchase_domain bought the `px.com`
  fallback and overwrote `onboarding_runs.domain` with it (this is normal,
  documented behavior - see "Runtime defaults" above). Sereno's Wave 2 form
  answer for their website is `serenosante.com` (their real, intended domain -
  same as what they typed in Wave 1, preserved in
  `client_profile_json.website_url`). This is NOT Sereno-specific: any client
  whose first-choice domain wasn't available at Wave 1 purchase time will have
  this same domain/website_url split. `webhooks.ts`'s `findRunIdByDomain` now
  falls back to matching on `client_profile_json.website_url` when the exact
  `domain` match fails, specifically to handle this. There is a suspicious
  unnamed `wave2_research` run in the dashboard (created 5:37 PM, after
  Sereno's 4:23 PM form submission) that looks like fallout from this exact
  mismatch on a prior manual attempt - worth checking before assuming a fresh
  replay will attach cleanly.

## Bad website answers on the intake form (2026-08-12)

- The Sales Intake form's Website URL field gets filled in wrong regularly - a
  live run stalled because the rep typed an **email address** there. Everything
  domain-shaped reads `client_profile_json.website_url`, so it is now resolved
  once, in `profile.normalize_intake`, via `websiteHostFrom()` in
  `src/lib/domain.ts`: a work email yields its host (`info@foo.com` -> `foo.com`),
  a real site typed next to an email wins over the email, and a personal mailbox
  (`...@gmail.com`) or junk yields **nothing** - `website_url` is left unset and
  the step logs a warn rather than storing a bogus value.
- `namecheap.purchase_domain`'s base label goes through the same resolver plus a
  `NON_BRAND_LABELS` blocklist, so a personal-email answer can never spend money
  on `gmailpx.com` / `facebookpx.com`; it falls back to slugging the practice name.
- **To fix a stranded run:** dashboard run detail -> **fix website** (or
  `POST /runs/:id/website {"website":"example.com"}`), then **resume**. It sets
  `profile.website_url`, and `onboarding_runs.domain` too *only* while
  `namecheap.purchase_domain` is still outstanding - once a domain is purchased
  that column is the domain we actually own DNS for and must not be overwritten.

## Two emails in one intake field (2026-09-17)

- Same class of problem as the website field above, same fix shape. The Sales
  Intake form has one email field per role, but reps put more than one address
  in it. The Alevra run (2026-09-11) died on the literal answer
  `john@alevra.com  and tanvir@alevra.com`: HubSpot returned **400
  INVALID_EMAIL**, GHL returned **422 `prospectInfo.email must be an email`**,
  both steps flagged, and `phase0.gate` went to **blocked** - so the run never
  finished even though everything else had succeeded.
- `emailFrom()` in `src/lib/domain.ts` resolves a free-text email answer to the
  first usable address plus the full list, handling the separators people type
  ("a and b", commas, semicolons, slashes, newlines) and collapsing duplicates.
  Unlike `websiteHostFrom` it does **not** reject gmail/yahoo hosts - a consumer
  mailbox is a perfectly good contact address, it is only useless as a website.
- Applied in `profile.normalize_intake` (and the clientform schema), the one
  place that writes the profile, so every consumer is fixed at once:
  `hubspot.upsert`, `ghl.provision_subaccount` and `advicelocal.listings` all
  read `profileOf(run)` and none of them touch the raw payload.
- **The extra addresses are not contacted.** Only the first becomes a HubSpot
  contact / the GHL prospect. The rest are recorded in `unmapped` and named in a
  warn ("NOT contacted: ...") so a human can add that person by hand. Creating
  one contact per address is a product decision - who owns the record, which one
  HubSpot dedups against - so ask Tyler before changing it.
- An answer with no address at all is dropped from the profile rather than
  stored, same as a junk website answer, and logged.

## Returning clients (2026-10-27)

- **What went wrong:** O Aesthetics & Wellness (Venice Kim) was a Candela
  device client, then a website client, then signed Whiz Launch on 2026-10-16.
  The intake run made a third Slack channel and a second Drive folder, and the
  team ended up split across `#candela--venice-kim`, `#o-aesthetics-and-wellness`
  and the new `#o-aesthetics-_-wellness`. **The new channel was made by the
  Zapier intake zap, not the engine** (the engine only used the id it was
  handed), so the zap has to change too; the engine alone can't stop it.
- **New Sales Intake questions**, mapped first in `INTAKE_RULES` so their labels
  can't be claimed by the website rule: "Is this an existing MMW client?"
  (`existing_client`), "Existing Slack channel link" (`existing_slack_channel_link`),
  "Existing Google Drive folder link" (`existing_drive_folder_link`). They must be
  added to the zap's hand-mapped webhook data like every other field. Reps paste
  the channel's **Copy link** URL, which carries the channel id; a channel NAME
  can't be resolved, because older client channels are private and the bot
  isn't in them. `lib/returning.ts` parses all of it.
- **The webhook** (`/webhook/intake`) presets the run at insert time
  (`createRun({ preset })`): `slack_channel_id` = the existing channel, else the
  zap's channel; `drive_root_folder_id` = the existing folder. If the zap still
  made a new channel for a returning client, its id is kept as
  `client_profile_json.zap_created_channel_id` so the roll-up can say "archive it".
- **`slack.create_channel`** on a preset channel now calls `conversations.info`
  and FLAGS with "invite @WhizHQ, then retry" when the bot isn't a member or the
  channel is archived. Before, a private channel failed silently later (roll-up,
  WhizHQ posts, onboarding form delivery).
- **`drive.create_folders`** reuses `drive_root_folder_id` when it's set, adding
  nothing to it. If the service account can't see it, it flags with "share it
  with <SA email>" and does NOT fall back to creating a folder (that is the
  duplicate this exists to prevent). This also makes a re-run stop creating a
  second folder, which `rerunRun`'s comment had always claimed.
- **The roll-up** gets a "Returning client" block under its intro when the form
  says so, links were given, or an earlier LIVE `full_onboarding` run matches the
  website or practice name. **HubSpot "company already existed" is deliberately
  not a signal**: sales creates the company before the deal closes, so it was
  true on 11 of the last 15 live runs, nearly all new clients.
- Still created for a returning client, on purpose: ClickUp folder + tracker row
  (program work), GHL / domain / email stack (only if they never had one; there
  is no "existing GHL" question yet), WhizHQ client (no lookup endpoint exists).
  The roll-up tells the team to link the ClickUp folder to older records and to
  check WhizHQ for an older client.
- **Specialty bug, fixed the same day:** the special-additions rule
  (`/special/`) used to claim "Client Specialty", so every run stored the
  specialty as `special_additions`, dropped the real special additions as a
  duplicate, and left `client_specialty` (and the `focus_services` fallback)
  empty. The specialty rule now comes first.

## DMARC on the purchased domain (2026-11-05)

- **What went wrong:** Dermagnify's first website lead alert (Netlify -> GHL ->
  Mailgun, From `notifications@dermagnifypx.com`) passed SPF and DKIM for
  `mg.dermagnifypx.com` but Gmail showed DMARC FAIL and filed it as spam. The
  engine wrote the Mailgun records and the GHL `go` CNAME, but no DMARC record.
- **`dns.mailgun_records` now also writes `_dmarc.<domain>` TXT
  `v=DMARC1; p=none;`** in the same getHosts/setHosts merge. One record on the
  purchased domain covers From addresses at both `<domain>` and `mg.<domain>`
  (receivers fall back to the org domain's record, and Mailgun's DKIM
  `d=mg.<domain>` aligns under relaxed alignment). `p=none` = monitor only.
  No `rua=`: nobody reads the reports, the domain has no inbox, and a report
  address on another domain needs an extra authorization record per client.
- **It is add-if-absent, unlike the Mailgun records (which replace).** A
  `_dmarc` TXT the domain already has is never changed, and a second one is
  never added: two DMARC records = no policy. A junk or duplicate `_dmarc`
  record is left alone but reported as a warn and on the roll-up's DNS line.
- `DNS_DMARC_VALUE` (not set in Render) overrides the value for new runs; an
  invalid one falls back to the default with a warn.
- **Backfill for older clients:** retry just that step on their run
  (`POST /runs/:id/steps/dns.mailgun_records/retry`, or the step's retry button).
  It re-applies the stored Mailgun records unchanged, adds `_dmarc` if missing,
  and promotes no downstream steps (they are already terminal).

## MX records on mg.<domain>, and the Mailgun tracking standard (2026-11-11)

- **What went wrong:** `dermagnifypx.com` had SPF, DKIM, the `email.mg` CNAME,
  the `go` CNAME and `_dmarc`, but NO MX on host `mg`, and Namecheap Mail
  Settings still said "Email Forwarding". The envelope sender is on
  `mg.<domain>`, and a host with no MX and no A record does not exist as far as
  strict receivers are concerned: Paubox and Proofpoint rejected Mailgun mail
  with "The sender's domain could not be found in DNS". **Gmail accepts it, so
  a test sent to Gmail proves nothing.** A real patient lead (Nov 8) bounced at
  all three practice addresses.
- **Cause:** `mailgun.add_domain` stored Mailgun's two MX records and
  `dns.mailgun_records` passed them to setHosts, but **Namecheap only applies
  custom MX rows when setHosts carries `EmailType=MX`**. Without it the rows
  are dropped silently and the call still returns success.
- **Now:** every setHosts that adds an MX row sends `EmailType=MX`, and a domain
  already in MX mode always gets `EmailType=MX` re-sent (so `dns.ghl_records`,
  which writes after, cannot undo it). getHosts reports the current setting as
  the `EmailType` attribute on `DomainDNSGetHostsResult` (`FWD` on a new domain).
- **Switching to MX turns Namecheap email forwarding off**, so `planEmail` in
  `dns.ts` refuses when that would break something. It switches only from `FWD`
  with no forwarders (`namecheap.domains.dns.getEmailForwarding`, true for every
  purchased `<base>px.com` domain so far). Forwarders present, forwarders
  unreadable, or any other setting (`MXE`, `OX` = Private Email, ...): the MX
  rows are left out, everything else is still written, and the step output's
  `mx.warning` goes on the roll-up's DNS line. Existing MX rows, root ones
  included, are kept like any other record.
- **`mailgun.verify` now checks MX too.** Domain state flips to `active` on SPF
  and DKIM alone, which is how this hid. The step reads `receiving_dns_records`
  and returns `mx_valid`; a verified domain without valid MX gets a warning on
  the roll-up's DNS line (while still propagating it only says "not confirmed").
- **Tracking standard (Lori, Nov 2026): click tracking OFF, open tracking ON,
  unsubscribes OFF.** Mailgun's rewritten links and unsubscribe links were
  flagged by mail clients as "dangerous link". A new Mailgun domain comes with
  click tracking ON. Step **`mailgun.tracking`** (after `mailgun.add_domain`,
  reversible-write) reads the settings, writes only what differs
  (`PUT /v3/domains/{d}/tracking/click|open|unsubscribe` with
  `active=true|false`), reads back, and fails if Mailgun still shows the old
  value. Dry run reads and reports the differences. Never turn click tracking
  on for a client domain. The protocol was http until 2026-12-16 and is now
  https, set by a separate step: see "HTTPS tracking" below. `mailgun.tracking`
  no longer touches `web_scheme` at all (it used to set http, which would undo
  https on a retry).
- **Audit:** `GET /audit/email-stack` is read-only and reports, for every live
  run's domain plus every `mg.*` domain in Mailgun: MX on `mg` in public DNS,
  Namecheap `EmailType`, forwarders, the four tracking settings, and a verdict
  (`clean`, `needs_backfill`, `skip_has_forwarders`, `skip_other_mail_settings`,
  `check_by_hand`). It takes a minute or two. Since the https standard
  (2026-12-16), a domain on http is off the standard on that alone, so it
  reads `needs_backfill`.
- **Backfill for older clients:** retry `dns.mailgun_records`,
  `mailgun.tracking` and `mailgun.tracking_https` on the run (`POST /runs/:id/steps/<key>/retry`). Runs
  created before 2026-11-11 have no `mailgun.tracking` row; `retryStep` now
  creates the row when the run's recipe includes the step. Run the audit first,
  skip anything it marks `skip_*`, and get Tyler's OK: these are live DNS and
  Mailgun writes.

## HTTPS tracking (2026-12-16)

- **Why:** the open pixel (and any tracked link) was `http://email.mg.<domain>/...`
  because the tracking host had no TLS certificate. Mailgun now issues one
  (Let's Encrypt, renewed by Mailgun about every 60 days; MMW's Scale plan
  includes it). Tested end to end on `mg.theyounglabpx.com` on 2026-12-16
  (https pixel loads, SPF/DKIM/DMARC pass, inbox), then Tyler switched the
  standard: `TRACKING_STANDARD.web_scheme` is `https`.
- **Step `mailgun.tracking_https`** (after `mailgun.verify`, reversible-write,
  `poll` profile, 45 checks a minute apart). Certificate endpoints take the
  TRACKING HOST, not the sending domain: `<web_prefix>.mg.<domain>`, `email`
  by default (`trackingHost`).
  1. `GET /v2/x509/{host}/status` (404 = never requested; else `status`
     processing | active | expired | error, plus `error`).
  2. Active: `PUT /v4/domains/{d}` `web_scheme=https` if needed, read back,
     succeed. Re-running on an https domain writes nothing.
  3. A domain on https whose certificate is known to be unusable (`none`
     with a valid tracking CNAME, `expired`, `error`) is set back to http
     with a warn, because https
     without a certificate breaks every tracked URL. If that switch does not
     take, the step fails loudly. `processing` (can be a renewal while the
     old certificate still serves) and `unknown` (a status the step cannot
     read) only wait: they never undo a working https domain.
  4. Expired: `PUT /v2/x509/{host}` (renew), wait.
  5. None or error: only once Mailgun sees the tracking CNAME
     (`<host> -> mailgun.org`) as valid (`trackingCnameValid`; if not,
     `PUT /v3/domains/{d}/verify` and wait), `POST /v2/x509/{host}`, then
     wait. After an `error` it asks again on the first check of a (re)try
     and every 15th, not every minute, because Let's Encrypt limits failed
     validations per host per hour. Mailgun does not document what a 409
     means: it is accepted, and on the re-ask after an `error` it is logged
     and the renew call is tried too.
  Nothing is requested on the last check. The last check flags with "still
  uses http tracking ... retry this step" (or, for a domain left on https,
  "certificate is not confirmed active"). Mail is unaffected either way.
  The status read is tolerant: a string, or an object's own `status` or
  `state`, lowercased; an unknown value is quoted in the message. A 404 on
  an https domain is trusted as `none` only while Mailgun sees the tracking
  CNAME (re-verified first, since Mailgun's cached answer lags); otherwise
  the step waits and leaves https alone. Checked on
  2026-12-16: the status endpoint reports `active` for a certificate made in
  Mailgun's UI (Young Lab).
- **Nothing waits on it:** it is not in `slack.wave1_rollup`'s soft
  dependencies or `phase0.gate`'s, so a slow certificate never holds up Wave 1.
  The roll-up reads its row only for the tracking line: "https" once it has
  succeeded, else that https follows once the certificate is issued.
- **The Mailgun UI hides the protocol's Edit button until the tracking CNAME
  shows Verified** on the domain's DNS Records tab (Check status re-verifies).
  Young Lab's showed Unverified although DNS was right.
- **Backfill:** retry `mailgun.tracking_https` on a run
  (`POST /runs/:id/steps/mailgun.tracking_https/retry`; `retryStep` creates the
  row on runs made before this). Domains with no engine run are switched in
  Mailgun's UI (domain > Settings > Tracking protocol > Edit > Generate
  certificate). The email-stack audit now lists `web_scheme=http` as off the
  standard. MMW's existing domains (208 in Mailgun on 2026-12-16) are switched
  by a one-off script outside this repo, `mailgun-https-sweep/` in the
  project folder (same rules as this step); its report lists any domain left
  on http (no valid tracking CNAME, or a certificate Mailgun could not issue).

## DKIM on mg.<domain>: the keys Mailgun actually signs with (2026-12-07)

- **What happened:** a client's `mg.` domain had been created by hand in
  Mailgun's UI with automatic sender security on. Mailgun signs those with two
  keys it hosts and rotates, published as CNAMEs
  (`pdk1._domainkey.mg.<domain>` and `pdk2._domainkey.mg.<domain>` pointing to
  `*.mgsend.org`). Mailgun still lists a TXT key for such a domain, marked
  inactive, and never signs with it. Only the TXT key was in DNS, so every
  message failed DKIM while the domain still showed as `active`.
- **The rule (here and in Whizbot's deliverability desk):** the signing set is
  the `_domainkey` CNAMEs if Mailgun lists any, otherwise the TXT key(s). Both
  CNAMEs are required. Among TXT keys only the active ones count when any is
  active (a retired key may stay listed); when none is, all count, because a
  brand-new domain's TXT key is `is_active: false` until it verifies.
- **Writing:** `dns.mailgun_records` already writes every record Mailgun
  lists, CNAMEs included, so an adopted automatic sender security domain gets
  both pdk CNAMEs. The engine still creates domains without automatic sender
  security (`POST /v3/domains` with just the name), so its own domains have the
  TXT key. Turning automatic sender security on for new domains is a product
  decision that has not been made.
- **Checking:** `mailgun.verify` reads `sending_dns_records` (verify answer,
  else one GET) and returns `dkim_valid` (plus `dkim_warning`), using
  `signingDkim` / `dkimStatus` in `mailgun.ts`. A verified domain whose
  signing keys Mailgun does not see as valid gets a warning on the roll-up's
  DNS line; nothing is said while it is still propagating. The email-stack
  audit reports `mailgun.dkim_valid` for information; it does not change the
  verdict.

## Why platform detection kept coming back "unknown" (2026-08-12)

- **The main bug: `crawl.detect_platform` read `ctx.run.domain` first.** It and
  `namecheap.purchase_domain` both depend only on `profile.normalize_intake`, so
  they are enqueued together and `claim_next_job` orders by `run_after` (all
  equal) - the order is effectively arbitrary. Whenever the purchase won the
  race it overwrote `run.domain` with the just-registered `<base>px.com`, and the
  crawler fingerprinted a domain with no site on it. **Always read
  `profile.website_url` first** for anything that looks at the client's existing
  site; `run.domain` is the domain WE own, not theirs. `crawl.site_report` had
  this right already - `detect_platform` now matches it.
- Both crawlers now fetch through `fetchSite()` in `src/lib/site.ts`, which
  ladders `https://apex -> https://www -> http://apex -> http://www`, sends
  browser-shaped headers (WAFs 403 an obviously-scripted user-agent), and checks
  `res.ok`. The old code did one https-apex request with a bot UA and never
  checked the status, so a challenge page or a 404 got scored like real HTML and
  surfaced as "unknown".
- A failed read now reports *which* failure (`dns_error`, `tls_error`,
  `http_403`, `timeout`, ...) plus every URL tried, in the run's technical log.
  When the page reads fine but nothing matches, the step falls back to the
  `<meta name="generator">` value and logs a warn - "unknown" now really means
  unknown, not "we never got the page".

## Deploy setup (managed by the user, not in code)

- Render: one always-on web service, branch `main`, defined by `render.yaml`.
- Supabase: apply `db/schema.sql` in the SQL editor. Set `SUPABASE_URL` and
  `SUPABASE_SERVICE_KEY` (plus other integration vars) in the Render dashboard,
  not in a local `.env` (the user does not build locally).

## Project shape

See `README.md` for architecture and `OnboardEngineBuildSpec` v4 for the full
design. Build proceeds in milestones M1..M5 (see README "Build status").

## Render env vars currently configured (as of 2026-06-30)

These are SET in the Render dashboard (values not in repo). Treat this as the
source of truth for what config exists in prod. When adding a `required()`
getter, it must be in this list or prod will crash on boot.

Core / infra: `PORT`, `RUN_MODE`, `LOOP_INTERVAL_MS`, `JOB_CLAIM_TIMEOUT_MS`,
`MMW_WEBHOOK_SECRET`, `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `ANTHROPIC_API_KEY`.

Slack: `SLACK_BOT_TOKEN`, `SLACK_FALLBACK_CHANNEL_ID`.
HubSpot: `HUBSPOT_ACCESS_TOKEN`, `HUBSPOT_PORTAL_ID` (= 6186303).
ClickUp: `CLICKUP_API_TOKEN`, `CLICKUP_TEAM_ID` (= 9017400250),
`CLICKUP_MASTER_TRACKER_LIST_ID`, `CLICKUP_FOLDER_TEMPLATE_ID`,
`CLICKUP_TEMPLATE_SPACE_ID`, `CLICKUP_TEMPLATE_LIST_ID`.
Drive: `GDRIVE_SA_JSON`, `CLIENTS_PARENT_FOLDER_ID`, `CLIENTS_TEMPLATE_FOLDER_ID`.
GHL: `GHL_API_KEY`, `GHL_COMPANY_ID`, `GHL_SNAPSHOT_ID`.
Namecheap: `NAMECHEAP_API_KEY`, `NAMECHEAP_API_USER`, `NAMECHEAP_BASE_URL`,
`NAMECHEAP_CLIENT_IP`, `NAMECHEAP_LIVE`, `NAMECHEAP_RELAY_URL`,
`NAMECHEAP_RELAY_SECRET`, plus registrant: `NAMECHEAP_REGISTRANT_FIRST_NAME`,
`_LAST_NAME`, `_ORGANIZATION`, `_ADDRESS1`, `_CITY`, `_STATE`, `_POSTAL_CODE`,
`_PHONE`, `_EMAIL`.
Mailgun: `MAILGUN_API_KEY`, `MAILGUN_REGION`.
Warmup: `WARMUPINBOX_API_KEY`, `WARMUPINBOX_ROTATION_INBOXES`.
DataForSEO: `DATAFORSEO_LOGIN`, `DATAFORSEO_PASSWORD`.
Other: `GOOGLE_PLACES_API_KEY`, `ADVICELOCAL_API_KEY`, `STEP_DRY_OVERRIDE`.

NOT set at all - the WhizHQ hand-off is inert until they are (see "WhizHQ
hand-off" above): `WHIZHQ_BASE_URL`, `WHIZHQ_AUTOMATION_KEY`. Optional extras
with defaults: `WHIZHQ_PROGRAM` (-> `new_client_30day`), `WHIZHQ_AE_EMAIL`
(-> unset, client created unassigned), `WHIZHQ_CRAWL_MAX_PAGES` (-> 150).

NOT set, relying on code defaults (do not assume these exist):
- `CLICKUP_ONBOARDING_FOLDER_ID` -> defaults `90176700365` ("New Client
  Onboarding" folder).
- `CLICKUP_PRACTICE_PRO_LIST_ID` -> defaults `901711324840` ("Practice Pro -
  Onboarding Sample" list).
- `NAMECHEAP_REGISTRANT_COUNTRY` -> defaults `US`.
- `DNS_DMARC_VALUE` -> defaults `v=DMARC1; p=none;` (see "DMARC" above).
- `GHL_BRANDED_DNS_HOST` / `_TYPE` / `_TARGET` -> default `go` / `CNAME` /
  `brand.ludicrous.cloud` (the MMW standard GHL branded-domain CNAME).
