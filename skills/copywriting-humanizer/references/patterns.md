# Reviewing a draft

Before deleting a phrase, identify what it tells the reader. Preserve deliberate choices and useful repetitions.

| Draft | What remains unclear | Edit and exception |
|---|---|---|
| More freedom for your future. | Which feature is this? | Use the feature name in a list. Leave an approved brand line intact. |
| Whether you are new or a seasoned pro… | Who benefits and how? | Cut a shared preamble. If tutorials and bulk actions have separate audiences, give them separate routes. |
| Always by your side. | What does the team do? | Name the actual service, such as monthly settings reviews, if documented. Removing a comma alone changes little. |
| Discover. Choose. Connect. | What informs the choice? | Show actual filters. A series of verbs can work for a real sequence of steps. |
| Delivery options / Choose a delivery option. | What options and restrictions apply? | Name them in the body or go straight to the list. |
| Half use it / Adoption is 50%. | Who was counted and when? | State it once with the cohort and period. Keep different populations distinct. |
| We know exactly how you feel. | What help can I get? | Give contact options or service limits. Leave real customer quotations intact. |
| All this makes for a seamless experience. | What does this add? | Cut the recap if the reader already has the conclusion. Keep exceptions and next actions. |

## Check meaning after shortening

- “A working screen every week” leaves the customer’s role unclear. Distinguish a
  progress review from hands-on use. Omit device details unless they affect
  the choice. If removing the supporting line
  loses the option to change what gets built next, keep it visible nearby.
- “Monday kickoff, Friday hardware” forces readers to reconstruct the steps.
  Use “How development works” for an overview. If Friday is confirmed, give
  the action in the schedule, such as “Test the prototype on Friday.”
- Does “Booking screen complete” apply to every customer? Show shared
  actions in a general diagram. If only one case supports a weekly timeline,
  ask the director to change the diagram. Keep the booking screen when the
  brief calls for a reservation service example.

## Distinguish repeated information from a new decision

Hide each line in turn. What would a reader in this situation lose?

- For the same meeting room and slot, “Vacant”, “Space available” and “Available to book” may all express the same status. Keep the slot “Today, 2–4 pm” and the action “Book this room”. A future booking does not imply immediate access.
- A gallery can show the chair before and after repair. A profile can credit the person who chose the fabric and reupholstered it. Keep both pages understandable to direct visitors. Limit the comparison to supplied pages.
- Preserve eligibility next to a price, an action a long scroll away and any required wording even when they appear elsewhere.

## Reading automated warnings

- `handoff-marker` flags standalone production directions such as “No tagline”, “Shot notes (not for display)” or a standalone draft filename in extracted display text. Keep them in the handoff and off the page. Leave the space empty.
- For `adjacent-repeat`, check each placement. A mark can identify the site in the header and sign a film in the hero.
- Review a brand line flagged by `generic-promise` with the planned scene and work that follows. Brevity and abstraction alone are no reason to rewrite.

For Japanese copy, `headline-pause` flags a short two-part heading. The first pair of matching title or section rhythms on a page triggers `repeated-headline-pause`. Compare the two lines. If both sell an unspecified improvement, find the new fact the second heading should convey. Swapping slogans or dropping punctuation alone leaves the question unanswered.

- `headline-inventory` flags Japanese display headings that attach a general claim of responsibility to three or more activities. Ask what the combination lets someone decide. A service index may need the list.
- `stacked-bio` flags strings of attributes before a title and name in a Japanese display heading or the line after the page title. Try a short credit. Preserve quotations and required names.
- `count-as-of` flags Japanese counts with a parenthesized year and month. Check whether the date records a source lookup or a measured total. A gallery may make the count redundant. Keep the reference date with any statistic whose interpretation depends on it.
- `button-remaining-count` flags load-more or action labels stuffed with parenthetical remaining counts such as `[さらに表示（残り 64 件）]`; let the button state the action alone (`さらに表示`) and leave totals to a counter or pager.
- `duplicate-metric-lead` flags an introductory sentence right above a bullet or definition list of metrics in the same chapter that repeats two or more exact figures or ratios (`1/3`, `1/2`, `970件`) shown immediately below; cut the lead or state only a non-duplicated conclusion.
- `gratuitous-index-numbering` flags three or more unordered bullets or sibling `###` subheadings carrying decorative zero-padded prefixes (`01`, `02`, `03`) inside a non-procedural section (such as specialties, focus areas, investment criteria or tech categories); drop the numbers and reserve sequential numbering for actual chronological steps, ordered procedures or editioned catalog IDs.
- `opening-anchor-toc` flags an opening `# ` (`h1`) section that places three or more in-page `#anchor` links before the first `## ` chapter; remove the first-fold jump list and open directly with the offer, primary facts or work.

Inspect the cited line and its neighbors. Fragments, shared words and repeated endings are leads. Parallel instructions can be easier to scan. Check paraphrases and changes in price, duration or eligibility against the source yourself.
