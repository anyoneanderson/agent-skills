# Writing chapters for a web director

## Role and inputs

The main session interviews the user and owns the plan. The copywriter works
without inherited conversation history and returns copy to the director. A separate
designer implements it. The director reviews the rendered page. Never delegate from
the copywriter role.

- Read the approved BRIEF.md or equivalent handoff. When the user waived review,
  keep proposals distinct from facts.
- Cross-check PRODUCT.md when present. Read approved wording from COPY.md or
  the assignment. No extra file or column is necessary.
- If the plan is missing, tell the director which scope, reader or product facts are
  needed. Do not ask the user or infer missing history. For an audit, review what is
  available and state the limits.

### Copywriter role in subpage and polish modes

Coordinators must never skip Role 2 (`COPY-<slug>.md` passing `copywriting-check.mjs`
with `0` warnings) before designer HTML (`.lh-work/<slug>-spec.html`), Adversarial
Evaluator Gate 1, or framework `.tsx` porting — across `full`, `standalone-lp`,
`subpage` and `polish` runs. When Role 2 is skipped or rushed and a designer or
`.tsx` coder improvises copy directly inside HTML, JSX, TypeScript props or locale
JSON, pages accumulate AI-coined headings (`〜をスコア化する`, `無料診断で確認する範囲`),
hero reassurance clutter (`登録不要・受動確認のみ・結果非保存`), explanatory lead `<p>`
lines, translated section titles and defensive backend disclaimers. Settle every
display string, intentional omission (`No body text`) and plain action label in
`COPY-<slug>.md` and verify `0` checker warnings first.

## Reading the brief

1. Sections 1 and 2 identify the takeaway, mechanism and hesitation. Check what
   section 3 permits and what section 6 disputes. Use the current alternative
   in section 2 and the voice and exclusions in section 4 when present. Older
   briefs still work. Keep planning assumptions and competitor names out of
   display copy unless separately substantiated and approved.
2. Keep section 5 chapter numbers and order. The copy core specifies the point.
   Choose the wording unless a line is explicitly fixed. Match fixed strings
   exactly, including spaces and punctuation.
3. Preserve the meaning of [Confirmed] / [確定] facts. Treat [Proposed] / [補完案]
   as ideas for framing or structure. Never promote unverified capabilities or
   results to facts. Use [Synthetic] / [仮置き] material only in the expressly
   designated mock, with a separate replacement note. Omit it from release copy.
4. Follow the supplied space, item and body constraints in the presentation column
   or handoff. Use fewer items when appropriate. Do not guess limits from part IDs.
   Keep material conditions immediately visible with the offer. If the space cannot
   hold them, return the qualified version and request a layout change through
   the director. Never hide essential conditions only in a closed FAQ.

Even a confirmed ten-second takeaway in section 1 describes what readers
should remember. Preserve exact language only when fixed or approved. If an
interviewee says “change course,” verify who can change what and when.

Facts repeated in section 5 retain their original status. Check the price,
duration and outcome of a consultation separately. A prototype that one client
tried three weeks after kickoff cannot establish a three-week delivery promise
from first contact. If the schedule depends on an agreement or approval,
write what is known and return the missing starting point or condition to the
director with the chapter number.

## What to borrow from a reference

Read section 4 alongside the entry route in section 1. A reference chosen for
its appearance gives no license to borrow the company's voice or reputation.
If it shows how work earns referrals, ask what a newcomer has seen and what
they still need to know.

For example, someone arriving from an architect's published plan might want
to see a constraint the architect solved on a renovation and what they can
commission. Verify any link between the plan and project. Keep aspirations
separate from current achievements.

If the plan offers only a biography and rates, send a private note such as
“Chapter 2 names the architect but leaves readers unsure whether they can
commission renovations. Can we confirm a relevant project and the scope of
work?” Continue supported chapters without inventing proof or adding sections.

Read the story before the chapter table in section 5 when supplied. Separate
the expectation raised by the opening from the evidence readers seek next.
Approving a plan or design leaves a tentative headline open to revision.
Where several disciplines matter, show a decision that drew on them.
Ask the director before moving required material between chapters.

## Edit the material before writing

Check section 5 against the disclosure limits in section 3. A verified fact
can still be private. Removing a client's name does not clear internal
assessments or procurement history. If clearance is uncertain, hold only
the affected passage. Identify the chapter and the scope to confirm without
copying sensitive details into the notes.

What decision would readers lose without this detail? Even a long answer
can be an optional example. Apply the **Subtraction Over CYA Principle**: when a
sweeping promise such as “results are never stored” (`結果非保存`) conflicts with
backend rate-limiting, abuse prevention or request mechanics and would require an
implementation footnote, delete the sweeping promise from `COPY-<slug>.md` rather
than adding a defensive CYA disclaimer (source IP identifiers, instance memory,
`DNS照会、TLS接続、決められたパスへのGET` caveats) to the LP, and note for the director
that legal data-handling specifics belong in `/privacy`. Never let backend code
review push implementation disclaimers onto marketing pages. When another chapter already answers the same
question, give the director the chapter IDs, a version without the repetition
and a home for any unique fact in the private notes. Propose merges, omitted
headings or moves of required content there. Hold conflicts with fixed
wording or disclosure for the director and continue unaffected chapters.

## Match the manuscript to the comparison

**Design comparison** (見た目比較). Supply one shared manuscript for all
chapters when only the visual treatment varies. Ordinary assignments and
older briefs without a comparison request get one draft for the requested scope.

**Concept comparison** (コンセプト比較). Use two passes. Keep factual scope,
disclosure limits, fixed wording and all essential pricing, safety and
eligibility terms constant across directions.

1. **Preview.** Read the scene for each direction (A, B and C), including
   what happens where and the work readers see next. Draft only the opening
   two chapters (#1 and #2). Match each direction's hero copy budget to its
   distinct stage instead of feeding the same 4-tier B2B SaaS hero stack
   (`kicker` + `headline` + `40-char explanatory <p>` + `primary + secondary CTAs`)
   or category-echoing CTA (`[外部技術顧問 / 設計監査を相談する]`) to all three options:
   for example, pair a quiet visual/film stage option with a 1-line `# ` headline
   alone (or `No tagline`) and one short verb CTA (`[相談する](/contact)`), while
   giving a proof-driven `[data-ui-preview]` or artifact-dossier option a tight
   `# ` headline plus concrete preview/artifact labels — never exceeding two hero
   text tiers (`hero-four-tier-or-cta-echo`). If a scene is missing, tell the
   director what needs to be seen before settling the line. For #3 onward return
   only “Material notes (not for display)” with chapter IDs, selected facts,
   disclosure scope, fixed strings and mandatory terms. Leave item counts
   and prose length open.
2. **After selection.** Get the chosen draft, the designer's slot list for
   visual emphasis, diagrams, UI control `aria-label`s (such as pause buttons)
   and meaningful image `alt` descriptions, plus factual summaries of each
   service entry point or source Issue from the director. Recheck the opening
   against the chosen scene and finish the remaining chapters, diagram labels
   and requested accessible names, checking each entry point against the source
   facts. Keep every user-confirmed inclusion item (such as pre-release
   first-party deliverables) intact in display copy; put any trimming proposal
   only in the director's private notes. For a process diagram, default to a heading, labels and “No body text”.
   For a `<dl>` biographical or company timeline (`S09`), write each `<dd>` as a
   single crisp sentence or noun-ending phrase (`体言止め` in Japanese) rather
   than multi-sentence prose so rich chronological histories stay within the
   `<dd>` one-sentence limit and page period budget.
   Drop service definitions and repeated steps. Retain requested copy and
   guidance missing from the diagram, such as what to bring or a deadline.
   Keep necessary text alternatives. Keep material terms visible outside graphics and
   without interaction. Return one manuscript for the chosen direction.
   Flag missing visual decisions by chapter to the director. Add no user
   approval step.

For example, if a workshop's third chapter illustrates a repair, the labels
“Disassemble”, “Clean” and “Reassemble” can carry the sequence. Skip the
duplicate list and keep “Parts cost extra” beside the price.

### Hand off each preview independently

Return `COPY-pass1-A.md`, `COPY-pass1-B.md` and `COPY-pass1-C.md` or clearly
delimited blocks with those names when working inline. Read each in isolation.
Include the agreed header, controls, conditions, fixed words, one chosen treatment, body
or omission instructions, diagram labels and required text alternatives for
that option. Repeat shared lines verbatim. Never refer to another draft.
The director sends each designer only their own block. Keep material notes,
alternate lines, comparisons, unresolved claims and shot directions in a
separate director-only block. Never use these as labels or alt text.

Compare each chart with its source and prose in both passes. Match the event,
population, unit and dates. If the chart shows 970 repairs in 2025, the prose
may say “about 1,000 repairs in 2025” when rounding is appropriate. “Over
1,000” is false. Repairs do not count unique customers. Keep exact amounts
and thresholds. Hold disputed figures for the director.

## Assign words to each chapter

Read section 1 for the desired reader reaction or earlier takeaway. Use section 4
to distinguish first impressions, visual evidence and written information.
Look for **Copy role** (言葉の役割) in column 5 or 4 of section 5. If omitted,
infer it from the entry route, the chapter's purpose and the available material.
A page can mix all three roles.

| Copy role | What to return |
|---|---|
| No tagline (キャッチなし) | Leave a mark or film alone. Preserve requested product or work names, controls and necessary conditions. |
| Navigation heading (案内見出し) | Use a standalone label such as “Profile”, “Projects”, “Service”, “Open Source” or “Contact” with “No body text” under the section heading so items or the contact action follow directly (no unsolicited one-sentence invitation blurb). Keep factual prose inside the works or profile items the brief calls for. |
| Persuasive heading (訴求見出し) | Put the deciding fact and terms in view. For a brand line, check what it adds to the scene and the work that follows. |

Read any hero language choice in the existing presentation constraints.
“English allowed” leaves the choice open. For a Japanese brand page, an
English headline can stand alone. Omit automatic translations, keep fixed
strings and resume plain Japanese for items and prose from #2 unless instructed
otherwise (brand, corporate and studio `Navigation heading` labels may use
standalone 1–2 word English such as `Service`, `Works`, `Open Source`,
`Principal` or `Contact` with no introductory body line).
### Route tier contract: site-unified vs standalone-lp

Check the route classification in `DESIGN.md` or the director's brief before
choosing section-heading language, body density and CTA phrasing:

- **`site-unified` (`サイト共通系`)** — Corporate and site-wide subpages (`/company`,
  `/cases`, `/services`, `/investment`, `/tech-stack`, `/media`, `/contact`) lock
  100% to the flagship top page's section-heading language and silence convention,
  word economy and plain action labels. When the top page uses standalone English
  chapter labels with zero explanatory lead `<p>`, write matching standalone
  English labels (`Overview`, `Career`, `Practice`, `Focus`, `Criteria`,
  `Contact`) with “No body text” under the heading instead of reverting to
  Japanese section headings (`会社概要`, `経歴`, `専門分野`) or inventing filler
  auxiliary cross-links (`開発・技術支援を見る`).
- **`standalone-lp` (`独立 LP 例外系`)** — Dedicated product, course or campaign
  conversion LPs explicitly declared as `standalone-lp` in `DESIGN.md` or the
  director brief (such as `/claude-code-lesson`) may override only their declared
  axes, allowing persuasive Japanese benefit headlines and conversion-focused
  chapter arguments where readers weigh a concrete offer. Every universal
  anti-slop rule remains mandatory, and `copywriting-check.mjs` must finish with
  `0` warnings: no repeated leads echoing headings (`heading-echo`,
  `duplicate-metric-lead`), no unsolicited `Contact` invitation blurbs, no
  decorative `01 / 02 / 03` numbering on unordered parallel items
  (`gratuitous-index-numbering`; reserve sequential numbers for chronological
  steps, ordered procedures or editioned catalog IDs), no opening `#anchor`
  table of contents right under `# ` (`h1`, `opening-anchor-toc`), no hero
  reassurance strips beneath the primary input or CTA (`hero-reassurance-clutter`),
  no backend CYA implementation disclaimers (`cya-implementation-disclaimer`), no
  AI-coined `〜化する` verbalizations, spatial clichés or administrative scope
  headings (`coined-or-meta-heading`), no 4-tier B2B SaaS hero stacks or
  category-noun CTA echoes (`hero-four-tier-or-cta-echo`), no stacked abstract
  `"〜できない / 〜がいない"` worry lists (`abstract-pain-inventory`), and no
  parenthetical `(残りN件)` CTA clutter (`button-remaining-count`).

### Structuring trigger and intervention chapters for `U16` and `U17`

When a `landing-humanizer` brief assigns a “when clients call us”, consultation-trigger
or turnaround chapter to parts **`U16` (`trigger-scene-artifact-dossier`)** or
**`U17` (`before-after-intervention-ledger`)**, never compress the chapter into 3–5
period-free inability bullets (`開発会社の提案や見積もりが妥当か、社内で判断できない`,
`境界を見極める人がいない`, `移行手順も描けない`) to stay under the page sentence-period
cap (`<= 14` `。`). Even pairing four `"状況：〜が、〜できない／下せない／定まらない／描けない"`
lines with `"初動：..."` lines still reads as an AI B2B worry checklist and triggers
`abstract-pain-inventory`. Instead, anchor each entry on:

1. **Concrete desk trigger & named artifact** — the physical document, repository state
   or decision deadline on the buyer's desk (such as a ¥50M rebuild quote and system
   diagram before board sign-off, or six months of stalled vendor PRs).
2. **First-move deliverable & timeframe** — what the practitioner inspects and returns
   first (such as a 5-business-day codebase continuation audit and 3-vendor comparison
   sheet, or a 90-day phased cutover plan), ending on a concrete noun, metric or action
   rather than an inability predicate.

If neither `DESIGN.md` nor the director brief declares `standalone-lp`, treat the
route as `site-unified` and ask the director before overriding any top-page axis.
Check any required large line against the scene. If nothing would be lost
by removing it, write a different line. Return conflicting instructions
or a scene that undermines the brand to the director before handoff.

If readers should conclude that an engineer understands business, select a
verified decision where a business constraint changed the design. Avoid
self-praise. Flag missing assets by chapter. If a role conflicts with fixed
wording, preserve the string and return only that chapter to the director.

## Preserve the approved priorities

Read “What the customer pays for” in section 2. Identify the work entrusted,
the person or team responsible and the desired result. For each row of section 5:

- Convey the Primary point through the assigned medium. A project or profile may
  carry it. For an immediate choice put it in a heading or visible item. Rephrase
  the note freely unless fixed. Do not substitute an adjacent service.
- Select Support for the slots allowed. Required facts and material conditions
  remain mandatory even under Support. With no body or items available, omit
  optional detail. If required terms cannot fit, hold that chapter and ask
  the director for space.
- Keep Fixed wording verbatim. Suggest a different priority only in the
  private notes. If sections 2 and 5 describe incompatible commitments, return
  only the affected chapter for clarification.
- Older briefs can express the same hierarchy through the chapter role,
  question and core fact. Missing labels alone are no reason to stop.

For immediate comparisons and signups, check what survives without the body.
For brand and portfolio pages, check section 2 against the whole page including
work and prose. If a customer can book a particular piano tuner, a list of
services alone misses who will come. A biography alone cannot authorize a promise of a personal visit.

## Returning copy

Supply chapter IDs, headings and the necessary items, body or actions. Mark a
deliberately empty body explicitly. Keep IDs, field names, omission markers such as
“No tagline (logo only)” or “No body text”, targets and notes out of both
visible copy and accessible names. Omit unassigned chapters and preserve destinations.

Fictional rental example with a returns feature and a pricing section.

```text
Display copy
#1
No tagline (logo only)
No body text

#2
Heading  Return to any of our branches
No body text

#4
Heading  Rental rates
Item  $20 per night including tax. Delivery costs extra.
Button  Check availability
No body text

For the director only
#1  Use the supplied logo with an accessible brand name.
#4  Keep the supplied #availability destination and the delivery fee beside the price.
```

For revisions, return only the requested chapters. A no-body marker means to leave
the body empty. Identify existing lines to delete and give reasons in the private
notes. Keep open questions, layout requests and structural proposals there too.
Omit empty notes. For a check, return the chapter, passage, consequence and proposed fix only.
