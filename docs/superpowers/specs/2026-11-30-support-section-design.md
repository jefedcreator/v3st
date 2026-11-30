# Support section for every Interacti product — design

Date: 2026-11-30. Status: draft for the operator's approval.

This one design covers seven repositories. A copy lives in each repo at
`docs/superpowers/specs/2026-11-30-support-section-design.md`, and each repo
gets its own plan. A builder working in one repo reads the shared parts and
that repo's section under "Per product".

## Intent

A customer who is stuck in any Interacti product should find help in the
product they are using, in that product's own look, and reach one support
inbox: **support@interacti.xyz**. Today there is no support surface anywhere.
Strive has a commented-out "Help Center" link (`src/components/sidebar.tsx`),
Strive asks people to write to `hello@usestrive.run`, and the studio site shows
a placeholder address (`hello@interacti.example`).

The model is TurfTriibe's support page (https://www.turftriibe.com/support),
chosen by the operator. Its structure: a "How can we help?" heading, a one-line
intro, contact cards, a "what to include" tip, FAQs grouped by who is asking
with one helpful link at the end of each group, a closing "Still need help?"
block, and footer links to `/support` and `/support#faqs`.

## Goals

- Every product below has a public `/support` page (the studio site has a
  `#support` section instead, see its section) built from that product's own
  components, tokens and type, following its `DESIGN.md` / `Design.md`.
- One address, support@interacti.xyz, everywhere a customer is told to write
  to Interacti.
- Support is linked where a stuck person looks: the public footer, the
  signed-in navigation or account menu, and sign-in and error pages.
- FAQ answers are true to the product: taken from its `PRODUCT.md`, docs and
  code, never invented.

## Non-goals

- No help centre: no articles, search, ticketing, live chat, contact form,
  phone number or status page.
- No shared component or package across repos.
- No new backend endpoints. Support is a static page and a `mailto:` link.
- `admin` (owner-only) and `bot` (no screens) are out of scope.

## Anti-goals (a failure even if it works)

- A support page that looks like a generic template, or like another product.
- FAQ answers that promise something the product does not do (refunds,
  response times, features, for V3ST anything beyond its beta and test-mode
  reality).
- Breaking outgoing email by changing a sender address to a domain the email
  provider has not verified.
- A support page that only signed-in users can reach. People locked out of
  sign-in need it most.

## Decided by the operator

- Scope: Strive, Sara, Parcours, Fluid, V3ST, 0nbox and the interacti.xyz
  studio site (`landing` repo).
- Approach: a native support page built inside each repo (option 1 below).
- Inspiration: TurfTriibe's support page, adapted as described here.
- Every customer-facing contact address switches to support@interacti.xyz.

## Approaches considered

1. **Native page in each repo (chosen).** Each repo builds `/support` from
   its own parts, with its content in one typed file and the address in one
   constant. Costs seven builds and seven sets of FAQs. It is the only way each
   page truly speaks its product's design language.
2. **One central page on interacti.xyz with a tab per product.** About a
   tenth of the work, but every product's support would look like the studio
   site, and signed-in users would be sent out of the app. Rejected because it
   defeats "in their various design language".
3. **A shared support component published as a package.** The repos are built
   differently (the studio site is plain TypeScript templates; the apps are
   Next.js with different UI kits), so one component would fight every design
   system. Sharing only a content schema saves too little to justify it.

## The page (shared shape)

Route `/support`, public (no sign-in), indexable, in the product's sitemap
where it has one, with a title and description in the product's metadata
style. Top to bottom:

1. **"How can we help?"** heading and a one-line intro, e.g. "Write to us
   directly, or find a quick answer below." Each product may phrase both in
   its own voice.
2. **Email card.** Label "Email support", the address shown in full, the
   whole card a `mailto:` link with the subject prefilled as
   `<Product> support` (URL-encoded). A copy-address button is allowed if the
   product already has a copy pattern; it is not required.
3. **What-to-include tip.** One sentence: the email on your account, what you
   were trying to do, a screenshot if you can, plus the one product-specific
   detail that finds the problem fast (listed per product below).
4. **FAQs**, anchored `id="faqs"` so `/support#faqs` works. Grouped by who is
   asking, roughly: Getting started, one group per audience, Billing or
   payments where the product charges money, Account & privacy. Three to five
   questions per group, two to five groups per product. Each group may end
   with one link that helps (create an account, forgot password, settings,
   privacy policy). Questions are disclosed accessibly: native
   `<details>`/`<summary>` or the product's existing accordion; every answer
   readable without JavaScript.
5. **"Still need help?"** A short line and the address again as a `mailto:`.

### Content and the address

- Content for the page lives in one typed module per repo (suggested
  `src/content/support.ts`; follow the repo's existing content location if it
  has one). Shape: intro copy, tip, groups of `{ question, answer, link? }`.
- The address is one exported constant per repo (e.g. `SUPPORT_EMAIL`), used
  by the page, footers, menus, emails and any legal page. No hard-coded copies.
- A test fails if the old customer-facing addresses (`hello@usestrive.run` as
  a contact, `hello@interacti.example`) appear in rendered contact links, and
  checks every FAQ group and answer is non-empty and `#faqs` exists.

### Where it is linked

- **Public footer:** "Support" → `/support` and "FAQs" → `/support#faqs`,
  next to the existing legal links. Footer "Contact" style links become
  `mailto:support@interacti.xyz`.
- **Signed-in app:** one "Support" entry in the product's sidebar, nav list
  or account menu (whichever already holds Settings-level items), opening
  `/support` in the same tab.
- **Sign-in and recovery pages:** a quiet "Need help? Contact support" link.
- **Error and not-found pages:** a "Contact support" link where these pages
  already offer a next step.

### Sender addresses (builder's note, operator's call pending only if raised)

The operator said every address switches. Addresses people write *to* switch
outright. Addresses emails are sent *from* (Strive's `hello@usestrive.run`,
Sara's `bookings@sara.app`) only work while that domain is verified with the
email provider, so they stay as senders and gain a **reply-to of
support@interacti.xyz**, so every reply reaches support. This is the
designer's call, proposed to the operator and not objected to; switching the
sender itself is a later change once interacti.xyz is verified with the
provider.

The reply-to goes on **account and product emails only**: Strive's sender,
Sara's owner-facing emails (see Sara), and the configurable `EMAIL_FROM` senders in Parcours
(`parcours/src/env.js`) and 0nbox (`0nbox/src/env.js`), such as verify-email
and password-reset messages. It must **never** go on mail 0nbox sends on a
user's behalf from their own mailbox (`0nbox/src/backend/services/messages/send.ts`).
(Designer's call.)

## Ship order

Each product ships its own pull request. The studio site's `#support`
section links to `<product url>/support`, so its plan runs **last**, and each
product in `landing/src/content/products.ts` gains a `support: boolean`
field. A product is linked only once its flag is `true`, set when that
product's page is live. (Designer's call.)

## Per product

Each builder reads the repo's `AGENTS.md`, `CLAUDE.md`, `PRODUCT.md`, design
document and frontend patterns guide first. The page must be built from that
repo's existing components and tokens; no new colours, fonts or one-off
primitives. Files named below were found during design; confirm them before
editing.

### Strive (`strive`)

- Look: `DESIGN.md` (stickers, `StickerHeading`, the kits). Model the page
  on `src/app/(general)/privacy/page.tsx`, placed under `(general)`.
- Public by default: `src/middleware.ts` only guards a fixed route list.
- Billing answers (Paystack medal fees) state how payment works and say
  "write to us" for problems; no refund policy is invented.
- Links: `src/components/landing-footer.tsx` (it has no legal links; place
  Support and FAQs in its `LINKS`); enable the commented-out
  "Help Center" entry in `src/components/sidebar.tsx` as "Support" →
  `/support`; login page; `(general)/[...catchall]` not-found page.
- Sitemap: add `/support` to `src/app/sitemap.ts`.
- Addresses: privacy page contact and `MedalClaimNotification.tsx` link →
  support@interacti.xyz. The unsubscribe `mailto` in
  `src/backend/services/email/kit.tsx` → `support@interacti.xyz?subject=Unsubscribe`.
  Senders in `src/backend/services/email/index.ts` (`hello@` and `invites@usestrive.run`) stay; add reply-to.
- Audiences: runners, and club or event organisers. Tip detail: the club,
  event or leaderboard name and whether you connect Strava or Nike Run Club.

### Sara (`sara`)

- Look: `DESIGN.md` (calm, proof-first, phone-first). Signed-in chrome is
  `src/components/app-chrome.tsx`; the public page is
  `src/components/landing/landing-page.tsx` (add the footer links there or
  in its existing footer area).
- Links: landing footer, app chrome (beside Settings), `signin` page.
- Public booking pages (`book/[slug]`) do **not** get Interacti support
  links: those visitors are the business's customers and should contact the
  business. (Designer's call.)
- Addresses: sender `bookings@sara.app` in `src/backend/services/email/index.ts`
  stays. Emails to a business's **customers** (confirmations, reminders,
  orders, invoices, receipts) already reply to the business's own email via
  `fromBusiness()` in `messages.tsx`; they keep that, and never get the
  Interacti address. Only owner-facing emails (`welcomeEmail`,
  `newBookingEmail`) gain `replyTo: support@interacti.xyz`. (Designer's call,
  found while planning.)
- The customer-facing public pages under `(public)` (bookings, invoices,
  orders, products, receipts, services) get no Interacti support link either.
- Audience: business owners running bookings, orders, invoices and payments.
  Tip detail: the business name and the booking, order or invoice in question.

### Parcours (`parcours`)

- Look: `DESIGN.md` / `DESIGN_SYSTEM.md` (surveyed route, navy ink, one red
  mark). Model on `src/app/(public)/privacy/page.tsx`, placed under
  `(public)`.
- Links: `src/components/landing/footer.tsx`, `src/components/account-menu.tsx`
  or `src/components/app-nav.ts`, `(general)/login`, `not-found`.
- Sitemap: add `/support` next to `/about` in `src/app/sitemap.ts`.
- Audience: French learners heading to A2. Tip detail: the day, lesson, mock
  or duel you were on.

### Fluid (`fluid`)

- Look: `DESIGN.md` / `DESIGN_SYSTEM.md` (white, near-black ink, one blue).
  Public chrome is `src/app/(marketing)/_landing/sections/Nav.tsx` and
  `Footer.tsx`; signed-in chrome is `src/components/app-sidebar.tsx` /
  `app-nav.ts` / `account-menu.tsx`.
- Links: marketing footer, app sidebar or account menu, `(auth)/login`. The
  payer page footer `src/components/pay/pay-footer.tsx` gets one quiet
  "Problem with a payment? support@interacti.xyz" link, since payers have no
  other route to Fluid. (Designer's call.)
- Fluid has no sitemap; add one only if the repo already plans for it.
- Audiences: merchants creating payment links, and payers. Tip detail: the
  payment link code or payment reference.
- The marketing page already has an FAQ section. Keep it; it links to
  `/support#faqs` for more, and the support FAQs do not repeat its questions.

### V3ST (`v3st`)

- Look: `Design.md` / `DESIGN_SYSTEM.md` and its `.impeccable` direction
  contracts. Public chrome `src/components/landing/site-header.tsx`,
  `site-footer.tsx`, `nav-links.ts`; signed-in chrome
  `src/components/app/chrome/nav.ts` and `sidebar.tsx`.
- Links: site footer, app sidebar (beside Settings), `(auth)/signin`,
  waitlist page.
- Copy rules are strict: every answer must match V3ST's beta reality in
  `PRODUCT.md` and `README.md` (test environments, simulated providers, no
  real money movement). No promises about returns, timing of payouts or
  regulatory status beyond what those documents state.
- Audience: waitlist sign-ups and beta customers. Tip detail: the activity
  or transaction reference.
- Unlike the others, `/support` is `noindex`, matching V3ST's legal pages
  during the beta. (Designer's call, found while planning.)
- Base branch: `main` (the local working copy is on
  `feat/paystack-test-ramp`; do not build on it).

### 0nbox (`0nbox`)

- Look: `DESIGN.md` ("Cobalt"). Public chrome
  `src/components/landing/site-header.tsx` and `site-footer.tsx`; signed-in
  chrome `src/components/inbox/inbox-sidebar.tsx`.
- Links: site footer, inbox sidebar, `(auth)/signin` and
  `(auth)/forgot-password`, `not-found`.
- Sitemap: add `/support` to `src/app/sitemap.ts`.
- `HANDOVER.md` still says single-tenant; the code now has sign-up, billing
  and pricing. Write the FAQs from the code as it is.
- Audience: people combining several mailboxes, on free or paid plans. Tip
  detail: which provider the mailbox is on (Gmail, Outlook, IMAP) — never ask
  for a password.

### Studio site (`landing`, interacti.xyz)

- It is a one-page site rendered by `build/render-plugin.ts` from templates
  in `src/templates/` and content in `src/content/`. It gets a **`#support`
  section** on the page rather than a second page (designer's call: it keeps
  the one-page front door and matches "support section").
- Section: "Support", the email card (subject `interacti support`), and a
  list of the products from `src/content/products.ts`. A product that is open
  (`isOpen`) and has `support: true` links to `<product url>/support`; every
  other product is listed without a link (see Ship order).
- Replace the placeholder in `src/content/site.ts` with
  `{ address: 'support@interacti.xyz', placeholder: false }`; the footer and
  `llms.txt` pick it up. Add "Support" to the nav links if the nav has room.
- Keep the repo's Lighthouse budget and axe test (`tests/e2e/a11y.spec.ts`)
  passing.

## Verification (each repo)

- Type check, lint and unit tests pass; the repo's e2e or a11y tests pass
  where it has them.
- `/support` renders signed out, `#faqs` scrolls to the FAQs, every
  `mailto:` opens with the right address and subject.
- Checked at phone and desktop width, light and dark where the product has
  both, keyboard-only through the FAQs.
- A grep finds no customer-facing old contact addresses.

## Left to the builder

- Exact intro and FAQ wording in each product's voice, within the sources
  above. The operator reviews every FAQ in the pull request before merge.
- Whether a product uses `<details>` or its existing accordion.
- Exact placement of the signed-in entry and footer links within existing
  patterns.
- Icons, if the product's nav items use them.

## Answered by the operator after review

- support@interacti.xyz is live and read today, so every switch ships with
  its product's pull request.
- V3ST work lands on `main`; its FAQs describe V3ST as it is on `main`.
