# V3ST Support Section Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give V3ST a public `/support` page in V3ST's own design language, with FAQs that match the beta's test-money reality. Link it from the site footer, the app sidebar and Settings, sign-in, and the app's 404. This gives the app's existing "Please contact support." messages somewhere real to send people.

**Architecture:**
- A constant module holds the address.
- The support content sits beside `FAQ_ITEMS` in `src/components/landing/content.ts`.
- The page is `src/app/(marketing)/support/page.tsx`, inside the marketing layout's header and footer. Its styling follows the landing's existing classes and the `.impeccable` direction contracts.
- V3ST sends no email of its own (Privy sends the sign-in codes), so there is no reply-to work.

**Tech Stack:** Next.js App Router, React, V3ST CSS and tokens (`Design.md`, `DESIGN_SYSTEM.md`), Phosphor icons, Vitest (`tests/**/*.test.ts`, node, global setup needs `TEST_DATABASE_URL` per `README.md`).

**Spec:** `docs/superpowers/specs/2026-11-30-support-section-design.md` (shared across seven repos; read the shared sections and "Per product → V3ST").

## Global Constraints

- **Base branch:** `origin/main`. Never build on `feat/paystack-test-ramp`. The local `main` has one unpushed docs commit (`1c774e0`), so branch from `origin/main`. Name the branch `feat/support-section`.
- **Address:** `support@interacti.xyz`, exported once as `SUPPORT_EMAIL` from `src/utils/support.ts`.
- **`mailto:` subject:** `V3ST support`.
- **The page:** `/support` must be reachable signed out. The FAQs carry `id="faqs"`. Robots follow the legal pages: `robots: { index: false, follow: false }`.
- **Copy rules:**
  - Every answer must match `PRODUCT.md`, `README.md` and `docs/api/customer-app.md` on `origin/main`: beta, test money only, no real naira moves, shares have no cash value and are not direct ownership, and investing can lose money.
  - Never promise returns, payout timing, regulatory status, response times or refunds.
  - Keep crypto vocabulary out, as the landing does.
  - Do not repeat `FAQ_ITEMS` questions.
- **Design:** build only from existing V3ST classes, tokens and primitives. Follow `.impeccable/surfaces/*` for any app-side change.
- **Commits:**
  - One subject line, with no body, no trailers and no agent or model names.
  - Author and committer: `jefedcreator <jefedcreator@users.noreply.github.com>`.
- **Tests:** they are `.ts` files, so render with `createElement` and `renderToStaticMarkup`, not JSX.

## Review Focus

1. **Test-money truth.** An answer that implies real money moves would mislead a first-time investor. Task 2 checks that each answer naming money, naira, withdraw or payout also appears in a group whose intro states test money. It also checks that no answer contains `guaranteed`, `real money` (outside a negation), `returns of` or `regulated by`.
2. **Signed-out reach.** The `(app)` layout gates the app, and `/support` lives in `(marketing)`. Task 3 asserts that the file path sits under `(marketing)`.
3. **"Please contact support."** The messages in `src/backend/services/app/copy.ts` must now have a visible route. Settings gains a Support row (Task 4).
4. **The 404 inside the app.** `(app)/not-found.tsx` only links Home today. It gains Support (Task 4).
5. **Footer anchors.** `NAV_LINKS` are absolute (`/#faq`), so they keep working from `/support`. Task 4 renders the footer and checks this.

---

### Task 1: Support address constant

**Files:**
- Create: `src/utils/support.ts`
- Test: `tests/landing/support-address.test.ts`

**Interfaces:**
- Produces: `export const SUPPORT_EMAIL = "support@interacti.xyz"` and `export function supportMailto(subject?: string): string`.

- [ ] **Step 1: Write the failing test.** `supportMailto("V3ST support")` returns `"mailto:support@interacti.xyz?subject=V3ST%20support"`, and `supportMailto()` returns `"mailto:support@interacti.xyz"`.
- [ ] **Step 2: Run** `yarn vitest run tests/landing/support-address.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement it** with `encodeURIComponent`.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(support): add the support address`.

### Task 2: Support content

**Files:**
- Modify: `src/components/landing/content.ts` (after `FAQ_ITEMS`)
- Test: `tests/landing/support-content.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export const SUPPORT: {
    readonly intro: string;
    readonly tip: string;
    readonly groups: readonly {
      id: string;
      title: string;
      intro?: string;
      items: readonly { question: string; answer: string }[];
      link?: { label: string; href: string };
    }[];
  };
  ```
  Keep the field names that `FAQ_ITEMS` uses, if they differ from these.

- [ ] **Step 1: Write the failing test.**
  - There are 3 to 5 groups, and each group has 3 to 5 items.
  - The group titles include `Getting started`, `Money in the beta` and `Account & privacy`.
  - The `Money in the beta` group's `intro` contains `test money`.
  - No question repeats one in `FAQ_ITEMS`; compare them case-insensitively.
  - The banned phrases from Review Focus 1 are absent.
  - Every `link.href` is either `/waitlist`, `/signin` or `/settings`, or starts with `/legal/`.
  - `tip` contains `the email on your account` and `activity`.
- [ ] **Step 2: Run** `yarn vitest run tests/landing/support-content.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write the content.**
  - Groups:
    - Getting started (waitlist and sign-in)
    - Setup & identity (the test card, PIN, documents, bank account)
    - Money in the beta (add money, withdraw, stocks, Earn, earnings)
    - Account & privacy
  - Link to the `/legal/*` documents where they explain more.
  - Tip: "Include the email on your account, what you were trying to do, a screenshot if you can, and the activity or transaction reference. Never send your PIN."
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit** `feat(support): write the V3ST support FAQs`.

### Task 3: `/support` page

**Files:**
- Create: `src/app/(marketing)/support/page.tsx`
- Modify: the landing stylesheet that holds `.legal-page`, `.site-footer` and the FAQ styles. Add `support-*` classes only where existing classes do not fit, and build them from existing tokens.
- Test: `tests/landing/support-page.test.ts`

**Interfaces:**
- Consumes: Tasks 1 and 2.
- Produces: the default export `SupportPage`, and `metadata` with `title: "Support · V3ST"`, `description: "Get help with the V3ST beta: write to support, or find quick answers about setup, test money and your account."` and `robots: { index: false, follow: false }`.

- [ ] **Step 1: Write the failing test.**
  - The HTML contains `How can we help?`, `mailto:support@interacti.xyz?subject=V3ST%20support`, `id="faqs"`, one `<details` per item with every answer, and `Still need help?`.
  - `existsSync("src/app/(marketing)/support/page.tsx")` is true.
  - No `support` directory exists under `src/app/(app)`.
- [ ] **Step 2: Run** `yarn vitest run tests/landing/support-page.test.ts`. Expected: FAIL.
- [ ] **Step 3: Build the page.**
  - Lay it out in the `.legal-page` reading column.
  - Start with an `h1` reading "How can we help?", then the intro, then the beta disclosure line used in the footer.
  - Add the email card: one link with the label "Email support" and the address.
  - Then the tip.
  - Then `<section id="faqs">` with a heading for each group, its intro, and native `<details>` items styled like the landing FAQ.
  - End with "Still need help?" and the mailto.
- [ ] **Step 4: Run** the test, then `yarn check`. Expected: PASS, with no lint or type errors.
- [ ] **Step 5: Check by eye** at 390px and 1280px, using the keyboard through every summary.
- [ ] **Step 6: Commit** `feat(support): add the support page`.

### Task 4: Link support where customers look

**Files:**
- Modify:
  - `src/components/landing/site-footer.tsx`: in the `V3ST` column, after Sign in, add `Support` (`/support`) and `FAQs` (`/support#faqs`).
  - `src/components/app/chrome/nav.ts`: add a `SUPPORT_ITEM`.
  - `src/components/app/chrome/sidebar.tsx`: render `SUPPORT_ITEM` under Settings, styled the same way.
  - `src/app/(app)/settings/page.tsx`: add a Support row using the page's existing row pattern.
  - `src/app/(auth)/signin/page.tsx`: add a help line under `SigninPanel`.
  - `src/app/(app)/not-found.tsx`: add a Support link beside Home.
- Test: `tests/app-ui/nav.test.ts` (extend it) and `tests/landing/support-links.test.ts` (new).

**Interfaces:**
- Produces: `export const SUPPORT_ITEM: AppTab = { href: "/support", label: "Support", icon: Lifebuoy }`.

- [ ] **Step 1: Write the failing tests.**
  - `SUPPORT_ITEM.href` is `"/support"`. `APP_TABS` still has four entries, and `SIDEBAR_EXTRA` is unchanged.
  - Rendering `SiteFooter` gives `href="/support"`, `href="/support#faqs"` and `href="/#faq"`.
  - Rendering `(app)/not-found` gives `href="/support"`.
  - The source of the settings and signin pages contains `/support`.
- [ ] **Step 2: Run** `yarn vitest run tests/app-ui/nav.test.ts tests/landing/support-links.test.ts`. Expected: FAIL.
- [ ] **Step 3: Add the links** as listed under Files. The signin help line reads: "Trouble signing in? Contact support."
- [ ] **Step 4: Run** the tests, then `yarn check` and `yarn test`. Expected: PASS. Then run `yarn test:e2e`. Expected: the existing Playwright suite still passes.
- [ ] **Step 5: Commit** `feat(support): link support from the footer, app, sign-in and 404`.

### Task 5: Pull request

- [ ] **Step 1:** Push `feat/support-section` and open a PR against `main` titled `Add the V3ST support section`. List every FAQ question in the body so the operator can review the copy.
